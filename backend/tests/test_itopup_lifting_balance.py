"""iTopUp balance: manual add and crediting lifting records."""

from datetime import date
from decimal import Decimal

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.models.employee import Employee
from app.models.house import House
from app.models.itopup_balance import ITopUpBalance, ITopUpBalanceLedger
from app.models.lifting import LiftingRecord, LiftingStatus, PaymentMethod
from app.services import finance_service as svc

TODAY = date(2026, 10, 29)


@pytest.fixture
async def setup(db):
    house = House(code="TOPUP-H1", name="TopUp House", email="topup1@example.com")
    other = House(code="TOPUP-H2", name="Other TopUp House", email="topup2@example.com")
    db.add_all([house, other])
    await db.flush()

    rso = Employee(
        house_id=house.id,
        dms_code="TOPUP-RSO-1",
        employee_name="TopUp RSO",
        employee_type="rso",
        status="Active",
        employee_id="TOPUP-RSO-1",
    )
    db.add(rso)
    await db.commit()
    return {"house": house, "other": other, "rso": rso}


def _lifting(house_id: int, amount: float, **overrides) -> LiftingRecord:
    payload = dict(
        house_id=house_id,
        lifting_date=TODAY,
        payment_method=PaymentMethod.CASH,
        total_bank_deposit=0.0,
        total_lifting_amount=0.0,
        remaining_amount=amount,
        itopup_amount=amount,
        status=LiftingStatus.CONFIRMED,
    )
    payload.update(overrides)
    return LiftingRecord(**payload)


async def _balance(db, house_id: int, employee_id=None) -> Decimal:
    stmt = select(ITopUpBalance).where(
        ITopUpBalance.house_id == house_id,
        ITopUpBalance.employee_id.is_(None)
        if employee_id is None
        else ITopUpBalance.employee_id == employee_id,
    )
    holder = (await db.execute(stmt)).scalar_one_or_none()
    return Decimal(str(holder.balance)) if holder else Decimal("0")


async def test_list_itopup_lifting_reports_credited_and_pending(db, setup):
    house_id = setup["house"].id
    credited = _lifting(house_id, 1000.0)
    pending = _lifting(house_id, 500.0)
    deleted = _lifting(house_id, 700.0, is_deleted=True)
    cancelled = _lifting(house_id, 300.0, status=LiftingStatus.CANCELLED)
    db.add_all([credited, pending, deleted, cancelled])
    await db.flush()

    db.add(
        ITopUpBalanceLedger(
            house_id=house_id,
            employee_id=None,
            movement_type="lifting_in",
            amount=Decimal("1000.00"),
            balance_after=Decimal("1000.00"),
            reference_type="lifting",
            reference_id=credited.id,
        )
    )
    await db.commit()

    rows, total = await svc.list_itopup_lifting(
        db, house_id=house_id, page=1, per_page=20
    )

    assert total == 2
    by_id = {row["id"]: row for row in rows}
    assert by_id[credited.id]["credited_amount"] == 1000.0
    assert by_id[credited.id]["pending_amount"] == 0.0
    assert by_id[pending.id]["credited_amount"] == 0.0
    assert by_id[pending.id]["pending_amount"] == 500.0
    assert deleted.id not in by_id
    assert cancelled.id not in by_id


async def test_credit_itopup_from_lifting_only_credits_pending(db, setup):
    house_id = setup["house"].id
    credited = _lifting(house_id, 1000.0)
    pending = _lifting(house_id, 500.0)
    db.add_all([credited, pending])
    await db.flush()

    db.add(
        ITopUpBalanceLedger(
            house_id=house_id,
            employee_id=None,
            movement_type="lifting_in",
            amount=Decimal("1000.00"),
            balance_after=Decimal("1000.00"),
            reference_type="lifting",
            reference_id=credited.id,
        )
    )
    await db.commit()

    result = await svc.credit_itopup_from_lifting(
        db,
        house_id=house_id,
        user_id=1,
        lifting_ids=[credited.id, pending.id],
    )
    await db.commit()

    assert result["credited_total"] == 500.0
    assert [row["lifting_id"] for row in result["credited"]] == [pending.id]
    assert await _balance(db, house_id) == Decimal("500.00")

    ledger_rows = (
        await db.execute(
            select(ITopUpBalanceLedger).where(
                ITopUpBalanceLedger.house_id == house_id,
                ITopUpBalanceLedger.reference_type == "lifting",
                ITopUpBalanceLedger.reference_id == pending.id,
            )
        )
    ).scalars().all()
    assert len(ledger_rows) == 1
    assert ledger_rows[0].movement_type == "lifting_in"

    again = await svc.credit_itopup_from_lifting(
        db,
        house_id=house_id,
        user_id=1,
        lifting_ids=[credited.id, pending.id],
    )
    await db.commit()

    assert again["credited_total"] == 0.0
    assert await _balance(db, house_id) == Decimal("500.00")
    assert len(
        (
            await db.execute(
                select(ITopUpBalanceLedger).where(
                    ITopUpBalanceLedger.house_id == house_id,
                    ITopUpBalanceLedger.reference_type == "lifting",
                )
            )
        ).scalars().all()
    ) == 2


async def test_credit_itopup_from_lifting_rejects_other_house(db, setup):
    house_id = setup["house"].id
    foreign = _lifting(setup["other"].id, 400.0)
    db.add(foreign)
    await db.commit()

    with pytest.raises(HTTPException) as exc:
        await svc.credit_itopup_from_lifting(
            db, house_id=house_id, user_id=1, lifting_ids=[foreign.id]
        )
    assert exc.value.status_code == 404
    assert await _balance(db, house_id) == Decimal("0")


async def test_credit_itopup_from_lifting_rejects_too_many_ids(db, setup):
    with pytest.raises(HTTPException) as exc:
        await svc.credit_itopup_from_lifting(
            db,
            house_id=setup["house"].id,
            user_id=1,
            lifting_ids=list(range(1, 102)),
        )
    assert exc.value.status_code == 400
