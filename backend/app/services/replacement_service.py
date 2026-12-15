"""Retailer damaged-SIM replacement (quantity based).

A replacement is never a sale: this module never writes ``sales``,
``sale_lines`` or ``CashTransaction``. Approval moves house stock into the
employee's dedicated replacement bucket (``employee_replacement:<id>``) and
records the defective unit in house quarantine; delivery removes the
replacement from that bucket. The employee's own sellable stock
(``employee:<id>``) is never touched.
"""

from datetime import date
from typing import Optional, Tuple

from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.field_sales import Sale, SaleLine
from app.models.retailer import Retailer
from app.models.retailer_replacement import (
    REPLACEMENT_APPROVABLE_STATUSES,
    REPLACEMENT_DELIVERABLE_STATUSES,
    RetailerReplacementRequest,
)
from app.models.stock import InventoryLedger, StockDocument, StockDocumentLine
from app.services import inventory_service as inv
from app.utils.timezone import now_naive

_CONSUMED_STATUSES = ("replacement_issued", "partially_delivered", "completed")


def _replacement_key(employee_id: int) -> str:
    return f"employee_replacement:{employee_id}"


async def _get_request(
    db: AsyncSession, house_id: int, request_id: int, *, for_update: bool = False
) -> RetailerReplacementRequest:
    query = (
        select(RetailerReplacementRequest)
        .options(
            selectinload(RetailerReplacementRequest.employee),
            selectinload(RetailerReplacementRequest.retailer),
            selectinload(RetailerReplacementRequest.product),
            selectinload(RetailerReplacementRequest.sale),
            selectinload(RetailerReplacementRequest.issue_document),
        )
        .where(
            RetailerReplacementRequest.id == request_id,
            RetailerReplacementRequest.house_id == house_id,
            RetailerReplacementRequest.is_deleted.is_(False),
        )
    )
    if for_update:
        query = query.with_for_update()
    request = (await db.execute(query)).scalar_one_or_none()
    if not request:
        inv._error(404, "NOT_FOUND", "Replacement request not found")
    return request


async def _get_retailer(db: AsyncSession, house_id: int, retailer_id: int) -> Retailer:
    retailer = (
        await db.execute(
            select(Retailer).where(
                Retailer.id == retailer_id,
                Retailer.house_id == house_id,
            )
        )
    ).scalar_one_or_none()
    if not retailer:
        inv._error(
            404,
            "NOT_FOUND",
            "Retailer not found in this house",
            {"retailer_id": "Retailer not found in this house"},
        )
    return retailer


async def _sold_quantity(
    db: AsyncSession, *, house_id: int, retailer_id: int, product_id: int
) -> int:
    value = (
        await db.execute(
            select(func.coalesce(func.sum(SaleLine.quantity), 0))
            .join(Sale, Sale.id == SaleLine.sale_id)
            .where(
                Sale.house_id == house_id,
                Sale.retailer_id == retailer_id,
                Sale.status == "approved",
                Sale.is_deleted.is_(False),
                SaleLine.product_id == product_id,
            )
        )
    ).scalar()
    return int(value or 0)


async def _reserved_quantity(
    db: AsyncSession,
    *,
    house_id: int,
    retailer_id: int,
    product_id: int,
    exclude_request_id: Optional[int] = None,
) -> int:
    query = select(RetailerReplacementRequest).where(
        RetailerReplacementRequest.house_id == house_id,
        RetailerReplacementRequest.retailer_id == retailer_id,
        RetailerReplacementRequest.product_id == product_id,
        RetailerReplacementRequest.is_deleted.is_(False),
        RetailerReplacementRequest.status != "rejected",
    )
    if exclude_request_id is not None:
        query = query.where(RetailerReplacementRequest.id != exclude_request_id)
    rows = (await db.execute(query)).scalars().all()
    total = 0
    for row in rows:
        if row.status in _CONSUMED_STATUSES:
            total += int(row.approved_quantity or 0)
        else:
            total += int(row.requested_quantity or 0)
    return total


async def search_house_retailers(
    db: AsyncSession, *, house_id: int, search: Optional[str] = None, limit: int = 30
) -> list[Retailer]:
    query = select(Retailer).where(Retailer.house_id == house_id)
    if search and search.strip():
        pattern = f"%{search.strip()}%"
        query = query.where(
            or_(
                Retailer.name.ilike(pattern),
                Retailer.retailer_code.ilike(pattern),
                Retailer.itop_number.ilike(pattern),
            )
        )
    return list(
        (await db.execute(query.order_by(Retailer.name).limit(limit))).scalars().all()
    )


