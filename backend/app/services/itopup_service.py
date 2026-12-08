from datetime import date
from decimal import Decimal
from typing import Optional

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.itopup_balance import ITopUpBalance, ITopUpBalanceLedger, ITopUpTransfer


async def get_itopup_balance(
    db: AsyncSession,
    house_id: int,
    employee_id: Optional[int],
    for_update: bool = False,
) -> Optional[ITopUpBalance]:
    stmt = select(ITopUpBalance).where(ITopUpBalance.house_id == house_id)
    if employee_id is None:
        stmt = stmt.where(ITopUpBalance.employee_id.is_(None))
    else:
        stmt = stmt.where(ITopUpBalance.employee_id == employee_id)
    if for_update:
        stmt = stmt.with_for_update()
    result = await db.execute(stmt)
    return result.scalar_one_or_none()


async def apply_itopup_change(
    db: AsyncSession,
    *,
    house_id: int,
    employee_id: Optional[int],
    amount: float,
    movement_type: str,
    reference_type: Optional[str] = None,
    reference_id: Optional[int] = None,
    reason: Optional[str] = None,
    user_id: Optional[int] = None,
) -> ITopUpBalance:
    """Apply a signed monetary change to an iTopUp holder balance and append a ledger entry.

    amount > 0 increases balance, amount < 0 decreases. Raises 400 if it would go negative.
    """
    amount_dec = Decimal(str(amount)).quantize(Decimal("0.01"))
    holder = await get_itopup_balance(db, house_id, employee_id, for_update=True)

    if holder is None:
        if amount_dec < 0:
            raise HTTPException(status_code=400, detail="Insufficient iTopUp balance")
        holder = ITopUpBalance(house_id=house_id, employee_id=employee_id, balance=Decimal("0.00"))
        db.add(holder)
        await db.flush()

    new_balance = Decimal(str(holder.balance)) + amount_dec
    if new_balance < 0:
        raise HTTPException(status_code=400, detail="Insufficient iTopUp balance")
    holder.balance = new_balance

    db.add(ITopUpBalanceLedger(
        house_id=house_id,
        employee_id=employee_id,
        movement_type=movement_type,
        amount=amount_dec,
        balance_after=new_balance,
        reference_type=reference_type,
        reference_id=reference_id,
        reason=reason,
        created_by=user_id,
    ))
    await db.flush()
    return holder


async def assert_itopup_balance_available(
    db: AsyncSession, *, house_id: int, employee_id: Optional[int], amount: Decimal
) -> None:
    """Pre-flight check so a request fails before any voucher row is written."""
    amount_dec = Decimal(str(amount or 0)).quantize(Decimal("0.01"))
    if amount_dec <= 0:
        return
    holder = await get_itopup_balance(db, house_id, employee_id)
    available = Decimal(str(holder.balance)) if holder else Decimal("0.00")
    if available < amount_dec:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "INSUFFICIENT_ITOPUP",
                "message": "Insufficient iTopUp balance",
                "fields": {"itopup_amount": f"Available {available}"},
            },
        )


async def issue_itopup_to_employee(
    db: AsyncSession,
    *,
    house_id: int,
    employee_id: int,
    amount: Decimal,
    business_date: date,
    reference_type: Optional[str] = "stock_issue",
    reference_id: Optional[int] = None,
    user_id: Optional[int] = None,
    notes: Optional[str] = None,
) -> Optional[ITopUpTransfer]:
    """Move iTopUp money from the mother SIM to a holder and record the transfer.

    The same holder may be funded several times a day; each call appends its own
    transfer row and two ledger entries, so the morning issue is fully traceable.
    """
    amount_dec = Decimal(str(amount or 0)).quantize(Decimal("0.01"))
    if amount_dec <= 0:
        return None

    # Imported lazily: finance_service imports this module at load time.
    from app.services.finance_service import assert_date_open

    await assert_date_open(db, house_id, business_date)

    await apply_itopup_change(
        db,
        house_id=house_id,
        employee_id=None,
        amount=-amount_dec,
        movement_type="transfer_out",
        reference_type=reference_type,
        reference_id=reference_id,
        reason=notes,
        user_id=user_id,
    )
    await apply_itopup_change(
        db,
        house_id=house_id,
        employee_id=employee_id,
        amount=amount_dec,
        movement_type="transfer_in",
        reference_type=reference_type,
        reference_id=reference_id,
        reason=notes,
        user_id=user_id,
    )
    transfer = ITopUpTransfer(
        house_id=house_id,
        from_employee_id=None,
        to_employee_id=employee_id,
        amount=amount_dec,
        movement="morning",
        business_date=business_date,
        reference_type=reference_type,
        reference_id=reference_id,
        notes=notes,
        created_by=user_id,
    )
    db.add(transfer)
    await db.flush()
    return transfer
