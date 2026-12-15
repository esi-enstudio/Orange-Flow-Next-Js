"""Finance ledger business logic (P3).

Cash is append-only: expenses only hit cash when *paid*, and corrections create
reversal transactions. A date whose daily closing is approved refuses new
entries until a manager reopens it.
"""

from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from typing import List, Optional, Tuple

from fastapi import HTTPException
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.employee import Employee
from app.models.finance import (
    EXPENSE_STATUSES,
    RECEIPT_METHODS,
    CashAccount,
    CashTransaction,
    DailyClosing,
    Expense,
    ExpenseCategory,
    Receipt,
    TopupEntry,
)
from app.models.house import House
from app.models.itopup_balance import (
    ITopUpBalance,
    ITopUpBalanceLedger,
    ITopUpDailySettlement,
    ITopUpShortageRecovery,
    ITopUpTransfer,
)
from app.models.lifting import LiftingRecord, LiftingStatus
from app.models.stock import StockBalance, StockDocument
from app.services.inventory_service import resolve_business_date
from app.services.itopup_service import apply_itopup_change, get_itopup_balance
from app.utils.timezone import now_naive

TWO = Decimal("0.01")
DEFAULT_HOUSE_CATEGORIES = (
    ("Office Rent", "house"),
    ("Utilities", "house"),
    ("Internet", "house"),
    ("Stationery", "house"),
    ("Food & Entertainment", "house"),
    ("Bank Charges", "house"),
    ("Transport", "route"),
    ("Fuel", "route"),
    ("Daily Allowance", "route"),
    ("Other", "house"),
)


def _error(status_code: int, code: str, message: str, fields: Optional[dict] = None):
    detail = {"code": code, "message": message}
    if fields:
        detail["fields"] = fields
    raise HTTPException(status_code=status_code, detail=detail)


def money(value) -> Decimal:
    return Decimal(str(value or 0)).quantize(TWO, rounding=ROUND_HALF_UP)


async def get_default_cash_account(db: AsyncSession, house_id: int) -> CashAccount:
    account = (
        await db.execute(
            select(CashAccount)
            .where(
                CashAccount.house_id == house_id,
                CashAccount.account_type == "cash",
                CashAccount.is_active.is_(True),
            )
            .order_by(CashAccount.id)
            .limit(1)
        )
    ).scalar_one_or_none()
    if account:
        return account
    account = CashAccount(house_id=house_id, name="House Cash", account_type="cash")
    db.add(account)
    await db.flush()
    return account


async def assert_date_open(db: AsyncSession, house_id: int, business_date: date) -> None:
    closed = (
        await db.execute(
            select(DailyClosing.id).where(
                DailyClosing.house_id == house_id,
                DailyClosing.business_date == business_date,
                DailyClosing.status == "approved",
            )
        )
    ).scalar_one_or_none()
    if closed:
        _error(
            409,
            "DATE_CLOSED",
            f"{business_date} is already closed and approved",
            {"business_date": "This business date is closed. Ask a manager to reopen it."},
        )


# --------------------------------------------------------------------------- #
# expenses & categories
# --------------------------------------------------------------------------- #
async def ensure_default_categories(db: AsyncSession, house_id: int) -> None:
    existing = {
        row[0]
        for row in (
            await db.execute(select(ExpenseCategory.name).where(ExpenseCategory.house_id == house_id))
        ).all()
    }
    for name, source in DEFAULT_HOUSE_CATEGORIES:
        if name not in existing:
            db.add(ExpenseCategory(house_id=house_id, name=name, source=source))
    await db.flush()


async def create_expense(db: AsyncSession, *, house_id: int, user_id: Optional[int], data) -> Expense:
    business_date = resolve_business_date(data.business_date)
    await assert_date_open(db, house_id, business_date)
    if data.category_id:
        category = await db.get(ExpenseCategory, data.category_id)
        if not category or category.house_id != house_id:
            _error(404, "NOT_FOUND", "Expense category not found", {"category_id": "Invalid category"})
    if data.employee_id:
        employee = await db.get(Employee, data.employee_id)
        if not employee or employee.house_id != house_id:
            _error(404, "NOT_FOUND", "Employee not found in this house", {"employee_id": "Invalid employee"})
    if money(data.amount) <= 0:
        _error(400, "VALIDATION_ERROR", "Amount must be greater than zero", {"amount": "Amount must be greater than zero"})

    expense = Expense(
        house_id=house_id,
        category_id=data.category_id,
        employee_id=data.employee_id,
        source=data.source,
        business_date=business_date,
        description=data.description.strip(),
        amount=money(data.amount),
        status="pending",
        notes=data.notes,
        created_by=user_id,
    )
    db.add(expense)
    await db.flush()
    return expense


async def approve_expense(db: AsyncSession, *, house_id: int, expense_id: int, user_id: Optional[int]) -> Expense:
    expense = await _get_expense(db, house_id, expense_id)
    if expense.status != "pending":
        _error(400, "INVALID_STATUS", "Only a pending expense can be approved")
    expense.status = "approved"
    expense.approved_by = user_id
    expense.approved_at = now_naive()
    await db.flush()
    return expense


async def reject_expense(
    db: AsyncSession, *, house_id: int, expense_id: int, user_id: Optional[int], reason: str
) -> Expense:
    expense = await _get_expense(db, house_id, expense_id)
    if expense.status not in ("pending", "approved"):
        _error(400, "INVALID_STATUS", "This expense cannot be rejected")
    expense.status = "rejected"
    expense.rejection_reason = reason.strip()
    expense.rejected_by = user_id
    expense.rejected_at = now_naive()
    await db.flush()
    return expense


async def pay_expense(
    db: AsyncSession,
    *,
    house_id: int,
    expense_id: int,
    user_id: Optional[int],
    account_id: Optional[int] = None,
    reference: Optional[str] = None,
) -> Expense:
    expense = await _get_expense(db, house_id, expense_id)
    if expense.status != "approved":
        _error(400, "INVALID_STATUS", "Approve the expense before paying it")
    await assert_date_open(db, house_id, expense.business_date)
    account = await _resolve_account(db, house_id, account_id)
    await _add_cash(
        db,
        house_id=house_id,
        account_id=account.id,
        business_date=expense.business_date,
        direction="out",
        amount=money(expense.amount),
        source_type="expense",
        source_id=expense.id,
        reference=reference or f"EXP-{expense.id}",
        description=expense.description,
        user_id=user_id,
    )
    expense.status = "paid"
    expense.payment_reference = reference
    expense.paid_by = user_id
    expense.paid_at = now_naive()
    await db.flush()
    return expense


async def _get_expense(db: AsyncSession, house_id: int, expense_id: int) -> Expense:
    expense = (
        await db.execute(
            select(Expense)
            .options(selectinload(Expense.category), selectinload(Expense.employee))
            .where(Expense.id == expense_id, Expense.house_id == house_id, Expense.is_deleted.is_(False))
        )
    ).scalar_one_or_none()
    if not expense:
        _error(404, "NOT_FOUND", "Expense not found")
    return expense