async def replacement_eligibility(
    db: AsyncSession, *, house_id: int, retailer_id: int, product_id: int
) -> dict:
    await _get_retailer(db, house_id, retailer_id)
    sold = await _sold_quantity(
        db, house_id=house_id, retailer_id=retailer_id, product_id=product_id
    )
    replaced = await _reserved_quantity(
        db, house_id=house_id, retailer_id=retailer_id, product_id=product_id
    )
    return {"sold": sold, "replaced": replaced, "eligible": max(sold - replaced, 0)}


async def _finalize_request_no(db: AsyncSession, request: RetailerReplacementRequest) -> None:
    year = (request.business_date or now_naive().date()).year
    request.request_no = f"RPL-{year}-{request.id:06d}"
    await db.flush()


async def create_replacement_request(
    db: AsyncSession,
    *,
    house_id: int,
    user_id: Optional[int],
    data,
    scope_employee_id: Optional[int] = None,
) -> RetailerReplacementRequest:
    if data.idempotency_key:
        existing = (
            await db.execute(
                select(RetailerReplacementRequest).where(
                    RetailerReplacementRequest.house_id == house_id,
                    RetailerReplacementRequest.idempotency_key == data.idempotency_key,
                )
            )
        ).scalar_one_or_none()
        if existing:
            return await _get_request(db, house_id, existing.id)

    retailer = await _get_retailer(db, house_id, data.retailer_id)

    employee_id = data.employee_id
    if scope_employee_id is not None:
        if employee_id is not None and employee_id != scope_employee_id:
            inv._error(403, "FORBIDDEN", "You can only create replacements for yourself")
        if retailer.employee_id is not None and retailer.employee_id != scope_employee_id:
            inv._error(403, "FORBIDDEN", "You can only create replacements for your own retailers")
        employee_id = scope_employee_id
    else:
        if employee_id is None:
            employee_id = retailer.employee_id
        if employee_id is None:
            inv._error(
                400,
                "VALIDATION_ERROR",
                "Employee is required",
                {"employee_id": "Select an employee"},
            )
    employee = await inv.get_active_employee(db, house_id, employee_id)
    await inv.get_active_product(db, data.product_id)

    if data.sale_id is not None:
        sale = (
            await db.execute(
                select(Sale).where(
                    Sale.id == data.sale_id,
                    Sale.house_id == house_id,
                    Sale.is_deleted.is_(False),
                )
            )
        ).scalar_one_or_none()
        if not sale:
            inv._error(
                404,
                "NOT_FOUND",
                "Sale not found in this house",
                {"sale_id": "Sale not found in this house"},
            )
        if sale.status != "approved" or sale.retailer_id != retailer.id:
            inv._error(
                400,
                "VALIDATION_ERROR",
                "Sale must be an approved sale for this retailer",
                {"sale_id": "Select an approved sale for this retailer"},
            )
        has_line = (
            await db.execute(
                select(SaleLine.id).where(
                    SaleLine.sale_id == sale.id,
                    SaleLine.product_id == data.product_id,
                )
            )
        ).first()
        if not has_line:
            inv._error(
                400,
                "VALIDATION_ERROR",
                "Sale does not contain this product",
                {"sale_id": "This sale has no line for the selected product"},
            )

    today = now_naive().date()
    if data.reported_date > today:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Reported date cannot be in the future",
            {"reported_date": "Reported date cannot be in the future"},
        )

    sold = await _sold_quantity(
        db, house_id=house_id, retailer_id=retailer.id, product_id=data.product_id
    )
    reserved = await _reserved_quantity(
        db, house_id=house_id, retailer_id=retailer.id, product_id=data.product_id
    )
    eligible = max(sold - reserved, 0)
    if data.requested_quantity > eligible:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Requested quantity exceeds eligible quantity",
            {
                "requested_quantity": f"Only {eligible} unit(s) are eligible for replacement"
            },
        )

    request = RetailerReplacementRequest(
        house_id=house_id,
        status="submitted",
        employee_id=employee.id,
        retailer_id=retailer.id,
        sale_id=data.sale_id,
        product_id=data.product_id,
        requested_quantity=data.requested_quantity,
        approved_quantity=0,
        delivered_quantity=0,
        damage_reason=data.damage_reason,
        reason_details=data.reason_details,
        reported_date=data.reported_date,
        business_date=inv.resolve_business_date(None),
        notes=data.notes,
        idempotency_key=data.idempotency_key,
        created_by=user_id,
    )
    db.add(request)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        inv._error(409, "DUPLICATE_DOCUMENT", "This replacement request already exists")
    await _finalize_request_no(db, request)
    return await _get_request(db, house_id, request.id)


