"""iTopUp daily cycle: issue -> sale -> settle -> shortage."""

from datetime import date, timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.models.activity_log import ActivityLog
from app.models.employee import Employee
from app.models.finance import DailyClosing
from app.models.field_sales import Sale
from app.models.house import House
from app.models.itopup_balance import (
    ITopUpBalance,
    ITopUpBalanceLedger,  # noqa: F401  (used by later tasks)
    ITopUpDailySettlement,
    ITopUpShortageRecovery,  # noqa: F401  (used by later tasks)
    ITopUpTransfer,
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

ITOPUP_PERMS = (
    "itopup_balance.view",
    "itopup_balance.create",
    "itopup_balance.edit",
    "itopup_balance.verify",
)
SALES_PERMS = (
    "field_sales.view",
    "field_sales.create",
    "field_sales.edit",
    "field_sales.submit",
    "field_sales.approve",
    "field_sales.reject",
)
INVENTORY_PERMS = ("inventory.view", "inventory.issue")


def _user(house, permissions=ITOPUP_PERMS + SALES_PERMS + INVENTORY_PERMS, employee=None):
    return SimpleNamespace(
        id=11,
        name="Cycle Tester",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                name="operator",
                permissions=[SimpleNamespace(name=p) for p in permissions],
            )
        ],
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

    product = Product(
        product_code="CYC-P1", category="SIM", product_name="Cycle SIM", status="Active"
    )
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

    receipt = await inv.create_receipt(
        db, house_id=house.id, user_id=1, data=ReceiptCreate(product_id=product.id, quantity=10)
    )
    await db.commit()
    await inv.post_receipt(db, house_id=house.id, doc_id=receipt.id, user_id=1)
    await db.commit()

    return {
        "house": house,
        "other": other,
        "product": product,
        "employee": employee,
        "receipt": receipt,
    }


async def test_settlement_columns_and_partial_unique_index(db, data):
    house_id = data["house"].id
    employee_id = data["employee"].id
    sale = Sale(
        house_id=house_id,
        employee_id=employee_id,
        business_date=TODAY,
        itopup_sold=Decimal("100.00"),
        itopup_returned=Decimal("0.00"),
    )
    db.add(sale)
    await db.flush()
    sale_id = sale.id

    settlement = ITopUpDailySettlement(
        house_id=house_id,
        employee_id=employee_id,
        sale_id=sale_id,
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
        house_id=house_id,
        employee_id=employee_id,
        sale_id=sale_id,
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

    db.add(
        ITopUpDailySettlement(
            house_id=house_id,
            employee_id=employee_id,
            sale_id=sale_id,
            business_date=TODAY,
            status="settled",
        )
    )
    await db.commit()

    assert (
        await db.execute(select(func.count(ITopUpDailySettlement.id)))
    ).scalar_one() == 2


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
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.post(
        "/api/v1/inventory/issues",
        headers={"X-House-ID": str(house_id)},
        json={"employee_id": employee_id, "itopup_amount": 999999},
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
    assert await _holder_balance(db, house_id, employee_id) == Decimal("0.00")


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
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], permissions=INVENTORY_PERMS
    )
    response = await client.post(
        "/api/v1/inventory/issues",
        headers={"X-House-ID": str(house_id)},
        json={"employee_id": employee_id, "itopup_amount": 100},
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


async def test_itopup_only_sale_is_created_and_submitted(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 120)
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
    assert await _holder_balance(db, data["house"].id, data["employee"].id) == Decimal("120.00")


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
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _sale(api, data, sold=600, returned=400)

    approved = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(house_id)},
    )
    assert approved.status_code == 200, approved.text
    assert await _holder_balance(db, house_id, employee_id) == Decimal("0.00")
    assert await _mother_balance(db, house_id) == Decimal("9400.00")

    settlement = (await db.execute(select(ITopUpDailySettlement))).scalar_one()
    assert settlement.sale_id == sale["id"]
    assert settlement.sold_amount == Decimal("600.00")
    assert settlement.returned_amount == Decimal("400.00")
    assert settlement.balance_before_return == Decimal("400.00")
    assert settlement.shortage_amount == Decimal("0.00")
    assert settlement.status == "settled"


