"""HTTP-level checks for retailer damaged-SIM replacement requests."""

from datetime import date
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select

from app.models.employee import Employee
from app.models.field_sales import Sale, SaleLine
from app.models.finance import CashTransaction
from app.models.house import House
from app.models.product import Product
from app.models.retailer import Retailer
from app.models.retailer_replacement import RetailerReplacementRequest
from app.models.stock import InventoryLedger, StockBalance
from app.routers import damaged_stock as damaged_router_module
from app.routers import inventory as inventory_router_module
from app.routers.damaged_stock import router as damaged_router
from app.routers.deps import get_current_user, get_db
from app.routers.inventory import router as inventory_router
from app.routers.replacements import router as replacement_router
from app.services import inventory_service as inv_svc


def _user(house: House, permissions=("inventory.view",), role_name="operator", profile=None):
    return SimpleNamespace(
        id=7,
        name="Inventory Manager",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                name=role_name,
                permissions=[SimpleNamespace(name=name) for name in permissions],
            )
        ],
        employee_profile=profile,
    )


ALL_PERMISSIONS = (
    "inventory.view",
    "inventory.receive",
    "inventory.issue",
    "inventory.return",
    "inventory.verify",
    "inventory.damaged.view",
    "inventory.damaged.mark",
    "inventory.damaged.return",
    "inventory.damaged.verify",
    "inventory.replacement.view",
    "inventory.replacement.create",
    "inventory.replacement.verify",
    "inventory.replacement.deliver",
)


@pytest.fixture
async def api(db):
    inventory_router_module._receipt_jobs.clear()
    app = FastAPI()
    app.include_router(inventory_router)
    app.include_router(damaged_router)
    app.include_router(replacement_router)

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield app, client


@pytest.fixture
async def data(db):
    house = House(code="RPL-H1", name="Replacement House", email="rpl1@example.com")
    other = House(code="RPL-H2", name="Other Replacement House", email="rpl2@example.com")
    db.add_all([house, other])
    await db.flush()
    product = Product(
        product_code="SIM-RPL-1",
        category="SIM",
        product_name="Replacement SIM",
        status="Active",
    )
    db.add(product)
    await db.flush()
    employee = Employee(
        house_id=house.id,
        dms_code="RPL-RSO-1",
        employee_name="Replacement RSO",
        employee_type="rso",
        status="Active",
        employee_id="RPL-RSO-1",
    )
    other_employee = Employee(
        house_id=house.id,
        dms_code="RPL-RSO-2",
        employee_name="Other Replacement RSO",
        employee_type="rso",
        status="Active",
        employee_id="RPL-RSO-2",
    )
    foreign_employee = Employee(
        house_id=other.id,
        dms_code="RPL-RSO-F",
        employee_name="Foreign RSO",
        employee_type="rso",
        status="Active",
        employee_id="RPL-RSO-F",
    )
    db.add_all([employee, other_employee, foreign_employee])
    await db.flush()
    retailer = Retailer(
        house_id=house.id,
        retailer_code="RPL-RET-1",
        name="Replacement Retailer",
        employee_id=employee.id,
    )
    other_retailer = Retailer(
        house_id=house.id,
        retailer_code="RPL-RET-2",
        name="Second Retailer",
        employee_id=other_employee.id,
    )
    foreign_retailer = Retailer(
        house_id=other.id,
        retailer_code="RPL-RET-F",
        name="Foreign Retailer",
    )
    db.add_all([retailer, other_retailer, foreign_retailer])
    await db.flush()

    # Approved sale of 5 SIMs to the retailer (eligibility source).
    sale = Sale(
        house_id=house.id,
        status="approved",
        employee_id=employee.id,
        retailer_id=retailer.id,
        business_date=date(2026, 12, 14),
        total_quantity=5,
        total_amount=50,
        payment_status="cash",
    )
    db.add(sale)
    await db.flush()
    db.add(
        SaleLine(
            sale_id=sale.id,
            product_id=product.id,
            quantity=5,
            unit_price=10,
            total_amount=50,
        )
    )
    await db.commit()
    return {
        "house": house,
        "other": other,
        "product": product,
        "employee": employee,
        "other_employee": other_employee,
        "foreign_employee": foreign_employee,
        "retailer": retailer,
        "other_retailer": other_retailer,
        "foreign_retailer": foreign_retailer,
        "sale": sale,
    }


def _headers(data) -> dict:
    return {"X-House-ID": str(data["house"].id)}


