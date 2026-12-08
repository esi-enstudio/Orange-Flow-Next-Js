# iTopUp Daily Cycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make iTopUp money flow an auditable daily cycle: issue mother SIM -> holder (many times a day), settle inside sale approval (sold + returned + shortage), carry the shortage forward as recoverable debt, and show the whole cycle on `/finance/itopup`.

**Architecture:** Extend the existing documents instead of new ones: `StockDocument.itopup_amount` carries the morning issue, `Sale.itopup_sold` / `Sale.itopup_returned` carry the evening numbers. A new `itopup_daily_settlements` row is created per approved sale inside the approval transaction, moving money through the existing `apply_itopup_change` ledger. Read-only cycle/shortage endpoints sit under the existing `/api/v1/finance/itopup` prefix; the UI is added to three existing pages.

**Tech Stack:** FastAPI + SQLAlchemy async + Alembic (PostgreSQL, SQLite for tests), Pydantic v2, Next.js App Router + React + Tailwind + shadcn-style components.

**Spec:** `docs/superpowers/specs/2026-12-08-itopup-daily-cycle-design.md`

## Global Constraints

- Reply to the user in pure Banglish (Roman script only). Code, comments, commits, keys and UI strings stay English.
- iTopUp is money: `Numeric(14, 2)` in the DB, `Decimal` in services, `money()` / `_money()` for rounding. Never floats in computations.
- Every read and write is house-scoped via `X-House-ID` (`require_house_context`); never trust client house or amounts.
- Every mutation writes `log_activity(...)` with `module`, `action`, `record_id`, `record_identifier`, `new_values`, `request`.
- `apply_itopup_change` is the only way to move a balance; it refuses a negative balance and appends an `ITopUpBalanceLedger` row. Ledger and settlements are append-only.
- One settlement per sale: a **partial** unique index on `(house_id, sale_id) WHERE status <> 'voided'`.
- `settle_sale_itopup` and `issue_itopup_to_employee` must be idempotent by natural key so a retried request never double-moves money.
- `total_amount` / `paid_amount` on a sale stay product-only; iTopUp amounts never enter the cashbook in this phase.
- Every new user-visible string needs an `en` and a `bn` key in `frontend/src/i18n/translations.ts`.
- No new route, nav item, module or permission key.
- Frontend page width rules, `EntitySelector`, the right-side filter drawer, `TableSkeleton`, 44x44 touch targets and the 375 / 768 / 1280 checks apply to every UI task.
- Verification commands (from `AGENTS.md`): `cd backend && python -m pytest -q`, `cd frontend && npm run lint`, `cd frontend && npx tsc --noEmit`.
- Linux, bash, git repo, work on `main`. Do not create branches or worktrees.

## Interfaces this plan fixes

Backend (exact names later tasks rely on):

- `backend/app/services/itopup_service.py`
  - `async def assert_itopup_balance_available(db, *, house_id: int, employee_id: int, amount: Decimal) -> None`
  - `async def issue_itopup_to_employee(db, *, house_id: int, employee_id: int, amount: Decimal, business_date: date, reference_type: Optional[str] = "stock_issue", reference_id: Optional[int] = None, user_id: Optional[int] = None, notes: Optional[str] = None) -> Optional[ITopUpTransfer]`
- `backend/app/services/finance_service.py`
  - `async def settle_sale_itopup(db, *, house_id: int, sale, user_id: Optional[int], sold: Optional[Decimal] = None, returned: Optional[Decimal] = None, notes: Optional[str] = None) -> Optional[ITopUpDailySettlement]`
  - `async def itopup_cycle(db, *, house_id: int, business_date: date) -> dict`
  - `async def list_itopup_shortages(db, *, house_id: int, status: str = "open") -> dict`
  - `async def recover_itopup_shortage(db, *, house_id: int, settlement_id: int, amount: Decimal, note: Optional[str], user_id: Optional[int]) -> dict`
  - `async def void_itopup_settlement(db, *, house_id: int, settlement_id: int, reason: str, user_id: Optional[int]) -> ITopUpDailySettlement`
- `backend/app/utils/access_control.py`
  - `def user_has_permission(user, permission: str) -> bool` (admin role -> `True`)

HTTP (all behind the existing prefix mapping):

| Method | Path | Permission |
|---|---|---|
| POST | `/api/v1/inventory/issues` (adds `itopup_amount`) | `inventory.issue` + `itopup_balance.create` when amount > 0 |
| POST/PATCH | `/api/v1/sales` | `field_sales.create` / `.edit`; `items` optional when an iTopUp amount is present |
| POST | `/api/v1/sales/{id}/approve` | `field_sales.approve` + `itopup_balance.create` when the sale carries iTopUp |
| GET | `/api/v1/finance/itopup/cycle?date=YYYY-MM-DD` | `itopup_balance.view` |
| GET | `/api/v1/finance/itopup/shortages?status=open\|recovered\|all` | `itopup_balance.view` |
| POST | `/api/v1/finance/itopup/shortages/{id}/recover` | `itopup_balance.verify` |
| POST | `/api/v1/finance/itopup/settlements` | `itopup_balance.verify` |
| POST | `/api/v1/finance/itopup/settlements/{id}/void` | `itopup_balance.verify` |

## Review Focus

The conditions a person will actually hit that the design does not spell out. Each one is pinned by a test in the task named.

1. An RSO who sold only iTopUp (no product) must still be able to report it; otherwise the whole balance turns into a fake shortage. (Task 3 + Task 4)
2. Two cashiers approving two different sales for the same holder at once must not both spend the same balance. (Task 4 — locked holder row)
3. A typo in `returned` books a fake debt: it must be reversible without touching product stock. (Task 6)
4. Someone picks a past date in the Daily Cycle tab; it must not show today's live balance as that day's balance. (Task 5)
5. A holder with an old non-zero balance and no activity today — settling today would silently absorb yesterday's money, so the cycle must show the carried balance instead of hiding it. (Task 5)

---

### Task 1: Schema, models and migration

**Files:**
- Modify: `backend/app/models/stock.py` (`StockDocument`, after `total_quantity`)
- Modify: `backend/app/models/field_sales.py` (`Sale`, after `paid_amount`)
- Modify: `backend/app/models/itopup_balance.py` (transfer columns + two new models)
- Create: `backend/alembic/versions/2026_12_08_itopup_daily_cycle.py`
- Test: `backend/tests/test_itopup_daily_cycle.py`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `StockDocument.itopup_amount` — `Numeric(14,2)`, not null, default `0`
  - `Sale.itopup_sold`, `Sale.itopup_returned` — `Numeric(14,2)`, not null, default `0`
  - `ITopUpTransfer.business_date: date|None`, `.reference_type: str|None`, `.reference_id: int|None`, `.idempotency_key: str|None`
  - `ITopUpDailySettlement` (`itopup_daily_settlements`) with fields: `id, house_id, employee_id, sale_id, business_date, sold_amount, returned_amount, balance_before_return, shortage_amount, status, notes, settled_by, settled_at, voided_by, voided_at, void_reason, created_at, updated_at`
  - `ITopUpShortageRecovery` (`itopup_shortage_recoveries`) with fields: `id, house_id, settlement_id, amount, note, created_by, created_at`

- [ ] **Step 1: Write the failing schema test**

Append to the new file `backend/tests/test_itopup_daily_cycle.py`:

```python
"""iTopUp daily cycle: issue -> sale -> settle -> shortage."""

from datetime import date, timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.models.employee import Employee
from app.models.finance import DailyClosing
from app.models.field_sales import Sale
from app.models.house import House
from app.models.itopup_balance import (
    ITopUpBalance,
    ITopUpBalanceLedger,
    ITopUpDailySettlement,
    ITopUpShortageRecovery,
)
from app.models.product import Product
from app.models.stock import StockDocument
from app.routers.deps import get_current_user, get_db
from app.routers.field_sales import router as sales_router
from app.routers.finance import router as finance_router
from app.routers.inventory import router as inventory_router
from app.schemas.stock import ReceiptCreate
from app.services import inventory_service as inv

TODAY = date.today()
YESTERDAY = TODAY - timedelta(days=1)

ITOPUP_PERMS = ("itopup_balance.view", "itopup_balance.create", "itopup_balance.edit", "itopup_balance.verify")
SALES_PERMS = ("field_sales.view", "field_sales.create", "field_sales.edit", "field_sales.submit", "field_sales.approve", "field_sales.reject")
INVENTORY_PERMS = ("inventory.view", "inventory.issue")


def _user(house, permissions=ITOPUP_PERMS + SALES_PERMS + INVENTORY_PERMS, employee=None):
    return SimpleNamespace(
        id=11,
        name="Cycle Tester",
        status="Active",
        houses=[house],
        roles=[SimpleNamespace(name="operator", permissions=[SimpleNamespace(name=p) for p in permissions])],
        employee_profile=employee,
    )


@pytest.fixture
async def api(db):
    app = FastAPI()
    app.include_router(inventory_router)
    app.include_router(sales_router)
    app.include_router(finance_router)

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield app, client


@pytest.fixture
async def data(db):
    house = House(code="CYC-H1", name="Cycle House", email="cycle1@example.com")
    other = House(code="CYC-H2", name="Other Cycle House", email="cycle2@example.com")
    db.add_all([house, other])
    await db.flush()

    product = Product(product_code="CYC-P1", category="SIM", product_name="Cycle SIM", status="Active")
    employee = Employee(
        house_id=house.id,
        dms_code="CYC-RSO-1",
        employee_name="Cycle RSO",
        employee_type="rso",
        status="Active",
        employee_id="CYC-RSO-1",
    )
    db.add_all([product, employee])
    await db.flush()
    db.add(ITopUpBalance(house_id=house.id, employee_id=None, balance=Decimal("10000.00")))
    await db.commit()

    receipt = await inv.create_receipt(db, house_id=house.id, user_id=1, data=ReceiptCreate(product_id=product.id, quantity=10))
    await db.commit()
    await inv.post_receipt(db, house_id=house.id, doc_id=receipt.id, user_id=1)
    await db.commit()

    return {"house": house, "other": other, "product": product, "employee": employee, "receipt": receipt}


async def test_settlement_columns_and_partial_unique_index(db, data):
    sale = Sale(
        house_id=data["house"].id,
        employee_id=data["employee"].id,
        business_date=TODAY,
        itopup_sold=Decimal("100.00"),
        itopup_returned=Decimal("0.00"),
    )
    db.add(sale)
    await db.flush()

    settlement = ITopUpDailySettlement(
        house_id=data["house"].id,
        employee_id=data["employee"].id,
        sale_id=sale.id,
        business_date=TODAY,
        sold_amount=Decimal("100.00"),
        returned_amount=Decimal("0.00"),
        balance_before_return=Decimal("0.00"),
        shortage_amount=Decimal("0.00"),
        status="settled",
    )
    db.add(settlement)
    await db.commit()

    duplicate = ITopUpDailySettlement(
        house_id=data["house"].id,
        employee_id=data["employee"].id,
        sale_id=sale.id,
        business_date=TODAY,
        status="settled",
    )
    db.add(duplicate)
    with pytest.raises(IntegrityError):
        await db.commit()
    await db.rollback()

    settlement = (await db.execute(select(ITopUpDailySettlement))).scalar_one()
    settlement.status = "voided"
    await db.commit()
    db.add(ITopUpDailySettlement(
        house_id=data["house"].id,
        employee_id=data["employee"].id,
        sale_id=sale.id,
        business_date=TODAY,
        status="settled",
    ))
    await db.commit()

    assert (await db.execute(select(func.count(ITopUpDailySettlement.id)))).scalar_one() == 2


async def test_stock_document_itopup_amount_column(db, data):
    doc = StockDocument(
        house_id=data["house"].id,
        document_type="issue",
        status="posted",
        employee_id=data["employee"].id,
        business_date=TODAY,
        itopup_amount=Decimal("500.00"),
    )
    db.add(doc)
    await db.commit()
    await db.refresh(doc)
    assert doc.itopup_amount == Decimal("500.00")
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py -q`
Expected: FAIL — `ImportError: cannot import name 'ITopUpDailySettlement'`.

