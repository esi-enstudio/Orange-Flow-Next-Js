"""Employee damaged-stock API: mark damaged, damaged returns, verification, report."""

from datetime import date
from types import SimpleNamespace
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.user import User
from app.routers.deps import get_db, has_permission, require_house_context
from app.routers.inventory import _doc_out, _pagination
from app.schemas.damaged_stock import (
    DamageMarkCreate,
    DamagedReturnVerifyRequest,
)
from app.schemas.stock import ReturnCreate
from app.services import damaged_stock_service
from app.services import inventory_service as svc
from app.utils.activity_logger import log_activity

router = APIRouter(prefix="/api/v1/inventory", tags=["inventory"])

DAMAGED_VIEW = has_permission("inventory.damaged.view")
DAMAGED_MARK = has_permission("inventory.damaged.mark")
DAMAGED_RETURN = has_permission("inventory.damaged.return")
DAMAGED_VERIFY = has_permission("inventory.damaged.verify")


def _require_scope(current_user: User, employee_id: Optional[int], message: str) -> None:
    scope = svc.employee_scope_id(current_user)
    if scope is not None and employee_id != scope:
        raise HTTPException(status_code=403, detail=message)


@router.post("/damages", status_code=status.HTTP_201_CREATED)
async def mark_damaged(
    payload: DamageMarkCreate,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(DAMAGED_MARK),
):
    _require_scope(
        current_user,
        payload.employee_id,
        "You can only mark damage for your own stock",
    )
    doc = await damaged_stock_service.mark_employee_damaged(
        db, house_id=house_id, user_id=current_user.id, data=payload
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
            "document_type": "damage",
            "employee_id": doc.employee_id,
            "quantity": doc.total_quantity,
            "reason": doc.reason,
        },
        request=request,
        status_code=201,
    )
    return {"success": True, "data": _doc_out(doc)}


@router.get("/damages")
async def list_damages(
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
    current_user: User = Depends(DAMAGED_VIEW),
):
    scope = svc.employee_scope_id(current_user)
    rows, total = await svc.list_documents(
        db,
        house_id=house_id,
        document_type="damage",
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


@router.get("/damages/{doc_id}")
async def damage_detail(
    doc_id: int,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(DAMAGED_VIEW),
):
    doc = await svc.document_detail(db, house_id=house_id, doc_id=doc_id)
    if doc.document_type != "damage":
        raise HTTPException(status_code=404, detail="Document not found")
    _require_scope(current_user, doc.employee_id, "You do not have access to this voucher")
    return {"success": True, "data": _doc_out(doc)}


@router.post("/damaged/returns", status_code=status.HTTP_201_CREATED)
async def create_damaged_return(
    payload: ReturnCreate,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(DAMAGED_RETURN),
):
    _require_scope(
        current_user,
        payload.employee_id,
        "You can only return damaged stock for yourself",
    )
    doc = await svc.create_return(
        db,
        house_id=house_id,
        user_id=current_user.id,
        data=payload,
        return_kind="damaged",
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
            "return_kind": "damaged",
            "employee_id": doc.employee_id,
            "quantity": doc.total_quantity,
        },
        request=request,
        status_code=201,
    )
    return {"success": True, "data": _doc_out(doc)}


@router.get("/damaged/returns")
async def list_damaged_returns(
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
    current_user: User = Depends(DAMAGED_VIEW),
):
    scope = svc.employee_scope_id(current_user)
    rows, total = await svc.list_documents(
        db,
        house_id=house_id,
        document_type="return",
        return_kind="damaged",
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


@router.get("/damaged/records")
async def list_damaged_records(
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
    current_user: User = Depends(DAMAGED_VIEW),
):
    scope = svc.employee_scope_id(current_user)
    rows, total = await damaged_stock_service.list_damaged_documents(
        db,
        house_id=house_id,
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


@router.post("/damaged/returns/{doc_id}/verify")
async def verify_damaged_return(
    doc_id: int,
    payload: DamagedReturnVerifyRequest,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(DAMAGED_VERIFY),
):
    existing = await svc.document_detail(db, house_id=house_id, doc_id=doc_id)
    if existing.document_type != "return" or (existing.return_kind or "good") != "damaged":
        raise HTTPException(status_code=404, detail="Damaged return not found")
    _require_scope(
        current_user,
        existing.employee_id,
        "You do not have access to this damaged return",
    )
    decisions = [
        SimpleNamespace(
            line_id=line.line_id,
            accepted_quantity=line.approved_quantity,
            damaged_quantity=0,
            rejected_quantity=line.rejected_quantity,
            note=None,
        )
        for line in payload.lines
    ]
    doc = await svc.verify_return(
        db,
        house_id=house_id,
        doc_id=doc_id,
        user_id=current_user.id,
        decisions=decisions,
        notes=payload.notes,
    )
    await db.commit()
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
            "return_kind": "damaged",
            "approved": sum(line.approved_quantity for line in payload.lines),
            "rejected": sum(line.rejected_quantity for line in payload.lines),
        },
        request=request,
    )
    return {"success": True, "data": _doc_out(doc)}


@router.get("/damaged/report")
async def damaged_stock_report(
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    product_id: Optional[int] = Query(None),
    employee_id: Optional[int] = Query(None),
    location: Optional[str] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(DAMAGED_VIEW),
):
    scope = svc.employee_scope_id(current_user)
    rows = await damaged_stock_service.damaged_report(
        db,
        house_id=house_id,
        date_from=date_from,
        date_to=date_to,
        product_id=product_id,
        employee_id=scope or employee_id,
        location=location,
    )
    return {"success": True, "data": rows}