def _payload(data, **overrides) -> dict:
    payload = {
        "employee_id": data["employee"].id,
        "retailer_id": data["retailer"].id,
        "product_id": data["product"].id,
        "requested_quantity": 2,
        "damage_reason": "activation_failure",
        "reported_date": "2026-12-14",
    }
    payload.update(overrides)
    return payload


async def _seed_house_stock(db, data, quantity: int) -> None:
    db.add(
        StockBalance(
            house_id=data["house"].id,
            product_id=data["product"].id,
            location_key="house",
            employee_id=None,
            quantity=quantity,
        )
    )
    await db.commit()


async def _qty(db, data, kind: str, *, employee_id=None) -> int:
    employee_id = data["employee"].id if employee_id is None else employee_id
    key = {
        "employee": f"employee:{employee_id}",
        "employee_damaged": f"employee_damaged:{employee_id}",
        "employee_replacement": f"employee_replacement:{employee_id}",
    }.get(kind, kind)
    row = await inv_svc.get_stock_balance(
        db,
        data["house"].id,
        data["product"].id,
        key,
        employee_id=employee_id if kind.startswith("employee") else None,
    )
    return int(row.quantity) if row else 0


async def _movements(db) -> list[str]:
    return list(
        (
            await db.execute(
                select(InventoryLedger.movement_type).order_by(InventoryLedger.id)
            )
        )
        .scalars()
        .all()
    )


async def _create_request(client, data, **overrides) -> dict:
    res = await client.post(
        "/api/v1/inventory/replacements",
        json=_payload(data, **overrides),
        headers=_headers(data),
    )
    return res


async def test_create_replacement_enforces_eligibility(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    ok = await _create_request(client, data, requested_quantity=2)
    assert ok.status_code == 201, ok.text
    body = ok.json()["data"]
    assert body["request_no"].startswith("RPL-")
    assert body["status"] == "submitted"

    over = await _create_request(client, data, requested_quantity=4)
    assert over.status_code == 400
    assert over.json()["detail"]["fields"]["requested_quantity"]


async def test_create_replacement_rejects_foreign_retailer(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    res = await _create_request(
        client, data, retailer_id=data["foreign_retailer"].id
    )
    assert res.status_code in (400, 404)
    assert (
        await db.execute(select(func.count(RetailerReplacementRequest.id)))
    ).scalar_one() == 0


async def test_create_replacement_idempotent(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    first = await _create_request(client, data, idempotency_key="rpl-key-1")
    second = await _create_request(client, data, idempotency_key="rpl-key-1")
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    assert first.json()["data"]["id"] == second.json()["data"]["id"]
    assert (
        await db.execute(select(func.count(RetailerReplacementRequest.id)))
    ).scalar_one() == 1


async def test_rso_only_sees_own_replacements(api, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    created = await _create_request(client, data)
    assert created.status_code == 201, created.text
    request_id = created.json()["data"]["id"]

    profile = SimpleNamespace(id=data["other_employee"].id, employee_type="rso")
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        ("inventory.replacement.view", "inventory.replacement.create"),
        profile=profile,
    )
    listed = await client.get(
        "/api/v1/inventory/replacements", headers=_headers(data)
    )
    assert listed.status_code == 200
    assert listed.json()["data"] == []
    detail = await client.get(
        f"/api/v1/inventory/replacements/{request_id}", headers=_headers(data)
    )
    assert detail.status_code == 403


async def test_approve_moves_three_balances_atomically(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _seed_house_stock(db, data, 100)
    sale_count = (
        await db.execute(select(func.count(Sale.id)))
    ).scalar_one()
    line_count = (
        await db.execute(select(func.count(SaleLine.id)))
    ).scalar_one()
    created = await _create_request(client, data, requested_quantity=2)
    assert created.status_code == 201, created.text
    request_id = created.json()["data"]["id"]

    res = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 2},
        headers=_headers(data),
    )
    assert res.status_code == 200, res.text
    body = res.json()["data"]
    assert body["status"] == "replacement_issued"
    assert body["approved_quantity"] == 2
    assert body["issue_document_id"]
    assert await _qty(db, data, "house") == 98
    assert await _qty(db, data, "quarantine") == 2
    assert await _qty(db, data, "employee_replacement") == 2
    assert await _qty(db, data, "employee") == 0
    movements = await _movements(db)
    assert movements[-3:] == [
        "retailer_damaged_receipt",
        "retailer_replacement_issue_out",
        "retailer_replacement_issue_in",
    ]
    assert (
        await db.execute(select(func.count(Sale.id)))
    ).scalar_one() == sale_count
    assert (
        await db.execute(select(func.count(SaleLine.id)))
    ).scalar_one() == line_count
    assert (
        await db.execute(select(func.count(CashTransaction.id)))
    ).scalar_one() == 0


async def test_approve_insufficient_house_stock(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _seed_house_stock(db, data, 1)
    created = await _create_request(client, data, requested_quantity=2)
    request_id = created.json()["data"]["id"]
    res = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 2},
        headers=_headers(data),
    )
    assert res.status_code == 409
    assert res.json()["detail"]["code"] == "INSUFFICIENT_STOCK"
    assert await _qty(db, data, "house") == 1
    assert await _qty(db, data, "quarantine") == 0
    assert await _qty(db, data, "employee_replacement") == 0


async def test_double_approve_rejected(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _seed_house_stock(db, data, 10)
    created = await _create_request(client, data, requested_quantity=2)
    request_id = created.json()["data"]["id"]
    first = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 2},
        headers=_headers(data),
    )
    assert first.status_code == 200, first.text
    second = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 2},
        headers=_headers(data),
    )
    assert second.status_code == 400
    assert second.json()["detail"]["code"] == "INVALID_STATUS"
    assert await _qty(db, data, "house") == 8


