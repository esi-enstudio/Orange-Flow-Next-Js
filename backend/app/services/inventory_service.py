"""Quantity-based inventory business logic (P1).

Rules enforced here (never only in the UI):

* stock is counted per house/product/location, never per serial;
* a product can only be issued when the house balance covers the quantity;
* a return request never increases house stock — only a verified return does;
* every movement appends to :class:`InventoryLedger` (no update/delete);
* all reads are scoped to the caller's house.
"""

from datetime import date
from decimal import Decimal
from typing import List, Optional, Tuple

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.employee import Employee
from app.models.product import Product
from app.models.user import User
from app.models.stock import (
    InventoryLedger,
    ProductBatch,
    StockBalance,
    StockDocument,
    StockDocumentLine,
)
from app.services.itopup_service import (
    assert_itopup_balance_available,
    issue_itopup_to_employee,
)
from app.utils.timezone import now_naive

DOC_PREFIX = {
    "receipt": "GRN",
    "issue": "ISS",
    "return": "RET",
    "adjustment": "ADJ",
    "damage": "DMG",
    "replacement": "RPL",
}


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def _error(status_code: int, code: str, message: str, fields: Optional[dict] = None):
    detail = {"code": code, "message": message}
    if fields:
        detail["fields"] = fields
    raise HTTPException(status_code=status_code, detail=detail)


def employee_scope_id(user) -> Optional[int]:
    """RSO/BP users only ever see their own stock; managers see the house."""
    profile = getattr(user, "employee_profile", None)
    if profile is None:
        return None
    if (profile.employee_type or "").lower() in {"rso", "bp"}:
        return profile.id
    return None


def resolve_business_date(value: Optional[date]) -> date:
    today = now_naive().date()
    business = value or today
    if business > today:
        _error(
            400,
            "VALIDATION_ERROR",
            "Business date cannot be in the future",
            {"business_date": "Business date cannot be in the future"},
        )
    return business


async def get_active_product(db: AsyncSession, product_id: int) -> Product:
    product = await db.get(Product, product_id)
    if not product:
        _error(404, "NOT_FOUND", "Product not found", {"product_id": "Product not found"})
    if (product.status or "").lower() != "active":
        _error(
            400,
            "PRODUCT_INACTIVE",
            "Product is inactive",
            {"product_id": "This product is inactive"},
        )
    return product


async def get_active_employee(db: AsyncSession, house_id: int, employee_id: int) -> Employee:
    employee = await db.get(Employee, employee_id)
    if not employee or employee.house_id != house_id:
        _error(404, "NOT_FOUND", "Employee not found in this house", {"employee_id": "Employee not found in this house"})
    if (employee.status or "").lower() != "active":
        _error(
            400,
            "EMPLOYEE_INACTIVE",
            "Stock can only be moved for an active employee",
            {"employee_id": "Employee is not active"},
        )
    return employee


def _ledger_row(
    *,
    house_id: int,
    product_id: int,
    doc: StockDocument,
    movement_type: str,
    quantity: int,
    location_key: Optional[str],
    employee_id: Optional[int],
    user_id: Optional[int],
    note: Optional[str] = None,
    created_at=None,
) -> InventoryLedger:
    return InventoryLedger(
        house_id=house_id,
        product_id=product_id,
        document_id=doc.id,
        document_no=doc.document_no,
        movement_type=movement_type,
        quantity=quantity,
        location_key=location_key,
        employee_id=employee_id,
        note=note,
        created_by=user_id,
        created_at=created_at or now_naive(),
    )


async def _idempotent_document(
    db: AsyncSession,
    house_id: int,
    doc_type: str,
    key: Optional[str],
):
    if not key:
        return None
    result = await db.execute(
        select(StockDocument)
        .options(
            selectinload(StockDocument.employee),
            selectinload(StockDocument.verified_by_user),
            selectinload(StockDocument.rejected_by_user),
            selectinload(StockDocument.lines).selectinload(StockDocumentLine.product),
        )
        .where(
            StockDocument.house_id == house_id,
            StockDocument.document_type == doc_type,
            StockDocument.idempotency_key == key,
        )
    )
    return result.scalar_one_or_none()


async def document_brief(
    db: AsyncSession, *, house_id: int, doc_id: int
) -> Optional[dict]:
    """Cheap existence/type lookup for endpoints that only need to authorise."""
    row = (
        await db.execute(
            select(
                StockDocument.id,
                StockDocument.document_type,
                StockDocument.total_quantity,
                StockDocument.status,
                StockDocument.document_no,
            ).where(
                StockDocument.id == doc_id,
                StockDocument.house_id == house_id,
                StockDocument.is_deleted.is_(False),
            )
        )
    ).first()
    if row is None:
        return None
    return {
        "id": row[0],
        "document_type": row[1],
        "total_quantity": row[2],
        "status": row[3],
        "document_no": row[4],
    }