async def receive_replacement(
    db: AsyncSession, *, house_id: int, request_id: int, user_id: Optional[int]
) -> RetailerReplacementRequest:
    request = await _get_request(db, house_id, request_id, for_update=True)
    if request.status != "submitted":
        inv._error(
            400,
            "INVALID_STATUS",
            "Only a submitted replacement request can be marked received",
        )
    request.status = "received"
    request.received_by = user_id
    request.received_at = now_naive()
    await db.flush()
    return await _get_request(db, house_id, request_id)


async def approve_replacement(
    db: AsyncSession,
    *,
    house_id: int,
    request_id: int,
    user_id: Optional[int],
    approved_quantity: int,
    notes: Optional[str] = None,
) -> RetailerReplacementRequest:
    request = await _get_request(db, house_id, request_id, for_update=True)
    if request.status not in REPLACEMENT_APPROVABLE_STATUSES:
        inv._error(
            400,
            "INVALID_STATUS",
            "This replacement request cannot be approved in its current status",
        )
    approved = int(approved_quantity)
    requested = int(request.requested_quantity or 0)
    if approved <= 0 or approved > requested:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Invalid approved quantity",
            {
                "approved_quantity": f"Approved quantity must be between 1 and {requested}"
            },
        )

    sold = await _sold_quantity(
        db, house_id=house_id, retailer_id=request.retailer_id, product_id=request.product_id
    )
    others_reserved = await _reserved_quantity(
        db,
        house_id=house_id,
        retailer_id=request.retailer_id,
        product_id=request.product_id,
        exclude_request_id=request.id,
    )
    eligible = max(sold - others_reserved, 0)
    if approved > eligible:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Approved quantity exceeds eligible quantity",
            {
                "approved_quantity": f"Only {eligible} unit(s) are eligible for replacement"
            },
        )

    balance = await inv.get_stock_balance(
        db, house_id, request.product_id, "house", employee_id=None, for_update=True
    )
    available = int(balance.quantity or 0) if balance else 0
    if available < approved:
        inv._error(
            409,
            "INSUFFICIENT_STOCK",
            "Insufficient house stock",
            {"quantity": f"House has {available} unit(s), needs {approved}"},
        )

    now = now_naive()
    doc = StockDocument(
        house_id=house_id,
        document_type="replacement",
        status="posted",
        employee_id=request.employee_id,
        business_date=request.business_date,
        total_quantity=approved,
        notes=notes or request.verification_notes,
        created_by=user_id,
        posted_by=user_id,
        posted_at=now,
    )
    db.add(doc)
    await db.flush()
    await inv._finalize_document_no(db, doc)
    db.add(
        StockDocumentLine(
            document_id=doc.id,
            product_id=request.product_id,
            quantity=approved,
        )
    )
    await db.flush()

    replacement_key = _replacement_key(request.employee_id)
    await inv.adjust_stock_balance(
        db, house_id, request.product_id, "house", -approved, employee_id=None
    )
    await inv.adjust_stock_balance(
        db,
        house_id,
        request.product_id,
        replacement_key,
        approved,
        employee_id=request.employee_id,
    )
    await inv.adjust_stock_balance(
        db, house_id, request.product_id, "quarantine", approved, employee_id=None
    )

    db.add(
        inv._ledger_row(
            house_id=house_id,
            product_id=request.product_id,
            doc=doc,
            movement_type="retailer_damaged_receipt",
            quantity=approved,
            location_key="quarantine",
            employee_id=None,
            user_id=user_id,
            note=notes or request.verification_notes,
            created_at=now,
        )
    )
    db.add(
        inv._ledger_row(
            house_id=house_id,
            product_id=request.product_id,
            doc=doc,
            movement_type="retailer_replacement_issue_out",
            quantity=-approved,
            location_key="house",
            employee_id=None,
            user_id=user_id,
            note=notes or request.verification_notes,
            created_at=now,
        )
    )
    db.add(
        inv._ledger_row(
            house_id=house_id,
            product_id=request.product_id,
            doc=doc,
            movement_type="retailer_replacement_issue_in",
            quantity=approved,
            location_key=replacement_key,
            employee_id=request.employee_id,
            user_id=user_id,
            note=notes or request.verification_notes,
            created_at=now,
        )
    )

    request.status = "replacement_issued"
    request.approved_quantity = approved
    request.verified_by = user_id
    request.verified_at = now
    if notes:
        request.verification_notes = notes
    request.issue_document_id = doc.id
    await db.flush()
    return await _get_request(db, house_id, request_id)


