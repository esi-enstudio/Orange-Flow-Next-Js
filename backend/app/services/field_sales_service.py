"""Field sales business logic (P2).

Invariants:

* a field sale can only contain quantity that is currently assigned to the same
  employee (never another employee's bag); a counter sale (``employee_id = NULL``)
  draws only from the house's own stock (``location_key = 'house'``);
* pending (submitted) sales reserve their quantity within the same stock bucket,
  so two cashiers cannot sell the same units twice;
* stock changes only on approval - a submitted or rejected sale leaves stock
  untouched;
* approval decrements the employee or house balance and appends inventory ledger
  rows with the matching location key.
"""

from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from typing import Dict, List, Optional, Sequence, Tuple

from fastapi import HTTPException
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.constants.field_sales import ITOPUP_SERVICE_CHARGE_RATE
from app.models.employee import Employee
from app.models.field_sales import Sale, SaleLine
from app.models.product import Product
from app.models.retailer import Retailer
from app.models.route import EmployeeRoute, Route
from app.models.stock import InventoryLedger, StockBalance
from app.services.inventory_service import (
    adjust_stock_balance,
    get_active_employee,
    get_active_product,
    get_stock_balance,
    resolve_business_date,
)
from app.utils.timezone import now_naive

TWO_PLACES = Decimal("0.01")
SALE_PRODUCT_CATEGORIES = ("SIM", "Scratch Card")


def _error(status_code: int, code: str, message: str, fields: Optional[dict] = None):
    detail = {"code": code, "message": message}
    if fields:
        detail["fields"] = fields
    raise HTTPException(status_code=status_code, detail=detail)


def _money(value) -> Decimal:
    return Decimal(str(value or 0)).quantize(TWO_PLACES, rounding=ROUND_HALF_UP)


def _stock_location(employee_id: Optional[int]) -> str:
    """Stock bucket a sale draws from: the house for counter, a bag otherwise."""
    return "house" if employee_id is None else f"employee:{employee_id}"


def _price(value) -> Decimal:
    """Exact unit price with its sub-paisa precision.

    Retailer lifting prices are MRP minus the service charge and carry four
    decimals (29 Tk card -> 28.2025). The unit price must not be rounded before
    multiplying by quantity, otherwise a 100-piece line loses 0.25 and the
    server total disagrees with the form. Only money totals are rounded.
    """
    return Decimal(str(value or 0))


async def _assert_itopup_sold_available(
    db: AsyncSession, *, house_id: int, employee_id: Optional[int], amount: Decimal
) -> None:
    """Reject iTopUp settlement above the holder's current balance.

    The form disables the field when the balance is zero, but a direct API
    caller can still post a value. This is the authoritative server-side guard.
    Counter sales have no employee iTopUp holder, so they cannot settle iTopUp.
    """
    sold = _money(amount)
    if sold <= 0:
        return
    if employee_id is None:
        _error(
            400,
            "VALIDATION_ERROR",
            "iTopUp settlement requires an employee",
            {"itopup_sold": "Select an employee to settle iTopUp"},
        )
    # Imported lazily: this module and the iTopUp service import each other.
    from app.services.itopup_service import get_itopup_balance

    holder = await get_itopup_balance(
        db, house_id=house_id, employee_id=employee_id, for_update=True
    )
    available = _money(holder.balance) if holder else Decimal("0.00")
    if available < sold:
        _error(
            400,
            "INSUFFICIENT_ITOPUP",
            "Insufficient iTopUp balance",
            {"itopup_sold": f"Available {available}"},
        )


async def get_sale(db: AsyncSession, house_id: int, sale_id: int, *, for_update: bool = False) -> Sale:
    query = (
        select(Sale)
        .options(
            selectinload(Sale.employee),
            selectinload(Sale.retailer),
            selectinload(Sale.lines).selectinload(SaleLine.product),
        )
        .where(
            Sale.id == sale_id,
            Sale.house_id == house_id,
            Sale.is_deleted.is_(False),
        )
        # A re-read after a flush must reflect deleted/replaced lines.
        .execution_options(populate_existing=True)
    )
    if for_update:
        query = query.with_for_update()
    sale = (await db.execute(query)).scalar_one_or_none()
    if not sale:
        _error(404, "NOT_FOUND", "Sale not found")
    return sale