async def _finalize_document_no(db: AsyncSession, doc: StockDocument) -> None:
    """Number after flush so the primary key guarantees uniqueness under load."""
    year = (doc.business_date or now_naive().date()).year
    doc.document_no = f"{DOC_PREFIX.get(doc.document_type, 'DOC')}-{year}-{doc.id:06d}"
    await db.flush()


async def _get_document(
    db: AsyncSession,
    house_id: int,
    doc_id: int,
    *,
    doc_type: Optional[str] = None,
    for_update: bool = False,
) -> StockDocument:
    query = (
        select(StockDocument)
        .options(
            selectinload(StockDocument.employee),
            selectinload(StockDocument.verified_by_user),
            selectinload(StockDocument.rejected_by_user),
            selectinload(StockDocument.lines).selectinload(StockDocumentLine.product),
        )
        .where(
            StockDocument.id == doc_id,
            StockDocument.house_id == house_id,
            StockDocument.is_deleted.is_(False),
        )
    )
    if for_update:
        query = query.with_for_update()
    doc = (await db.execute(query)).scalar_one_or_none()
    if not doc:
        _error(404, "NOT_FOUND", "Document not found")
    if doc_type and doc.document_type != doc_type:
        _error(404, "NOT_FOUND", "Document not found")
    return doc


# --------------------------------------------------------------------------- #
# receipts
# --------------------------------------------------------------------------- #
def _receipt_input_lines(data) -> List[dict]:
    """Normalise the multi-line payload and the legacy single-product payload."""
    lines = getattr(data, "lines", None) or []
    normalized = [
        {
            "product_id": line.product_id,
            "quantity": int(getattr(line, "quantity", 0) or 0),
            "expected_quantity": getattr(line, "expected_quantity", None),
            "notes": getattr(line, "notes", None),
        }
        for line in lines
    ]
    if normalized:
        return normalized
    return [
        {
            "product_id": data.product_id,
            "quantity": int(getattr(data, "quantity", 0) or 0),
            "expected_quantity": getattr(data, "expected_quantity", None),
            "notes": None,
        }
    ]


async def create_receipt(db: AsyncSession, *, house_id: int, user_id: Optional[int], data) -> StockDocument:
    existing = await _idempotent_document(db, house_id, "receipt", data.idempotency_key)
    if existing:
        return existing

    raw_lines = _receipt_input_lines(data)

    # One entry per product, preserving order. Repeated products are merged by
    # summing quantity so split entries still become one document line.
    product_order: list[int] = []
    quantities_by_product: dict[int, int] = {}
    meta_by_product: dict[int, dict] = {}

    requested_product_ids = list(dict.fromkeys(int(raw["product_id"]) for raw in raw_lines))
    product_rows = (
        await db.execute(select(Product).where(Product.id.in_(requested_product_ids)))
    ).scalars().all()
    product_lookup = {product.id: product for product in product_rows}

    for raw in raw_lines:
        product_id = int(raw["product_id"])
        product = product_lookup.get(product_id)
        if not product:
            _error(404, "NOT_FOUND", "Product not found", {"product_id": "Product not found"})
        if (product.status or "").lower() != "active":
            _error(
                400,
                "PRODUCT_INACTIVE",
                "Product is inactive",
                {"product_id": "This product is inactive"},
            )
        quantity = int(raw.get("quantity") or 0)
        if quantity <= 0:
            _error(
                400,
                "VALIDATION_ERROR",
                "Quantity must be greater than zero",
                {"quantity": "Quantity must be greater than zero"},
            )
        if product_id not in quantities_by_product:
            product_order.append(product_id)
            quantities_by_product[product_id] = 0
            meta_by_product[product_id] = {"expected_quantity": None, "notes": None}
        quantities_by_product[product_id] += quantity
        meta = meta_by_product[product_id]
        for key in ("expected_quantity", "notes"):
            if meta[key] is None and raw.get(key) is not None:
                meta[key] = raw[key]

    total_quantity = sum(quantities_by_product.values())
    doc = StockDocument(
        house_id=house_id,
        document_type="receipt",
        status="draft",
        supplier=(data.supplier or "").strip() or None,
        purchase_reference=(data.purchase_reference or "").strip() or None,
        invoice_number=(data.invoice_number or "").strip() or None,
        business_date=resolve_business_date(data.business_date),
        expected_quantity=(
            data.expected_quantity if data.expected_quantity is not None else total_quantity
        ),
        total_quantity=total_quantity,
        notes=data.notes,
        idempotency_key=data.idempotency_key,
        created_by=user_id,
    )
    db.add(doc)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        _error(409, "DUPLICATE_DOCUMENT", "This receiving entry already exists")

    await _finalize_document_no(db, doc)
    doc.batch_number = doc.document_no
    await db.flush()

    for product_id in product_order:
        meta = meta_by_product[product_id]
        db.add(
            StockDocumentLine(
                document_id=doc.id,
                product_id=product_id,
                quantity=quantities_by_product[product_id],
                notes=meta["notes"] or data.notes,
            )
        )
    await db.flush()
    return await _get_document(db, house_id, doc.id)