async def test_reject_requires_reason_and_blocks_approval(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _seed_house_stock(db, data, 10)
    created = await _create_request(client, data)
    request_id = created.json()["data"]["id"]
    blank = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/reject",
        json={"reject_reason": "   "},
        headers=_headers(data),
    )
    assert blank.status_code == 400
    rejected = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/reject",
        json={"reject_reason": "Not eligible"},
        headers=_headers(data),
    )
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["data"]["status"] == "rejected"
    approve = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 1},
        headers=_headers(data),
    )
    assert approve.status_code == 400
    assert approve.json()["detail"]["code"] == "INVALID_STATUS"


async def test_partial_then_full_delivery(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _seed_house_stock(db, data, 10)
    created = await _create_request(client, data, requested_quantity=3)
    request_id = created.json()["data"]["id"]
    approved = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 3},
        headers=_headers(data),
    )
    assert approved.status_code == 200, approved.text
    assert await _qty(db, data, "employee_replacement") == 3

    first = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/deliver",
        json={"delivered_quantity": 2},
        headers=_headers(data),
    )
    assert first.status_code == 200, first.text
    assert first.json()["data"]["status"] == "partially_delivered"
    assert first.json()["data"]["delivered_quantity"] == 2
    assert await _qty(db, data, "employee_replacement") == 1

    second = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/deliver",
        json={"delivered_quantity": 1},
        headers=_headers(data),
    )
    assert second.status_code == 200, second.text
    assert second.json()["data"]["status"] == "completed"
    assert second.json()["data"]["delivered_quantity"] == 3
    assert await _qty(db, data, "employee_replacement") == 0
    assert (await _movements(db))[-1:] == ["retailer_replacement_delivery"]

    third = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/deliver",
        json={"delivered_quantity": 1},
        headers=_headers(data),
    )
    assert third.status_code == 400
    assert third.json()["detail"]["code"] == "INVALID_STATUS"


async def test_delivery_cannot_exceed_approved(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _seed_house_stock(db, data, 10)
    created = await _create_request(client, data, requested_quantity=3)
    request_id = created.json()["data"]["id"]
    approved = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 3},
        headers=_headers(data),
    )
    assert approved.status_code == 200, approved.text
    res = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/deliver",
        json={"delivered_quantity": 4},
        headers=_headers(data),
    )
    assert res.status_code == 400
    assert res.json()["detail"]["fields"]["delivered_quantity"]
    assert await _qty(db, data, "employee_replacement") == 3


async def test_receive_then_approve(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _seed_house_stock(db, data, 10)
    created = await _create_request(client, data, requested_quantity=1)
    request_id = created.json()["data"]["id"]
    received = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/receive",
        headers=_headers(data),
    )
    assert received.status_code == 200, received.text
    assert received.json()["data"]["status"] == "received"
    approved = await client.post(
        f"/api/v1/inventory/replacements/{request_id}/approve",
        json={"approved_quantity": 1},
        headers=_headers(data),
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["data"]["status"] == "replacement_issued"


async def test_create_rejects_cross_house_employee_and_sale(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    foreign_employee = await _create_request(
        client, data, employee_id=data["foreign_employee"].id
    )
    assert foreign_employee.status_code == 404
    foreign_sale = await _create_request(client, data, sale_id=99999)
    assert foreign_sale.status_code == 404
    assert (
        await db.execute(select(func.count(RetailerReplacementRequest.id)))
    ).scalar_one() == 0