async def _idempotent_sale(db: AsyncSession, house_id: int, key: Optional[str]) -> Optional[Sale]:
    if not key:
        return None
    query = (
        select(Sale)
        .options(
            selectinload(Sale.employee),
            selectinload(Sale.retailer),
            selectinload(Sale.lines).selectinload(SaleLine.product),
        )
        .where(Sale.house_id == house_id, Sale.idempotency_key == key)
    )
    return (await db.execute(query)).scalar_one_or_none()


async def _resolve_employee(
    db: AsyncSession, house_id: int, requested_id: Optional[int], scope_employee_id: Optional[int]
) -> Optional[Employee]:
    """Return the sale's employee, or None for a counter sale.

    Scoped field users always sell against their own bag; only an unscoped user
    can create a counter sale drawn from the house's stock.
    """
    if scope_employee_id:
        if requested_id and requested_id != scope_employee_id:
            _error(403, "FORBIDDEN", "You can only create sales for yourself")
        return await get_active_employee(db, house_id, scope_employee_id)
    if not requested_id:
        return None
    return await get_active_employee(db, house_id, requested_id)


async def _resolve_retailer(
    db: AsyncSession, house_id: int, retailer_id: Optional[int]
) -> Optional[Retailer]:
    if not retailer_id:
        return None
    retailer = (
        await db.execute(
            select(Retailer).where(Retailer.id == retailer_id, Retailer.house_id == house_id)
        )
    ).scalar_one_or_none()
    if not retailer:
        _error(404, "NOT_FOUND", "Retailer not found in this house", {"retailer_id": "Retailer not found"})
    return retailer


async def validate_sale_items(
    db: AsyncSession,
    *,
    house_id: int,
    employee_id: Optional[int],
    items: Sequence,
    exclude_sale_id: Optional[int] = None,
) -> dict:
    """Validate requested quantities against the sale's stock bucket.

    A field sale validates against the employee's bag; a counter sale validates
    against ``location_key = 'house'``. Free balance is the current stock minus
    the quantity already reserved by submitted sales in the same bucket.
    """
    requested: dict[int, int] = {}
    for item in items:
        quantity = int(getattr(item, "quantity", 0) or 0)
        if quantity <= 0:
            _error(
                400,
                "VALIDATION_ERROR",
                "Quantity must be greater than zero",
                {"quantity": "Quantity must be greater than zero"},
            )
        requested[item.product_id] = requested.get(item.product_id, 0) + quantity
    if not requested:
        return {}

    bucket_filter = (
        Sale.employee_id.is_(None)
        if employee_id is None
        else Sale.employee_id == employee_id
    )
    pending_query = (
        select(SaleLine.product_id, func.sum(SaleLine.quantity))
        .join(Sale, Sale.id == SaleLine.sale_id)
        .where(
            Sale.house_id == house_id,
            Sale.status == "submitted",
            Sale.is_deleted.is_(False),
            bucket_filter,
            SaleLine.product_id.in_(list(requested.keys())),
        )
        .group_by(SaleLine.product_id)
    )
    if exclude_sale_id:
        pending_query = pending_query.where(Sale.id != exclude_sale_id)
    reserved = {
        product_id: int(quantity or 0)
        for product_id, quantity in (await db.execute(pending_query)).all()
    }

    location_key = _stock_location(employee_id)
    for product_id, quantity in requested.items():
        balance = await get_stock_balance(
            db,
            house_id,
            product_id,
            location_key,
            employee_id=employee_id,
            for_update=True,
        )
        available = int(balance.quantity or 0) if balance else 0
        free = available - reserved.get(product_id, 0)
        if quantity > free:
            _error(
                409,
                "INSUFFICIENT_STOCK",
                "Insufficient stock",
                {"quantity": f"Need {quantity - max(free, 0)} more unit(s)"},
            )

    return requested