async def post_receipt(db: AsyncSession, *, house_id: int, doc_id: int, user_id: Optional[int]) -> StockDocument:
    doc = await _get_document(db, house_id, doc_id, doc_type="receipt", for_update=True)
    if doc.status != "draft":
        _error(400, "INVALID_STATUS", "Only a draft receiving can be posted")
    if not doc.lines:
        _error(400, "VALIDATION_ERROR", "This receiving has no lines to post")

    doc.batch_number = doc.batch_number or doc.document_no
    now = now_naive()

    existing_batches = (
        await db.execute(
            select(ProductBatch).where(
                ProductBatch.house_id == house_id,
                ProductBatch.batch_number == doc.batch_number,
                ProductBatch.product_id.in_([line.product_id for line in doc.lines]),
            )
        )
    ).scalars().all()
    batches_by_product = {batch.product_id: batch for batch in existing_batches}

    total_quantity = 0
    for line in doc.lines:
        quantity = int(line.quantity or 0)
        if quantity <= 0:
            _error(
                400,
                "VALIDATION_ERROR",
                "Quantity must be greater than zero",
                {"quantity": "Quantity must be greater than zero"},
            )
        batch = batches_by_product.get(line.product_id)
        if batch:
            batch.quantity = (batch.quantity or 0) + quantity
        else:
            batch = ProductBatch(
                house_id=house_id,
                product_id=line.product_id,
                batch_number=doc.batch_number,
                supplier=doc.supplier,
                purchase_reference=doc.purchase_reference,
                invoice_number=doc.invoice_number,
                received_date=doc.business_date,
                quantity=quantity,
                notes=doc.notes,
                created_by=user_id,
            )
            db.add(batch)
            batches_by_product[line.product_id] = batch
        await db.flush()
        line.batch_id = batch.id

        await adjust_stock_balance(
            db, house_id, line.product_id, "house", quantity, employee_id=None
        )
        db.add(
            _ledger_row(
                house_id=house_id,
                product_id=line.product_id,
                doc=doc,
                movement_type="receipt",
                quantity=quantity,
                location_key="house",
                employee_id=None,
                user_id=user_id,
                note=line.notes or doc.notes,
                created_at=now,
            )
        )
        total_quantity += quantity

    doc.status = "posted"
    doc.total_quantity = total_quantity
    doc.posted_by = user_id
    doc.posted_at = now
    await db.flush()
    return doc


async def permanently_delete_draft_receipt(
    db: AsyncSession, *, house_id: int, doc_id: int
) -> dict:
    """Permanently remove a draft receipt and its quantity lines."""
    doc = await _get_document(db, house_id, doc_id, doc_type="receipt", for_update=True)
    if doc.status != "draft":
        _error(409, "INVALID_STATUS", "Only a draft receiving can be permanently deleted")

    document_no = doc.document_no
    quantity = int(doc.total_quantity or 0)
    await db.execute(delete(StockDocumentLine).where(StockDocumentLine.document_id == doc.id))
    await db.execute(
        delete(StockDocument).where(
            StockDocument.id == doc.id,
            StockDocument.house_id == house_id,
        )
    )
    await db.flush()
    return {
        "id": doc_id,
        "document_no": document_no,
        "quantity": quantity,
    }


# --------------------------------------------------------------------------- #
# issues
# --------------------------------------------------------------------------- #
def _issue_input_lines(data) -> List[dict]:
    """Normalise the multi-line payload and the legacy single-product payload."""
    lines = getattr(data, "lines", None) or []
    normalized = [
        {
            "product_id": line.product_id,
            "quantity": int(getattr(line, "quantity", 0) or 0),
        }
        for line in lines
    ]
    if normalized:
        return normalized
    if data.product_id and data.quantity is not None:
        return [{"product_id": data.product_id, "quantity": int(data.quantity or 0)}]
    return []