# --------------------------------------------------------------------------- #
# receipts & cash
# --------------------------------------------------------------------------- #
async def create_receipt(db: AsyncSession, *, house_id: int, user_id: Optional[int], data) -> Receipt:
    business_date = resolve_business_date(data.business_date)
    await assert_date_open(db, house_id, business_date)
    if money(data.amount) <= 0:
        _error(400, "VALIDATION_ERROR", "Amount must be greater than zero", {"amount": "Amount must be greater than zero"})
    receipt = Receipt(
        house_id=house_id,
        business_date=business_date,
        receipt_type=data.receipt_type,
        source_name=data.source_name,
        related_party=data.related_party,
        related_due_reference=data.related_due_reference,
        amount=money(data.amount),
        payment_method=data.payment_method,
        reference=data.reference,
        notes=data.notes,
        created_by=user_id,
    )
    db.add(receipt)
    await db.flush()
    # Only cash receipts enter the cashbook; bank/mobile receipts do not.
    if data.payment_method == "cash":
        account = await _resolve_account(db, house_id, None)
        await _add_cash(
            db,
            house_id=house_id,
            account_id=account.id,
            business_date=business_date,
            direction="in",
            amount=money(data.amount),
            source_type="receipt",
            source_id=receipt.id,
            reference=data.reference or f"RCP-{receipt.id}",
            description=data.receipt_type,
            user_id=user_id,
        )
    await db.flush()
    return receipt


async def _resolve_account(db: AsyncSession, house_id: int, account_id: Optional[int]) -> CashAccount:
    if account_id:
        account = await db.get(CashAccount, account_id)
        if not account or account.house_id != house_id:
            _error(404, "NOT_FOUND", "Cash account not found", {"account_id": "Invalid account"})
        return account
    return await get_default_cash_account(db, house_id)


async def _add_cash(
    db: AsyncSession,
    *,
    house_id: int,
    account_id: int,
    business_date: date,
    direction: str,
    amount: Decimal,
    source_type: str,
    source_id: Optional[int],
    reference: Optional[str],
    description: Optional[str],
    user_id: Optional[int],
    reversal_of: Optional[int] = None,
) -> CashTransaction:
    if source_id is not None:
        existing = (
            await db.execute(
                select(CashTransaction.id).where(
                    CashTransaction.house_id == house_id,
                    CashTransaction.source_type == source_type,
                    CashTransaction.source_id == source_id,
                    CashTransaction.direction == direction,
                )
            )
        ).scalar_one_or_none()
        if existing:
            return await db.get(CashTransaction, existing)
    tx = CashTransaction(
        house_id=house_id,
        account_id=account_id,
        business_date=business_date,
        direction=direction,
        amount=money(amount),
        source_type=source_type,
        source_id=source_id,
        reference=reference,
        description=description,
        reversal_of=reversal_of,
        created_by=user_id,
    )
    db.add(tx)
    await db.flush()
    return tx


async def create_cash_entry(db: AsyncSession, *, house_id: int, user_id: Optional[int], data) -> CashTransaction:
    business_date = resolve_business_date(data.business_date)
    await assert_date_open(db, house_id, business_date)
    if money(data.amount) <= 0:
        _error(400, "VALIDATION_ERROR", "Amount must be greater than zero", {"amount": "Amount must be greater than zero"})
    account = await _resolve_account(db, house_id, data.account_id)
    return await _add_cash(
        db,
        house_id=house_id,
        account_id=account.id,
        business_date=business_date,
        direction=data.direction,
        amount=money(data.amount),
        source_type="manual",
        source_id=None,
        reference=data.reference,
        description=data.description,
        user_id=user_id,
    )


async def reverse_cash_entry(
    db: AsyncSession, *, house_id: int, transaction_id: int, user_id: Optional[int], reason: Optional[str] = None
) -> CashTransaction:
    original = (
        await db.execute(
            select(CashTransaction).where(
                CashTransaction.id == transaction_id,
                CashTransaction.house_id == house_id,
                CashTransaction.is_deleted.is_(False),
            )
        )
    ).scalar_one_or_none()
    if not original:
        _error(404, "NOT_FOUND", "Cash transaction not found")
    await assert_date_open(db, house_id, original.business_date)
    already = (
        await db.execute(
            select(CashTransaction.id).where(CashTransaction.reversal_of == original.id)
        )
    ).scalar_one_or_none()
    if already:
        _error(409, "ALREADY_REVERSED", "This cash transaction was already reversed")
    reversal = CashTransaction(
        house_id=house_id,
        account_id=original.account_id,
        business_date=now_naive().date(),
        direction="out" if original.direction == "in" else "in",
        amount=money(original.amount),
        source_type="reversal",
        source_id=original.id,
        reference=original.reference,
        description=f"Reversal of #{original.id}" + (f": {reason}" if reason else ""),
        reversal_of=original.id,
        created_by=user_id,
    )
    db.add(reversal)
    await db.flush()
    return reversal


async def record_sale_cash(db: AsyncSession, *, house_id: int, sale) -> None:
    """Mirror the collected part of an approved sale into the cashbook once."""
    paid = money(getattr(sale, "paid_amount", 0))
    if paid <= 0:
        return
    await assert_date_open(db, house_id, sale.business_date)
    account = await get_default_cash_account(db, house_id)
    await _add_cash(
        db,
        house_id=house_id,
        account_id=account.id,
        business_date=sale.business_date,
        direction="in",
        amount=paid,
        source_type="sale",
        source_id=sale.id,
        reference=sale.sale_no,
        description="Sale collection",
        user_id=getattr(sale, "approved_by", None),
    )


async def settle_sale_itopup(
    db: AsyncSession,
    *,
    house_id: int,
    sale,
    user_id: Optional[int],
    sold: Optional[Decimal] = None,
    returned: Optional[Decimal] = None,
    notes: Optional[str] = None,
) -> Optional[ITopUpDailySettlement]:
    sold_dec = money(sale.itopup_sold if sold is None else sold)
    returned_dec = money(sale.itopup_returned if returned is None else returned)
    if sold_dec <= 0 and returned_dec <= 0:
        return None

    await assert_date_open(db, house_id, sale.business_date)
    existing = (
        await db.execute(
            select(ITopUpDailySettlement).where(
                ITopUpDailySettlement.house_id == house_id,
                ITopUpDailySettlement.sale_id == sale.id,
                ITopUpDailySettlement.status != "voided",
            )
        )
    ).scalar_one_or_none()
    if existing:
        _error(
            409,
            "ALREADY_SETTLED",
            "This sale is already settled",
            {"sale_id": "This sale is already settled"},
        )

    holder = await get_itopup_balance(
        db, house_id, sale.employee_id, for_update=True
    )
    balance_before = money(holder.balance if holder else 0)
    if sold_dec > balance_before:
        _error(
            400,
            "INSUFFICIENT_ITOPUP",
            "Insufficient iTopUp balance",
            {"itopup_sold": f"Available {balance_before}"},
        )
    remaining = money(balance_before - sold_dec)
    if returned_dec > remaining:
        _error(
            422,
            "VALIDATION_ERROR",
            "Returned amount cannot exceed the remaining balance",
            {"itopup_returned": f"At most {remaining}"},
        )

    shortage = money(remaining - returned_dec)
    settlement = ITopUpDailySettlement(
        house_id=house_id,
        employee_id=sale.employee_id,
        sale_id=sale.id,
        business_date=sale.business_date,
        sold_amount=sold_dec,
        returned_amount=returned_dec,
        balance_before_return=remaining,
        shortage_amount=shortage,
        status="shortage" if shortage > 0 else "settled",
        notes=notes,
        settled_by=user_id,
        settled_at=now_naive(),
    )
    db.add(settlement)
    await db.flush()

    if sold_dec > 0:
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=sale.employee_id,
            amount=-sold_dec,
            movement_type="sale",
            reference_type="field_sale",
            reference_id=sale.id,
            reason=f"iTopUp sold on {sale.sale_no}",
            user_id=user_id,
        )
    if returned_dec > 0:
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=sale.employee_id,
            amount=-returned_dec,
            movement_type="transfer_out",
            reference_type="itopup_settlement",
            reference_id=settlement.id,
            reason="Day-end iTopUp return",
            user_id=user_id,
        )
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=None,
            amount=returned_dec,
            movement_type="transfer_in",
            reference_type="itopup_settlement",
            reference_id=settlement.id,
            reason="Day-end iTopUp return",
            user_id=user_id,
        )
        db.add(
            ITopUpTransfer(
                house_id=house_id,
                from_employee_id=sale.employee_id,
                to_employee_id=None,
                amount=returned_dec,
                movement="evening",
                business_date=sale.business_date,
                reference_type="field_sale",
                reference_id=sale.id,
                notes=notes,
                created_by=user_id,
            )
        )
    if shortage > 0:
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=sale.employee_id,
            amount=-shortage,
            movement_type="adjustment",
            reference_type="itopup_settlement",
            reference_id=settlement.id,
            reason="iTopUp shortage carried as debt",
            user_id=user_id,
        )

    await db.flush()
    return settlement