- [ ] **Step 3: Add the model columns**

In `backend/app/models/stock.py`, inside `StockDocument` directly after `total_quantity`:

```python
    itopup_amount = Column(Numeric(14, 2), nullable=False, default=0, server_default="0")
```

`Numeric` is already imported.

In `backend/app/models/field_sales.py`, inside `Sale` directly after `paid_amount`:

```python
    itopup_sold = Column(Numeric(14, 2), nullable=False, default=0, server_default="0")
    itopup_returned = Column(Numeric(14, 2), nullable=False, default=0, server_default="0")
```

- [ ] **Step 4: Add the transfer columns and the two new models**

In `backend/app/models/itopup_balance.py`, add to `ITopUpTransfer` after `movement`:

```python
    business_date = Column(Date, nullable=True, index=True)
    reference_type = Column(String(30), nullable=True)
    reference_id = Column(Integer, nullable=True)
    idempotency_key = Column(String(120), nullable=True)
```

and add to the class `__table_args__` (create the tuple):

```python
    __table_args__ = (
        UniqueConstraint("house_id", "idempotency_key", name="uq_itopup_transfer_idempotency"),
        Index("ix_itopup_transfers_house_date", "house_id", "business_date"),
    )
```

Update the import line to `from sqlalchemy import Column, Integer, String, Numeric, Boolean, DateTime, Date, ForeignKey, Index, UniqueConstraint, Text, text`.

Then append:

```python
SETTLEMENT_STATUSES = ("settled", "shortage", "recovered", "voided")


class ITopUpDailySettlement(Base):
    """One iTopUp settlement per approved sale (append-only, void to correct)."""

    __tablename__ = "itopup_daily_settlements"
    __table_args__ = (
        Index(
            "uq_itopup_settlement_sale",
            "house_id",
            "sale_id",
            unique=True,
            postgresql_where=text("status <> 'voided'"),
            sqlite_where=text("status <> 'voided'"),
        ),
        Index("ix_itopup_settlements_house_date", "house_id", "business_date"),
        Index("ix_itopup_settlements_house_employee_date", "house_id", "employee_id", "business_date"),
    )

    id = Column(Integer, primary_key=True, index=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=False, index=True)
    sale_id = Column(Integer, ForeignKey("sales.id"), nullable=False, index=True)
    business_date = Column(Date, nullable=False, index=True)
    sold_amount = Column(Numeric(14, 2), nullable=False, default=0)
    returned_amount = Column(Numeric(14, 2), nullable=False, default=0)
    balance_before_return = Column(Numeric(14, 2), nullable=False, default=0)
    shortage_amount = Column(Numeric(14, 2), nullable=False, default=0)
    status = Column(String(20), nullable=False, default="settled", index=True)
    notes = Column(Text, nullable=True)
    settled_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    settled_at = Column(DateTime, server_default=func.now())
    voided_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    voided_at = Column(DateTime, nullable=True)
    void_reason = Column(String(500), nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, onupdate=func.now())

    house = relationship("House")
    employee = relationship("Employee")
    sale = relationship("Sale")
    recoveries = relationship("ITopUpShortageRecovery", cascade="all, delete-orphan")


class ITopUpShortageRecovery(Base):
    """A partial or full recovery of a settlement shortage (debt)."""

    __tablename__ = "itopup_shortage_recoveries"
    __table_args__ = (Index("ix_itopup_recoveries_house_settlement", "house_id", "settlement_id"),)

    id = Column(Integer, primary_key=True, index=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    settlement_id = Column(
        Integer,
        ForeignKey("itopup_daily_settlements.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    amount = Column(Numeric(14, 2), nullable=False)
    note = Column(String(255), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, server_default=func.now())

    house = relationship("House")
    creator = relationship("User", foreign_keys=[created_by])
```

- [ ] **Step 5: Run the schema tests**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py -q`
Expected: PASS (2 tests).

- [ ] **Step 6: Write the migration**

Create `backend/alembic/versions/2026_12_08_itopup_daily_cycle.py`. Use the guarded style of `backend/alembic/versions/2026_12_01_qty_only_stock_sales.py` (inspector helpers, apply only what is missing) so replaying is safe.

```python
"""iTopUp daily cycle: issue amount, sale sold/returned, settlements, recoveries.

Revision ID: 2026_12_08_itopup_daily_cycle
Revises: 2026_12_01_qty_only_stock_sales
"""
```

`revision = "2026_12_08_itopup_daily_cycle"`, `down_revision = "2026_12_01_qty_only_stock_sales"`.

`upgrade()` must, each guarded by the inspector:
1. `stock_documents.itopup_amount` — `sa.Numeric(14, 2)`, `nullable=False`, `server_default="0"`.
2. `sales.itopup_sold`, `sales.itopup_returned` — same type/default.
3. `itopup_transfers.business_date` (`sa.Date`), `reference_type` (`sa.String(30)`), `reference_id` (`sa.Integer`), `idempotency_key` (`sa.String(120)`).
4. Index `ix_itopup_transfers_house_date` on `(house_id, business_date)` and unique constraint `uq_itopup_transfer_idempotency` on `(house_id, idempotency_key)`.
5. `op.create_table("itopup_daily_settlements", ...)` — columns exactly as the model; then the partial unique index with `postgresql_where=sa.text("status <> 'voided'")` and `ix_itopup_settlements_house_date`, `ix_itopup_settlements_house_employee_date`.
6. `op.create_table("itopup_shortage_recoveries", ...)` plus `ix_itopup_recoveries_house_settlement`.

`downgrade()` drops the two tables and then the added columns/indexes, guarded the same way.

- [ ] **Step 7: Verify the migration compiles against a scratch database**

Run: `cd backend && python -c "import alembic.config; print('ok')" && python -m alembic -c alembic.ini heads`
Expected: prints the current heads including `2026_12_08_itopup_daily_cycle` and no import/`KeyError` errors.

- [ ] **Step 8: Commit**

```bash
git add backend/app/models/stock.py backend/app/models/field_sales.py backend/app/models/itopup_balance.py backend/alembic/versions/2026_12_08_itopup_daily_cycle.py backend/tests/test_itopup_daily_cycle.py
git commit -m "feat(itopup): add daily cycle schema for issue, settlement and shortage"
```

---

### Task 2: Morning iTopUp issue on the stock issue voucher

**Files:**
- Modify: `backend/app/schemas/stock.py` (`IssueCreate`)
- Modify: `backend/app/services/itopup_service.py`
- Modify: `backend/app/services/inventory_service.py` (`issue_stock`)
- Modify: `backend/app/routers/inventory.py` (`_doc_out`, `create_issue`)
- Modify: `backend/app/utils/access_control.py`
- Test: `backend/tests/test_itopup_daily_cycle.py`

**Interfaces:**
- Consumes: `StockDocument.itopup_amount`, `ITopUpTransfer.business_date/reference_type/reference_id` (Task 1).
- Produces:
  - `IssueCreate.itopup_amount: Decimal = 0` (`ge=0`), and a validator that accepts an empty `lines` list when `itopup_amount > 0`.
  - `itopup_service.assert_itopup_balance_available(db, *, house_id, employee_id, amount) -> None` (raises 400 `INSUFFICIENT_ITOPUP`).
  - `itopup_service.issue_itopup_to_employee(...)` per the Interfaces table; returns `None` when `amount <= 0`.
  - `access_control.user_has_permission(user, permission) -> bool`.
  - `_doc_out` includes `itopup_amount` as `float`.

- [ ] **Step 1: Write the failing tests**

```python
async def _mother_balance(db, house_id):
    return (
        await db.execute(
            select(ITopUpBalance.balance).where(
                ITopUpBalance.house_id == house_id, ITopUpBalance.employee_id.is_(None)
            )
        )
    ).scalar_one()


async def _holder_balance(db, house_id, employee_id):
    value = (
        await db.execute(
            select(ITopUpBalance.balance).where(
                ITopUpBalance.house_id == house_id, ITopUpBalance.employee_id == employee_id
            )
        )
    ).scalar_one_or_none()
    return value or Decimal("0.00")


