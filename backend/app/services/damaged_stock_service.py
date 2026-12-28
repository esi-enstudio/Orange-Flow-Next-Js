"""Employee damaged-stock lifecycle.

Damaged stock mirrors good employee stock: an employee carries it in
``employee_damaged:<id>`` until a verified damaged return moves it to the
house ``quarantine`` bucket. Every balance move appends an inventory ledger
row so the report can always be reconciled against the balances.
"""

from datetime import date
from typing import List, Optional

from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.product import Product
from app.models.stock import InventoryLedger, StockBalance, StockDocument, StockDocumentLine
from app.services import inventory_service as inv
from app.utils.timezone import now_naive


def _normalize_lines(data) -> tuple[list[int], dict[int, int]]:
    """Merge duplicate product entries, preserving first-seen order."""
    raw_lines = getattr(data, "lines", None) or []
    product_order: list[int] = []
    quantities: dict[int, int] = {}
    for raw in raw_lines:
        product_id = int(raw.product_id)
        quantity = int(raw.quantity or 0)
        if quantity <= 0:
            inv._error(
                400,
                "VALIDATION_ERROR",
                "Quantity must be greater than zero",
                {"quantity": "Quantity must be greater than zero"},
            )
        if product_id not in quantities:
            product_order.append(product_id)
            quantities[product_id] = 0
        quantities[product_id] += quantity
    return product_order, quantities


async def mark_employee_damaged(
    db: AsyncSession, *, house_id: int, user_id: Optional[int], data
) -> StockDocument:
    existing = await inv._idempotent_document(db, house_id, "damage", data.idempotency_key)
    if existing:
        return existing

    employee = await inv.get_active_employee(db, house_id, data.employee_id)
    product_order, quantities = _normalize_lines(data)
    if not product_order:
        inv._error(
            400,
            "VALIDATION_ERROR",
            "At least one product line is required",
            {"lines": "Add at least one product line"},
        )

    for product_id in product_order:
        await inv.get_active_product(db, product_id)

    emp_key = f"employee:{employee.id}"
    for product_id in product_order:
        qty = quantities[product_id]
        balance = await inv.get_stock_balance(
            db,
            house_id,
            product_id,
            emp_key,
            employee_id=employee.id,
            for_update=True,
        )
        available = int(balance.quantity or 0) if balance else 0
        if available < qty:
            inv._error(
                409,
                "INSUFFICIENT_STOCK",
                "Insufficient stock",
                {"quantity": f"Need {qty - available} more unit(s)"},
            )

    business_date = inv.resolve_business_date(data.business_date)
    total_quantity = sum(quantities.values())
    now = now_naive()
    doc = StockDocument(
        house_id=house_id,
        document_type="damage",
        status="posted",
        employee_id=employee.id,
        business_date=business_date,
        total_quantity=total_quantity,
        reason=data.reason,
        notes=data.notes,
        idempotency_key=data.idempotency_key,
        created_by=user_id,
        posted_by=user_id,
        posted_at=now,
    )
    db.add(doc)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        inv._error(409, "DUPLICATE_DOCUMENT", "This damage voucher already exists")
    await inv._finalize_document_no(db, doc)

    damaged_key = f"employee_damaged:{employee.id}"
    for product_id in product_order:
        qty = quantities[product_id]
        db.add(
            StockDocumentLine(
                document_id=doc.id,
                product_id=product_id,
                quantity=qty,
            )
        )
        await db.flush()
        await inv.adjust_stock_balance(
            db, house_id, product_id, emp_key, -qty, employee_id=employee.id
        )
        await inv.adjust_stock_balance(
            db, house_id, product_id, damaged_key, qty, employee_id=employee.id
        )
        db.add(
            inv._ledger_row(
                house_id=house_id,
                product_id=product_id,
                doc=doc,
                movement_type="damage_mark_out",
                quantity=-qty,
                location_key=emp_key,
                employee_id=employee.id,
                user_id=user_id,
                note=doc.notes,
                created_at=now,
            )
        )
        db.add(
            inv._ledger_row(
                house_id=house_id,
                product_id=product_id,
                doc=doc,
                movement_type="damage_mark_in",
                quantity=qty,
                location_key=damaged_key,
                employee_id=employee.id,
                user_id=user_id,
                note=doc.notes,
                created_at=now,
            )
        )

    await db.flush()
    return await inv._get_document(db, house_id, doc.id)


