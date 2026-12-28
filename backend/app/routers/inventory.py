"""Quantity-based inventory API (P1).

All endpoints require an explicit inventory permission **and** a resolvable
house context, so a tenant can never read another house's stock even with a
valid token.
"""

import asyncio
import logging
import time
import uuid
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.employee import Employee
from app.models.product import Product
from app.models.stock import InventoryLedger, StockBalance, StockDocument, StockDocumentLine
from app.models.user import User
from app.routers.deps import (
    get_db,
    has_any_permission,
    has_permission,
    require_house_context,
)
from app.schemas.stock import (
    IssueCreate,
    ReceiptCreate,
    ReturnCreate,
    ReturnRejectRequest,
    ReturnVerifyRequest,
)
from app.services import inventory_service as svc
from app.services.db_service import async_session
from app.utils.access_control import is_admin_user, user_has_permission
from app.utils.activity_logger import log_activity

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/inventory", tags=["inventory"])

VIEW = has_permission("inventory.view")
RECEIVE = has_permission("inventory.receive")
ISSUE = has_permission("inventory.issue")
RETURN = has_permission("inventory.return")
VERIFY = has_permission("inventory.verify")
PERMANENT_DELETE = has_permission("inventory.delete.permanent")

RECEIPT_BACKGROUND_THRESHOLD = 5000
_receipt_jobs: dict[str, dict] = {}
_receipt_job_tasks: set[asyncio.Task] = set()
_receipt_job_semaphore = asyncio.Semaphore(1)
_RECEIPT_JOB_TTL = 3600


def _purge_stale_receipt_jobs() -> None:
    now = time.time()
    for job_id, job in list(_receipt_jobs.items()):
        if (
            job["status"] in {"completed", "failed"}
            and now - float(job.get("created_at", now)) > _RECEIPT_JOB_TTL
        ):
            _receipt_jobs.pop(job_id, None)


def _public_receipt_job(job_id: str, job: dict) -> dict:
    return {
        "job_id": job_id,
        "operation": job["operation"],
        "status": job["status"],
        "record_id": job.get("doc_id"),
        "document_no": job.get("document_no"),
        "quantity": job.get("quantity"),
        "error": job.get("error"),
        "created_at": job["created_at"],
        "completed_at": job.get("completed_at"),
    }


def _enqueue_receipt_job(
    *,
    operation: str,
    house_id: int,
    user_id: int,
    user_name: str,
    request: Request,
    payload: Optional[dict] = None,
    doc_id: Optional[int] = None,
    document_no: Optional[str] = None,
    quantity: Optional[int] = None,
) -> dict:
    _purge_stale_receipt_jobs()
    job_id = str(uuid.uuid4())
    _receipt_jobs[job_id] = {
        "operation": operation,
        "status": "queued",
        "house_id": house_id,
        "owner_id": user_id,
        "user_name": user_name,
        "request": request,
        "payload": payload,
        "doc_id": doc_id,
        "document_no": document_no,
        "quantity": quantity,
        "error": None,
        "created_at": time.time(),
        "completed_at": None,
    }
    task = asyncio.create_task(_run_receipt_job(job_id))
    _receipt_job_tasks.add(task)
    task.add_done_callback(_receipt_job_tasks.discard)
    return _public_receipt_job(job_id, _receipt_jobs[job_id])