async def issue_stock(db: AsyncSession, *, house_id: int, user_id: Optional[int], data) -> StockDocument:
    existing = await _idempotent_document(db, house_id, "issue", data.idempotency_key)
    if existing:
        return existing

    employee = await get_active_employee(db, house_id, data.employee_id)
    itopup_amount = Decimal(str(getattr(data, "itopup_amount", 0) or 0)).quantize(Decimal("0.01"))
    # The money comes out of the house mother SIM (employee_id None).
    await assert_itopup_balance_available(
        db, house_id=house_id, employee_id=None, amount=itopup_amount
    )
    raw_lines = _issue_input_lines(data)

    product_order: list[int] = []
    quantities_by_product: dict[int, int] = {}
    requested_product_ids = list(dict.fromkeys(int(raw["product_id"]) for raw in raw_lines))
    product_rows = (
        await db.execute(select(Product).where(Product.id.in_(requested_product_ids)))
    ).scalars().all()
    product_lookup = {product.id: product for product in product_rows}

    for raw in raw_lines:
        product_id = int(raw["product_id"])
        product = product_lookup.get(product_id)
        if not product:
            _error(404, "NOT_FOUND", "Product not found", {"product_id": "Product not found"})
        if (product.status or "").lower() != "active":
            _error(
                400,
                "PRODUCT_INACTIVE",
                "Product is inactive",
                {"product_id": "This product is inactive"},
            )
        quantity = int(raw.get("quantity") or 0)
        if quantity <= 0:
            _error(
                400,
                "VALIDATION_ERROR",
                "Quantity must be greater than zero",
                {"quantity": "Quantity must be greater than zero"},
            )
        if product_id not in quantities_by_product:
            product_order.append(product_id)
            quantities_by_product[product_id] = 0
        quantities_by_product[product_id] += quantity

    business_date = resolve_business_date(data.business_date)

    # Lock and validate every house balance before writing the voucher.
    for product_id in product_order:
        qty = quantities_by_product[product_id]
        balance = await get_stock_balance(
            db, house_id, product_id, "house", employee_id=None, for_update=True
        )
        available = (balance.quantity if balance else 0)
        if available < qty:
            _error(
                409,
                "INSUFFICIENT_STOCK",
                "Insufficient stock",
                {"quantity": f"Need {qty - available} more unit(s)"},
            )

    total_quantity = sum(quantities_by_product.values())
    doc = StockDocument(
        house_id=house_id,
        document_type="issue",
        status="posted",
        employee_id=employee.id,
        business_date=business_date,
        total_quantity=total_quantity,
        itopup_amount=itopup_amount,
        notes=data.notes,
        idempotency_key=data.idempotency_key,
        created_by=user_id,
        posted_by=user_id,
        posted_at=now_naive(),
    )
    db.add(doc)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        _error(409, "DUPLICATE_DOCUMENT", "This issue voucher already exists")
    await _finalize_document_no(db, doc)

    now = now_naive()
    emp_key = f"employee:{employee.id}"
    for product_id in product_order:
        qty = quantities_by_product[product_id]
        db.add(
            StockDocumentLine(
                document_id=doc.id,
                product_id=product_id,
                quantity=qty,
            )
        )
        await db.flush()

        await adjust_stock_balance(db, house_id, product_id, "house", -qty, employee_id=None)
        await adjust_stock_balance(
            db, house_id, product_id, emp_key, qty, employee_id=employee.id
        )
        db.add(
            _ledger_row(
                house_id=house_id,
                product_id=product_id,
                doc=doc,
                movement_type="issue_out",
                quantity=-qty,
                location_key="house",
                employee_id=None,
                user_id=user_id,
                note=doc.notes,
                created_at=now,
            )
        )
        db.add(
            _ledger_row(
                house_id=house_id,
                product_id=product_id,
                doc=doc,
                movement_type="issue_in",
                quantity=qty,
                location_key=emp_key,
                employee_id=employee.id,
                user_id=user_id,
                note=doc.notes,
                created_at=now,
            )
        )

    await db.flush()

    await issue_itopup_to_employee(
        db,
        house_id=house_id,
        employee_id=employee.id,
        amount=itopup_amount,
        business_date=business_date,
        reference_type="stock_issue",
        reference_id=doc.id,
        user_id=user_id,
        notes=doc.notes,
    )

    return await _get_document(db, house_id, doc.id)