async def list_damaged_documents(
    db: AsyncSession,
    *,
    house_id: int,
    page: int,
    per_page: int,
    search: Optional[str] = None,
    status: Optional[str] = None,
    employee_id: Optional[int] = None,
    product_id: Optional[int] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    scope_employee_id: Optional[int] = None,
) -> tuple[list[StockDocument], int]:
    """One paginated, house-scoped list of damage marks and damaged returns."""
    filters = [
        StockDocument.house_id == house_id,
        StockDocument.is_deleted.is_(False),
        or_(
            StockDocument.document_type == "damage",
            and_(
                StockDocument.document_type == "return",
                StockDocument.return_kind == "damaged",
            ),
        ),
    ]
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
                select(StockDocumentLine.document_id).where(
                    StockDocumentLine.product_id == product_id
                )
            )
        )
    if date_from:
        filters.append(StockDocument.business_date >= date_from)
    if date_to:
        filters.append(StockDocument.business_date <= date_to)

    total = (
        await db.execute(select(func.count(StockDocument.id)).where(*filters))
    ).scalar() or 0
    rows = (
        await db.execute(
            select(StockDocument)
            .options(
                selectinload(StockDocument.employee),
                selectinload(StockDocument.verified_by_user),
                selectinload(StockDocument.rejected_by_user),
                selectinload(StockDocument.lines).selectinload(StockDocumentLine.product),
            )
            .where(*filters)
            .order_by(StockDocument.created_at.desc(), StockDocument.id.desc())
            .offset((page - 1) * per_page)
            .limit(per_page)
        )
    ).scalars().all()
    return list(rows), total


_DAMAGE_MOVEMENT_TYPES = (
    "damage_mark_out",
    "damage_mark_in",
    "return_damaged",
    "damaged_return_out",
    "damaged_return_in",
    "damaged_return_reject",
    "retailer_damaged_receipt",
)


async def damaged_report(
    db: AsyncSession,
    *,
    house_id: int,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    product_id: Optional[int] = None,
    employee_id: Optional[int] = None,
    location: Optional[str] = None,
) -> List[dict]:
    if location and location not in ("house", "employee"):
        inv._error(
            400,
            "VALIDATION_ERROR",
            "Invalid location filter",
            {"location": "Location must be house or employee"},
        )

    ledger_filters = [
        InventoryLedger.house_id == house_id,
        InventoryLedger.movement_type.in_(_DAMAGE_MOVEMENT_TYPES),
    ]
    if date_from:
        ledger_filters.append(func.date(InventoryLedger.created_at) >= date_from)
    if date_to:
        ledger_filters.append(func.date(InventoryLedger.created_at) <= date_to)
    if product_id:
        ledger_filters.append(InventoryLedger.product_id == product_id)
    if employee_id:
        ledger_filters.append(InventoryLedger.employee_id == employee_id)

    ledger_rows = (
        await db.execute(
            select(
                InventoryLedger.product_id,
                InventoryLedger.movement_type,
                func.sum(InventoryLedger.quantity),
            )
            .where(*ledger_filters)
            .group_by(InventoryLedger.product_id, InventoryLedger.movement_type)
        )
    ).all()

    balance_filters = [StockBalance.house_id == house_id]
    if product_id:
        balance_filters.append(StockBalance.product_id == product_id)
    balance_rows = (
        await db.execute(
            select(
                StockBalance.product_id,
                StockBalance.location_key,
                func.sum(StockBalance.quantity),
            )
            .where(*balance_filters)
            .group_by(StockBalance.product_id, StockBalance.location_key)
        )
    ).all()

    default_row = lambda: {
        "opening": 0,
        "marked": 0,
        "returned": 0,
        "returned_to_house": 0,
        "received_from_retailer": 0,
        "on_hand_house": 0,
        "on_hand_employee": 0,
    }
    by_product: dict[int, dict] = {}

    for pid, movement_type, quantity in ledger_rows:
        quantity = int(quantity or 0)
        row = by_product.setdefault(pid, default_row())
        if movement_type == "damage_mark_in":
            row["marked"] += quantity
        elif movement_type == "return_damaged":
            row["marked"] += quantity
        elif movement_type == "damaged_return_in":
            row["returned"] += quantity
            row["returned_to_house"] += quantity
        elif movement_type == "retailer_damaged_receipt":
            row["received_from_retailer"] += quantity

    for pid, location_key, quantity in balance_rows:
        quantity = int(quantity or 0)
        key = str(location_key or "")
        if key == "quarantine":
            row = by_product.setdefault(pid, default_row())
            row["on_hand_house"] += quantity
        elif key.startswith("employee_damaged:"):
            bucket_employee = key.split(":", 1)[1]
            if employee_id and bucket_employee != str(employee_id):
                continue
            row = by_product.setdefault(pid, default_row())
            row["on_hand_employee"] += quantity

    if product_id:
        by_product.setdefault(product_id, default_row())

    product_ids = set(by_product.keys())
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

    results: List[dict] = []
    for pid, row in by_product.items():
        on_hand_total = row["on_hand_house"] + row["on_hand_employee"]
        row_net = (
            row["marked"] + row["received_from_retailer"] - row["returned"]
        )
        row["opening"] = max(on_hand_total - row_net, 0)
        if location == "house" and row["on_hand_house"] <= 0 and row["marked"] <= 0:
            continue
        if location == "employee" and row["on_hand_employee"] <= 0 and row["marked"] <= 0:
            continue
        product = products.get(pid)
        results.append(
            {
                "product_id": pid,
                "product_name": product.product_name if product else None,
                "product_code": product.product_code if product else None,
                **row,
            }
        )
    return sorted(results, key=lambda item: item["product_id"])