async def reject_replacement(
    db: AsyncSession,
    *,
    house_id: int,
    request_id: int,
    user_id: Optional[int],
    reject_reason: str,
) -> RetailerReplacementRequest:
    request = await _get_request(db, house_id, request_id, for_update=True)
    if request.status not in REPLACEMENT_APPROVABLE_STATUSES:
        inv._error(
            400,
            "INVALID_STATUS",
            "This replacement request cannot be rejected in its current status",
        )
    reason = (reject_reason or "").strip()
    if not reason:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Reject reason is required",
            {"reject_reason": "Enter a reason for rejecting this request"},
        )
    request.status = "rejected"
    request.reject_reason = reason[:255]
    request.rejected_by = user_id
    request.rejected_at = now_naive()
    await db.flush()
    return await _get_request(db, house_id, request_id)


async def deliver_replacement(
    db: AsyncSession,
    *,
    house_id: int,
    request_id: int,
    user_id: Optional[int],
    delivered_quantity: int,
    notes: Optional[str] = None,
) -> RetailerReplacementRequest:
    request = await _get_request(db, house_id, request_id, for_update=True)
    if request.status not in REPLACEMENT_DELIVERABLE_STATUSES:
        inv._error(
            400,
            "INVALID_STATUS",
            "This replacement request cannot be delivered in its current status",
        )
    quantity = int(delivered_quantity)
    if quantity <= 0:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Quantity must be greater than zero",
            {"delivered_quantity": "Quantity must be greater than zero"},
        )
    already = int(request.delivered_quantity or 0)
    approved = int(request.approved_quantity or 0)
    if already + quantity > approved:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Delivery exceeds the approved quantity",
            {
                "delivered_quantity": f"Only {max(approved - already, 0)} unit(s) remain to deliver"
            },
        )

    replacement_key = _replacement_key(request.employee_id)
    await inv.adjust_stock_balance(
        db,
        house_id,
        request.product_id,
        replacement_key,
        -quantity,
        employee_id=request.employee_id,
    )
    now = now_naive()
    db.add(
        InventoryLedger(
            house_id=house_id,
            product_id=request.product_id,
            document_id=None,
            document_no=request.request_no,
            movement_type="retailer_replacement_delivery",
            quantity=-quantity,
            location_key=replacement_key,
            employee_id=request.employee_id,
            note=notes,
            created_by=user_id,
            created_at=now,
        )
    )
    request.delivered_quantity = already + quantity
    request.delivered_by = user_id
    request.delivered_at = now
    request.status = (
        "completed" if request.delivered_quantity >= approved else "partially_delivered"
    )
    await db.flush()
    return await _get_request(db, house_id, request_id)


async def list_replacement_requests(
    db: AsyncSession,
    *,
    house_id: int,
    page: int,
    per_page: int,
    status: Optional[str] = None,
    retailer_id: Optional[int] = None,
    employee_id: Optional[int] = None,
    product_id: Optional[int] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    search: Optional[str] = None,
    scope_employee_id: Optional[int] = None,
) -> Tuple[list[RetailerReplacementRequest], int]:
    filters = [
        RetailerReplacementRequest.house_id == house_id,
        RetailerReplacementRequest.is_deleted.is_(False),
    ]
    if status:
        filters.append(RetailerReplacementRequest.status == status)
    if retailer_id:
        filters.append(RetailerReplacementRequest.retailer_id == retailer_id)
    effective_employee = scope_employee_id or employee_id
    if effective_employee:
        filters.append(RetailerReplacementRequest.employee_id == effective_employee)
    if product_id:
        filters.append(RetailerReplacementRequest.product_id == product_id)
    if date_from:
        filters.append(RetailerReplacementRequest.reported_date >= date_from)
    if date_to:
        filters.append(RetailerReplacementRequest.reported_date <= date_to)
    if search:
        pattern = f"%{search.strip()}%"
        filters.append(
            or_(
                RetailerReplacementRequest.request_no.ilike(pattern),
                RetailerReplacementRequest.retailer.has(Retailer.name.ilike(pattern)),
                RetailerReplacementRequest.retailer.has(Retailer.retailer_code.ilike(pattern)),
            )
        )

    total = (
        await db.execute(
            select(func.count(RetailerReplacementRequest.id)).where(*filters)
        )
    ).scalar() or 0
    rows = list(
        (
            await db.execute(
                select(RetailerReplacementRequest)
                .options(
                    selectinload(RetailerReplacementRequest.employee),
                    selectinload(RetailerReplacementRequest.retailer),
                    selectinload(RetailerReplacementRequest.product),
                    selectinload(RetailerReplacementRequest.sale),
                    selectinload(RetailerReplacementRequest.issue_document),
                )
                .where(*filters)
                .order_by(RetailerReplacementRequest.id.desc())
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    return rows, total


async def get_replacement_request(
    db: AsyncSession, *, house_id: int, request_id: int
) -> RetailerReplacementRequest:
    return await _get_request(db, house_id, request_id)