# --------------------------------------------------------------------------- #
# returns
# --------------------------------------------------------------------------- #
async def create_return(
    db: AsyncSession,
    *,
    house_id: int,
    user_id: Optional[int],
    data,
    return_kind: str = "good",
) -> StockDocument:
    if return_kind not in ("good", "damaged"):
        _error(
            400,
            "VALIDATION_ERROR",
            "Invalid return kind",
            {"return_kind": "Return kind must be good or damaged"},
        )
    existing = await _idempotent_document(db, house_id, "return", data.idempotency_key)
    if existing:
        return existing

    employee = await get_active_employee(db, house_id, data.employee_id)
    raw_lines = _issue_input_lines(data)
    if not raw_lines:
        _error(
            400,
            "VALIDATION_ERROR",
            "Quantity must be greater than zero",
            {"quantity": "Quantity must be greater than zero"},
        )

    product_order: list[int] = []
    quantities_by_product: dict[int, int] = {}
    requested_product_ids = list(dict.fromkeys(int(raw["product_id"]) for raw in raw_lines))
    product_rows = (
        await db.execute(select(Product).where(Product.id.in_(requested_product_ids)))
    ).scalars().all()
    product_lookup = {product.id: product for product in product_rows}

    for raw in raw_lines:
        product_id = int(raw["product_id"])
        product = product_lookup.get(product_id)
        if not product:
            _error(404, "NOT_FOUND", "Product not found", {"product_id": "Product not found"})
        if (product.status or "").lower() != "active":
            _error(
                400,
                "PRODUCT_INACTIVE",
                "Product is inactive",
                {"product_id": "This product is inactive"},
            )
        quantity = int(raw.get("quantity") or 0)
        if quantity <= 0:
            _error(
                400,
                "VALIDATION_ERROR",
                "Quantity must be greater than zero",
                {"quantity": "Quantity must be greater than zero"},
            )
        if product_id not in quantities_by_product:
            product_order.append(product_id)
            quantities_by_product[product_id] = 0
        quantities_by_product[product_id] += quantity

    emp_key = (
        f"employee_damaged:{employee.id}"
        if return_kind == "damaged"
        else f"employee:{employee.id}"
    )
    for product_id in product_order:
        quantity = quantities_by_product[product_id]
        balance = await get_stock_balance(
            db, house_id, product_id, emp_key, employee_id=employee.id, for_update=True
        )
        available = (balance.quantity if balance else 0)
        if available < quantity:
            _error(
                409,
                "INSUFFICIENT_STOCK",
                "Insufficient stock",
                {"quantity": f"Need {quantity - available} more unit(s)"},
            )

    total_quantity = sum(quantities_by_product.values())
    business_date = resolve_business_date(data.business_date)
    doc = StockDocument(
        house_id=house_id,
        document_type="return",
        return_kind=return_kind,
        status="submitted",
        employee_id=employee.id,
        business_date=business_date,
        total_quantity=total_quantity,
        notes=data.notes,
        reason=data.reason,
        idempotency_key=data.idempotency_key,
        created_by=user_id,
    )
    db.add(doc)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        _error(409, "DUPLICATE_DOCUMENT", "This return voucher already exists")
    await _finalize_document_no(db, doc)

    for product_id in product_order:
        db.add(
            StockDocumentLine(
                document_id=doc.id,
                product_id=product_id,
                quantity=quantities_by_product[product_id],
            )
        )
    await db.flush()
    return await _get_document(db, house_id, doc.id)


async def verify_return(
    db: AsyncSession,
    *,
    house_id: int,
    doc_id: int,
    user_id: Optional[int],
    decisions: List,
    notes: Optional[str] = None,
) -> StockDocument:
    """Verify a return using one quantity split per line.

    ``decisions`` items expose ``line_id`` plus non-negative
    ``accepted_quantity`` / ``damaged_quantity`` / ``rejected_quantity`` that
    must add up to the line quantity.
    """
    doc = await _get_document(db, house_id, doc_id, doc_type="return", for_update=True)
    if doc.status != "submitted":
        _error(400, "INVALID_STATUS", "This return has already been verified")
    if not doc.lines:
        _error(400, "VALIDATION_ERROR", "No lines to verify")

    decisions_by_line = {}
    for decision in decisions or []:
        if decision.line_id in decisions_by_line:
            _error(400, "VALIDATION_ERROR", f"Duplicate decision for line {decision.line_id}")
        decisions_by_line[decision.line_id] = decision

    line_ids = {line.id for line in doc.lines}
    unknown = set(decisions_by_line.keys()) - line_ids
    if unknown:
        _error(400, "VALIDATION_ERROR", "Unknown return line in decisions")
    missing = line_ids - set(decisions_by_line.keys())
    if missing:
        _error(400, "VALIDATION_ERROR", "All return lines must be decided")

    return_kind = getattr(doc, "return_kind", None) or "good"
    emp_key = f"employee:{doc.employee_id}" if doc.employee_id else None
    emp_damaged_key = (
        f"employee_damaged:{doc.employee_id}" if doc.employee_id else None
    )
    now = now_naive()

    for line in doc.lines:
        decision = decisions_by_line[line.id]
        accepted = int(decision.accepted_quantity)
        damaged = int(decision.damaged_quantity)
        rejected = int(decision.rejected_quantity)
        if min(accepted, damaged, rejected) < 0:
            _error(400, "VALIDATION_ERROR", "Quantities must be non-negative")
        total = accepted + damaged + rejected
        if total != int(line.quantity or 0):
            _error(
                400,
                "VALIDATION_ERROR",
                "Return split quantities must equal line quantity",
                {"lines": f"Line {line.id} split must equal {line.quantity}"},
            )

        note = getattr(decision, "note", None)
        if return_kind == "damaged":
            if damaged > 0:
                _error(
                    400,
                    "VALIDATION_ERROR",
                    "Damaged quantity is not allowed for a damaged return",
                    {"lines": f"Line {line.id} cannot split a damaged return into damaged"},
                )
            if accepted:
                if emp_damaged_key:
                    await adjust_stock_balance(
                        db,
                        house_id,
                        line.product_id,
                        emp_damaged_key,
                        -accepted,
                        employee_id=doc.employee_id,
                    )
                await adjust_stock_balance(
                    db, house_id, line.product_id, "quarantine", accepted, employee_id=None
                )
                db.add(
                    _ledger_row(
                        house_id=house_id,
                        product_id=line.product_id,
                        doc=doc,
                        movement_type="damaged_return_out",
                        quantity=-accepted,
                        location_key=emp_damaged_key,
                        employee_id=doc.employee_id,
                        user_id=user_id,
                        note=note,
                        created_at=now,
                    )
                )
                db.add(
                    _ledger_row(
                        house_id=house_id,
                        product_id=line.product_id,
                        doc=doc,
                        movement_type="damaged_return_in",
                        quantity=accepted,
                        location_key="quarantine",
                        employee_id=None,
                        user_id=user_id,
                        note=note,
                        created_at=now,
                    )
                )
            if rejected:
                db.add(
                    _ledger_row(
                        house_id=house_id,
                        product_id=line.product_id,
                        doc=doc,
                        movement_type="damaged_return_reject",
                        quantity=rejected,
                        location_key=emp_damaged_key,
                        employee_id=doc.employee_id,
                        user_id=user_id,
                        note=note,
                        created_at=now,
                    )
                )
            continue

        if accepted:
            if emp_key:
                await adjust_stock_balance(
                    db, house_id, line.product_id, emp_key, -accepted, employee_id=doc.employee_id
                )
            await adjust_stock_balance(
                db, house_id, line.product_id, "house", accepted, employee_id=None
            )
            db.add(
                _ledger_row(
                    house_id=house_id,
                    product_id=line.product_id,
                    doc=doc,
                    movement_type="return_accept",
                    quantity=accepted,
                    location_key="house",
                    employee_id=None,
                    user_id=user_id,
                    note=note,
                    created_at=now,
                )
            )
        if damaged:
            if emp_key:
                await adjust_stock_balance(
                    db, house_id, line.product_id, emp_key, -damaged, employee_id=doc.employee_id
                )
            if emp_damaged_key:
                await adjust_stock_balance(
                    db,
                    house_id,
                    line.product_id,
                    emp_damaged_key,
                    damaged,
                    employee_id=doc.employee_id,
                )
            db.add(
                _ledger_row(
                    house_id=house_id,
                    product_id=line.product_id,
                    doc=doc,
                    movement_type="return_damaged",
                    quantity=damaged,
                    location_key=emp_damaged_key or "quarantine",
                    employee_id=doc.employee_id,
                    user_id=user_id,
                    note=note,
                    created_at=now,
                )
            )
        if rejected:
            db.add(
                _ledger_row(
                    house_id=house_id,
                    product_id=line.product_id,
                    doc=doc,
                    movement_type="return_reject",
                    quantity=rejected,
                    location_key=emp_key,
                    employee_id=doc.employee_id,
                    user_id=user_id,
                    note=note,
                    created_at=now,
                )
            )

    doc.notes = notes or doc.notes
    doc.status = "verified"
    doc.verified_by = user_id
    doc.verified_at = now
    doc.rejected_by = None
    doc.rejected_at = None
    doc.reject_reason = None
    if user_id is not None:
        doc.verified_by_user = await db.get(User, user_id)
    doc.rejected_by_user = None
    await db.flush()
    return doc