async def _line_prices(db: AsyncSession, items: Sequence) -> Dict[int, Decimal]:
    """Retailer lifting price per product.

    The form shows a read-only price and the API enforces the same rule, so a
    client cannot decide what a product costs.
    """
    product_ids = {int(item.product_id) for item in items}
    if not product_ids:
        return {}
    products = (
        await db.execute(select(Product).where(Product.id.in_(product_ids)))
    ).scalars().all()
    return {
        product.id: _price(product.ret_lifting_price or 0) for product in products
    }


def _line_unit_price(item, prices: Dict[int, Decimal]) -> Decimal:
    """Lifting price when the product has one, else the submitted price."""
    lifting = prices.get(int(item.product_id))
    if lifting is not None and lifting > 0:
        return lifting
    return _price(item.unit_price)


async def _write_lines(
    db: AsyncSession, sale: Sale, items: Sequence, prices: Dict[int, Decimal]
) -> None:
    for item in items:
        quantity = int(item.quantity)
        unit_price = _line_unit_price(item, prices)
        db.add(
            SaleLine(
                sale_id=sale.id,
                product_id=item.product_id,
                quantity=quantity,
                unit_price=unit_price,
                total_amount=_money(unit_price * quantity),
                payment_status=getattr(item, "payment_status", None) or "cash",
                notes=getattr(item, "notes", None),
            )
        )
    await db.flush()


def _derive_payment_status(items: Sequence) -> str:
    """Roll the line-level payment statuses up into the sale-level one.

    A sale with one status keeps it; a mix of cash/due/partial reads as
    ``partial``; anything involving ``other`` reads as ``other``.
    """
    statuses = {
        getattr(item, "payment_status", None) or "cash" for item in items
    }
    if not statuses:
        return "cash"
    if len(statuses) == 1:
        return next(iter(statuses))
    if "other" in statuses:
        return "other"
    return "partial"


def _totals(items: Sequence, prices: Dict[int, Decimal]) -> Tuple[int, Decimal]:
    quantity = 0
    amount = Decimal("0")
    for item in items:
        item_quantity = int(item.quantity)
        quantity += item_quantity
        amount += _line_unit_price(item, prices) * item_quantity
    return quantity, _money(amount)


def _itopup_net(sold) -> Decimal:
    """iTopUp cash collected after the service charge is taken out.

    The service charge applies to iTopUp sold only; product totals already use
    the retailer lifting price and are added untouched.
    """
    gross = _money(sold)
    if gross <= 0:
        return Decimal("0.00")
    return _money(gross * (Decimal("1") - ITOPUP_SERVICE_CHARGE_RATE))


def _collectable_total(sale: Sale) -> Decimal:
    """Products total plus the net iTopUp cash a sale can collect."""
    return _money(Decimal(str(sale.total_amount or 0)) + _itopup_net(sale.itopup_sold))


async def _apply_payment(sale: Sale, payment_status: str, paid_amount) -> None:
    limit = _collectable_total(sale)
    if paid_amount is None:
        paid = limit if payment_status == "cash" else Decimal("0")
    else:
        paid = _money(paid_amount)
    if paid > limit:
        _error(
            400,
            "VALIDATION_ERROR",
            "Paid amount cannot exceed the collectable total",
            {
                "paid_amount": f"Paid amount cannot exceed the collectable total ({limit})",
                "max_paid_amount": str(limit),
            },
        )
    sale.payment_status = payment_status
    sale.paid_amount = paid


async def _finalize_sale_no(db: AsyncSession, sale: Sale) -> None:
    sale.sale_no = f"SAL-{sale.business_date.year}-{sale.id:06d}"
    await db.flush()