async def cashbook(db: AsyncSession, *, house_id: int, business_date: date) -> dict:
    account = await get_default_cash_account(db, house_id)
    prior = (
        await db.execute(
            select(
                func.coalesce(func.sum(CashTransaction.amount), 0)
            ).where(
                CashTransaction.house_id == house_id,
                CashTransaction.account_id == account.id,
                CashTransaction.business_date < business_date,
                CashTransaction.is_deleted.is_(False),
                CashTransaction.direction == "in",
            )
        )
    ).scalar() or 0
    prior_out = (
        await db.execute(
            select(func.coalesce(func.sum(CashTransaction.amount), 0)).where(
                CashTransaction.house_id == house_id,
                CashTransaction.account_id == account.id,
                CashTransaction.business_date < business_date,
                CashTransaction.is_deleted.is_(False),
                CashTransaction.direction == "out",
            )
        )
    ).scalar() or 0
    opening = money(account.opening_balance) + money(prior) - money(prior_out)

    rows = list(
        (
            await db.execute(
                select(CashTransaction)
                .where(
                    CashTransaction.house_id == house_id,
                    CashTransaction.account_id == account.id,
                    CashTransaction.business_date == business_date,
                    CashTransaction.is_deleted.is_(False),
                )
                .order_by(CashTransaction.id)
            )
        )
        .scalars()
        .all()
    )
    cash_in = sum((money(tx.amount) for tx in rows if tx.direction == "in"), Decimal("0"))
    cash_out = sum((money(tx.amount) for tx in rows if tx.direction == "out"), Decimal("0"))
    expected = opening + cash_in - cash_out

    closing = (
        await db.execute(
            select(DailyClosing).where(
                DailyClosing.house_id == house_id,
                DailyClosing.business_date == business_date,
            )
        )
    ).scalar_one_or_none()

    return {
        "business_date": business_date.isoformat(),
        "account": {"id": account.id, "name": account.name},
        "opening_cash": float(opening),
        "cash_in": float(cash_in),
        "cash_out": float(cash_out),
        "expected_cash": float(expected),
        "counted_cash": float(closing.counted_cash) if closing else None,
        "difference": float(closing.difference) if closing else None,
        "closing_status": closing.status if closing else None,
        "transactions": [
            {
                "id": tx.id,
                "direction": tx.direction,
                "amount": float(tx.amount),
                "source_type": tx.source_type,
                "source_id": tx.source_id,
                "reference": tx.reference,
                "description": tx.description,
                "reversal_of": tx.reversal_of,
                "created_at": tx.created_at.isoformat() if tx.created_at else None,
            }
            for tx in rows
        ],
    }


# --------------------------------------------------------------------------- #
# daily closing
# --------------------------------------------------------------------------- #
async def _snapshots(db: AsyncSession, house_id: int) -> Tuple[dict, list, list]:
    balance_rows = (
        await db.execute(
            select(StockBalance.location_key, func.sum(StockBalance.quantity))
            .where(StockBalance.house_id == house_id)
            .group_by(StockBalance.location_key)
        )
    ).all()
    stock = {"available": 0, "assigned": 0, "quarantine": 0}
    for location_key, quantity in balance_rows:
        quantity = int(quantity or 0)
        key = str(location_key or "")
        if key == "house":
            stock["available"] += quantity
        elif key == "quarantine":
            stock["quarantine"] += quantity
        elif key.startswith("employee:"):
            stock["assigned"] += quantity

    employee_rows = (
        await db.execute(
            select(
                StockBalance.employee_id,
                StockBalance.location_key,
                func.sum(StockBalance.quantity),
            )
            .where(
                StockBalance.house_id == house_id,
                StockBalance.employee_id.is_not(None),
            )
            .group_by(StockBalance.employee_id, StockBalance.location_key)
        )
    ).all()
    by_employee: dict[int, dict] = {}
    for emp_id, location_key, quantity in employee_rows:
        quantity = int(quantity or 0)
        key = str(location_key or "")
        row = by_employee.setdefault(
            emp_id,
            {"employee_id": emp_id, "assigned": 0, "damaged": 0, "replacement": 0},
        )
        if key.startswith("employee_damaged:"):
            row["damaged"] += quantity
        elif key.startswith("employee_replacement:"):
            row["replacement"] += quantity
        elif key.startswith("employee:"):
            row["assigned"] += quantity
    employee_ids = list(by_employee.keys())
    employees = {}
    if employee_ids:
        employees = {
            emp.id: emp.employee_name
            for emp in (
                await db.execute(select(Employee).where(Employee.id.in_(employee_ids)))
            ).scalars().all()
        }
    employee_snapshot = [
        {
            "employee_id": row["employee_id"],
            "employee_name": employees.get(row["employee_id"]),
            "assigned": row["assigned"],
            "damaged": row["damaged"],
            "replacement": row["replacement"],
        }
        for row in by_employee.values()
    ]

    topup_rows = (
        await db.execute(
            select(ITopUpBalance.employee_id, ITopUpBalance.balance).where(
                ITopUpBalance.house_id == house_id
            )
        )
    ).all()
    topup_snapshot = [
        {"employee_id": emp_id, "balance": float(balance)} for emp_id, balance in topup_rows
    ]
    return stock, employee_snapshot, topup_snapshot


async def submit_closing(db: AsyncSession, *, house_id: int, user_id: Optional[int], data) -> DailyClosing:
    business_date = resolve_business_date(data.business_date)
    book = await cashbook(db, house_id=house_id, business_date=business_date)
    existing = (
        await db.execute(
            select(DailyClosing).where(
                DailyClosing.house_id == house_id,
                DailyClosing.business_date == business_date,
            )
        )
    ).scalar_one_or_none()
    if existing and existing.status == "approved":
        _error(409, "DATE_CLOSED", "This date is already closed and approved")

    stock, employees, topup = await _snapshots(db, house_id)
    expected = money(book["expected_cash"])
    counted = money(data.counted_cash)
    closing = existing or DailyClosing(house_id=house_id, business_date=business_date)
    closing.status = "submitted"
    closing.opening_cash = money(book["opening_cash"])
    closing.cash_in = money(book["cash_in"])
    closing.cash_out = money(book["cash_out"])
    closing.expected_cash = expected
    closing.counted_cash = counted
    closing.difference = counted - expected
    closing.stock_snapshot = stock
    closing.employee_snapshot = employees
    closing.topup_snapshot = topup
    closing.notes = data.notes
    closing.submitted_by = user_id
    closing.submitted_at = now_naive()
    if existing is None:
        db.add(closing)
    await db.flush()
    return closing