async def reject_return(
    db: AsyncSession,
    *,
    house_id: int,
    doc_id: int,
    user_id: Optional[int],
    reason: Optional[str] = None,
) -> StockDocument:
    """Reject a submitted return as a whole voucher.

    Stock stays where it is (with the employee); no ledger row or balance
    change is made. The rejecting user, time and reason are recorded.
    """
    doc = await _get_document(db, house_id, doc_id, doc_type="return", for_update=True)
    if doc.status != "submitted":
        _error(400, "INVALID_STATUS", "Only a submitted return can be rejected")
    now = now_naive()
    doc.status = "rejected"
    doc.rejected_by = user_id
    doc.rejected_at = now
    doc.reject_reason = (reason or "").strip() or None
    doc.verified_by = None
    doc.verified_at = None
    doc.verified_by_user = None
    if user_id is not None:
        doc.rejected_by_user = await db.get(User, user_id)
    await db.flush()
    return doc


# --------------------------------------------------------------------------- #
# qty-only stock balance helpers
# --------------------------------------------------------------------------- #
async def get_stock_balance(
    db: AsyncSession,
    house_id: int,
    product_id: int,
    location_key: str,
    employee_id: Optional[int] = None,
    for_update: bool = False,
) -> Optional[StockBalance]:
    query = select(StockBalance).where(
        StockBalance.house_id == house_id,
        StockBalance.product_id == product_id,
        StockBalance.location_key == location_key,
    )
    if employee_id is None:
        query = query.where(StockBalance.employee_id.is_(None))
    else:
        query = query.where(StockBalance.employee_id == employee_id)
    if for_update:
        # StockBalance.product is eager/outer-joined. PostgreSQL rejects
        # locking the nullable side of that join. Lock only StockBalance.
        query = query.with_for_update(of=StockBalance)
    return (await db.execute(query)).scalar_one_or_none()