async def create_sale(
    db: AsyncSession,
    *,
    house_id: int,
    user_id: Optional[int],
    data,
    scope_employee_id: Optional[int] = None,
) -> Sale:
    existing = await _idempotent_sale(db, house_id, data.idempotency_key)
    if existing:
        return existing

    employee = await _resolve_employee(db, house_id, data.employee_id, scope_employee_id)
    employee_id = employee.id if employee else None
    await _assert_itopup_sold_available(
        db,
        house_id=house_id,
        employee_id=employee_id,
        amount=data.itopup_sold,
    )
    retailer = await _resolve_retailer(db, house_id, data.retailer_id)
    items = data.items or []
    for item in items:
        await get_active_product(db, item.product_id)

    business_date = resolve_business_date(data.business_date)
    await validate_sale_items(
        db, house_id=house_id, employee_id=employee_id, items=items
    )

    quantity, amount = _totals(items, await _line_prices(db, items))
    sale = Sale(
        house_id=house_id,
        status="draft",
        employee_id=employee_id,
        retailer_id=retailer.id if retailer else None,
        route=(data.route or (retailer.route if retailer else None) or "").strip() or None,
        business_date=business_date,
        total_quantity=quantity,
        total_amount=amount,
        itopup_sold=_money(data.itopup_sold),
        itopup_returned=_money(data.itopup_returned),
        notes=data.notes,
        idempotency_key=data.idempotency_key,
        created_by=user_id,
    )
    db.add(sale)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        _error(409, "DUPLICATE_DOCUMENT", "This sale already exists")

    await _finalize_sale_no(db, sale)
    await _write_lines(db, sale, items, await _line_prices(db, items))
    # The form no longer sends a sale-level payment status; it is derived from
    # the line statuses so the list/report columns stay meaningful.
    await _apply_payment(
        sale,
        _derive_payment_status(items) if items else data.payment_status,
        data.paid_amount,
    )

    if data.submit:
        sale.status = "submitted"
        sale.submitted_at = now_naive()

    await db.flush()
    return await get_sale(db, house_id, sale.id)


async def update_sale(
    db: AsyncSession,
    *,
    house_id: int,
    sale_id: int,
    data,
    scope_employee_id: Optional[int] = None,
) -> Sale:
    sale = await get_sale(db, house_id, sale_id, for_update=True)
    if sale.status not in ("draft", "rejected"):
        _error(400, "INVALID_STATUS", "Only a draft or rejected sale can be edited")

    fields_set = getattr(data, "model_fields_set", set())
    employee_changed = "employee_id" in fields_set and data.employee_id != sale.employee_id
    if employee_changed:
        if scope_employee_id:
            _error(403, "FORBIDDEN", "You can only create sales for yourself")
        employee = (
            await get_active_employee(db, house_id, data.employee_id)
            if data.employee_id
            else None
        )
        sale.employee_id = employee.id if employee else None
        if sale.employee_id is None and not (data.itopup_sold or 0):
            # A counter sale has no iTopUp holder; do not inherit the old
            # employee's iTopUp sold/returned values.
            sale.itopup_sold = Decimal("0.00")
            sale.itopup_returned = Decimal("0.00")

    if data.itopup_sold is not None or employee_changed:
        await _assert_itopup_sold_available(
            db,
            house_id=house_id,
            employee_id=sale.employee_id,
            amount=data.itopup_sold if data.itopup_sold is not None else sale.itopup_sold,
        )

    if "retailer_id" in getattr(data, "model_fields_set", set()):
        retailer = await _resolve_retailer(db, house_id, data.retailer_id)
        sale.retailer_id = retailer.id if retailer else None
        if not data.route:
            sale.route = (retailer.route if retailer else None) or sale.route
    if data.route is not None:
        sale.route = data.route.strip() or None
    if data.business_date is not None:
        sale.business_date = resolve_business_date(data.business_date)
    if data.notes is not None:
        sale.notes = data.notes

    if data.itopup_sold is not None:
        sale.itopup_sold = _money(data.itopup_sold)
    if data.itopup_returned is not None:
        sale.itopup_returned = _money(data.itopup_returned)

    if data.items is not None:
        for line in list(sale.lines):
            await db.delete(line)
        await db.flush()

        for item in data.items:
            await get_active_product(db, item.product_id)
        await validate_sale_items(
            db, house_id=house_id, employee_id=sale.employee_id, items=data.items,
            exclude_sale_id=sale.id,
        )
        prices = await _line_prices(db, data.items)
        await _write_lines(db, sale, data.items, prices)
        sale.total_quantity, sale.total_amount = _totals(data.items, prices)
        # A smaller sale cannot keep a larger collected amount.
        limit = _collectable_total(sale)
        if data.paid_amount is None and sale.paid_amount > limit:
            sale.paid_amount = limit

    # Line statuses win: they are the source of truth for a sale with products.
    line_status = (
        _derive_payment_status(data.items) if data.items is not None else None
    )
    if (
        line_status is not None
        or data.payment_status is not None
        or data.paid_amount is not None
    ):
        await _apply_payment(
            sale,
            line_status or data.payment_status or sale.payment_status,
            data.paid_amount if data.paid_amount is not None else sale.paid_amount,
        )

    if data.submit:
        sale.status = "submitted"
        sale.submitted_at = now_naive()

    await db.flush()
    return await get_sale(db, house_id, sale.id)