async def test_issue_itopup_moves_mother_to_holder(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.post(
        "/api/v1/inventory/issues",
        headers={"X-House-ID": str(data["house"].id)},
        json={
            "employee_id": data["employee"].id,
            "lines": [{"product_id": data["product"].id, "quantity": 1}],
            "itopup_amount": 500,
        },
    )
    assert response.status_code == 201, response.text
    assert response.json()["data"]["itopup_amount"] == 500.0
    assert await _mother_balance(db, data["house"].id) == Decimal("9500.00")
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("500.00")

    transfer = (
        await db.execute(
            select(ITopUpTransfer).where(ITopUpTransfer.house_id == data["house"].id)
        )
    ).scalar_one()
    assert transfer.movement == "morning"
    assert transfer.business_date == TODAY
    assert transfer.reference_type == "stock_issue"
    assert transfer.reference_id == response.json()["data"]["id"]


async def test_issue_itopup_only_voucher_is_allowed(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.post(
        "/api/v1/inventory/issues",
        headers={"X-House-ID": str(data["house"].id)},
        json={"employee_id": data["employee"].id, "itopup_amount": 250},
    )
    assert response.status_code == 201, response.text
    assert response.json()["data"]["total_quantity"] == 0
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("250.00")


async def test_issue_itopup_above_mother_balance_writes_nothing(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.post(
        "/api/v1/inventory/issues",
        headers={"X-House-ID": str(data["house"].id)},
        json={"employee_id": data["employee"].id, "itopup_amount": 999999},
    )
    assert response.status_code == 400, response.text
    assert response.json()["detail"]["code"] == "INSUFFICIENT_ITOPUP"
    await db.rollback()
    assert (
        await db.execute(
            select(func.count(StockDocument.id)).where(
                StockDocument.document_type == "issue"
            )
        )
    ).scalar_one() == 0
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("0.00")


async def test_issue_itopup_twice_same_day_is_allowed(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    for amount in (300, 200):
        response = await client.post(
            "/api/v1/inventory/issues",
            headers={"X-House-ID": str(data["house"].id)},
            json={"employee_id": data["employee"].id, "itopup_amount": amount},
        )
        assert response.status_code == 201, response.text
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("500.00")


async def test_issue_itopup_requires_itopup_create_permission(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], permissions=INVENTORY_PERMS
    )
    response = await client.post(
        "/api/v1/inventory/issues",
        headers={"X-House-ID": str(data["house"].id)},
        json={"employee_id": data["employee"].id, "itopup_amount": 100},
    )
    assert response.status_code == 403
    await db.rollback()
    assert (
        await db.execute(
            select(func.count(StockDocument.id)).where(
                StockDocument.document_type == "issue"
            )
        )
    ).scalar_one() == 0
```

Add `ITopUpTransfer` to the `app.models.itopup_balance` import list at the top of the test file.

Note: `db.rollback()` after a failed request is intentional — the request session and the test session share one connection, and the failed request only flushed (never committed) its rows.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py -q -k "issue_itopup"`
Expected: FAIL — `403`/`422` responses (unknown `itopup_amount`, missing permission helper).

- [ ] **Step 3: Add `user_has_permission`**

In `backend/app/utils/access_control.py`:

```python
def user_has_permission(user, permission: str) -> bool:
    """Synchronous single-permission check for conditional route logic."""
    role_names = [str(getattr(role, "name", "")).lower() for role in getattr(user, "roles", []) or []]
    if is_admin_role(role_names):
        return True
    return any(
        getattr(perm, "name", None) == permission
        for role in getattr(user, "roles", []) or []
        for perm in getattr(role, "permissions", []) or []
    )
```

- [ ] **Step 4: Add the issue amount to the schema**

In `backend/app/schemas/stock.py`, in `IssueCreate`:

```python
    itopup_amount: Decimal = Field(default=Decimal("0"), ge=0)
```

(import `Decimal` if absent) and replace the validator body with:

```python
    @model_validator(mode="after")
    def _require_product_lines(self):
        if self.lines:
            return self
        if self.product_id and self.quantity is not None:
            return self
        if self.itopup_amount and self.itopup_amount > 0:
            return self
        raise ValueError("Send either `lines`, `product_id` with `quantity`, or `itopup_amount`")
```

Also change `lines` to `Field(None, max_length=100)` (drop `min_length=1`, an empty list is now valid).

- [ ] **Step 5: Add the two itopup services**

Append to `backend/app/services/itopup_service.py`:

```python
async def assert_itopup_balance_available(
    db: AsyncSession, *, house_id: int, employee_id: int, amount: Decimal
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
    amount_dec = Decimal(str(amount or 0)).quantize(Decimal("0.01"))
    if amount_dec <= 0:
        return None

    # Imported lazily: finance_service imports this module at load time.
    from app.services.finance_service import assert_date_open

    await assert_date_open(db, house_id, business_date)

    await apply_itopup_change(
        db, house_id=house_id, employee_id=None, amount=-amount_dec,
        movement_type="transfer_out", reference_type=reference_type,
        reference_id=reference_id, reason=notes, user_id=user_id,
    )
    await apply_itopup_change(
        db, house_id=house_id, employee_id=employee_id, amount=amount_dec,
        movement_type="transfer_in", reference_type=reference_type,
        reference_id=reference_id, reason=notes, user_id=user_id,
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
```

Extend the imports at the top of the file: `from datetime import date`, and `from app.models.itopup_balance import ITopUpBalance, ITopUpBalanceLedger, ITopUpTransfer`.

- [ ] **Step 6: Wire it into `issue_stock`**

In `backend/app/services/inventory_service.py`:

- Import `Decimal` from `decimal` at the top and add `from app.services.itopup_service import assert_itopup_balance_available, issue_itopup_to_employee` — this import is safe because `itopup_service` only imports models.
- `_issue_input_lines` must return `[]` for an iTopUp-only voucher instead of a broken legacy line:

```python
    if normalized:
        return normalized
    if data.product_id and data.quantity is not None:
        return [{"product_id": data.product_id, "quantity": int(data.quantity or 0)}]
    return []
```

- At the start of `issue_stock`, after `employee = await get_active_employee(...)`:

```python
    itopup_amount = Decimal(str(getattr(data, "itopup_amount", 0) or 0)).quantize(Decimal("0.01"))
    await assert_itopup_balance_available(
        db, house_id=house_id, employee_id=employee.id, amount=itopup_amount
    )
```

- Store it on the document:

```python
        total_quantity=total_quantity,
        itopup_amount=itopup_amount,
```

- At the end of `issue_stock`, immediately before `return await _get_document(db, house_id, doc.id)`:

```python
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
```

- [ ] **Step 7: Expose it over HTTP with the extra permission**

In `backend/app/routers/inventory.py`:

- Add `itopup_amount` to `_doc_out`: `"itopup_amount": float(doc.itopup_amount or 0),` right after `total_quantity`.
- In `create_issue`, right after the dependency block:

```python
    if (payload.itopup_amount or 0) > 0 and not user_has_permission(current_user, "itopup_balance.create"):
        raise HTTPException(
            status_code=403,
            detail="You do not have permission to issue iTopUp balance.",
        )
```

Import `user_has_permission` from `app.utils.access_control`.
- Add `"itopup_amount": float(doc.itopup_amount or 0)` to the `log_activity(new_values=...)` dict.

- [ ] **Step 8: Run the tests**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py tests/test_inventory_api.py tests/test_inventory.py -q`
Expected: PASS. `test_inventory*` must stay green, proving the new optional field did not change the product issue contract.

- [ ] **Step 9: Commit**

```bash
git add backend/app/schemas/stock.py backend/app/services/itopup_service.py backend/app/services/inventory_service.py backend/app/routers/inventory.py backend/app/utils/access_control.py backend/tests/test_itopup_daily_cycle.py
git commit -m "feat(itopup): issue balance with the morning stock issue voucher"
```

---

### Task 3: Sale accepts iTopUp sold and returned (product optional)

**Files:**
- Modify: `backend/app/schemas/field_sales.py` (`SaleCreate`, `SaleUpdate`)
- Modify: `backend/app/services/field_sales_service.py` (`validate_sale_items`, `create_sale`, `update_sale`, `submit_sale`, `_totals` usage)
- Modify: `backend/app/routers/field_sales.py` (`_sale_out`)
- Test: `backend/tests/test_itopup_daily_cycle.py`

**Interfaces:**
- Consumes: `Sale.itopup_sold`, `Sale.itopup_returned` (Task 1), `_holder_balance` helper (Task 2 tests).
- Produces:
  - `SaleCreate.items: Optional[List[SaleItem]] = None`; `SaleCreate.itopup_sold: Decimal = 0` (`ge=0`), `SaleCreate.itopup_returned: Decimal = 0` (`ge=0`); model validator requiring at least one of items / sold / returned.
  - `SaleUpdate.itopup_sold/itopup_returned: Optional[Decimal] = None` (`ge=0`).
  - `validate_sale_items(...)` returns `{}` for an empty item list instead of raising.
  - `_sale_out` includes `"itopup_sold"`, `"itopup_returned"` as floats.

- [ ] **Step 1: Write the failing tests**

```python
async def test_itopup_only_sale_is_created_and_submitted(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.post(
        "/api/v1/sales",
        headers={"X-House-ID": str(data["house"].id)},
        json={
            "employee_id": data["employee"].id,
            "business_date": TODAY.isoformat(),
            "submit": True,
            "itopup_sold": 120,
            "itopup_returned": 30,
        },
    )
    assert response.status_code == 201, response.text
    body = response.json()["data"]
    assert body["status"] == "submitted"
    assert body["itopup_sold"] == 120.0
    assert body["itopup_returned"] == 30.0
    assert body["total_amount"] == 0.0
    assert body["lines"] == []
    # nothing moves before approval
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("0.00")


async def test_sale_without_items_or_itopup_is_rejected(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.post(
        "/api/v1/sales",
        headers={"X-House-ID": str(data["house"].id)},
        json={"employee_id": data["employee"].id, "business_date": TODAY.isoformat()},
    )
    assert response.status_code == 422


async def test_sale_rejects_negative_itopup_amounts(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.post(
        "/api/v1/sales",
        headers={"X-House-ID": str(data["house"].id)},
        json={
            "employee_id": data["employee"].id,
            "business_date": TODAY.isoformat(),
            "itopup_sold": -1,
            "itopup_returned": 0,
        },
    )
    assert response.status_code == 422
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py -q -k "sale"`
Expected: FAIL — extra fields dropped (`itopup_sold` missing in the response) and the empty-item sale returns 422 with a "Add at least one product" message.

- [ ] **Step 3: Update the schemas**

In `backend/app/schemas/field_sales.py`:

```python
class SaleCreate(BaseModel):
    ...
    items: Optional[List[SaleItem]] = Field(None, max_length=50)
    itopup_sold: Decimal = Field(default=Decimal("0"), ge=0)
    itopup_returned: Decimal = Field(default=Decimal("0"), ge=0)
    ...

    @model_validator(mode="after")
    def _require_items_or_itopup(self):
        if self.items or self.itopup_sold > 0 or self.itopup_returned > 0:
            return self
        raise ValueError("Add at least one product, an iTopUp sold amount, or an iTopUp returned amount")
```

Add `model_validator` to the pydantic import. In `SaleUpdate`, add:

```python
    itopup_sold: Optional[Decimal] = Field(None, ge=0)
    itopup_returned: Optional[Decimal] = Field(None, ge=0)
```

- [ ] **Step 4: Make the service tolerate an empty item list**

In `backend/app/services/field_sales_service.py`:

1. `validate_sale_items`: replace the `if not requested: _error(...)` block with `if not requested: return {}`.
2. `create_sale`: `for item in data.items or []:` and pass the amounts to the sale:

```python
        itopup_sold=_money(data.itopup_sold),
        itopup_returned=_money(data.itopup_returned),
```

3. `create_sale` line totals: `quantity, amount = _totals(data.items or [])`, `await _write_lines(db, sale, data.items or [])`, and pass `items=data.items or []` to `validate_sale_items`.
4. `update_sale`: after the payment block add

```python
    if data.itopup_sold is not None:
        sale.itopup_sold = _money(data.itopup_sold)
    if data.itopup_returned is not None:
        sale.itopup_returned = _money(data.itopup_returned)
```

5. `submit_sale`: replace the `if not sale.lines ...` guard with

```python
    has_items = bool(sale.lines) and any(int(line.quantity or 0) > 0 for line in sale.lines)
    if not has_items and not (sale.itopup_sold or 0) and not (sale.itopup_returned or 0):
        _error(400, "VALIDATION_ERROR", "Add at least one product before submitting")
```

- [ ] **Step 5: Return the amounts over HTTP**

In `backend/app/routers/field_sales.py` `_sale_out`, after `"paid_amount"`:

```python
        "itopup_sold": float(sale.itopup_sold or 0),
        "itopup_returned": float(sale.itopup_returned or 0),
```

- [ ] **Step 6: Run the tests**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py tests/test_field_sales_api.py tests/test_field_sales.py -q`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add backend/app/schemas/field_sales.py backend/app/services/field_sales_service.py backend/app/routers/field_sales.py backend/tests/test_itopup_daily_cycle.py
git commit -m "feat(itopup): record sold and returned amounts on a sale"
```

---

### Task 4: Settle iTopUp inside sale approval

**Files:**
- Modify: `backend/app/services/finance_service.py` (`settle_sale_itopup`)
- Modify: `backend/app/services/field_sales_service.py` (`approve_sale`)
- Modify: `backend/app/routers/field_sales.py` (`approve_sale` permission + audit)
- Test: `backend/tests/test_itopup_daily_cycle.py`

**Interfaces:**
- Consumes: `assert_itopup_balance_available` (Task 2), `ITopUpDailySettlement` (Task 1), `user_has_permission` (Task 2).
- Produces: `settle_sale_itopup(...) -> Optional[ITopUpDailySettlement]` per the Interfaces table. Status is `"shortage"` when `shortage_amount > 0`, else `"settled"`. Ledger movement types used: `sale` (sold), `transfer_out` (returned to mother), `transfer_in` (received by mother), `adjustment` (shortage). Also writes one `ITopUpTransfer(movement="evening")` when `returned > 0`.

- [ ] **Step 1: Write the failing tests**

```python
async def _issue(api, data, amount, business_date=TODAY):
    app, client = api
    response = await client.post(
        "/api/v1/inventory/issues",
        headers={"X-House-ID": str(data["house"].id)},
        json={
            "employee_id": data["employee"].id,
            "business_date": business_date.isoformat(),
            "itopup_amount": amount,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def _sale(api, data, *, sold, returned, submit=True, business_date=TODAY):
    app, client = api
    response = await client.post(
        "/api/v1/sales",
        headers={"X-House-ID": str(data["house"].id)},
        json={
            "employee_id": data["employee"].id,
            "business_date": business_date.isoformat(),
            "submit": submit,
            "itopup_sold": sold,
            "itopup_returned": returned,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def test_approve_settles_itopup_and_returns_to_mother(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _sale(api, data, sold=600, returned=400)

    approved = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert approved.status_code == 200, approved.text
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("0.00")
    # 10000 - 1000 issued + 400 returned
    assert await _mother_balance(db, data["house"].id) == Decimal("9400.00")

    settlement = (await db.execute(select(ITopUpDailySettlement))).scalar_one()
    assert settlement.sale_id == sale["id"]
    assert settlement.sold_amount == Decimal("600.00")
    assert settlement.returned_amount == Decimal("400.00")
    assert settlement.balance_before_return == Decimal("400.00")
    assert settlement.shortage_amount == Decimal("0.00")
    assert settlement.status == "settled"


async def test_approve_records_shortage_and_zeroes_holder(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _sale(api, data, sold=600, returned=350)

    approved = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert approved.status_code == 200, approved.text
    settlement = (await db.execute(select(ITopUpDailySettlement))).scalar_one()
    assert settlement.shortage_amount == Decimal("50.00")
    assert settlement.status == "shortage"
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("0.00")
    assert await _mother_balance(db, data["house"].id) == Decimal("9350.00")


async def test_draft_sale_does_not_move_itopup(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _sale(api, data, sold=600, returned=400, submit=False)
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("1000.00")
    assert (await db.execute(select(func.count(ITopUpDailySettlement.id)))).scalar_one() == 0


async def test_returned_above_remaining_is_rejected(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _sale(api, data, sold=600, returned=900)
    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert response.status_code == 422, response.text
    await db.rollback()
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("1000.00")
    assert (await db.execute(select(func.count(ITopUpDailySettlement.id)))).scalar_one() == 0


async def test_sold_above_balance_is_rejected(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 100)
    sale = await _sale(api, data, sold=300, returned=0)
    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert response.status_code == 400, response.text
    assert response.json()["detail"]["code"] == "INSUFFICIENT_ITOPUP"
    await db.rollback()
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("100.00")


async def test_approve_requires_itopup_create_permission(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 500)
    sale = await _sale(api, data, sold=100, returned=400)

    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        permissions=("field_sales.view", "field_sales.approve", "itopup_balance.view"),
    )
    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert response.status_code == 403
    await db.rollback()
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("500.00")


async def test_closed_date_blocks_itopup_settlement(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 500)
    sale = await _sale(api, data, sold=100, returned=400)
    db.add(
        DailyClosing(
            house_id=data["house"].id,
            business_date=TODAY,
            status="approved",
            counted_cash=Decimal("0"),
        )
    )
    await db.commit()

    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "DATE_CLOSED"
    await db.rollback()
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("500.00")
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py -q -k "approve or sold_above or returned_above or draft_sale or closed_date"`
Expected: FAIL — no settlement row, balance unchanged.

- [ ] **Step 3: Implement `settle_sale_itopup`**

Add to `backend/app/services/finance_service.py` (after `record_sale_cash`), importing `ITopUpDailySettlement`, `ITopUpShortageRecovery` and `get_itopup_balance`:

```python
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
        _error(409, "ALREADY_SETTLED", "This sale is already settled",
               {"sale_id": "This sale is already settled"})

    holder = await get_itopup_balance(db, house_id, sale.employee_id, for_update=True)
    balance_before = money(holder.balance if holder else 0)
    if sold_dec > balance_before:
        _error(400, "INSUFFICIENT_ITOPUP", "Insufficient iTopUp balance",
               {"itopup_sold": f"Available {balance_before}"})
    remaining = money(balance_before - sold_dec)
    if returned_dec > remaining:
        _error(422, "VALIDATION_ERROR", "Returned amount cannot exceed the remaining balance",
               {"itopup_returned": f"At most {remaining}"})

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
            db, house_id=house_id, employee_id=sale.employee_id, amount=-sold_dec,
            movement_type="sale", reference_type="field_sale", reference_id=sale.id,
            reason=f"iTopUp sold on {sale.sale_no}", user_id=user_id,
        )
    if returned_dec > 0:
        await apply_itopup_change(
            db, house_id=house_id, employee_id=sale.employee_id, amount=-returned_dec,
            movement_type="transfer_out", reference_type="itopup_settlement",
            reference_id=settlement.id, reason="Day-end iTopUp return", user_id=user_id,
        )
        await apply_itopup_change(
            db, house_id=house_id, employee_id=None, amount=returned_dec,
            movement_type="transfer_in", reference_type="itopup_settlement",
            reference_id=settlement.id, reason="Day-end iTopUp return", user_id=user_id,
        )
        db.add(ITopUpTransfer(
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
        ))
    if shortage > 0:
        await apply_itopup_change(
            db, house_id=house_id, employee_id=sale.employee_id, amount=-shortage,
            movement_type="adjustment", reference_type="itopup_settlement",
            reference_id=settlement.id, reason="iTopUp shortage carried as debt",
            user_id=user_id,
        )

    await db.flush()
    return settlement
```

The `remaining` value stored in `balance_before_return` is the post-sale balance, exactly what the spec calls it.

- [ ] **Step 4: Call it from sale approval**

In `backend/app/services/field_sales_service.py`:

- Relax the "no products" guard in `approve_sale`:

```python
    if not sale.lines and not (sale.itopup_sold or 0) and not (sale.itopup_returned or 0):
        _error(400, "VALIDATION_ERROR", "This sale has no products")
```

- Before the stock loop, add the pre-flight iTopUp check so a money failure happens before stock moves:

```python
    if (sale.itopup_sold or 0) > 0:
        from app.services.itopup_service import assert_itopup_balance_available

        await assert_itopup_balance_available(
            db, house_id=house_id, employee_id=sale.employee_id, amount=sale.itopup_sold
        )
```

- After `record_sale_cash(...)`, before the final `flush`:

```python
    from app.services.finance_service import settle_sale_itopup

    await settle_sale_itopup(db, house_id=house_id, sale=sale, user_id=user_id)
```

- [ ] **Step 5: Gate the route and extend the audit entry**

In `backend/app/routers/field_sales.py` `approve_sale`, before `svc.approve_sale`:

```python
    if (sale.itopup_sold or 0) > 0 or (sale.itopup_returned or 0) > 0:
        if not user_has_permission(current_user, "itopup_balance.create"):
            raise HTTPException(
                status_code=403,
                detail="You do not have permission to settle iTopUp balance.",
            )
```

Import `user_has_permission` from `app.utils.access_control` (already imports `is_admin_user` from there). Extend the audit `new_values` with `"itopup_sold": float(sale.itopup_sold or 0)`, `"itopup_returned": float(sale.itopup_returned or 0)`.

- [ ] **Step 6: Run the tests**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py tests/test_field_sales_api.py tests/test_finance_api.py -q`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add backend/app/services/finance_service.py backend/app/services/field_sales_service.py backend/app/routers/field_sales.py backend/tests/test_itopup_daily_cycle.py
git commit -m "feat(itopup): settle sold and returned balance when a sale is approved"
```

---

### Task 5: Cycle and shortage read API

**Files:**
- Modify: `backend/app/schemas/finance.py` (response-free; no new request schema needed except Task 6)
- Modify: `backend/app/services/finance_service.py` (`itopup_cycle`, `list_itopup_shortages`)
- Modify: `backend/app/routers/finance.py` (two GET endpoints)
- Test: `backend/tests/test_itopup_daily_cycle.py`

**Interfaces:**
- Consumes: `ITopUpDailySettlement`, `ITopUpShortageRecovery`, `StockDocument.itopup_amount` (Task 1).
- Produces:
  - `GET /api/v1/finance/itopup/cycle` → `{"success": True, "data": {business_date, is_today, mother_sim_balance, summary{issued,sold,returned,shortage}, holders[], settlements[]}}`; a holder row is `{employee_id, employee_name, employee_type, issued, sold, returned, shortage, settlements, balance (float|None), last_settlement_at}`; a settlement row is `{id, sale_id, sale_no, employee_id, employee_name, business_date, sold, returned, balance_before_return, shortage, recovered, remaining, status, settled_at, settled_by, can_void}`.
  - `GET /api/v1/finance/itopup/shortages` → `{"success": True, "data": {items: [...], totals: {shortage, recovered, remaining}}}` where each item is `{id, business_date, employee_id, employee_name, shortage, recovered, remaining, status, settled_at}`.

- [ ] **Step 1: Write the failing tests**

```python
async def _approve_settled_sale(api, data, *, sold, returned, business_date=TODAY):
    app, client = api
    sale = await _sale(api, data, sold=sold, returned=returned, business_date=business_date)
    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert response.status_code == 200, response.text
    return sale


async def test_cycle_lists_issued_sold_and_shortage(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=600, returned=350)

    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(data["house"].id)},
        params={"date": TODAY.isoformat()},
    )
    assert response.status_code == 200, response.text
    payload = response.json()["data"]
    assert payload["summary"]["issued"] == 1000.0
    assert payload["summary"]["sold"] == 600.0
    assert payload["summary"]["returned"] == 350.0
    assert payload["summary"]["shortage"] == 50.0
    holder = payload["holders"][0]
    assert holder["employee_id"] == data["employee"].id
    assert holder["settlements"] == 1
    assert payload["settlements"][0]["status"] == "shortage"
    assert payload["settlements"][0]["can_void"] is True


async def test_cycle_past_date_hides_live_balance(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000, business_date=YESTERDAY)
    await _approve_settled_sale(api, data, sold=600, returned=400, business_date=YESTERDAY)
    await _issue(api, data, 700)

    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(data["house"].id)},
        params={"date": YESTERDAY.isoformat()},
    )
    holder = response.json()["data"]["holders"][0]
    assert holder["balance"] is None
    settlement = response.json()["data"]["settlements"][0]
    assert settlement["balance_before_return"] == 400.0


async def test_cycle_shows_carrying_balance_holder_without_activity_today(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    db.add(ITopUpBalance(house_id=data["house"].id, employee_id=data["employee"].id, balance=Decimal("275.00")))
    await db.commit()

    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(data["house"].id)},
        params={"date": TODAY.isoformat()},
    )
    assert response.status_code == 200, response.text
    holders = response.json()["data"]["holders"]
    assert [h["employee_id"] for h in holders] == [data["employee"].id]
    assert holders[0]["balance"] == 275.0


async def test_shortages_list_and_totals(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=600, returned=350)

    response = await client.get(
        "/api/v1/finance/itopup/shortages",
        headers={"X-House-ID": str(data["house"].id)},
        params={"status": "open"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()["data"]
    assert payload["totals"]["shortage"] == 50.0
    assert payload["totals"]["remaining"] == 50.0
    assert payload["items"][0]["employee_name"] == "Cycle RSO"


async def test_cycle_requires_view_permission(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], permissions=("field_sales.view",)
    )
    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert response.status_code == 403


async def test_cycle_is_house_scoped(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(data["other"].id)},
    )
    assert response.status_code == 403
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py -q -k "cycle or shortages_list"`
Expected: FAIL — 404 on the new routes.

- [ ] **Step 3: Implement `itopup_cycle`**

Add to `backend/app/services/finance_service.py`:

```python
async def itopup_cycle(db: AsyncSession, *, house_id: int, business_date: date) -> dict:
    is_today = business_date == now_naive().date()

    issued_rows = (await db.execute(
        select(StockDocument.employee_id, func.coalesce(func.sum(StockDocument.itopup_amount), 0))
        .where(
            StockDocument.house_id == house_id,
            StockDocument.document_type == "issue",
            StockDocument.business_date == business_date,
            StockDocument.is_deleted.is_(False),
            StockDocument.employee_id.is_not(None),
        )
        .group_by(StockDocument.employee_id)
    )).all()
    issued = {emp: money(total) for emp, total in issued_rows}

    settlements = (await db.execute(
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
    )).scalars().all()

    recovered_map = {
        settlement_id: money(total)
        for settlement_id, total in (await db.execute(
            select(ITopUpShortageRecovery.settlement_id, func.coalesce(func.sum(ITopUpShortageRecovery.amount), 0))
            .where(ITopUpShortageRecovery.house_id == house_id)
            .group_by(ITopUpShortageRecovery.settlement_id)
        )).all()
    }

    balances = {
        emp: money(value)
        for emp, value in (await db.execute(
            select(ITopUpBalance.employee_id, ITopUpBalance.balance).where(ITopUpBalance.house_id == house_id)
        )).all()
    }

    last_ledger = {
        emp: last_id
        for emp, last_id in (await db.execute(
            select(ITopUpBalanceLedger.employee_id, func.max(ITopUpBalanceLedger.id))
            .where(ITopUpBalanceLedger.house_id == house_id, ITopUpBalanceLedger.employee_id.is_not(None))
            .group_by(ITopUpBalanceLedger.employee_id)
        )).all()
    }
    settlement_anchors = {
        (reference_type, reference_id, employee_id): last_id
        for reference_type, reference_id, employee_id, last_id in (await db.execute(
            select(
                ITopUpBalanceLedger.reference_type,
                ITopUpBalanceLedger.reference_id,
                ITopUpBalanceLedger.employee_id,
                func.max(ITopUpBalanceLedger.id),
            )
            .where(ITopUpBalanceLedger.house_id == house_id)
            .group_by(
                ITopUpBalanceLedger.reference_type,
                ITopUpBalanceLedger.reference_id,
                ITopUpBalanceLedger.employee_id,
            )
        )).all()
    }

    employee_ids = set(issued) | {s.employee_id for s in settlements}
    if is_today:
        employee_ids |= {emp for emp, value in balances.items() if emp and value != 0}
    employees = {
        emp.id: emp
        for emp in (await db.execute(select(Employee).where(Employee.id.in_(employee_ids)))).scalars().all()
    } if employee_ids else {}

    holders: dict[int, dict] = {}
    for employee_id in employee_ids:
        employee = employees.get(employee_id)
        holders[employee_id] = {
            "employee_id": employee_id,
            "employee_name": getattr(employee, "employee_name", None),
            "employee_type": getattr(employee, "employee_type", None),
            "issued": 0.0, "sold": 0.0, "returned": 0.0, "shortage": 0.0,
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
        stamp = settlement.settled_at.isoformat() if settlement.settled_at else None
        if stamp and (row["last_settlement_at"] is None or stamp > row["last_settlement_at"]):
            row["last_settlement_at"] = stamp

    def _can_void(settlement) -> bool:
        # Order by ledger id, never by wall clock: the ledger is append-only and
        # ids are monotonic, so "nothing happened afterwards" is exact.
        anchor = settlement_anchors.get(("itopup_settlement", settlement.id, settlement.employee_id))
        if anchor is None:
            return False
        return last_ledger.get(settlement.employee_id) == anchor

    return {
        "business_date": business_date.isoformat(),
        "is_today": is_today,
        "mother_sim_balance": float(balances.get(None, 0)),
        "summary": {
            "issued": float(sum(issued.values())),
            "sold": float(sum(money(s.sold_amount) for s in settlements)),
            "returned": float(sum(money(s.returned_amount) for s in settlements)),
            "shortage": float(sum(money(s.shortage_amount) for s in settlements)),
        },
        "holders": [holders[key] for key in sorted(holders)],
        "settlements": [
            {
                "id": s.id,
                "sale_id": s.sale_id,
                "sale_no": getattr(s.sale, "sale_no", None),
                "employee_id": s.employee_id,
                "employee_name": getattr(s.employee, "employee_name", None),
                "business_date": s.business_date.isoformat(),
                "sold": float(s.sold_amount or 0),
                "returned": float(s.returned_amount or 0),
                "balance_before_return": float(s.balance_before_return or 0),
                "shortage": float(s.shortage_amount or 0),
                "recovered": float(recovered_map.get(s.id, 0)),
                "remaining": float(money(money(s.shortage_amount) - recovered_map.get(s.id, 0))),
                "status": s.status,
                "settled_at": s.settled_at.isoformat() if s.settled_at else None,
                "settled_by": s.settled_by,
                "can_void": _can_void(s),
            }
            for s in settlements
        ],
    }
```

Add the needed imports to `finance_service.py`: `StockDocument` from `app.models.stock`, `ITopUpBalanceLedger`, `ITopUpDailySettlement`, `ITopUpShortageRecovery` from `app.models.itopup_balance`, `selectinload` is already imported — load `sale` and `employee` on the settlement query with `.options(selectinload(ITopUpDailySettlement.sale), selectinload(ITopUpDailySettlement.employee))`.

- [ ] **Step 4: Implement `list_itopup_shortages`**

```python
async def list_itopup_shortages(db: AsyncSession, *, house_id: int, status: str = "open") -> dict:
    stmt = (
        select(ITopUpDailySettlement)
        .options(selectinload(ITopUpDailySettlement.employee))
        .where(
            ITopUpDailySettlement.house_id == house_id,
            ITopUpDailySettlement.shortage_amount > 0,
            ITopUpDailySettlement.status != "voided",
        )
        .order_by(ITopUpDailySettlement.business_date.desc(), ITopUpDailySettlement.id.desc())
    )
    if status == "open":
        stmt = stmt.where(ITopUpDailySettlement.status == "shortage")
    elif status == "recovered":
        stmt = stmt.where(ITopUpDailySettlement.status == "recovered")
    elif status != "all":
        _error(422, "VALIDATION_ERROR", "Unknown shortage status", {"status": "Use open, recovered or all"})

    settlements = (await db.execute(stmt)).scalars().all()
    recovered_map = {
        settlement_id: money(total)
        for settlement_id, total in (await db.execute(
            select(ITopUpShortageRecovery.settlement_id, func.coalesce(func.sum(ITopUpShortageRecovery.amount), 0))
            .where(ITopUpShortageRecovery.house_id == house_id)
            .group_by(ITopUpShortageRecovery.settlement_id)
        )).all()
    }

    items = [
        {
            "id": s.id,
            "business_date": s.business_date.isoformat(),
            "employee_id": s.employee_id,
            "employee_name": getattr(s.employee, "employee_name", None),
            "shortage": float(s.shortage_amount or 0),
            "recovered": float(recovered_map.get(s.id, 0)),
            "remaining": float(money(money(s.shortage_amount) - recovered_map.get(s.id, 0))),
            "status": s.status,
            "settled_at": s.settled_at.isoformat() if s.settled_at else None,
        }
        for s in settlements
    ]
    return {
        "items": items,
        "totals": {
            "shortage": round(sum(item["shortage"] for item in items), 2),
            "recovered": round(sum(item["recovered"] for item in items), 2),
            "remaining": round(sum(item["remaining"] for item in items), 2),
        },
    }
```

- [ ] **Step 5: Add the two endpoints**

In `backend/app/routers/finance.py`, after `topup_reconciliation`:

```python
@router.get("/itopup/cycle")
async def itopup_cycle(
    business_date: Optional[date] = Query(None, alias="date"),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(TOPUP_VIEW),
):
    target = business_date or now_naive().date()
    return {"success": True, "data": await svc.itopup_cycle(db, house_id=house_id, business_date=target)}


@router.get("/itopup/shortages")
async def itopup_shortages(
    status_filter: str = Query("open", alias="status"),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(TOPUP_VIEW),
):
    return {"success": True, "data": await svc.list_itopup_shortages(db, house_id=house_id, status=status_filter)}
```

- [ ] **Step 6: Run the tests and the module-mapping guard**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py tests/test_module_coverage.py tests/test_plan_modules_parity.py -q`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add backend/app/services/finance_service.py backend/app/routers/finance.py backend/tests/test_itopup_daily_cycle.py
git commit -m "feat(itopup): expose daily cycle and shortage views"
```

---

### Task 6: Shortage recovery, settlement void and re-settle

**Files:**
- Modify: `backend/app/schemas/finance.py` (request models)
- Modify: `backend/app/services/finance_service.py` (`recover_itopup_shortage`, `void_itopup_settlement`)
- Modify: `backend/app/routers/finance.py` (three POST endpoints)
- Test: `backend/tests/test_itopup_daily_cycle.py`

**Interfaces:**
- Consumes: `settle_sale_itopup`, `itopup_cycle` (Tasks 4-5), `ITopUpShortageRecovery` (Task 1).
- Produces:
  - `TopupSettlementCreate { sale_id: int, itopup_sold: Decimal >= 0, itopup_returned: Decimal >= 0, notes: str|None }`
  - `TopupSettlementVoid { reason: str, 3..500 }`
  - `TopupShortageRecover { amount: Decimal > 0, note: str|None, max 255 }`
  - `recover_itopup_shortage(...) -> dict` with `{id, status, shortage, recovered, remaining}`
  - `void_itopup_settlement(...) -> ITopUpDailySettlement` (status `voided`, money reversed with new ledger rows, sale stays approved and product stock is untouched)

- [ ] **Step 1: Write the failing tests**

```python
async def _settlement_row(db, house_id):
    return (
        await db.execute(
            select(ITopUpDailySettlement).where(ITopUpDailySettlement.house_id == house_id)
        )
    ).scalar_one()


async def test_recover_partial_then_full(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=600, returned=350)
    settlement = await _settlement_row(db, data["house"].id)
    headers = {"X-House-ID": str(data["house"].id)}

    first = await client.post(
        f"/api/v1/finance/itopup/shortages/{settlement.id}/recover",
        headers=headers,
        json={"amount": 20, "note": "Cash from RSO"},
    )
    assert first.status_code == 200, first.text
    assert first.json()["data"]["status"] == "shortage"
    assert first.json()["data"]["remaining"] == 30.0

    second = await client.post(
        f"/api/v1/finance/itopup/shortages/{settlement.id}/recover",
        headers=headers,
        json={"amount": 30},
    )
    assert second.status_code == 200, second.text
    assert second.json()["data"]["status"] == "recovered"
    assert second.json()["data"]["remaining"] == 0.0


async def test_recover_above_remaining_is_rejected(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=600, returned=350)
    settlement = await _settlement_row(db, data["house"].id)

    response = await client.post(
        f"/api/v1/finance/itopup/shortages/{settlement.id}/recover",
        headers={"X-House-ID": str(data["house"].id)},
        json={"amount": 500},
    )
    assert response.status_code == 422, response.text
    assert (await db.execute(select(func.count(ITopUpShortageRecovery.id)))).scalar_one() == 0


async def test_void_reverses_money_and_allows_resettle(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _approve_settled_sale(api, data, sold=600, returned=350)
    settlement = await _settlement_row(db, data["house"].id)
    headers = {"X-House-ID": str(data["house"].id)}

    voided = await client.post(
        f"/api/v1/finance/itopup/settlements/{settlement.id}/void",
        headers=headers,
        json={"reason": "Returned amount typed wrongly"},
    )
    assert voided.status_code == 200, voided.text
    assert voided.json()["data"]["status"] == "voided"
    # everything is back on the holder, mother SIM back to after-issue level
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("1000.00")
    assert await _mother_balance(db, data["house"].id) == Decimal("9000.00")

    resettled = await client.post(
        "/api/v1/finance/itopup/settlements",
        headers=headers,
        json={"sale_id": sale["id"], "itopup_sold": 600, "itopup_returned": 400},
    )
    assert resettled.status_code == 201, resettled.text
    assert resettled.json()["data"]["shortage"] == 0.0
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("0.00")
    assert await _mother_balance(db, data["house"].id) == Decimal("9400.00")


async def test_void_is_blocked_after_later_activity(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=600, returned=350)
    settlement = await _settlement_row(db, data["house"].id)
    await _issue(api, data, 100)

    response = await client.post(
        f"/api/v1/finance/itopup/settlements/{settlement.id}/void",
        headers={"X-House-ID": str(data["house"].id)},
        json={"reason": "Too late"},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "SETTLEMENT_LOCKED"


async def test_resettle_requires_a_voided_settlement(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _approve_settled_sale(api, data, sold=600, returned=350)

    response = await client.post(
        "/api/v1/finance/itopup/settlements",
        headers={"X-House-ID": str(data["house"].id)},
        json={"sale_id": sale["id"], "itopup_sold": 600, "itopup_returned": 400},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "ALREADY_SETTLED"


async def test_recover_requires_verify_permission(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=600, returned=350)
    settlement = await _settlement_row(db, data["house"].id)

    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], permissions=("itopup_balance.view", "itopup_balance.create")
    )
    response = await client.post(
        f"/api/v1/finance/itopup/shortages/{settlement.id}/recover",
        headers={"X-House-ID": str(data["house"].id)},
        json={"amount": 10},
    )
    assert response.status_code == 403
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py -q -k "recover or void or resettle"`
Expected: FAIL — 404 on the POST routes.

- [ ] **Step 3: Add the request schemas**

In `backend/app/schemas/finance.py`:

```python
class TopupSettlementCreate(BaseModel):
    sale_id: int
    itopup_sold: Decimal = Field(default=Decimal("0"), ge=0)
    itopup_returned: Decimal = Field(default=Decimal("0"), ge=0)
    notes: Optional[str] = Field(None, max_length=2000)


class TopupSettlementVoid(BaseModel):
    reason: str = Field(..., min_length=3, max_length=500)


class TopupShortageRecover(BaseModel):
    amount: Decimal = Field(..., gt=0)
    note: Optional[str] = Field(None, max_length=255)
```

- [ ] **Step 4: Implement recovery**

```python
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
            .where(ITopUpDailySettlement.id == settlement_id, ITopUpDailySettlement.house_id == house_id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if not settlement:
        _error(404, "NOT_FOUND", "Settlement not found")
    if settlement.status == "voided" or settlement.shortage_amount <= 0:
        _error(409, "NO_SHORTAGE", "This settlement has no recoverable shortage")

    recovered = money(
        (await db.execute(
            select(func.coalesce(func.sum(ITopUpShortageRecovery.amount), 0)).where(
                ITopUpShortageRecovery.settlement_id == settlement.id
            )
        )).scalar_one()
    )
    remaining = money(money(settlement.shortage_amount) - recovered)
    amount_dec = money(amount)
    if amount_dec > remaining:
        _error(422, "VALIDATION_ERROR", "Recovery cannot exceed the remaining shortage",
               {"amount": f"At most {remaining}"})

    db.add(ITopUpShortageRecovery(
        house_id=house_id, settlement_id=settlement.id, amount=amount_dec,
        note=note, created_by=user_id,
    ))
    new_recovered = money(recovered + amount_dec)
    if new_recovered >= money(settlement.shortage_amount):
        settlement.status = "recovered"
    await db.flush()
    return {
        "id": settlement.id,
        "status": settlement.status,
        "shortage": float(settlement.shortage_amount or 0),
        "recovered": float(new_recovered),
        "remaining": float(money(money(settlement.shortage_amount) - new_recovered)),
    }
```

Adjust the Interfaces line: this returns the dict above (the route serialises it directly, matching the tests).

- [ ] **Step 5: Implement void**

```python
async def void_itopup_settlement(
    db: AsyncSession, *, house_id: int, settlement_id: int, reason: str, user_id: Optional[int]
) -> ITopUpDailySettlement:
    settlement = (
        await db.execute(
            select(ITopUpDailySettlement)
            .where(ITopUpDailySettlement.id == settlement_id, ITopUpDailySettlement.house_id == house_id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if not settlement:
        _error(404, "NOT_FOUND", "Settlement not found")
    if settlement.status == "voided":
        _error(409, "ALREADY_VOIDED", "This settlement is already voided")

    anchor = (
        await db.execute(
            select(func.max(ITopUpBalanceLedger.id)).where(
                ITopUpBalanceLedger.house_id == house_id,
                ITopUpBalanceLedger.reference_type == "itopup_settlement",
                ITopUpBalanceLedger.reference_id == settlement.id,
                ITopUpBalanceLedger.employee_id == settlement.employee_id,
            )
        )
    ).scalar_one_or_none()
    latest = (
        await db.execute(
            select(func.max(ITopUpBalanceLedger.id)).where(
                ITopUpBalanceLedger.house_id == house_id,
                ITopUpBalanceLedger.employee_id == settlement.employee_id,
            )
        )
    ).scalar_one_or_none()
    if anchor is None or latest != anchor:
        _error(409, "SETTLEMENT_LOCKED",
               "Later iTopUp activity exists for this holder; void is not allowed",
               {"settlement_id": "Settle or reverse the later activity first"})

    if settlement.sold_amount > 0:
        await apply_itopup_change(
            db, house_id=house_id, employee_id=settlement.employee_id,
            amount=money(settlement.sold_amount), movement_type="sale",
            reference_type="itopup_settlement_void", reference_id=settlement.id,
            reason="Void: iTopUp sold reversed", user_id=user_id,
        )
    if settlement.returned_amount > 0:
        await apply_itopup_change(
            db, house_id=house_id, employee_id=None,
            amount=-money(settlement.returned_amount), movement_type="transfer_out",
            reference_type="itopup_settlement_void", reference_id=settlement.id,
            reason="Void: return reversed", user_id=user_id,
        )
        await apply_itopup_change(
            db, house_id=house_id, employee_id=settlement.employee_id,
            amount=money(settlement.returned_amount), movement_type="transfer_in",
            reference_type="itopup_settlement_void", reference_id=settlement.id,
            reason="Void: return reversed", user_id=user_id,
        )
    if settlement.shortage_amount > 0:
        await apply_itopup_change(
            db, house_id=house_id, employee_id=settlement.employee_id,
            amount=money(settlement.shortage_amount), movement_type="adjustment",
            reference_type="itopup_settlement_void", reference_id=settlement.id,
            reason="Void: shortage reversed", user_id=user_id,
        )

    settlement.status = "voided"
    settlement.voided_by = user_id
    settlement.voided_at = now_naive()
    settlement.void_reason = reason.strip()
    await db.flush()
    return settlement
```

Note in the docstring: if the mother SIM no longer holds `returned_amount` (it was spent on another issue), `apply_itopup_change` raises 400 and the void is refused — that refusal is correct, the money must exist before it can be reversed.

- [ ] **Step 6: Add the three endpoints**

In `backend/app/routers/finance.py`:

```python
@router.post("/itopup/shortages/{settlement_id}/recover")
async def recover_itopup_shortage(
    settlement_id: int, payload: TopupShortageRecover, request: Request,
    house_id: int = Depends(require_house_context), db: AsyncSession = Depends(get_db),
    current_user: User = Depends(TOPUP_VERIFY),
):
    data = await svc.recover_itopup_shortage(
        db, house_id=house_id, settlement_id=settlement_id,
        amount=payload.amount, note=payload.note, user_id=current_user.id,
    )
    await db.commit()
    await log_activity(
        db, user_id=current_user.id, user_name=current_user.name, module="finance",
        action="edit", record_id=settlement_id, record_identifier="iTopUp shortage recovery",
        new_values={"amount": float(payload.amount), "remaining": data["remaining"], "status": data["status"]},
        request=request,
    )
    return {"success": True, "data": data}


@router.post("/itopup/settlements", status_code=status.HTTP_201_CREATED)
async def create_itopup_settlement(
    payload: TopupSettlementCreate, request: Request,
    house_id: int = Depends(require_house_context), db: AsyncSession = Depends(get_db),
    current_user: User = Depends(TOPUP_VERIFY),
):
    from app.models.field_sales import Sale

    sale = (await db.execute(
        select(Sale).where(Sale.id == payload.sale_id, Sale.house_id == house_id, Sale.is_deleted.is_(False))
    )).scalar_one_or_none()
    if not sale or sale.status != "approved":
        raise HTTPException(status_code=404, detail="Approved sale not found in this house")
    settlement = await svc.settle_sale_itopup(
        db, house_id=house_id, sale=sale, user_id=current_user.id,
        sold=payload.itopup_sold, returned=payload.itopup_returned, notes=payload.notes,
    )
    await db.commit()
    await log_activity(
        db, user_id=current_user.id, user_name=current_user.name, module="finance",
        action="create", record_id=settlement.id, record_identifier=sale.sale_no,
        new_values={"sold": float(settlement.sold_amount), "returned": float(settlement.returned_amount),
                    "shortage": float(settlement.shortage_amount)},
        request=request, status_code=201,
    )
    return {"success": True, "data": {
        "id": settlement.id, "sale_id": settlement.sale_id,
        "sold": float(settlement.sold_amount or 0),
        "returned": float(settlement.returned_amount or 0),
        "shortage": float(settlement.shortage_amount or 0),
        "status": settlement.status,
    }}


@router.post("/itopup/settlements/{settlement_id}/void")
async def void_itopup_settlement(
    settlement_id: int, payload: TopupSettlementVoid, request: Request,
    house_id: int = Depends(require_house_context), db: AsyncSession = Depends(get_db),
    current_user: User = Depends(TOPUP_VERIFY),
):
    settlement = await svc.void_itopup_settlement(
        db, house_id=house_id, settlement_id=settlement_id,
        reason=payload.reason, user_id=current_user.id,
    )
    await db.commit()
    await log_activity(
        db, user_id=current_user.id, user_name=current_user.name, module="finance",
        action="edit", record_id=settlement.id, record_identifier="iTopUp settlement void",
        new_values={"status": "voided", "reason": payload.reason}, request=request,
    )
    return {"success": True, "data": {"id": settlement.id, "status": settlement.status}}
```

Import the three new schemas in the router's schema import.

- [ ] **Step 7: Run the tests**

Run: `cd backend && python -m pytest tests/test_itopup_daily_cycle.py tests/test_finance_api.py -q`
Expected: PASS.

- [ ] **Step 8: Run the whole backend suite**

Run: `cd backend && python -m pytest -q`
Expected: PASS (no regressions).

- [ ] **Step 9: Commit**

```bash
git add backend/app/schemas/finance.py backend/app/services/finance_service.py backend/app/routers/finance.py backend/tests/test_itopup_daily_cycle.py
git commit -m "feat(itopup): recover shortages, void and re-settle a settlement"
```

---

### Task 7: iTopUp card on the New Stock Issue page

**Files:**
- Modify: `frontend/src/app/inventory/issues/new/page.tsx`
- Modify: `frontend/src/i18n/translations.ts`
- Test: manual (this repo has no frontend test runner)

**Interfaces:**
- Consumes: `POST /v1/inventory/issues` with `itopup_amount` (Task 2); `GET /v1/finance/itopup/balances` (`{employee_id, employee_name, balance}` rows, mother = `employee_id: null`).
- Produces: no exports.

- [ ] **Step 1: Add the i18n keys (en + bn)**

Under `inventory.issues` in both language trees, add these 7 keys with these exact names:

| key | en | bn |
|---|---|---|
| `itopup_title` | `iTopUp Balance` | `আইটপআপ ব্যালেন্স` |
| `itopup_desc` | `Send money balance from the mother SIM to the selected employee together with this issue voucher.` | `এই ইস্যু ভাউচারের সাথে মাদার সিম থেকে নির্বাচিত কর্মচারীকে টাকার ব্যালেন্স পাঠান।` |
| `itopup_amount` | `iTopUp amount` | `আইটপআপ পরিমাণ` |
| `itopup_mother_available` | `Mother SIM available` | `মাদার সিমে আছে` |
| `itopup_holder_balance` | `Current holder balance` | `বর্তমান হোল্ডার ব্যালেন্স` |
| `itopup_invalid` | `Enter a valid iTopUp amount (0 or more)` | `সঠিক আইটপআপ পরিমাণ দিন (০ বা বেশি)` |
| `itopup_exceeds` | `Only {{available}} is available on the mother SIM` | `মাদার সিমে আছে মাত্র {{available}}` |

Use the existing `inventory.common.required_product` for the "product or iTopUp" error.

- [ ] **Step 2: Add permissions and balance state**

In the component, next to `canIssue`:

```tsx
  const canITopUp = hasPermission("itopup_balance.create");
  const canViewITopUp = hasPermission("itopup_balance.view");
```

State:

```tsx
  const [itopupAmount, setItopupAmount] = useState("");
  const [motherBalance, setMotherBalance] = useState<number | null>(null);
  const [holderBalance, setHolderBalance] = useState<number | null>(null);
```

Loader that runs whenever `houseId`, `employeeId`, `canViewITopUp` change:

```tsx
  useEffect(() => {
    if (!houseId || !canViewITopUp) {
      setMotherBalance(null);
      setHolderBalance(null);
      return;
    }
    let cancelled = false;
    apiClient
      .get("/v1/finance/itopup/balances", { headers: houseHeaders(Number(houseId)) })
      .then((res) => {
        if (cancelled) return;
        const rows: { employee_id: number | null; balance: number }[] = res.data?.data || [];
        const mother = rows.find((row) => row.employee_id === null);
        const holder = employeeId
          ? rows.find((row) => row.employee_id === Number(employeeId))
          : undefined;
        setMotherBalance(mother ? Number(mother.balance) : 0);
        setHolderBalance(holder ? Number(holder.balance) : 0);
      })
      .catch(() => {
        if (!cancelled) {
          setMotherBalance(null);
          setHolderBalance(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [houseId, employeeId, canViewITopUp]);
```

Import `apiClient` from `@/lib/api` if the page does not already import it (it currently uses `axios`; use `apiClient` for this read-only call so the auth header is automatic, matching `finance/itopup`).

- [ ] **Step 3: Render the card after the product section**

Insert a card (same `cardClass`-style wrapper already used on this page) between the product section and the notes/summary block, rendered only when `canITopUp`:

- Header: `t("inventory.issues.itopup_title")` + `t("inventory.issues.itopup_desc")`.
- Two read-only rows shown only when `canViewITopUp`: mother available (`money(motherBalance)`), holder balance (`money(holderBalance)`).
- `<input type="number" inputMode="decimal" min={0} step="0.01" value={itopupAmount} onChange={...} className={inputClass} />` labelled `t("inventory.issues.itopup_amount")`.
- Inline `<FieldError message={fieldErrors.itopup_amount} />`.

Use `money` from the shared finance UI helpers for display.

- [ ] **Step 4: Validate and submit**

In `validate()` replace the product rule:

```tsx
    const itopupValue = itopupAmount.trim() === "" ? 0 : Number(itopupAmount);
    if (!Number.isFinite(itopupValue) || itopupValue < 0) {
      errors.itopup_amount = t("inventory.issues.itopup_invalid");
    } else if (canViewITopUp && motherBalance !== null && itopupValue > motherBalance) {
      errors.itopup_amount = t("inventory.issues.itopup_exceeds", {
        available: money(motherBalance),
      });
    }
    if (lines.length === 0 && itopupValue <= 0) {
      errors.lines = t("inventory.common.required_product");
    }
```

In the payload add `itopup_amount: itopupAmount.trim() === "" ? 0 : Number(itopupAmount),`.

On success reset `setItopupAmount("")`. In the catch block map `fields?.itopup_amount` to `mapped.itopup_amount`.

- [ ] **Step 5: Verify**

Run: `cd frontend && npx tsc --noEmit`
Expected: no errors.
Run: `cd frontend && npm run lint`
Expected: no errors.

Manual: open `/inventory/issues/new` at 375 / 768 / 1280 — the card stacks without horizontal scroll, the input is 44px high, en/bn labels switch, and submitting an iTopUp-only voucher navigates back with a success toast.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/app/inventory/issues/new/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(itopup): issue balance from the stock issue page"
```

---

### Task 8: iTopUp section in the New Sale Entry modal

**Files:**
- Modify: `frontend/src/app/sales/page.tsx`
- Modify: `frontend/src/i18n/translations.ts`
- Test: manual

**Interfaces:**
- Consumes: `POST/PATCH /v1/sales` with `itopup_sold` / `itopup_returned` (Task 3); `GET /v1/finance/itopup/balances`; approve returns `itopup_sold`/`itopup_returned` (Task 3).
- Produces: no exports.

- [ ] **Step 1: Add the i18n keys (en + bn)**

Under `field_sales.common` in both trees:

| key | en | bn |
|---|---|---|
| `itopup_title` | `iTopUp` | `আইটপআপ` |
| `itopup_desc` | `Enter the iTopUp sold and the amount the employee hands back. Approval settles the balance.` | `বিক্রি হওয়া আইটপআপ এবং কর্মচারী যে টাকা ফেরত দিচ্ছে তা লিখুন। অনুমোদনে ব্যালেন্স সেটেল হবে।` |
| `itopup_balance` | `Current balance` | `বর্তমান ব্যালেন্স` |
| `itopup_sold` | `iTopUp sold` | `আইটপআপ বিক্রি` |
| `itopup_returned` | `Returned to mother SIM` | `মাদার সিমে ফেরত` |
| `itopup_remaining` | `Balance after sold` | `বিক্রির পর ব্যালেন্স` |
| `itopup_shortage` | `Shortage (becomes debt)` | `ঘাটতি (বাকি হিসেবে থাকবে)` |
| `itopup_invalid` | `Enter a valid amount (0 or more)` | `সঠিক পরিমাণ দিন (০ বা বেশি)` |
| `itopup_exceeds` | `Cannot exceed {{available}}` | `{{available}} এর বেশি হতে পারবে না` |
| `itopup_item_required` | `Add a product or an iTopUp amount` | `একটি পণ্য বা আইটপআপ পরিমাণ দিন` |

- [ ] **Step 2: Extend the form state and the row type**

Extend `SaleRow` with `itopup_sold: number; itopup_returned: number;`. Extend `emptyForm` with `itopup_sold: ""`, `itopup_returned: ""` and a module-level `returnedTouched` state flag:

```tsx
  const [holderITopUp, setHolderITopUp] = useState<number | null>(null);
  const [returnedTouched, setReturnedTouched] = useState(false);
```

Add `const canViewITopUp = hasPermission("itopup_balance.view");`.

- [ ] **Step 3: Load the holder balance when the employee changes**

```tsx
  useEffect(() => {
    if (!showForm || !houseId || !canViewITopUp || !form.employee_id) {
      setHolderITopUp(null);
      return;
    }
    let cancelled = false;
    apiClient
      .get("/v1/finance/itopup/balances", { headers: houseHeaders(houseId) })
      .then((res) => {
        if (cancelled) return;
        const rows: { employee_id: number | null; balance: number }[] = res.data?.data || [];
        const holder = rows.find((row) => row.employee_id === Number(form.employee_id));
        setHolderITopUp(holder ? Number(holder.balance) : 0);
      })
      .catch(() => {
        if (!cancelled) setHolderITopUp(null);
      });
    return () => {
      cancelled = true;
    };
  }, [showForm, houseId, canViewITopUp, form.employee_id]);
```

Use `apiClient` from `@/lib/api` (the page already uses `axios`; `apiClient` carries the base URL and auth header like the finance page).

Derived values next to `subtotal`:

```tsx
  const soldValue = Number(form.itopup_sold || 0);
  const returnedValue = Number(form.itopup_returned || 0);
  const itopupRemaining = holderITopUp === null ? null : Math.max(holderITopUp - soldValue, 0);
  const itopupShortage = itopupRemaining === null ? null : Math.max(itopupRemaining - returnedValue, 0);
```

When the user edits `itopup_sold` and `returnedTouched` is false, set `itopup_returned` to the new remaining automatically:

```tsx
  const onSoldChange = (value: string) => {
    const nextSold = Number(value || 0);
    const remaining = holderITopUp === null ? null : Math.max(holderITopUp - nextSold, 0);
    setForm((current) => ({
      ...current,
      itopup_sold: value,
      itopup_returned: returnedTouched || remaining === null ? current.itopup_returned : String(remaining),
    }));
  };
```

- [ ] **Step 4: Render the section in the modal**

After the product/quantity/price block inside the modal, render when `hasPermission("itopup_balance.create")`:

- Header `t("field_sales.common.itopup_title")` + description.
- Read-only rows (only when `canViewITopUp`): current balance, balance after sold, shortage preview.
- Two amount inputs (`itopup_sold`, `itopup_returned`) with `type="number"`, `min={0}`, `step="0.01"`, 44px height, `onChange` for sold using `onSoldChange`, for returned `setReturnedTouched(true)` and `setForm`.
- Field errors under each input.

- [ ] **Step 5: Validate and submit**

In `submitForm`, replace the product requirement:

```tsx
    const soldValue = Number(form.itopup_sold || 0);
    const returnedValue = Number(form.itopup_returned || 0);
    if (!form.product_id && soldValue <= 0 && returnedValue <= 0) {
      errors.product_id = t("field_sales.common.itopup_item_required");
    }
    if (form.product_id && (!quantity.trim() || !Number.isInteger(quantityValue) || quantityValue <= 0)) {
      errors.quantity = t("inventory.common.invalid_quantity");
    }
    if (soldValue < 0 || returnedValue < 0) {
      errors.itopup_sold = t("field_sales.common.itopup_invalid");
    } else if (canViewITopUp && holderITopUp !== null && soldValue > holderITopUp) {
      errors.itopup_sold = t("field_sales.common.itopup_exceeds", { available: money(holderITopUp) });
    } else if (canViewITopUp && itopupRemaining !== null && returnedValue > itopupRemaining) {
      errors.itopup_returned = t("field_sales.common.itopup_exceeds", { available: money(itopupRemaining) });
    }
```

Build `items` only when a product is chosen:

```tsx
      const payload = {
        ...,
        itopup_sold: soldValue,
        itopup_returned: returnedValue,
        items: form.product_id
          ? [{ product_id: Number(form.product_id), quantity: quantityValue, unit_price: unitPrice }]
          : [],
      };
```

Reset `returnedTouched` in `resetForm()` and when opening the form for edit (prefill `itopup_sold`/`itopup_returned` from the sale and set `returnedTouched(true)`).

- [ ] **Step 6: Show the amounts in the approve dialog and the detail**

In the approve confirmation modal body, when `approveTarget.itopup_sold || approveTarget.itopup_returned`, show two read-only lines — sold and returned — plus a short note that approving settles the iTopUp balance. Do not compute or print a shortage there: the server owns that number and the client's balance may be stale. Show the same two values in the sale detail panel.

- [ ] **Step 7: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: no errors.

Manual at 375 / 768 / 1280: create a sale with product + iTopUp sold/returned, approve it, then confirm the balance moved on `/finance/itopup`; create an iTopUp-only sale and confirm it submits; en/bn switch.

- [ ] **Step 8: Commit**

```bash
git add frontend/src/app/sales/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(itopup): enter sold and returned balance in the sale modal"
```

---

### Task 9: Daily Cycle tab on the iTopUp page

**Files:**
- Modify: `frontend/src/app/finance/itopup/page.tsx`
- Modify: `frontend/src/i18n/translations.ts`
- Test: manual

**Interfaces:**
- Consumes: `GET /v1/finance/itopup/cycle`, `GET /v1/finance/itopup/shortages`, `POST /v1/finance/itopup/shortages/{id}/recover`, `POST /v1/finance/itopup/settlements/{id}/void`, `POST /v1/finance/itopup/settlements` (Tasks 5-6).
- Produces: no exports.

- [ ] **Step 1: Add the i18n keys (en + bn)**

`finance.itopup.tabs.cycle` → `Daily Cycle` / `দৈনিক সাইকেল`.

Under `finance.itopup.cycle`:

| key | en | bn |
|---|---|---|
| `title` | `Daily iTopUp cycle` | `দৈনিক আইটপআপ সাইকেল` |
| `desc` | `Issued, sold, returned and shortage per holder for the selected business date.` | `নির্বাচিত তারিখের প্রতি হোল্ডারের ইস্যু, বিক্রি, ফেরত ও ঘাটতি।` |
| `issued` | `Issued` | `ইস্যু` |
| `sold` | `Sold` | `বিক্রি` |
| `returned` | `Returned` | `ফেরত` |
| `shortage` | `Shortage` | `ঘাটতি` |
| `balance` | `Balance` | `ব্যালেন্স` |
| `settlements` | `Settlements` | `সেটেলমেন্ট` |
| `status` | `Status` | `অবস্থা` |
| `last_settlement` | `Last settlement` | `সর্বশেষ সেটেলমেন্ট` |
| `mother_sim_available` | `Mother SIM now` | `মাদার সিমে এখন` |
| `empty` | `No iTopUp activity` | `কোনো আইটপআপ লেনদেন নেই` |
| `empty_desc` | `No issue or settlement was recorded for this date.` | `এই তারিখে কোনো ইস্যু বা সেটেলমেন্ট হয়নি।` |
| `status_settled` | `Settled` | `সেটেল হয়েছে` |
| `status_shortage` | `Shortage` | `ঘাটতি` |
| `status_recovered` | `Recovered` | `আদায় হয়েছে` |
| `status_voided` | `Voided` | `বাতিল` |
| `settlements_title` | `Settlements of the day` | `দিনের সেটেলমেন্ট` |
| `void` | `Void` | `বাতিল করুন` |
| `void_title` | `Void settlement` | `সেটেলমেন্ট বাতিল` |
| `void_desc` | `The money movements are reversed and the sale can be settled again. Product stock is untouched.` | `টাকার লেনদেন উল্টে যাবে এবং সেলটি আবার সেটেল করা যাবে। পণ্যের স্টকে কোনো পরিবর্তন হবে না।` |
| `void_reason` | `Reason` | `কারণ` |
| `void_reason_placeholder` | `Why is this settlement wrong?` | `এই সেটেলমেন্ট কেন ভুল?` |
| `void_success` | `Settlement voided` | `সেটেলমেন্ট বাতিল হয়েছে` |
| `settle_again` | `Settle again` | `আবার সেটেল করুন` |
| `settle_again_title` | `Settle this sale again` | `এই সেলটি আবার সেটেল করুন` |
| `settle_again_desc` | `Enter the corrected iTopUp sold and returned amounts.` | `সংশোধিত আইটপআপ বিক্রি ও ফেরতের পরিমাণ দিন।` |
| `settle_again_success` | `Settlement saved` | `সেটেলমেন্ট সংরক্ষিত হয়েছে` |
| `outstanding_title` | `Outstanding iTopUp debts` | `বাকি আইটপআপ` |
| `outstanding_desc` | `Shortages carried forward from settled days until they are recovered.` | `সেটেল হওয়া দিনের ঘাটতি, আদায় না হওয়া পর্যন্ত বাকি থাকবে।` |
| `recovered` | `Recovered` | `আদায়` |
| `remaining` | `Remaining` | `বাকি` |
| `recover` | `Recover` | `আদায় করুন` |
| `recover_title` | `Recover shortage` | `ঘাটতি আদায়` |
| `recover_amount` | `Amount` | `পরিমাণ` |
| `recover_note` | `Note` | `নোট` |
| `recover_success` | `Shortage recovery saved` | `ঘাটতি আদায় সংরক্ষিত হয়েছে` |
| `empty_debts` | `No outstanding debt` | `কোনো বাকি নেই` |
| `validation_amount` | `Enter an amount within the remaining shortage` | `বাকি ঘাটতির মধ্যে পরিমাণ দিন` |
| `validation_reason` | `Reason must be at least 3 characters` | `কারণ কমপক্ষে ৩ অক্ষরের হতে হবে` |

- [ ] **Step 2: Add types, state and fetch**

Add to the `Tab` union `"cycle"`, extend the tabs array with `{ key: "cycle", label: t("finance.itopup.tabs.cycle") }` after `reconciliation`, and add:

```tsx
interface CycleHolder { employee_id: number; employee_name: string | null; employee_type: string | null; issued: number; sold: number; returned: number; shortage: number; settlements: number; balance: number | null; last_settlement_at: string | null; }
interface CycleSettlement { id: number; sale_id: number; sale_no: string | null; employee_id: number; employee_name: string | null; business_date: string; sold: number; returned: number; balance_before_return: number; shortage: number; recovered: number; remaining: number; status: string; settled_at: string | null; can_void: boolean; }
interface CyclePayload { business_date: string; is_today: boolean; mother_sim_balance: number; summary: { issued: number; sold: number; returned: number; shortage: number }; holders: CycleHolder[]; settlements: CycleSettlement[]; }
interface ShortageItem { id: number; business_date: string; employee_id: number; employee_name: string | null; shortage: number; recovered: number; remaining: number; status: string; settled_at: string | null; }
interface ShortagePayload { items: ShortageItem[]; totals: { shortage: number; recovered: number; remaining: number }; }
```

State:

```tsx
  const [cycleDate, setCycleDate] = useState(todayISO());
  const [cycle, setCycle] = useState<CyclePayload | null>(null);
  const [cycleLoading, setCycleLoading] = useState(false);
  const [shortages, setShortages] = useState<ShortagePayload | null>(null);
  const [shortagesLoading, setShortagesLoading] = useState(false);
  const [voidTarget, setVoidTarget] = useState<CycleSettlement | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voidError, setVoidError] = useState<string | null>(null);
  const [voiding, setVoiding] = useState(false);
  const [resettleTarget, setResettleTarget] = useState<CycleSettlement | null>(null);
  const [resettleSold, setResettleSold] = useState("");
  const [resettleReturned, setResettleReturned] = useState("");
  const [resettleError, setResettleError] = useState<string | null>(null);
  const [resettling, setResettling] = useState(false);
  const [recoverTarget, setRecoverTarget] = useState<ShortageItem | null>(null);
  const [recoverAmount, setRecoverAmount] = useState("");
  const [recoverNote, setRecoverNote] = useState("");
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
```

`fetchCycle` and `fetchShortages` follow `fetchReconciliation` exactly (`apiClient.get("/v1/finance/itopup/cycle", { params: { date: cycleDate }, headers })` and `"/v1/finance/itopup/shortages"` with `params: { status: "all" }`), set/clear state, toast the generic error. Run them from the existing `useEffect` that reacts to `tab`, and include them in the manual refresh handler (the `RefreshCw` button).

- [ ] **Step 3: Render the tab**

When `tab === "cycle"`, render:

1. A date input identical in markup to the reconciliation tab (`type="date"`, `max={todayISO()}`, same classes), bound to `cycleDate`.
2. Four `SummaryCard`s: issued, sold, returned, shortage (`money(...)`), plus a small `t("finance.itopup.cycle.mother_sim_available")` value.
3. Holder table inside `cardClass`, header row `holder / issued / sold / returned / shortage / balance / settlements / status`, `TableSkeleton rows={4}` while `cycleLoading`, `EmptyState` when there are no holders. Balance cell prints `—` when `holder.balance === null`.
4. Settlements list: `sale_no`, holder, sold, returned, shortage, recovered, remaining, status pill, settled_at, and, when `canVerify`, a `Void` button disabled unless `settlement.can_void`, plus a `Settle again` button when `settlement.status === "voided"`.
5. Outstanding debts card: totals row + table (`date, holder, shortage, recovered, remaining, status, action`), with `Recover` gated by `canVerify` and disabled when `remaining <= 0`.

Below `lg`, render the holders and debts as stacked cards (same pattern the balances tab already uses) so 375px has no horizontal scroll.

- [ ] **Step 4: Add the three modals**

Use the page's existing `Modal` + `Field` + `FieldError` + `btnPrimary`/`btnSecondary` helpers:

- **Void**: reason textarea, validate `>= 3` chars with `cycle.validation_reason`, `POST /v1/finance/itopup/settlements/${id}/void` with `{ reason }`, then toast `void_success`, close, refetch cycle and shortages.
- **Settle again**: two amount inputs pre-filled from `sold`/`returned`, validate `>= 0` and `returned <= sold balance` server-side only (map field errors), `POST /v1/finance/itopup/settlements` with `{ sale_id, itopup_sold, itopup_returned }`, toast `settle_again_success`, refetch.
- **Recover**: amount (max remaining shown) + note, validate `0 < amount <= remaining`, `POST /v1/finance/itopup/shortages/${id}/recover` with `{ amount, note }`, toast `recover_success`, refetch.

Every submit button shows a spinner and is disabled while its `saving` flag is true.

- [ ] **Step 5: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: no errors.

Manual at 375 / 768 / 1280: the four tabs fit and scroll horizontally as tabs only (not the page), the cycle table has no horizontal page scroll, touch targets are 44x44, en/bn switch, a past date shows no live balance, and void → settle again restores the holder to zero.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/app/finance/itopup/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(itopup): add daily cycle, shortage recovery and settlement correction UI"
```

---

### Task 10: Full verification and design sync

**Files:**
- Modify: `docs/superpowers/specs/2026-12-08-itopup-daily-cycle-design.md` (only if an implementation detail diverged)

**Interfaces:**
- Consumes: everything above.
- Produces: nothing.

- [ ] **Step 1: Run the backend suite**

Run: `cd backend && python -m pytest -q`
Expected: all tests pass; report the actual count line.

- [ ] **Step 2: Run the guard suites explicitly**

Run: `cd backend && python -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py tests/test_plan_modules_parity.py tests/test_module_coverage.py`
Expected: all pass.

- [ ] **Step 3: Run the frontend checks**

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: both clean.

- [ ] **Step 4: Manual end-to-end walkthrough**

On a dev database, with a house that has a mother SIM balance:
1. Issue 1,000 iTopUp with a product; check the mother SIM `-1,000` and the holder `+1,000` on `/finance/itopup` → Balances.
2. Issue another 500 the same day; the holder shows 1,500.
3. Create a sale with a product, iTopUp sold 1,200, returned 250; approve it; the holder shows 0 and the mother SIM is `+250` with a 50 shortage on the Daily Cycle tab.
4. Recover the 50 on the outstanding debts card; status flips to Recovered.
5. Void a settlement (latest day), confirm the money returns, then Settle again with corrected numbers.
6. Switch language and confirm every new label changes; check `<html lang>`.
7. Resize to 375 / 768 / 1280 and confirm no horizontal page scroll.

- [ ] **Step 5: Sync the design doc if anything diverged**

If the implementation differs from the spec in any decision (for example the exact settlement-correction flow), update the matching paragraph in `docs/superpowers/specs/2026-12-08-itopup-daily-cycle-design.md` so the spec still argues from reality, then:

```bash
git add docs/superpowers/specs/2026-12-08-itopup-daily-cycle-design.md
git commit -m "docs(itopup): sync design with the shipped daily cycle"
```

- [ ] **Step 6: Report**

Report the exact output of each verification command. Never claim completion without the run.

---

## Self-Review

**Spec coverage**

| Spec requirement | Task |
|---|---|
| Issue with the stock voucher, many per day | 2 |
| iTopUp-only issue voucher | 2 |
| Sold/returned on the sale, item optional | 3 |
| Settle at approval, shortage as debt, holder zeroed | 4 |
| Closed date blocked, insufficient balance blocked, returned > remaining rejected | 4 |
| One settlement per sale (unique), retried approval safe | 1, 4 |
| Cycle view per holder/date, live balance today only | 5 |
| Outstanding debt list with recovered/remaining | 5 |
| Shortage recovery partial/full | 6 |
| Void + re-settle correction | 6 |
| Permissions (`.view`, `.create`, `.verify`) | 2, 4, 5, 6 |
| Audit for issue/approve/settle/void/recover | 2, 4, 6 |
| i18n en+bn, no new route | 7, 8, 9 |
| Skeletons, responsive, touch targets | 7, 8, 9 |
| Tests and verification commands | 1-6, 10 |

**Review Focus tests**: 1 → Task 3 `test_itopup_only_sale_is_created_and_submitted` + Task 4 `test_approve_settles_itopup_and_returns_to_mother`; 2 → Task 4 `test_sold_above_balance_is_rejected` (holder row locked by `get_itopup_balance(..., for_update=True)`); 3 → Task 6 `test_void_reverses_money_and_allows_resettle`; 4 → Task 5 `test_cycle_past_date_hides_live_balance`; 5 → Task 5 `test_cycle_shows_carrying_balance_holder_without_activity_today`.

**Correction-path decision (spec updated to match):** the first draft of the spec said a void "lets the sale be corrected and approved again". Re-approving would decrement product stock twice, so the spec and this plan keep the sale approved, reverse only the money, and re-settle through `POST /api/v1/finance/itopup/settlements`. The partial unique index on `(house_id, sale_id) WHERE status <> 'voided'` is what makes that possible.

**Type consistency check:** `settle_sale_itopup` returns `ITopUpDailySettlement|None` and is used by Task 6's route accordingly; `recover_itopup_shortage` returns a dict (`id, status, shortage, recovered, remaining`) in both Task 6's service and route and in the tests; cycle JSON keys (`balance_before_return`, `can_void`, `sold`, `returned`, `shortage`, `recovered`, `remaining`) match between Task 5's service, Task 5's tests and Task 9's frontend interfaces; recovery/void field names match `TopupShortageRecover` / `TopupSettlementVoid`.