async def _run_receipt_job(job_id: str) -> None:
    job = _receipt_jobs.get(job_id)
    if job is None:
        return
    async with _receipt_job_semaphore:
        job["status"] = "running"
        try:
            async with async_session() as db:
                if job["operation"] == "create":
                    payload = ReceiptCreate.model_validate(job["payload"])
                    doc = await svc.create_receipt(
                        db,
                        house_id=job["house_id"],
                        user_id=job["owner_id"],
                        data=payload,
                    )
                    doc = await svc.post_receipt(
                        db,
                        house_id=job["house_id"],
                        doc_id=doc.id,
                        user_id=job["owner_id"],
                    )
                    await db.commit()
                    try:
                        await log_activity(
                            db,
                            user_id=job["owner_id"],
                            user_name=job["user_name"],
                            module="inventory",
                            action="create",
                            record_id=doc.id,
                            record_identifier=doc.document_no,
                            new_values={
                                "document_type": "receipt",
                                "status": "posted",
                                "quantity": doc.total_quantity,
                            },
                            request=job["request"],
                            status_code=201,
                        )
                    except Exception:  # noqa: BLE001 - the receipt is already durable
                        logger.exception("Activity log failed for queued receipt %s", doc.id)
                    job["doc_id"] = doc.id
                    job["document_no"] = doc.document_no
                    job["quantity"] = doc.total_quantity
                else:
                    deleted = await svc.permanently_delete_draft_receipt(
                        db, house_id=job["house_id"], doc_id=job["doc_id"]
                    )
                    await db.commit()
                    try:
                        await log_activity(
                            db,
                            user_id=job["owner_id"],
                            user_name=job["user_name"],
                            module="inventory",
                            action="permanent_delete",
                            record_id=deleted["id"],
                            record_identifier=deleted["document_no"],
                            old_values={
                                "document_type": "receipt",
                                "status": "draft",
                                "quantity": deleted["quantity"],
                            },
                            request=job["request"],
                            status_code=204,
                        )
                    except Exception:  # noqa: BLE001 - the delete is already durable
                        logger.exception(
                            "Activity log failed for queued receipt delete %s",
                            deleted["id"],
                        )
                    job["document_no"] = deleted["document_no"]
                    job["quantity"] = deleted["quantity"]
            job["status"] = "completed"
        except HTTPException as exc:
            job["status"] = "failed"
            detail = exc.detail
            job["error"] = detail.get("message", str(detail)) if isinstance(detail, dict) else str(detail)
        except Exception:
            logger.exception("Inventory receipt job %s failed", job_id)
            job["status"] = "failed"
            job["error"] = "Background inventory operation failed. Please try again."
        finally:
            job["completed_at"] = time.time() if job["status"] in {"completed", "failed"} else None


# --------------------------------------------------------------------------- #
# serializers
# --------------------------------------------------------------------------- #
def _pagination(page: int, per_page: int, total: int) -> dict:
    total_pages = (total + per_page - 1) // per_page if per_page else 0
    return {
        "page": page,
        "per_page": per_page,
        "total": total,
        "total_pages": total_pages,
        "has_next": page < total_pages,
        "has_prev": page > 1,
    }