def _items_from_sale(sale: Sale) -> List[dict]:
    return [
        {
            "product_id": line.product_id,
            "quantity": line.quantity,
            "unit_price": line.unit_price,
        }
        for line in sale.lines
    ]


class _Item:
    def __init__(self, product_id: int, quantity: int, unit_price=0):
        self.product_id = product_id
        self.quantity = quantity
        self.unit_price = unit_price


async def submit_sale(
    db: AsyncSession, *, house_id: int, sale_id: int, scope_employee_id: Optional[int] = None
) -> Sale:
    sale = await get_sale(db, house_id, sale_id, for_update=True)
    if sale.status not in ("draft", "rejected"):
        _error(400, "INVALID_STATUS", "Only a draft or rejected sale can be submitted")
    if scope_employee_id and sale.employee_id != scope_employee_id:
        _error(403, "FORBIDDEN", "You can only submit your own sales")
    has_items = bool(sale.lines) and any(
        int(line.quantity or 0) > 0 for line in sale.lines
    )
    if not has_items and not (sale.itopup_sold or 0) and not (sale.itopup_returned or 0):
        _error(400, "VALIDATION_ERROR", "Add at least one product before submitting")

    raw_items = _items_from_sale(sale)
    items = [
        _Item(item["product_id"], item["quantity"], item["unit_price"])
        for item in raw_items
    ]
    await validate_sale_items(
        db,
        house_id=house_id,
        employee_id=sale.employee_id,
        items=items,
        exclude_sale_id=sale.id,
    )

    sale.status = "submitted"
    sale.submitted_at = now_naive()
    await db.flush()
    return await get_sale(db, house_id, sale.id)


async def approve_sale(
    db: AsyncSession, *, house_id: int, sale_id: int, user_id: Optional[int]
) -> Sale:
    sale = await get_sale(db, house_id, sale_id, for_update=True)
    if sale.status != "submitted":
        _error(400, "INVALID_STATUS", "Only a submitted sale can be approved")
    if not sale.lines and not (sale.itopup_sold or 0) and not (sale.itopup_returned or 0):
        _error(400, "VALIDATION_ERROR", "This sale has no products")

    if (sale.itopup_sold or 0) > 0:
        await _assert_itopup_sold_available(
            db, house_id=house_id, employee_id=sale.employee_id, amount=sale.itopup_sold
        )
        from app.services.itopup_service import assert_itopup_balance_available

        await assert_itopup_balance_available(
            db,
            house_id=house_id,
            employee_id=sale.employee_id,
            amount=sale.itopup_sold,
        )

    employee_key = _stock_location(sale.employee_id)
    now = now_naive()

    for line in sale.lines:
        quantity = int(line.quantity or 0)
        if quantity <= 0:
            _error(400, "VALIDATION_ERROR", "Sale line quantity must be greater than zero")
        await adjust_stock_balance(
            db,
            house_id,
            line.product_id,
            employee_key,
            -quantity,
            employee_id=sale.employee_id,
        )
        db.add(
            InventoryLedger(
                house_id=house_id,
                product_id=line.product_id,
                document_id=None,
                document_no=sale.sale_no,
                movement_type="sale",
                quantity=-quantity,
                location_key=employee_key,
                employee_id=sale.employee_id,
                note=f"Sale {sale.sale_no}",
                created_by=user_id,
                created_at=now,
            )
        )

    sale.status = "approved"
    sale.approved_by = user_id
    sale.approved_at = now
    await db.flush()

    # Approved sales feed the cashbook once; the helper is idempotent per sale.
    from app.services.finance_service import record_sale_cash

    await record_sale_cash(db, house_id=house_id, sale=sale)
    from app.services.finance_service import settle_sale_itopup

    await settle_sale_itopup(db, house_id=house_id, sale=sale, user_id=user_id)
    await db.flush()
    return await get_sale(db, house_id, sale.id)