async def approve_closing(db: AsyncSession, *, house_id: int, closing_id: int, user_id: Optional[int]) -> DailyClosing:
    closing = await _get_closing(db, house_id, closing_id)
    if closing.status != "submitted":
        _error(400, "INVALID_STATUS", "Only a submitted closing can be approved")
    closing.status = "approved"
    closing.approved_by = user_id
    closing.approved_at = now_naive()
    await db.flush()
    return closing


async def reopen_closing(
    db: AsyncSession, *, house_id: int, closing_id: int, user_id: Optional[int], reason: str
) -> DailyClosing:
    closing = await _get_closing(db, house_id, closing_id)
    if closing.status != "approved":
        _error(400, "INVALID_STATUS", "Only an approved closing can be reopened")
    closing.status = "reopened"
    closing.reopened_by = user_id
    closing.reopened_at = now_naive()
    closing.reopen_reason = reason.strip()
    await db.flush()
    return closing


async def _get_closing(db: AsyncSession, house_id: int, closing_id: int) -> DailyClosing:
    closing = (
        await db.execute(
            select(DailyClosing).where(
                DailyClosing.id == closing_id, DailyClosing.house_id == house_id
            )
        )
    ).scalar_one_or_none()
    if not closing:
        _error(404, "NOT_FOUND", "Daily closing not found")
    return closing


async def list_closings(
    db: AsyncSession,
    *,
    house_id: int,
    status: Optional[str] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    page: Optional[int] = None,
    per_page: Optional[int] = None,
) -> Tuple[List[DailyClosing], int]:
    filters = [DailyClosing.house_id == house_id]
    if status:
        filters.append(DailyClosing.status == status)
    if date_from:
        filters.append(DailyClosing.business_date >= date_from)
    if date_to:
        filters.append(DailyClosing.business_date <= date_to)

    total = (
        await db.execute(select(func.count(DailyClosing.id)).where(*filters))
    ).scalar() or 0
    stmt = (
        select(DailyClosing)
        .where(*filters)
        .order_by(DailyClosing.business_date.desc())
    )
    if page and per_page:
        stmt = stmt.offset((page - 1) * per_page).limit(per_page)
    rows = list((await db.execute(stmt)).scalars().all())
    return rows, total


# --------------------------------------------------------------------------- #
# iTopUp daily entries
# --------------------------------------------------------------------------- #
async def create_topup_entry(db: AsyncSession, *, house_id: int, user_id: Optional[int], data) -> TopupEntry:
    business_date = resolve_business_date(data.business_date)
    await assert_date_open(db, house_id, business_date)
    if data.employee_id:
        employee = await db.get(Employee, data.employee_id)
        if not employee or employee.house_id != house_id:
            _error(404, "NOT_FOUND", "Employee not found in this house", {"employee_id": "Invalid employee"})

    raw = money(data.amount)
    if data.entry_type in ("usage", "return") and raw <= 0:
        _error(400, "VALIDATION_ERROR", "Amount must be greater than zero", {"amount": "Amount must be greater than zero"})
    if data.entry_type == "adjustment" and raw == 0:
        _error(400, "VALIDATION_ERROR", "Adjustment amount cannot be zero", {"amount": "Adjustment amount cannot be zero"})

    signed = raw if data.entry_type == "adjustment" else -raw
    entry = TopupEntry(
        house_id=house_id,
        employee_id=data.employee_id,
        business_date=business_date,
        entry_type=data.entry_type,
        amount=raw,
        reference=data.reference,
        report_source=data.report_source,
        notes=data.notes,
        created_by=user_id,
    )
    db.add(entry)
    await db.flush()
    await apply_itopup_change(
        db,
        house_id=house_id,
        employee_id=data.employee_id,
        amount=float(signed),
        movement_type=data.entry_type,
        reference_type="topup_entry",
        reference_id=entry.id,
        reason=data.reference,
        user_id=user_id,
    )
    await db.flush()
    return entry


async def verify_topup_entry(
    db: AsyncSession, *, house_id: int, entry_id: int, user_id: Optional[int], verified_amount, notes: Optional[str] = None
) -> TopupEntry:
    entry = (
        await db.execute(
            select(TopupEntry).where(TopupEntry.id == entry_id, TopupEntry.house_id == house_id)
        )
    ).scalar_one_or_none()
    if not entry:
        _error(404, "NOT_FOUND", "iTopUp entry not found")
    verified = money(verified_amount)
    entry.is_verified = True
    entry.verified_amount = verified
    entry.discrepancy = verified - money(entry.amount)
    entry.verified_by = user_id
    entry.verified_at = now_naive()
    if notes:
        entry.notes = notes
    await db.flush()
    return entry


async def topup_reconciliation(db: AsyncSession, *, house_id: int, business_date: date) -> dict:
    # Daily entries carry the business date (the ledger only has created_at), so
    # the per-holder reconciliation is built from `topup_entries`.
    rows = (
        await db.execute(
            select(
                TopupEntry.employee_id,
                TopupEntry.entry_type,
                func.coalesce(func.sum(TopupEntry.amount), 0),
                func.count(TopupEntry.id),
            )
            .where(
                TopupEntry.house_id == house_id,
                TopupEntry.business_date == business_date,
                TopupEntry.is_deleted.is_(False),
            )
            .group_by(TopupEntry.employee_id, TopupEntry.entry_type)
        )
    ).all()

    balances = {
        emp_id: money(balance)
        for emp_id, balance in (
            await db.execute(
                select(ITopUpBalance.employee_id, ITopUpBalance.balance).where(
                    ITopUpBalance.house_id == house_id
                )
            )
        ).all()
    }
    employee_ids = [row[0] for row in rows if row[0] is not None]
    employees = {}
    if employee_ids:
        employees = {
            emp.id: emp.employee_name
            for emp in (
                await db.execute(select(Employee).where(Employee.id.in_(employee_ids)))
            ).scalars().all()
        }

    per_holder: dict = {}

    def entry(emp_id):
        return per_holder.setdefault(
            emp_id,
            {
                "employee_id": emp_id,
                "employee_name": employees.get(emp_id) if emp_id else "Mother SIM",
                "received": 0.0,
                "used": 0.0,
                "returned": 0.0,
                "adjustment": 0.0,
                "closing_balance": float(balances.get(emp_id, 0)),
            },
        )

    for emp_id, movement, total, _count in rows:
        holder = entry(emp_id)
        value = float(total)
        if movement == "usage":
            holder["used"] += abs(value)
        elif movement == "return":
            holder["returned"] += abs(value)
        elif movement == "adjustment":
            holder["adjustment"] += value

    for holder in per_holder.values():
        opening = (
            holder["closing_balance"]
            - holder["received"]
            - holder["adjustment"]
            + holder["used"]
            + holder["returned"]
        )
        holder["opening_balance"] = round(opening, 2)
        holder["expected_closing"] = round(
            opening + holder["received"] + holder["adjustment"] - holder["used"] - holder["returned"],
            2,
        )

    entries = list(
        (
            await db.execute(
                select(TopupEntry)
                .options(selectinload(TopupEntry.employee))
                .where(
                    TopupEntry.house_id == house_id,
                    TopupEntry.business_date == business_date,
                    TopupEntry.is_deleted.is_(False),
                )
                .order_by(TopupEntry.id)
            )
        )
        .scalars()
        .all()
    )

    return {
        "business_date": business_date.isoformat(),
        "holders": sorted(per_holder.values(), key=lambda row: (row["employee_id"] is not None, row["employee_id"] or 0)),
        "entries": [
            {
                "id": entry.id,
                "employee_id": entry.employee_id,
                "employee_name": getattr(entry.employee, "employee_name", None) or "Mother SIM",
                "entry_type": entry.entry_type,
                "amount": float(entry.amount),
                "reference": entry.reference,
                "report_source": entry.report_source,
                "is_verified": entry.is_verified,
                "verified_amount": float(entry.verified_amount) if entry.verified_amount is not None else None,
                "discrepancy": float(entry.discrepancy or 0),
                "notes": entry.notes,
            }
            for entry in entries
        ],
    }