async def adjust_stock_balance(
    db: AsyncSession,
    house_id: int,
    product_id: int,
    location_key: str,
    delta: int,
    employee_id: Optional[int] = None,
) -> StockBalance:
    row = await get_stock_balance(
        db, house_id, product_id, location_key, employee_id=employee_id, for_update=True
    )
    if row is None:
        if delta < 0:
            _error(
                409,
                "INSUFFICIENT_STOCK",
                "Insufficient stock",
                {"quantity": f"Need {-delta} more unit(s)"},
            )
        row = StockBalance(
            house_id=house_id,
            product_id=product_id,
            location_key=location_key,
            employee_id=employee_id,
            quantity=delta,
        )
        db.add(row)
        await db.flush()
        return row

    new_qty = (row.quantity or 0) + delta
    if new_qty < 0:
        _error(
            409,
            "INSUFFICIENT_STOCK",
            "Insufficient stock",
            {"quantity": f"Need {-new_qty} more unit(s)"},
        )
    row.quantity = new_qty
    await db.flush()
    return row


# --------------------------------------------------------------------------- #
# reads
# --------------------------------------------------------------------------- #
async def stock_summary(
    db: AsyncSession, *, house_id: int, product_id: Optional[int] = None, employee_id: Optional[int] = None
) -> dict:
    filters = [StockBalance.house_id == house_id]
    if product_id:
        filters.append(StockBalance.product_id == product_id)
    if employee_id:
        filters.append(StockBalance.employee_id == employee_id)

    rows = (
        await db.execute(
            select(
                StockBalance.product_id,
                StockBalance.location_key,
                StockBalance.employee_id,
                StockBalance.quantity,
            ).where(*filters)
        )
    ).all()

    product_ids = {row[0] for row in rows}
    products = {}
    if product_ids:
        products = {
            product.id: product
            for product in (
                await db.execute(select(Product).where(Product.id.in_(product_ids)))
            )
            .scalars()
            .all()
        }

    house = {"available": 0, "assigned": 0, "quarantine": 0}
    by_product: dict[int, dict] = {}
    by_employee: dict[int, dict] = {}
    employee_products: dict[int, dict[int, dict]] = {}
    employee_ids: set[int] = set()

    def _product_meta(pid: int) -> dict:
        product = products.get(pid)
        return {
            "product_id": pid,
            "product_name": product.product_name if product else None,
            "product_code": product.product_code if product else None,
            "category": product.category if product else None,
            "mrp": product.mrp if product else None,
            "dd_lifting_price": product.dd_lifting_price if product else None,
        }

    def _employee_entry(emp_id: int) -> dict:
        employee_ids.add(emp_id)
        return by_employee.setdefault(
            emp_id,
            {
                "employee_id": emp_id,
                "employee_name": None,
                "dms_code": None,
                "itopup_number": None,
                "pool_number": None,
                "employee_type": None,
                "assigned": 0,
                "damaged": 0,
                "replacement": 0,
                "products": [],
            },
        )

    def _employee_product(emp_id: int, pid: int) -> dict:
        bucket = employee_products.setdefault(emp_id, {})
        if pid not in bucket:
            meta = _product_meta(pid)
            bucket[pid] = {
                "product_id": pid,
                "product_name": meta["product_name"],
                "product_code": meta["product_code"],
                "category": meta["category"],
                "good": 0,
                "damaged": 0,
                "replacement": 0,
                "total": 0,
                "mrp": meta["mrp"],
                "dd_lifting_price": meta["dd_lifting_price"],
            }
        return bucket[pid]

    for pid, location_key, emp_id, qty in rows:
        qty = int(qty or 0)
        key = str(location_key or "")
        entry = by_product.setdefault(pid, {**_product_meta(pid), "available": 0, "assigned": 0, "quarantine": 0, "total": 0})
        if key == "house":
            house["available"] += qty
            entry["available"] += qty
            entry["total"] += qty
        elif key == "quarantine":
            house["quarantine"] += qty
            entry["quarantine"] += qty
            entry["total"] += qty
        elif key.startswith("employee:"):
            house["assigned"] += qty
            entry["assigned"] += qty
            entry["total"] += qty
            if emp_id is not None:
                emp = _employee_entry(emp_id)
                emp["assigned"] += qty
                product_row = _employee_product(emp_id, pid)
                product_row["good"] += qty
                product_row["total"] += qty
        elif key.startswith("employee_damaged:"):
            if emp_id is not None:
                emp = _employee_entry(emp_id)
                emp["damaged"] += qty
                product_row = _employee_product(emp_id, pid)
                product_row["damaged"] += qty
                product_row["total"] += qty
        elif key.startswith("employee_replacement:"):
            if emp_id is not None:
                emp = _employee_entry(emp_id)
                emp["replacement"] += qty
                product_row = _employee_product(emp_id, pid)
                product_row["replacement"] += qty

    if employee_ids:
        employees = {
            e.id: e
            for e in (
                await db.execute(select(Employee).where(Employee.id.in_(employee_ids)))
            )
            .scalars()
            .all()
        }
        for emp_id, item in by_employee.items():
            emp = employees.get(emp_id)
            if emp:
                item["employee_name"] = emp.employee_name
                item["dms_code"] = emp.dms_code
                item["employee_type"] = emp.employee_type
                item["itopup_number"] = getattr(emp, "itop_number", None)
                item["pool_number"] = getattr(emp, "pool_number", None)
            item["products"] = sorted(
                employee_products.get(emp_id, {}).values(),
                key=lambda product: product["product_id"],
            )

    return {
        "house": house,
        "by_product": sorted(by_product.values(), key=lambda item: item["product_id"]),
        "by_employee": sorted(by_employee.values(), key=lambda item: item["employee_id"]),
    }