async def reject_sale(
    db: AsyncSession,
    *,
    house_id: int,
    sale_id: int,
    user_id: Optional[int],
    reason: str,
) -> Sale:
    sale = await get_sale(db, house_id, sale_id, for_update=True)
    if sale.status != "submitted":
        _error(400, "INVALID_STATUS", "Only a submitted sale can be rejected")
    sale.status = "rejected"
    sale.reject_reason = reason.strip()
    sale.rejected_by = user_id
    sale.rejected_at = now_naive()
    await db.flush()
    return await get_sale(db, house_id, sale.id)


async def list_sales(
    db: AsyncSession,
    *,
    house_id: int,
    page: int,
    per_page: int,
    search: Optional[str] = None,
    status: Optional[str] = None,
    employee_id: Optional[int] = None,
    retailer_id: Optional[int] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    scope_employee_id: Optional[int] = None,
) -> Tuple[List[Sale], int]:
    filters = [Sale.house_id == house_id, Sale.is_deleted.is_(False)]
    if search:
        pattern = f"%{search.strip()}%"
        filters.append(
            or_(
                Sale.sale_no.ilike(pattern),
                Sale.route.ilike(pattern),
                Sale.notes.ilike(pattern),
            )
        )
    if status:
        filters.append(Sale.status == status)
    effective_employee = scope_employee_id or employee_id
    if effective_employee:
        filters.append(Sale.employee_id == effective_employee)
    if retailer_id:
        filters.append(Sale.retailer_id == retailer_id)
    if date_from:
        filters.append(Sale.business_date >= date_from)
    if date_to:
        filters.append(Sale.business_date <= date_to)

    total = (await db.execute(select(func.count(Sale.id)).where(*filters))).scalar() or 0
    rows = list(
        (
            await db.execute(
                select(Sale)
                .options(
                    selectinload(Sale.employee),
                    selectinload(Sale.retailer),
                    selectinload(Sale.lines).selectinload(SaleLine.product),
                )
                .where(*filters)
                .order_by(Sale.id.desc())
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    return rows, total


async def sales_dashboard(
    db: AsyncSession, *, house_id: int, employee_id: Optional[int]
) -> dict:
    today = now_naive().date()
    balance_filters = [StockBalance.house_id == house_id]
    sale_filters = [Sale.house_id == house_id, Sale.is_deleted.is_(False)]
    if employee_id:
        balance_filters.append(StockBalance.employee_id == employee_id)
        sale_filters.append(Sale.employee_id == employee_id)
    else:
        # House scope includes both employee bags and the counter's house stock,
        # matching the approved sales that draw from either bucket.
        balance_filters.append(
            or_(
                StockBalance.employee_id.is_not(None),
                StockBalance.location_key == "house",
            )
        )

    balance_rows = (
        await db.execute(
            select(StockBalance.product_id, func.sum(StockBalance.quantity))
            .where(*balance_filters)
            .group_by(StockBalance.product_id)
        )
    ).all()

    product_counts: dict = {}
    assigned_total = 0
    for product_id, quantity in balance_rows:
        quantity = int(quantity or 0)
        assigned_total += quantity
        entry = product_counts.setdefault(
            product_id, {"product_id": product_id, "assigned": 0, "returned": 0, "sold": 0}
        )
        entry["assigned"] += quantity

    sold_rows = (
        await db.execute(
            select(SaleLine.product_id, func.sum(SaleLine.quantity))
            .join(Sale, Sale.id == SaleLine.sale_id)
            .where(*sale_filters, Sale.status == "approved")
            .group_by(SaleLine.product_id)
        )
    ).all()
    sold_total = 0
    for product_id, quantity in sold_rows:
        quantity = int(quantity or 0)
        sold_total += quantity
        entry = product_counts.setdefault(
            product_id, {"product_id": product_id, "assigned": 0, "returned": 0, "sold": 0}
        )
        entry["sold"] = quantity

    product_map = {}
    if product_counts:
        product_map = {
            product.id: product
            for product in (
                await db.execute(select(Product).where(Product.id.in_(product_counts.keys())))
            )
            .scalars()
            .all()
        }

    today_sales = (
        await db.execute(
            select(
                func.count(Sale.id),
                func.coalesce(func.sum(Sale.total_quantity), 0),
                func.coalesce(func.sum(Sale.total_amount), 0),
            ).where(*sale_filters, Sale.business_date == today, Sale.status == "approved")
        )
    ).one()
    pending_submissions = (
        await db.execute(
            select(func.count(Sale.id)).where(*sale_filters, Sale.status == "submitted")
        )
    ).scalar() or 0
    today_sold_units = (
        await db.execute(
            select(func.coalesce(func.sum(SaleLine.quantity), 0))
            .join(Sale, Sale.id == SaleLine.sale_id)
            .where(*sale_filters, Sale.status == "approved", Sale.business_date == today)
        )
    ).scalar() or 0

    recent = list(
        (
            await db.execute(
                select(Sale)
                .options(
                    selectinload(Sale.employee),
                    selectinload(Sale.retailer),
                    selectinload(Sale.lines).selectinload(SaleLine.product),
                )
                .where(*sale_filters)
                .order_by(Sale.id.desc())
                .limit(5)
            )
        )
        .scalars()
        .all()
    )

    employee = await db.get(Employee, employee_id) if employee_id else None
    return {
        "scope": "employee" if employee_id else "house",
        "employee": (
            {
                "id": employee.id,
                "employee_name": employee.employee_name,
                "employee_id": employee.employee_id,
                "dms_code": employee.dms_code,
                "employee_type": employee.employee_type,
            }
            if employee
            else None
        ),
        "today": {
            "assigned": assigned_total,
            "returned": 0,
            "sold_units": int(today_sold_units),
            "pending_submissions": int(pending_submissions),
            "sales_count": int(today_sales[0] or 0),
            "sales_quantity": int(today_sales[1] or 0),
            "sales_amount": float(today_sales[2] or 0),
        },
        "stock": {
            "assigned": assigned_total,
            "returned": 0,
            "sold": sold_total,
            "by_product": [
                {
                    **entry,
                    "product_name": getattr(product_map.get(entry["product_id"]), "product_name", None),
                    "product_code": getattr(product_map.get(entry["product_id"]), "product_code", None),
                }
                for entry in product_counts.values()
            ],
        },
        "recent_sales": recent,
    }


async def search_retailers(
    db: AsyncSession, *, house_id: int, search: Optional[str], limit: int = 30
) -> List[Retailer]:
    filters = [Retailer.house_id == house_id]
    if search:
        pattern = f"%{search.strip()}%"
        filters.append(
            or_(
                Retailer.name.ilike(pattern),
                Retailer.retailer_code.ilike(pattern),
                Retailer.itop_number.ilike(pattern),
            )
        )
    return list(
        (
            await db.execute(
                select(Retailer).where(*filters).order_by(Retailer.name).limit(limit)
            )
        )
        .scalars()
        .all()
    )


async def employee_sale_products(
    db: AsyncSession, *, house_id: int, employee_id: Optional[int]
) -> List[dict]:
    """Products the selected stock bucket can still sell, with free quantity.

    For an employee this is their bag; for ``employee_id = None`` it is the
    house's counter stock (``location_key = 'house'``). Free quantity deducts
    the units already reserved by submitted sales in the same bucket, so a
    fully committed product disappears from the picker instead of failing at
    submit time.
    """
    if employee_id is not None:
        await get_active_employee(db, house_id, employee_id)
    location_key = _stock_location(employee_id)

    balance_rows = (
        await db.execute(
            select(StockBalance.product_id, func.sum(StockBalance.quantity))
            .where(
                StockBalance.house_id == house_id,
                StockBalance.location_key == location_key,
                StockBalance.employee_id == employee_id,
                StockBalance.quantity > 0,
            )
            .group_by(StockBalance.product_id)
        )
    ).all()
    balances = {
        product_id: int(quantity or 0) for product_id, quantity in balance_rows
    }
    if not balances:
        return []

    bucket_filter = (
        Sale.employee_id.is_(None)
        if employee_id is None
        else Sale.employee_id == employee_id
    )
    reserved = {
        product_id: int(quantity or 0)
        for product_id, quantity in (
            await db.execute(
                select(SaleLine.product_id, func.sum(SaleLine.quantity))
                .join(Sale, Sale.id == SaleLine.sale_id)
                .where(
                    Sale.house_id == house_id,
                    Sale.status == "submitted",
                    Sale.is_deleted.is_(False),
                    bucket_filter,
                    SaleLine.product_id.in_(list(balances.keys())),
                )
                .group_by(SaleLine.product_id)
            )
        ).all()
    }
    free = {
        product_id: quantity - reserved.get(product_id, 0)
        for product_id, quantity in balances.items()
    }
    available_ids = [
        product_id for product_id, quantity in free.items() if quantity > 0
    ]
    if not available_ids:
        return []

    products = list(
        (
            await db.execute(
                select(Product)
                .where(
                    Product.id.in_(available_ids),
                    Product.category.in_(SALE_PRODUCT_CATEGORIES),
                    Product.status == "Active",
                )
                .order_by(Product.category, Product.product_name)
            )
        )
        .scalars()
        .all()
    )
    return [
        {
            "id": product.id,
            "product_code": product.product_code,
            "product_name": product.product_name,
            "category": product.category,
            "mrp": product.mrp,
            "ret_lifting_price": product.ret_lifting_price,
            "available_quantity": free[product.id],
        }
        for product in products
    ]


async def sale_employees(db: AsyncSession, *, house_id: int) -> List[dict]:
    employees = list(
        (
            await db.execute(
                select(Employee)
                .where(Employee.house_id == house_id, Employee.status == "Active")
                .order_by(Employee.employee_name)
            )
        )
        .scalars()
        .all()
    )
    employee_ids = [employee.id for employee in employees]
    routes_by_employee: dict[int, list[dict]] = {
        employee_id: [] for employee_id in employee_ids
    }
    if employee_ids:
        route_rows = (
            await db.execute(
                select(EmployeeRoute.employee_id, Route)
                .join(Route, Route.id == EmployeeRoute.route_id)
                .where(
                    EmployeeRoute.house_id == house_id,
                    EmployeeRoute.employee_id.in_(employee_ids),
                    EmployeeRoute.status == "active",
                    Route.house_id == house_id,
                    Route.is_deleted.is_(False),
                    Route.is_active.is_(True),
                )
                .order_by(Route.code)
            )
        ).all()
        for employee_id, route in route_rows:
            routes_by_employee[employee_id].append(
                {
                    "id": route.id,
                    "code": route.code,
                    "name": route.name,
                    "visit_days": route.visit_days or [],
                }
            )
    counts = {
        row[0]: int(row[1] or 0)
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
    return [
        {
            "id": employee.id,
            "employee_name": employee.employee_name,
            "dms_code": employee.dms_code,
            "employee_id": employee.employee_id,
            "employee_type": employee.employee_type,
            "itop_number": employee.itop_number,
            "pool_number": employee.pool_number,
            "assigned_count": counts.get(employee.id, 0),
            "routes": routes_by_employee.get(employee.id, []),
        }
        for employee in employees
    ]