async def itopup_cycle(
    db: AsyncSession, *, house_id: int, business_date: date
) -> dict:
    is_today = business_date == now_naive().date()
    issued_rows = (
        await db.execute(
            select(
                StockDocument.employee_id,
                func.coalesce(func.sum(StockDocument.itopup_amount), 0),
            )
            .where(
                StockDocument.house_id == house_id,
                StockDocument.document_type == "issue",
                StockDocument.business_date == business_date,
                StockDocument.is_deleted.is_(False),
                StockDocument.employee_id.is_not(None),
            )
            .group_by(StockDocument.employee_id)
        )
    ).all()
    issued = {employee_id: money(total) for employee_id, total in issued_rows}

    settlements = (
        await db.execute(
            select(ITopUpDailySettlement)
            .options(
                selectinload(ITopUpDailySettlement.sale),
                selectinload(ITopUpDailySettlement.employee),
            )
            .where(
                ITopUpDailySettlement.house_id == house_id,
                ITopUpDailySettlement.business_date == business_date,
                ITopUpDailySettlement.status != "voided",
            )
            .order_by(ITopUpDailySettlement.id)
        )
    ).scalars().all()
    voided_settlements = (
        await db.execute(
            select(ITopUpDailySettlement)
            .options(
                selectinload(ITopUpDailySettlement.sale),
                selectinload(ITopUpDailySettlement.employee),
            )
            .where(
                ITopUpDailySettlement.house_id == house_id,
                ITopUpDailySettlement.business_date == business_date,
                ITopUpDailySettlement.status == "voided",
            )
            .order_by(ITopUpDailySettlement.id)
        )
    ).scalars().all()

    recovered_map = {
        settlement_id: money(total)
        for settlement_id, total in (
            await db.execute(
                select(
                    ITopUpShortageRecovery.settlement_id,
                    func.coalesce(func.sum(ITopUpShortageRecovery.amount), 0),
                )
                .where(ITopUpShortageRecovery.house_id == house_id)
                .group_by(ITopUpShortageRecovery.settlement_id)
            )
        ).all()
    }
    balances = {
        employee_id: money(balance)
        for employee_id, balance in (
            await db.execute(
                select(ITopUpBalance.employee_id, ITopUpBalance.balance).where(
                    ITopUpBalance.house_id == house_id
                )
            )
        ).all()
    }
    last_ledger = {
        employee_id: last_id
        for employee_id, last_id in (
            await db.execute(
                select(
                    ITopUpBalanceLedger.employee_id,
                    func.max(ITopUpBalanceLedger.id),
                )
                .where(
                    ITopUpBalanceLedger.house_id == house_id,
                    ITopUpBalanceLedger.employee_id.is_not(None),
                )
                .group_by(ITopUpBalanceLedger.employee_id)
            )
        ).all()
    }
    settlement_anchors = {
        (reference_type, reference_id, employee_id): last_id
        for reference_type, reference_id, employee_id, last_id in (
            await db.execute(
                select(
                    ITopUpBalanceLedger.reference_type,
                    ITopUpBalanceLedger.reference_id,
                    ITopUpBalanceLedger.employee_id,
                    func.max(ITopUpBalanceLedger.id),
                )
                .where(
                    ITopUpBalanceLedger.house_id == house_id,
                    or_(
                        ITopUpBalanceLedger.reference_type == "itopup_settlement",
                        ITopUpBalanceLedger.reference_type == "field_sale",
                    ),
                )
                .group_by(
                    ITopUpBalanceLedger.reference_type,
                    ITopUpBalanceLedger.reference_id,
                    ITopUpBalanceLedger.employee_id,
                )
            )
        ).all()
    }

    employee_ids = set(issued) | {
        settlement.employee_id
        for settlement in [*settlements, *voided_settlements]
    }
    if is_today:
        employee_ids |= {
            employee_id
            for employee_id, balance in balances.items()
            if employee_id is not None and balance != 0
        }
    employees = {}
    if employee_ids:
        employees = {
            employee.id: employee
            for employee in (
                await db.execute(
                    select(Employee).where(
                        Employee.house_id == house_id,
                        Employee.id.in_(employee_ids),
                    )
                )
            ).scalars().all()
        }

    holders: dict[int, dict] = {}
    for employee_id in employee_ids:
        employee = employees.get(employee_id)
        holders[employee_id] = {
            "employee_id": employee_id,
            "employee_name": getattr(employee, "employee_name", None),
            "employee_type": getattr(employee, "employee_type", None),
            "issued": 0.0,
            "sold": 0.0,
            "returned": 0.0,
            "shortage": 0.0,
            "settlements": 0,
            "balance": float(balances.get(employee_id, 0)) if is_today else None,
            "last_settlement_at": None,
        }
    for employee_id, total in issued.items():
        holders[employee_id]["issued"] = float(total)
    for settlement in settlements:
        row = holders[settlement.employee_id]
        row["sold"] += float(settlement.sold_amount or 0)
        row["returned"] += float(settlement.returned_amount or 0)
        row["shortage"] += float(settlement.shortage_amount or 0)
        row["settlements"] += 1
        settled_at = (
            settlement.settled_at.isoformat() if settlement.settled_at else None
        )
        if settled_at and (
            row["last_settlement_at"] is None
            or settled_at > row["last_settlement_at"]
        ):
            row["last_settlement_at"] = settled_at

    def can_void(settlement: ITopUpDailySettlement) -> bool:
        anchors = (
            settlement_anchors.get(
                (
                    "itopup_settlement",
                    settlement.id,
                    settlement.employee_id,
                )
            ),
            settlement_anchors.get(
                ("field_sale", settlement.sale_id, settlement.employee_id)
            ),
        )
        anchor = max((value for value in anchors if value is not None), default=None)
        return (
            anchor is not None
            and last_ledger.get(settlement.employee_id) == anchor
        )

    settlement_rows = [
        {
            "id": settlement.id,
            "sale_id": settlement.sale_id,
            "sale_no": getattr(settlement.sale, "sale_no", None),
            "employee_id": settlement.employee_id,
            "employee_name": getattr(settlement.employee, "employee_name", None),
            "business_date": settlement.business_date.isoformat(),
            "sold": float(settlement.sold_amount or 0),
            "returned": float(settlement.returned_amount or 0),
            "balance_before_return": float(
                settlement.balance_before_return or 0
            ),
            "shortage": float(settlement.shortage_amount or 0),
            "recovered": float(recovered_map.get(settlement.id, 0)),
            "remaining": float(
                money(
                    money(settlement.shortage_amount)
                    - recovered_map.get(settlement.id, 0)
                )
            ),
            "status": settlement.status,
            "settled_at": (
                settlement.settled_at.isoformat()
                if settlement.settled_at
                else None
            ),
            "settled_by": settlement.settled_by,
            "can_void": can_void(settlement),
        }
        for settlement in settlements
    ]
    settlement_rows.extend(
        {
            "id": settlement.id,
            "sale_id": settlement.sale_id,
            "sale_no": getattr(settlement.sale, "sale_no", None),
            "employee_id": settlement.employee_id,
            "employee_name": getattr(settlement.employee, "employee_name", None),
            "business_date": settlement.business_date.isoformat(),
            "sold": float(settlement.sold_amount or 0),
            "returned": float(settlement.returned_amount or 0),
            "balance_before_return": float(
                settlement.balance_before_return or 0
            ),
            "shortage": float(settlement.shortage_amount or 0),
            "recovered": float(recovered_map.get(settlement.id, 0)),
            "remaining": float(
                money(
                    money(settlement.shortage_amount)
                    - recovered_map.get(settlement.id, 0)
                )
            ),
            "status": settlement.status,
            "settled_at": (
                settlement.settled_at.isoformat()
                if settlement.settled_at
                else None
            ),
            "settled_by": settlement.settled_by,
            "can_void": False,
        }
        for settlement in voided_settlements
    )
    settlement_rows.sort(key=lambda row: row["id"])

    return {
        "business_date": business_date.isoformat(),
        "is_today": is_today,
        "mother_sim_balance": (
            float(balances.get(None, 0)) if is_today else None
        ),
        "summary": {
            "issued": float(sum(issued.values(), Decimal("0.00"))),
            "sold": float(
                sum(
                    (money(settlement.sold_amount) for settlement in settlements),
                    Decimal("0.00"),
                )
            ),
            "returned": float(
                sum(
                    (money(settlement.returned_amount) for settlement in settlements),
                    Decimal("0.00"),
                )
            ),
            "shortage": float(
                sum(
                    (money(settlement.shortage_amount) for settlement in settlements),
                    Decimal("0.00"),
                )
            ),
        },
        "holders": [holders[key] for key in sorted(holders)],
        "settlements": settlement_rows,
    }