async def test_approve_records_shortage_and_zeroes_holder(api, db, data):
    app, client = api
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _sale(api, data, sold=600, returned=350)

    approved = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(house_id)},
    )
    assert approved.status_code == 200, approved.text
    settlement = (await db.execute(select(ITopUpDailySettlement))).scalar_one()
    assert settlement.shortage_amount == Decimal("50.00")
    assert settlement.status == "shortage"
    assert await _holder_balance(db, house_id, employee_id) == Decimal("0.00")
    assert await _mother_balance(db, house_id) == Decimal("9350.00")


async def test_draft_sale_does_not_move_itopup(api, db, data):
    app, _ = api
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _sale(api, data, sold=600, returned=400, submit=False)
    assert await _holder_balance(db, house_id, employee_id) == Decimal("1000.00")
    assert (await db.execute(select(func.count(ITopUpDailySettlement.id)))).scalar_one() == 0


async def test_returned_above_remaining_is_rejected(api, db, data):
    app, client = api
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _sale(api, data, sold=600, returned=900)
    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(house_id)},
    )
    assert response.status_code == 422, response.text
    await db.rollback()
    assert await _holder_balance(db, house_id, employee_id) == Decimal("1000.00")
    assert (await db.execute(select(func.count(ITopUpDailySettlement.id)))).scalar_one() == 0


async def test_sold_above_balance_is_rejected(api, db, data):
    app, client = api
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 100)
    # A sale submitted before a balance drop must still be refused on approval.
    sale = Sale(
        house_id=house_id,
        employee_id=employee_id,
        business_date=TODAY,
        status="submitted",
        itopup_sold=Decimal("300.00"),
        itopup_returned=Decimal("0.00"),
    )
    db.add(sale)
    await db.commit()
    response = await client.post(
        f"/api/v1/sales/{sale.id}/approve",
        headers={"X-House-ID": str(house_id)},
    )
    assert response.status_code == 400, response.text
    assert response.json()["detail"]["code"] == "INSUFFICIENT_ITOPUP"
    await db.rollback()
    assert await _holder_balance(db, house_id, employee_id) == Decimal("100.00")


async def test_approve_requires_itopup_create_permission(api, db, data):
    app, client = api
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 500)
    sale = await _sale(api, data, sold=100, returned=400)

    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        permissions=("field_sales.view", "field_sales.approve", "itopup_balance.view"),
    )
    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(house_id)},
    )
    assert response.status_code == 403
    await db.rollback()
    assert await _holder_balance(db, house_id, employee_id) == Decimal("500.00")


async def test_closed_date_blocks_itopup_settlement(api, db, data):
    app, client = api
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 500)
    sale = await _sale(api, data, sold=100, returned=400)
    db.add(
        DailyClosing(
            house_id=house_id,
            business_date=TODAY,
            status="approved",
            counted_cash=Decimal("0"),
        )
    )
    await db.commit()

    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(house_id)},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "DATE_CLOSED"
    await db.rollback()
    assert await _holder_balance(db, house_id, employee_id) == Decimal("500.00")


async def test_sale_approval_audits_iTopup_settlement(api, db, data):
    app, client = api
    house_id = data["house"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _sale(api, data, sold=600, returned=350)
    response = await client.post(
        f"/api/v1/sales/{sale['id']}/approve",
        headers={"X-House-ID": str(house_id)},
    )
    assert response.status_code == 200, response.text

    sale_log = (
        await db.execute(
            select(ActivityLog).where(
                ActivityLog.module == "field_sales",
                ActivityLog.action == "approve",
                ActivityLog.record_id == sale["id"],
            )
        )
    ).scalar_one()
    assert sale_log.new_values["itopup_sold"] == 600.0
    assert sale_log.new_values["itopup_returned"] == 350.0
    assert sale_log.new_values["itopup_shortage"] == 50.0

    settlement_log = (
        await db.execute(
            select(ActivityLog).where(
                ActivityLog.module == "finance",
                ActivityLog.action == "create",
                ActivityLog.record_identifier == sale["sale_no"],
            )
        )
    ).scalar_one()
    assert settlement_log.new_values == {
        "itopup_sold": 600.0,
        "itopup_returned": 350.0,
        "itopup_shortage": 50.0,
    }


async def _approve_settled_sale(api, data, *, sold, returned, business_date=TODAY):
    app, client = api
    sale = await _sale(
        api,
        data,
        sold=sold,
        returned=returned,
        business_date=business_date,
    )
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
    await _approve_settled_sale(
        api, data, sold=600, returned=400, business_date=YESTERDAY
    )
    await _issue(api, data, 700)

    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(data["house"].id)},
        params={"date": YESTERDAY.isoformat()},
    )
    holder = response.json()["data"]["holders"][0]
    assert holder["balance"] is None
    assert response.json()["data"]["mother_sim_balance"] is None
    settlement = response.json()["data"]["settlements"][0]
    assert settlement["balance_before_return"] == 400.0