async def list_stock_balances(
    db: AsyncSession,
    *,
    house_id: int,
    page: int,
    per_page: int,
    employee_id: Optional[int] = None,
    product_id: Optional[int] = None,
    location_key: Optional[str] = None,
    search: Optional[str] = None,
) -> Tuple[List[StockBalance], int]:
    filters = [StockBalance.house_id == house_id]
    if employee_id is not None:
        filters.append(StockBalance.employee_id == employee_id)
    if product_id is not None:
        filters.append(StockBalance.product_id == product_id)
    if location_key:
        filters.append(StockBalance.location_key == location_key)
    if search:
        pattern = f"%{search.strip()}%"
        filters.append(
            or_(
                StockBalance.location_key.ilike(pattern),
                StockBalance.product.has(Product.product_name.ilike(pattern)),
                StockBalance.product.has(Product.product_code.ilike(pattern)),
            )
        )

    total = (
        await db.execute(select(func.count(StockBalance.id)).where(*filters))
    ).scalar() or 0
    rows = list(
        (
            await db.execute(
                select(StockBalance)
                .options(selectinload(StockBalance.product), selectinload(StockBalance.employee))
                .where(*filters)
                .order_by(StockBalance.product_id.asc(), StockBalance.location_key.asc(), StockBalance.id.asc())
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    return rows, total


async def list_documents(
    db: AsyncSession,
    *,
    house_id: int,
    document_type: str,
    page: int = 1,
    per_page: int,
    search: Optional[str] = None,
    status: Optional[str] = None,
    return_kind: Optional[str] = None,
    employee_id: Optional[int] = None,
    product_id: Optional[int] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    sort_order: str = "desc",
    scope_employee_id: Optional[int] = None,
    cursor: Optional[int] = None,
    cursor_direction: str = "next",
    cursor_pagination: bool = False,
) -> Tuple[List[StockDocument], int]:
    filters = [
        StockDocument.house_id == house_id,
        StockDocument.document_type == document_type,
        StockDocument.is_deleted.is_(False),
    ]
    if return_kind:
        filters.append(StockDocument.return_kind == return_kind)
    if search:
        pattern = f"%{search.strip()}%"
        filters.append(
            or_(
                StockDocument.document_no.ilike(pattern),
                StockDocument.invoice_number.ilike(pattern),
                StockDocument.supplier.ilike(pattern),
            )
        )
    if status:
        filters.append(StockDocument.status == status)
    effective_employee = scope_employee_id or employee_id
    if effective_employee:
        filters.append(StockDocument.employee_id == effective_employee)
    if product_id:
        filters.append(
            StockDocument.id.in_(
                select(StockDocumentLine.document_id).where(StockDocumentLine.product_id == product_id)
            )
        )
    if date_from:
        filters.append(StockDocument.business_date >= date_from)
    if date_to:
        filters.append(StockDocument.business_date <= date_to)
    total = (
        await db.execute(select(func.count(StockDocument.id)).where(*filters))
    ).scalar() or 0

    if cursor is not None:
        if cursor_direction == "prev":
            filters.append(StockDocument.id > cursor)
        else:
            filters.append(StockDocument.id < cursor)

    ordering = (
        StockDocument.id.asc() if (sort_order or "desc").lower() == "asc" else StockDocument.id.desc()
    )
    if cursor is not None and cursor_direction == "prev":
        ordering = StockDocument.id.desc()
    query = (
        select(StockDocument)
        .options(
            selectinload(StockDocument.employee),
            selectinload(StockDocument.verified_by_user),
            selectinload(StockDocument.rejected_by_user),
            selectinload(StockDocument.lines).selectinload(StockDocumentLine.product),
        )
        .where(*filters)
        .order_by(ordering)
    )
    if cursor_pagination:
        query = query.limit(per_page + 1)
    elif cursor is None:
        query = query.offset((page - 1) * per_page).limit(per_page)
    else:
        query = query.limit(per_page + 1)
    result = await db.execute(query)
    return list(result.scalars().all()), total


async def document_detail(
    db: AsyncSession,
    *,
    house_id: int,
    doc_id: int,
) -> StockDocument:
    return await _get_document(db, house_id, doc_id)