async def list_itopup_shortages(
    db: AsyncSession, *, house_id: int, status: str = "open"
) -> dict:
    stmt = (
        select(ITopUpDailySettlement)
        .options(selectinload(ITopUpDailySettlement.employee))
        .where(
            ITopUpDailySettlement.house_id == house_id,
            ITopUpDailySettlement.shortage_amount > 0,
            ITopUpDailySettlement.status != "voided",
        )
        .order_by(
            ITopUpDailySettlement.business_date.desc(),
            ITopUpDailySettlement.id.desc(),
        )
    )
    if status == "open":
        stmt = stmt.where(ITopUpDailySettlement.status == "shortage")
    elif status == "recovered":
        stmt = stmt.where(ITopUpDailySettlement.status == "recovered")
    elif status != "all":
        _error(
            422,
            "VALIDATION_ERROR",
            "Unknown shortage status",
            {"status": "Use open, recovered or all"},
        )

    settlements = (await db.execute(stmt)).scalars().all()
    recovered_map = {
        settlement_id: money(total)
        for settlement_id, total in (
            await db.execute(
                select(
                    ITopUpShortageRecovery.settlement_id,
                    func.coalesce(func.sum(ITopUpShortageRecovery.amount), 0),
                )
                .where(ITopUpShortageRecovery.house_id == house_id)
                .group_by(ITopUpShortageRecovery.settlement_id)
            )
        ).all()
    }
    items = [
        {
            "id": settlement.id,
            "business_date": settlement.business_date.isoformat(),
            "employee_id": settlement.employee_id,
            "employee_name": getattr(settlement.employee, "employee_name", None),
            "shortage": float(settlement.shortage_amount or 0),
            "recovered": float(recovered_map.get(settlement.id, 0)),
            "remaining": float(
                money(
                    money(settlement.shortage_amount)
                    - recovered_map.get(settlement.id, 0)
                )
            ),
            "status": settlement.status,
            "settled_at": (
                settlement.settled_at.isoformat()
                if settlement.settled_at
                else None
            ),
        }
        for settlement in settlements
    ]
    return {
        "items": items,
        "totals": {
            key: float(sum((money(item[key]) for item in items), Decimal("0.00")))
            for key in ("shortage", "recovered", "remaining")
        },
    }