def _balance_out(row: StockBalance) -> dict:
    product = row.product
    employee = row.employee
    return {
        "id": row.id,
        "house_id": row.house_id,
        "product_id": row.product_id,
        "product_name": getattr(product, "product_name", None),
        "product_code": getattr(product, "product_code", None),
        "category": getattr(product, "category", None),
        "location_key": row.location_key,
        "employee_id": row.employee_id,
        "employee_name": getattr(employee, "employee_name", None),
        "dms_code": getattr(employee, "dms_code", None),
        "employee_type": getattr(employee, "employee_type", None),
        "quantity": int(row.quantity or 0),
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def _doc_out(doc: StockDocument) -> dict:
    """Serialize a voucher with product quantity lines only."""
    line = doc.lines[0] if doc.lines else None
    product = getattr(line, "product", None)
    employee = doc.employee
    verifier = getattr(doc, "verified_by_user", None)
    rejector = getattr(doc, "rejected_by_user", None)
    return {
        "id": doc.id,
        "document_no": doc.document_no,
        "document_type": doc.document_type,
        "return_kind": getattr(doc, "return_kind", "good"),
        "status": doc.status,
        "business_date": doc.business_date.isoformat() if doc.business_date else None,
        "employee_id": doc.employee_id,
        "employee_name": getattr(employee, "employee_name", None),
        "dms_code": getattr(employee, "dms_code", None),
        "itop_number": getattr(employee, "itop_number", None),
        "employee_type": getattr(employee, "employee_type", None),
        "supplier": doc.supplier,
        "purchase_reference": doc.purchase_reference,
        "invoice_number": doc.invoice_number,
        "batch_number": doc.batch_number,
        "expected_quantity": doc.expected_quantity,
        "total_quantity": doc.total_quantity,
        "itopup_amount": float(doc.itopup_amount or 0),
        "discrepancy": doc.discrepancy,
        "notes": doc.notes,
        "reason": doc.reason,
        "product_id": getattr(line, "product_id", None),
        "product_name": getattr(product, "product_name", None),
        "product_code": getattr(product, "product_code", None),
        "product_count": len(doc.lines),
        "lines": [
            {
                "id": doc_line.id,
                "product_id": doc_line.product_id,
                "product_name": getattr(doc_line.product, "product_name", None),
                "product_code": getattr(doc_line.product, "product_code", None),
                "category": getattr(doc_line.product, "category", None),
                "dd_lifting_price": getattr(doc_line.product, "dd_lifting_price", None),
                "quantity": doc_line.quantity,
            }
            for doc_line in doc.lines
        ],
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
        "posted_at": doc.posted_at.isoformat() if doc.posted_at else None,
        "verified_by": doc.verified_by,
        "verified_by_name": (
            getattr(verifier, "name", None)
            or getattr(verifier, "username", None)
        ),
        "verified_at": doc.verified_at.isoformat() if doc.verified_at else None,
        "rejected_by": doc.rejected_by,
        "rejected_by_name": (
            getattr(rejector, "name", None)
            or getattr(rejector, "username", None)
        ),
        "rejected_at": doc.rejected_at.isoformat() if doc.rejected_at else None,
        "reject_reason": doc.reject_reason,
    }


def _ledger_out(entry: InventoryLedger) -> dict:
    return {
        "id": entry.id,
        "product_id": entry.product_id,
        "product_name": getattr(entry.product, "product_name", None),
        "document_no": entry.document_no,
        "movement_type": entry.movement_type,
        "quantity": entry.quantity,
        "location_key": entry.location_key,
        "employee_id": entry.employee_id,
        "employee_name": getattr(entry.employee, "employee_name", None),
        "note": entry.note,
        "created_at": entry.created_at.isoformat() if entry.created_at else None,
    }


# --------------------------------------------------------------------------- #
# lookups
# --------------------------------------------------------------------------- #
@router.get("/summary")
async def inventory_summary(
    product_id: Optional[int] = Query(None),
    employee_id: Optional[int] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    scope = svc.employee_scope_id(current_user)
    data = await svc.stock_summary(
        db,
        house_id=house_id,
        product_id=product_id,
        employee_id=scope or employee_id,
    )
    return {"success": True, "data": data}


@router.get("/stock-balances")
async def list_stock_balances(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None),
    product_id: Optional[int] = Query(None),
    employee_id: Optional[int] = Query(None),
    location_key: Optional[str] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    scope = svc.employee_scope_id(current_user)
    rows, total = await svc.list_stock_balances(
        db,
        house_id=house_id,
        page=page,
        per_page=per_page,
        employee_id=scope or employee_id,
        product_id=product_id,
        location_key=location_key,
        search=search,
    )
    return {
        "success": True,
        "data": [_balance_out(row) for row in rows],
        "pagination": _pagination(page, per_page, total),
    }


@router.get("/ledger")
async def list_ledger(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    document_no: Optional[str] = Query(None),
    movement_type: Optional[str] = Query(None),
    product_id: Optional[int] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    filters = [InventoryLedger.house_id == house_id]
    if document_no:
        filters.append(InventoryLedger.document_no.ilike(f"%{document_no.strip()}%"))
    if movement_type:
        filters.append(InventoryLedger.movement_type == movement_type)
    if product_id:
        filters.append(InventoryLedger.product_id == product_id)
    if date_from:
        filters.append(func.date(InventoryLedger.created_at) >= date_from)
    if date_to:
        filters.append(func.date(InventoryLedger.created_at) <= date_to)

    total = (
        await db.execute(select(func.count(InventoryLedger.id)).where(*filters))
    ).scalar() or 0
    rows = list(
        (
            await db.execute(
                select(InventoryLedger)
                .options(
                    selectinload(InventoryLedger.product),
                    selectinload(InventoryLedger.employee),
                )
                .where(*filters)
                .order_by(InventoryLedger.id.desc())
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    return {
        "success": True,
        "data": [_ledger_out(entry) for entry in rows],
        "pagination": _pagination(page, per_page, total),
    }


@router.get("/products")
async def inventory_products(
    search: Optional[str] = Query(None, max_length=100),
    limit: int = Query(30, ge=1, le=100),
    in_stock_only: bool = Query(
        False,
        description="Only return products that currently have available quantity in the house",
    ),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    filters = [Product.status == "Active"]
    has_search = bool(search and search.strip())
    if has_search:
        term = f"%{search.strip()}%"
        filters.append(
            or_(
                Product.product_name.ilike(term),
                Product.product_code.ilike(term),
            )
        )

    # Available stock per product for the active house.
    stock_subq = (
        select(
            StockBalance.product_id.label("product_id"),
            func.sum(StockBalance.quantity).label("available_qty"),
        )
        .where(
            StockBalance.house_id == house_id,
            StockBalance.location_key == "house",
        )
        .group_by(StockBalance.product_id)
        .subquery()
    )
    available_qty = func.coalesce(stock_subq.c.available_qty, 0)

    if in_stock_only:
        filters.append(stock_subq.c.available_qty > 0)
    statement = (
        select(Product, available_qty.label("available_qty"))
        .outerjoin(stock_subq, stock_subq.c.product_id == Product.id)
        .where(*filters)
        .order_by(Product.category, Product.product_name)
        .limit(limit if has_search else None)
    )

    rows = (await db.execute(statement)).all()
    return {
        "success": True,
        "data": [
            {
                "id": product.id,
                "product_code": product.product_code,
                "product_name": product.product_name,
                "category": product.category,
                "mrp": product.mrp,
                "dd_lifting_price": product.dd_lifting_price,
                "available_qty": int(qty or 0),
            }
            for product, qty in rows
        ],
    }


@router.get("/employees")
async def inventory_employees(
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    employees = (
        await db.execute(
            select(Employee)
            .where(Employee.house_id == house_id, Employee.status == "Active")
            .order_by(Employee.employee_name)
        )
    ).scalars().all()

    counts = {
        row[0]: row[1]
        for row in (
            await db.execute(
                select(StockBalance.employee_id, func.sum(StockBalance.quantity))
                .where(
                    StockBalance.house_id == house_id,
                    StockBalance.employee_id.is_not(None),
                )
                .group_by(StockBalance.employee_id)
            )
        ).all()
    }

    return {
        "success": True,
        "data": [
            {
                "id": employee.id,
                "employee_name": employee.employee_name,
                "employee_id": employee.employee_id,
                "dms_code": employee.dms_code,
                "employee_type": employee.employee_type,
                "itop_number": employee.itop_number,
                "pool_number": employee.pool_number,
                "assigned_count": int(counts.get(employee.id, 0) or 0),
            }
            for employee in employees
        ],
    }


# --------------------------------------------------------------------------- #
# receipts
# --------------------------------------------------------------------------- #
@router.get("/receipts")
async def list_receipts(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    product_id: Optional[int] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    rows, total = await svc.list_documents(
        db,
        house_id=house_id,
        document_type="receipt",
        page=page,
        per_page=per_page,
        search=search,
        status=status_filter,
        product_id=product_id,
        date_from=date_from,
        date_to=date_to,
    )
    return {
        "success": True,
        "data": [_doc_out(doc) for doc in rows],
        "pagination": _pagination(page, per_page, total),
    }


@router.get("/receipts/jobs")
async def list_receipt_jobs(
    house_id: int = Depends(require_house_context),
    current_user: User = Depends(VIEW),
):
    _purge_stale_receipt_jobs()
    is_admin = is_admin_user(current_user)
    jobs = [
        _public_receipt_job(job_id, job)
        for job_id, job in _receipt_jobs.items()
        if job["house_id"] == house_id
        and (is_admin or job["owner_id"] == current_user.id)
    ]
    jobs.sort(key=lambda job: job["created_at"], reverse=True)
    return {"success": True, "data": jobs}


@router.get("/receipts/{doc_id}")
async def receipt_detail(
    doc_id: int,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    doc = await svc.document_detail(db, house_id=house_id, doc_id=doc_id)
    if doc.document_type != "receipt":
        raise HTTPException(status_code=404, detail="Document not found")
    return {"success": True, "data": _doc_out(doc)}


@router.post(
    "/receipts",
    status_code=status.HTTP_201_CREATED,
    responses={status.HTTP_202_ACCEPTED: {"description": "Large receiving queued"}},
)
async def create_receipt(
    payload: ReceiptCreate,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(RECEIVE),
):
    total_quantity = sum(line["quantity"] for line in svc._receipt_input_lines(payload))
    if total_quantity >= RECEIPT_BACKGROUND_THRESHOLD:
        job = _enqueue_receipt_job(
            operation="create",
            house_id=house_id,
            user_id=current_user.id,
            user_name=current_user.name,
            request=request,
            payload=payload.model_dump(mode="json"),
            quantity=total_quantity,
        )
        return JSONResponse(
            status_code=status.HTTP_202_ACCEPTED,
            content={"success": True, "job": job},
        )

    doc = await svc.create_receipt(db, house_id=house_id, user_id=current_user.id, data=payload)
    doc = await svc.post_receipt(
        db,
        house_id=house_id,
        doc_id=doc.id,
        user_id=current_user.id,
    )
    response_data = _doc_out(doc)
    # Commit the receiving on its own (one large voucher is one transaction):
    # a failed audit insert must never leave a saved voucher reported as a 500.
    await db.commit()
    try:
        await log_activity(
            db,
            user_id=current_user.id,
            user_name=current_user.name,
            module="inventory",
            action="create",
            record_id=doc.id,
            record_identifier=doc.document_no,
            new_values={
                "document_type": "receipt",
                "status": "posted",
                "quantity": doc.total_quantity,
            },
            request=request,
            status_code=201,
        )
    except Exception:  # noqa: BLE001 - the receipt is already durable
        logger.exception("Activity log failed for inventory receipt %s", doc.id)
    return {
        "success": True,
        "data": response_data,
    }


@router.post("/receipts/{doc_id}/post")
async def post_receipt(
    doc_id: int,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(RECEIVE),
):
    doc = await svc.post_receipt(db, house_id=house_id, doc_id=doc_id, user_id=current_user.id)
    response_data = _doc_out(doc)
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="approve",
        record_id=doc.id,
        record_identifier=doc.document_no,
        new_values={"status": "posted", "quantity": doc.total_quantity},
        request=request,
    )
    return {
        "success": True,
        "data": response_data,
    }


@router.delete(
    "/receipts/{doc_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses={status.HTTP_202_ACCEPTED: {"description": "Large draft deletion queued"}},
)
async def permanently_delete_receipt(
    doc_id: int,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(PERMANENT_DELETE),
):
    if not is_admin_user(current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only administrators can permanently delete draft receivings.",
        )
    brief = await svc.document_brief(db, house_id=house_id, doc_id=doc_id)
    if brief is None or brief["document_type"] != "receipt":
        raise HTTPException(status_code=404, detail="Document not found")
    if brief["status"] != "draft":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "INVALID_STATUS",
                "message": "Only a draft receiving can be permanently deleted",
            },
        )
    if brief["total_quantity"] >= RECEIPT_BACKGROUND_THRESHOLD:
        job = _enqueue_receipt_job(
            operation="delete",
            house_id=house_id,
            user_id=current_user.id,
            user_name=current_user.name,
            request=request,
            doc_id=doc_id,
            document_no=brief["document_no"],
            quantity=brief["total_quantity"],
        )
        return JSONResponse(
            status_code=status.HTTP_202_ACCEPTED,
            content={"success": True, "job": job},
        )

    deleted = await svc.permanently_delete_draft_receipt(
        db, house_id=house_id, doc_id=doc_id
    )
    await db.commit()
    try:
        await log_activity(
            db,
            user_id=current_user.id,
            user_name=current_user.name,
            module="inventory",
            action="permanent_delete",
            record_id=deleted["id"],
            record_identifier=deleted["document_no"],
            old_values={
                "document_type": "receipt",
                "status": "draft",
                "quantity": deleted["quantity"],
            },
            request=request,
            status_code=204,
        )
    except Exception:  # noqa: BLE001 - the delete is already durable
        logger.exception("Activity log failed for permanently deleted receipt %s", deleted["id"])
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --------------------------------------------------------------------------- #
# issues
# --------------------------------------------------------------------------- #
@router.get("/issues")
async def list_issues(
    response: Response,
    page: int = Query(1, ge=1),
    per_page: int = Query(10, ge=1, le=100),
    cursor: Optional[int] = Query(None, ge=1),
    direction: str = Query("next", pattern="^(next|prev)$"),
    search: Optional[str] = Query(None),
    employee_id: Optional[int] = Query(None),
    product_id: Optional[int] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
    response.headers["Pragma"] = "no-cache"
    scope = svc.employee_scope_id(current_user)
    rows, total = await svc.list_documents(
        db,
        house_id=house_id,
        document_type="issue",
        page=page,
        per_page=per_page,
        search=search,
        employee_id=employee_id,
        product_id=product_id,
        date_from=date_from,
        date_to=date_to,
        scope_employee_id=scope,
        cursor=cursor,
        cursor_direction=direction,
        cursor_pagination=True,
    )
    has_more = len(rows) > per_page
    page_rows = rows[:per_page]
    next_cursor = (
        page_rows[-1].id
        if page_rows and (has_more or direction == "prev")
        else None
    )
    prev_cursor = (
        page_rows[0].id
        if cursor is not None and direction == "next" and page_rows
        else None
    )
    has_prev = cursor is not None and direction == "next"
    if direction == "prev":
        has_prev = False
        has_next = bool(page_rows)
    else:
        has_next = has_more
    return {
        "success": True,
        "data": [_doc_out(doc) for doc in page_rows],
        "pagination": {
            "per_page": per_page,
            "total": total,
            "has_next": has_next,
            "has_prev": has_prev,
            "next_cursor": next_cursor,
            "prev_cursor": prev_cursor,
        },
    }


@router.get("/issues/{doc_id}")
async def issue_detail(
    doc_id: int,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    doc = await svc.document_detail(db, house_id=house_id, doc_id=doc_id)
    if doc.document_type != "issue":
        raise HTTPException(status_code=404, detail="Document not found")
    scope = svc.employee_scope_id(current_user)
    if scope not in (None, doc.employee_id):
        raise HTTPException(status_code=403, detail="You do not have access to this voucher")
    return {"success": True, "data": _doc_out(doc)}


@router.post("/issues", status_code=status.HTTP_201_CREATED)
async def create_issue(
    payload: IssueCreate,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(ISSUE),
):
    if (payload.itopup_amount or 0) > 0 and not user_has_permission(
        current_user, "itopup_balance.create"
    ):
        raise HTTPException(
            status_code=403,
            detail="You do not have permission to issue iTopUp balance.",
        )

    doc = await svc.issue_stock(db, house_id=house_id, user_id=current_user.id, data=payload)
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="edit",
        record_id=doc.id,
        record_identifier=doc.document_no,
        new_values={
            "document_type": "issue",
            "employee_id": doc.employee_id,
            "quantity": doc.total_quantity,
            "itopup_amount": float(doc.itopup_amount or 0),
        },
        request=request,
        status_code=201,
    )
    return {"success": True, "data": _doc_out(doc)}


# --------------------------------------------------------------------------- #
# returns
# --------------------------------------------------------------------------- #
@router.get("/returns")
async def list_returns(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    employee_id: Optional[int] = Query(None),
    product_id: Optional[int] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    scope = svc.employee_scope_id(current_user)
    rows, total = await svc.list_documents(
        db,
        house_id=house_id,
        document_type="return",
        page=page,
        per_page=per_page,
        search=search,
        status=status_filter,
        employee_id=employee_id,
        product_id=product_id,
        date_from=date_from,
        date_to=date_to,
        scope_employee_id=scope,
    )
    return {
        "success": True,
        "data": [_doc_out(doc) for doc in rows],
        "pagination": _pagination(page, per_page, total),
    }


@router.get("/returns/{doc_id}")
async def return_detail(
    doc_id: int,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    doc = await svc.document_detail(db, house_id=house_id, doc_id=doc_id)
    if doc.document_type != "return":
        raise HTTPException(status_code=404, detail="Document not found")
    scope = svc.employee_scope_id(current_user)
    if scope not in (None, doc.employee_id):
        raise HTTPException(status_code=403, detail="You do not have access to this return")
    return {"success": True, "data": _doc_out(doc)}


@router.post("/returns", status_code=status.HTTP_201_CREATED)
async def create_return(
    payload: ReturnCreate,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(
        has_any_permission(["inventory.return", "inventory.damaged.return"])
    ),
):
    needed = (
        "inventory.damaged.return"
        if payload.return_kind == "damaged"
        else "inventory.return"
    )
    if not user_has_permission(current_user, needed):
        raise HTTPException(
            status_code=403,
            detail="You do not have permission to perform this action.",
        )
    scope = svc.employee_scope_id(current_user)
    if scope is not None and payload.employee_id != scope:
        raise HTTPException(
            status_code=403,
            detail="You can only create a return for your own stock",
        )
    doc = await svc.create_return(
        db,
        house_id=house_id,
        user_id=current_user.id,
        data=payload,
        return_kind=payload.return_kind,
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="create",
        record_id=doc.id,
        record_identifier=doc.document_no,
        new_values={
            "document_type": "return",
            "employee_id": doc.employee_id,
            "quantity": doc.total_quantity,
        },
        request=request,
        status_code=201,
    )
    return {"success": True, "data": _doc_out(doc)}


@router.post("/returns/{doc_id}/verify")
async def verify_return(
    doc_id: int,
    payload: ReturnVerifyRequest,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(
        has_any_permission(["inventory.verify", "inventory.damaged.verify"])
    ),
):
    existing = await svc.document_detail(db, house_id=house_id, doc_id=doc_id)
    if existing.document_type != "return":
        raise HTTPException(status_code=404, detail="Document not found")
    needed = (
        "inventory.damaged.verify"
        if (existing.return_kind or "good") == "damaged"
        else "inventory.verify"
    )
    if not user_has_permission(current_user, needed):
        raise HTTPException(
            status_code=403,
            detail="You do not have permission to perform this action.",
        )
    profile = getattr(current_user, "employee_profile", None)
    if profile is not None and existing.employee_id == profile.id:
        raise HTTPException(
            status_code=403,
            detail="You cannot approve your own return",
        )
    doc = await svc.verify_return(
        db,
        house_id=house_id,
        doc_id=doc_id,
        user_id=current_user.id,
        decisions=payload.lines,
        notes=payload.notes,
    )
    await db.commit()
    counts = {
        "accepted": sum(line.accepted_quantity for line in payload.lines),
        "damaged": sum(line.damaged_quantity for line in payload.lines),
        "rejected": sum(line.rejected_quantity for line in payload.lines),
    }
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="approve",
        record_id=doc.id,
        record_identifier=doc.document_no,
        new_values={
            "status": doc.status,
            "quantities": counts,
            "verified_by": current_user.id,
            "verified_by_name": current_user.name or current_user.username,
        },
        request=request,
    )
    return {"success": True, "data": _doc_out(doc)}


@router.post("/returns/{doc_id}/reject")
async def reject_return(
    doc_id: int,
    payload: ReturnRejectRequest,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(
        has_any_permission(["inventory.verify", "inventory.damaged.verify"])
    ),
):
    existing = await svc.document_detail(db, house_id=house_id, doc_id=doc_id)
    if existing.document_type != "return":
        raise HTTPException(status_code=404, detail="Document not found")
    needed = (
        "inventory.damaged.verify"
        if (existing.return_kind or "good") == "damaged"
        else "inventory.verify"
    )
    if not user_has_permission(current_user, needed):
        raise HTTPException(
            status_code=403,
            detail="You do not have permission to perform this action.",
        )
    profile = getattr(current_user, "employee_profile", None)
    if profile is not None and existing.employee_id == profile.id:
        raise HTTPException(
            status_code=403,
            detail="You cannot reject your own return",
        )
    doc = await svc.reject_return(
        db,
        house_id=house_id,
        doc_id=doc_id,
        user_id=current_user.id,
        reason=payload.reason,
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="reject",
        record_id=doc.id,
        record_identifier=doc.document_no,
        new_values={
            "status": doc.status,
            "rejected_by": current_user.id,
            "rejected_by_name": current_user.name or current_user.username,
            "reason": doc.reject_reason,
            "return_kind": existing.return_kind or "good",
        },
        request=request,
    )
    return {"success": True, "data": _doc_out(doc)}