async def test_cycle_shows_carrying_balance_holder_without_activity_today(api, db, data):
    app, client = api
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    db.add(
        ITopUpBalance(
            house_id=house_id,
            employee_id=employee_id,
            balance=Decimal("275.00"),
        )
    )
    await db.commit()

    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(house_id)},
        params={"date": TODAY.isoformat()},
    )
    assert response.status_code == 200, response.text
    holders = response.json()["data"]["holders"]
    assert [holder["employee_id"] for holder in holders] == [employee_id]
    assert holders[0]["balance"] == 275.0


async def test_cycle_can_void_exact_balance_sale(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=1000, returned=0)

    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        headers={"X-House-ID": str(data["house"].id)},
        params={"date": TODAY.isoformat()},
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["settlements"][0]["can_void"] is True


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


async def _settlement_row(db, house_id):
    return (
        await db.execute(
            select(ITopUpDailySettlement).where(
                ITopUpDailySettlement.house_id == house_id
            )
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
    house_id = data["house"].id
    employee_id = data["employee"].id
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    sale = await _approve_settled_sale(api, data, sold=600, returned=350)
    settlement = await _settlement_row(db, house_id)
    headers = {"X-House-ID": str(house_id)}

    voided = await client.post(
        f"/api/v1/finance/itopup/settlements/{settlement.id}/void",
        headers=headers,
        json={"reason": "Returned amount typed wrongly"},
    )
    assert voided.status_code == 200, voided.text
    assert voided.json()["data"]["status"] == "voided"
    assert await _holder_balance(db, house_id, employee_id) == Decimal("1000.00")
    assert await _mother_balance(db, house_id) == Decimal("9000.00")

    resettled = await client.post(
        "/api/v1/finance/itopup/settlements",
        headers=headers,
        json={"sale_id": sale["id"], "itopup_sold": 600, "itopup_returned": 400},
    )
    assert resettled.status_code == 201, resettled.text
    assert resettled.json()["data"]["shortage"] == 0.0
    assert await _holder_balance(db, house_id, employee_id) == Decimal("0.00")
    assert await _mother_balance(db, house_id) == Decimal("9400.00")


async def test_void_allows_sale_with_exact_balance_sold(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=1000, returned=0)
    settlement = await _settlement_row(db, data["house"].id)

    response = await client.post(
        f"/api/v1/finance/itopup/settlements/{settlement.id}/void",
        headers={"X-House-ID": str(data["house"].id)},
        json={"reason": "Correcting recorded sale"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["status"] == "voided"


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
        data["house"],
        permissions=("itopup_balance.view", "itopup_balance.create"),
    )
    response = await client.post(
        f"/api/v1/finance/itopup/shortages/{settlement.id}/recover",
        headers={"X-House-ID": str(data["house"].id)},
        json={"amount": 10},
    )
    assert response.status_code == 403


async def test_cycle_includes_voided_settlements_for_resettlement(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    await _issue(api, data, 1000)
    await _approve_settled_sale(api, data, sold=600, returned=350)
    settlement = await _settlement_row(db, data["house"].id)
    headers = {"X-House-ID": str(data["house"].id)}

    voided = await client.post(
        f"/api/v1/finance/itopup/settlements/{settlement.id}/void",
        headers=headers,
        json={"reason": "Correcting the sale amounts"},
    )
    assert voided.status_code == 200, voided.text

    response = await client.get(
        "/api/v1/finance/itopup/cycle",
        params={"date": TODAY.isoformat()},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    rows = response.json()["data"]["settlements"]
    assert any(row["id"] == settlement.id and row["status"] == "voided" for row in rows)