async def recover_itopup_shortage(
    db: AsyncSession,
    *,
    house_id: int,
    settlement_id: int,
    amount: Decimal,
    note: Optional[str],
    user_id: Optional[int],
) -> dict:
    settlement = (
        await db.execute(
            select(ITopUpDailySettlement)
            .where(
                ITopUpDailySettlement.id == settlement_id,
                ITopUpDailySettlement.house_id == house_id,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if settlement is None:
        _error(404, "NOT_FOUND", "iTopUp settlement not found")
    if settlement.status == "voided" or money(settlement.shortage_amount) <= 0:
        _error(409, "NO_SHORTAGE", "This settlement has no recoverable shortage")

    recovery_amount = money(amount)
    if recovery_amount <= 0:
        _error(
            422,
            "VALIDATION_ERROR",
            "Recovery amount must be at least 0.01",
            {"amount": "Enter an amount of at least 0.01"},
        )
    recovered = money(
        (
            await db.execute(
                select(func.coalesce(func.sum(ITopUpShortageRecovery.amount), 0))
                .where(
                    ITopUpShortageRecovery.house_id == house_id,
                    ITopUpShortageRecovery.settlement_id == settlement_id,
                )
            )
        ).scalar()
    )
    remaining = money(money(settlement.shortage_amount) - recovered)
    if recovery_amount > remaining:
        _error(
            422,
            "RECOVERY_EXCEEDS_SHORTAGE",
            "Recovery amount exceeds the remaining shortage",
            {"amount": f"At most {remaining}"},
        )

    recovery = ITopUpShortageRecovery(
        house_id=house_id,
        settlement_id=settlement_id,
        amount=recovery_amount,
        note=note,
        created_by=user_id,
    )
    db.add(recovery)
    new_recovered = money(recovered + recovery_amount)
    if new_recovered >= money(settlement.shortage_amount):
        settlement.status = "recovered"
    await db.flush()
    return {
        "id": settlement.id,
        "status": settlement.status,
        "shortage": float(money(settlement.shortage_amount)),
        "recovered": float(new_recovered),
        "remaining": float(
            money(money(settlement.shortage_amount) - new_recovered)
        ),
    }


async def void_itopup_settlement(
    db: AsyncSession,
    *,
    house_id: int,
    settlement_id: int,
    reason: str,
    user_id: Optional[int],
) -> ITopUpDailySettlement:
    settlement = (
        await db.execute(
            select(ITopUpDailySettlement)
            .where(
                ITopUpDailySettlement.id == settlement_id,
                ITopUpDailySettlement.house_id == house_id,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if settlement is None:
        _error(404, "NOT_FOUND", "iTopUp settlement not found")
    if settlement.status == "voided":
        _error(409, "ALREADY_VOIDED", "This settlement is already voided")
    if settlement.status not in {"settled", "shortage", "recovered"}:
        _error(409, "INVALID_SETTLEMENT_STATUS", "This settlement cannot be voided")

    await get_itopup_balance(
        db, house_id, settlement.employee_id, for_update=True
    )
    settlement_anchor = (
        await db.execute(
            select(func.max(ITopUpBalanceLedger.id)).where(
                ITopUpBalanceLedger.house_id == house_id,
                ITopUpBalanceLedger.employee_id == settlement.employee_id,
                or_(
                    and_(
                        ITopUpBalanceLedger.reference_type == "itopup_settlement",
                        ITopUpBalanceLedger.reference_id == settlement.id,
                    ),
                    and_(
                        ITopUpBalanceLedger.reference_type == "field_sale",
                        ITopUpBalanceLedger.reference_id == settlement.sale_id,
                    ),
                ),
            )
        )
    ).scalar()
    latest_ledger = (
        await db.execute(
            select(func.max(ITopUpBalanceLedger.id)).where(
                ITopUpBalanceLedger.house_id == house_id,
                ITopUpBalanceLedger.employee_id == settlement.employee_id,
            )
        )
    ).scalar()
    if settlement_anchor is None or latest_ledger != settlement_anchor:
        _error(
            409,
            "SETTLEMENT_LOCKED",
            "Cannot void a settlement after later iTopUp activity",
        )

    reference_type = "itopup_settlement_void"
    if settlement.sold_amount:
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=settlement.employee_id,
            amount=money(settlement.sold_amount),
            movement_type="sale",
            reference_type=reference_type,
            reference_id=settlement.id,
            reason=f"Void sale {settlement.sale_id}: {reason}",
            user_id=user_id,
        )
    if settlement.returned_amount:
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=None,
            amount=-money(settlement.returned_amount),
            movement_type="transfer_out",
            reference_type=reference_type,
            reference_id=settlement.id,
            reason=f"Reverse returned iTopUp: {reason}",
            user_id=user_id,
        )
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=settlement.employee_id,
            amount=money(settlement.returned_amount),
            movement_type="transfer_in",
            reference_type=reference_type,
            reference_id=settlement.id,
            reason=f"Reverse returned iTopUp: {reason}",
            user_id=user_id,
        )
    if settlement.shortage_amount:
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=settlement.employee_id,
            amount=money(settlement.shortage_amount),
            movement_type="adjustment",
            reference_type=reference_type,
            reference_id=settlement.id,
            reason=f"Reverse iTopUp shortage: {reason}",
            user_id=user_id,
        )

    settlement.status = "voided"
    settlement.voided_by = user_id
    settlement.voided_at = now_naive()
    settlement.void_reason = reason
    await db.flush()
    return settlement


def expense_filters(
    *,
    house_id: int,
    status: Optional[str] = None,
    source: Optional[str] = None,
    search: Optional[str] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> list:
    filters = [Expense.house_id == house_id, Expense.is_deleted.is_(False)]
    if status:
        filters.append(Expense.status == status)
    if source:
        filters.append(Expense.source == source)
    if search:
        filters.append(Expense.description.ilike(f"%{search.strip()}%"))
    if date_from:
        filters.append(Expense.business_date >= date_from)
    if date_to:
        filters.append(Expense.business_date <= date_to)
    return filters


async def list_expenses(
    db: AsyncSession,
    *,
    house_id: int,
    page: int,
    per_page: int,
    status: Optional[str] = None,
    source: Optional[str] = None,
    search: Optional[str] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> Tuple[List[Expense], int]:
    filters = expense_filters(
        house_id=house_id,
        status=status,
        source=source,
        search=search,
        date_from=date_from,
        date_to=date_to,
    )
    total = (await db.execute(select(func.count(Expense.id)).where(*filters))).scalar() or 0
    rows = list(
        (
            await db.execute(
                select(Expense)
                .options(selectinload(Expense.category), selectinload(Expense.employee))
                .where(*filters)
                .order_by(Expense.id.desc())
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    return rows, total


async def expense_summary(
    db: AsyncSession,
    *,
    house_id: int,
    status: Optional[str] = None,
    source: Optional[str] = None,
    search: Optional[str] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> dict:
    filters = expense_filters(
        house_id=house_id,
        status=status,
        source=source,
        search=search,
        date_from=date_from,
        date_to=date_to,
    )
    grouped = (
        await db.execute(
            select(
                Expense.status,
                func.count(Expense.id),
                func.coalesce(func.sum(Expense.amount), 0),
            )
            .where(*filters)
            .group_by(Expense.status)
        )
    ).all()

    counts = {row[0]: int(row[1] or 0) for row in grouped}
    amounts = {row[0]: float(row[2] or 0) for row in grouped}
    total_count = sum(counts.values())
    total_amount = sum(amounts.values())
    return {
        "total": {"count": total_count, "amount": round(total_amount, 2)},
        "by_status": {
            name: {"count": counts.get(name, 0), "amount": round(amounts.get(name, 0.0), 2)}
            for name in EXPENSE_STATUSES
        },
    }


def receipt_filters(
    *,
    house_id: int,
    search: Optional[str] = None,
    payment_method: Optional[str] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> list:
    filters = [Receipt.house_id == house_id, Receipt.is_deleted.is_(False)]
    if search:
        pattern = f"%{search.strip()}%"
        filters.append(
            Receipt.receipt_type.ilike(pattern)
            | Receipt.source_name.ilike(pattern)
            | Receipt.related_party.ilike(pattern)
        )
    if payment_method:
        filters.append(Receipt.payment_method == payment_method)
    if date_from:
        filters.append(Receipt.business_date >= date_from)
    if date_to:
        filters.append(Receipt.business_date <= date_to)
    return filters


async def list_receipts(
    db: AsyncSession,
    *,
    house_id: int,
    page: int,
    per_page: int,
    search: Optional[str] = None,
    payment_method: Optional[str] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> Tuple[List[Receipt], int]:
    filters = receipt_filters(
        house_id=house_id,
        search=search,
        payment_method=payment_method,
        date_from=date_from,
        date_to=date_to,
    )
    total = (await db.execute(select(func.count(Receipt.id)).where(*filters))).scalar() or 0
    rows = list(
        (
            await db.execute(
                select(Receipt)
                .where(*filters)
                .order_by(Receipt.id.desc())
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    return rows, total


async def receipt_summary(
    db: AsyncSession,
    *,
    house_id: int,
    search: Optional[str] = None,
    payment_method: Optional[str] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> dict:
    filters = receipt_filters(
        house_id=house_id,
        search=search,
        payment_method=payment_method,
        date_from=date_from,
        date_to=date_to,
    )
    grouped = (
        await db.execute(
            select(
                Receipt.payment_method,
                func.count(Receipt.id),
                func.coalesce(func.sum(Receipt.amount), 0),
            )
            .where(*filters)
            .group_by(Receipt.payment_method)
        )
    ).all()

    counts = {row[0]: int(row[1] or 0) for row in grouped}
    amounts = {row[0]: float(row[2] or 0) for row in grouped}
    return {
        "total": {
            "count": sum(counts.values()),
            "amount": round(sum(amounts.values()), 2),
        },
        "by_method": {
            name: {"count": counts.get(name, 0), "amount": round(amounts.get(name, 0.0), 2)}
            for name in RECEIPT_METHODS
        },
    }


async def list_topup_transfers(
    db: AsyncSession,
    *,
    house_id: int,
    page: int,
    per_page: int,
) -> Tuple[List[dict], int]:
    base = select(ITopUpTransfer).where(
        ITopUpTransfer.house_id == house_id,
        ITopUpTransfer.is_deleted.is_(False),
    )
    total = (
        await db.execute(select(func.count()).select_from(base.subquery()))
    ).scalar() or 0
    rows = list(
        (
            await db.execute(
                base.order_by(ITopUpTransfer.id.desc())
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    employee_ids = {
        emp_id
        for row in rows
        for emp_id in (row.from_employee_id, row.to_employee_id)
        if emp_id is not None
    }
    names: dict = {}
    if employee_ids:
        names = {
            emp.id: emp.employee_name
            for emp in (
                await db.execute(select(Employee).where(Employee.id.in_(employee_ids)))
            ).scalars().all()
        }
    data = [
        {
            "id": row.id,
            "from_employee_id": row.from_employee_id,
            "from_employee_name": names.get(row.from_employee_id) or "Mother SIM",
            "to_employee_id": row.to_employee_id,
            "to_employee_name": names.get(row.to_employee_id) or "Mother SIM",
            "amount": float(row.amount or 0),
            "movement": row.movement,
            "notes": row.notes,
            "created_at": row.created_at.isoformat() if row.created_at else None,
        }
        for row in rows
    ]
    return data, total


# --------------------------------------------------------------------------- #
# iTopUp funding from lifting
# --------------------------------------------------------------------------- #
async def _credited_lifting_amounts(
    db: AsyncSession, *, house_id: int, lifting_ids: list[int]
) -> dict[int, Decimal]:
    """Sum the mother SIM ledger entries already booked for each lifting record."""
    if not lifting_ids:
        return {}
    rows = (
        await db.execute(
            select(
                ITopUpBalanceLedger.reference_id,
                func.coalesce(func.sum(ITopUpBalanceLedger.amount), 0),
            )
            .where(
                ITopUpBalanceLedger.house_id == house_id,
                ITopUpBalanceLedger.employee_id.is_(None),
                ITopUpBalanceLedger.reference_type == "lifting",
                ITopUpBalanceLedger.reference_id.in_(lifting_ids),
            )
            .group_by(ITopUpBalanceLedger.reference_id)
        )
    ).all()
    return {
        reference_id: money(total)
        for reference_id, total in rows
        if reference_id is not None
    }


def _lifting_status_value(status) -> str:
    return status.value if isinstance(status, LiftingStatus) else str(status)


async def list_itopup_lifting(
    db: AsyncSession, *, house_id: int, page: int, per_page: int
) -> Tuple[List[dict], int]:
    """List active lifting records with their credited and pending iTopUp amounts."""
    base = select(LiftingRecord).where(
        LiftingRecord.house_id == house_id,
        LiftingRecord.is_deleted.is_(False),
        LiftingRecord.status != LiftingStatus.CANCELLED,
    )
    total = (
        await db.execute(select(func.count()).select_from(base.subquery()))
    ).scalar() or 0
    rows = list(
        (
            await db.execute(
                base.order_by(
                    LiftingRecord.lifting_date.desc(), LiftingRecord.id.desc()
                )
                .offset((page - 1) * per_page)
                .limit(per_page)
            )
        )
        .scalars()
        .all()
    )
    credited = await _credited_lifting_amounts(
        db, house_id=house_id, lifting_ids=[row.id for row in rows]
    )
    data = []
    for row in rows:
        amount = money(row.itopup_amount)
        already = credited.get(row.id, Decimal("0.00"))
        data.append(
            {
                "id": row.id,
                "lifting_date": row.lifting_date.isoformat()
                if row.lifting_date
                else None,
                "status": _lifting_status_value(row.status),
                "total_bank_deposit": float(row.total_bank_deposit or 0),
                "total_lifting_amount": float(row.total_lifting_amount or 0),
                "itopup_amount": float(amount),
                "credited_amount": float(already),
                "pending_amount": float(max(amount - already, Decimal("0.00"))),
            }
        )
    return data, total


async def credit_itopup_from_lifting(
    db: AsyncSession,
    *,
    house_id: int,
    user_id: Optional[int],
    lifting_ids: List[int],
) -> dict:
    """Credit only the pending iTopUp amount of each lifting record to the mother SIM.

    Idempotent: the credited sum is recomputed after the mother-SIM balance row is
    locked, so a repeated or concurrent call cannot credit the same money twice.
    """
    ids = sorted({int(value) for value in lifting_ids})
    if not ids:
        _error(
            400,
            "VALIDATION_ERROR",
            "Select at least one lifting record",
            {"lifting_ids": "Select at least one lifting record"},
        )
    if len(ids) > 100:
        _error(
            400,
            "VALIDATION_ERROR",
            "Select at most 100 lifting records",
            {"lifting_ids": "At most 100 lifting records per request"},
        )

    # Lock the house row first so two concurrent credit requests in the same
    # house serialise before the mother-SIM balance row is created or read.
    await db.execute(
        select(House.id).where(House.id == house_id).with_for_update()
    )

    # Lock the mother SIM row so concurrent credit requests serialise
    # before they recompute the already-credited sums.
    holder = await get_itopup_balance(db, house_id, None, for_update=True)
    if holder is None:
        db.add(
            ITopUpBalance(
                house_id=house_id, employee_id=None, balance=Decimal("0.00")
            )
        )
        await db.flush()

    rows = list(
        (
            await db.execute(
                select(LiftingRecord)
                .where(
                    LiftingRecord.id.in_(ids),
                    LiftingRecord.house_id == house_id,
                    LiftingRecord.is_deleted.is_(False),
                    LiftingRecord.status != LiftingStatus.CANCELLED,
                )
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )
    if len(rows) != len(ids):
        _error(
            404,
            "NOT_FOUND",
            "One or more lifting records were not found",
            {"lifting_ids": "Invalid lifting selection"},
        )

    credited_map = await _credited_lifting_amounts(
        db, house_id=house_id, lifting_ids=ids
    )

    credited: List[dict] = []
    skipped: List[dict] = []
    total = Decimal("0.00")
    for record in sorted(rows, key=lambda row: (row.lifting_date, row.id)):
        amount = money(record.itopup_amount)
        already = credited_map.get(record.id, Decimal("0.00"))
        pending = amount - already
        if pending <= 0:
            skipped.append({"lifting_id": record.id, "pending": 0.0})
            continue
        await apply_itopup_change(
            db,
            house_id=house_id,
            employee_id=None,
            amount=float(pending),
            movement_type="lifting_in",
            reference_type="lifting",
            reference_id=record.id,
            reason=f"Lifting {record.lifting_date.isoformat()}"
            if record.lifting_date
            else "Lifting",
            user_id=user_id,
        )
        credited.append({"lifting_id": record.id, "amount": float(pending)})
        total += pending

    await db.flush()
    return {
        "credited_total": float(total),
        "credited": credited,
        "skipped": skipped,
    }
