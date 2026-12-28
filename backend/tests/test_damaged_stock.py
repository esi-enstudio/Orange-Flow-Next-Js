"""HTTP-level checks for employee damaged stock (/api/v1/inventory/damages)."""

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select

from app.models.employee import Employee
from app.models.house import House
from app.models.product import Product
from app.models.stock import InventoryLedger, StockDocument
from app.routers import damaged_stock as damaged_router_module
from app.routers import inventory as inventory_router_module
from app.routers.damaged_stock import router as damaged_router
from app.routers.deps import get_current_user, get_db
from app.routers.inventory import router as inventory_router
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
)


@pytest.fixture
async def api(db):
    inventory_router_module._receipt_jobs.clear()
    app = FastAPI()
    app.include_router(inventory_router)
    app.include_router(damaged_router)

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield app, client


@pytest.fixture
async def data(db):
    house = House(code="DMG-H1", name="Damage House", email="dmg1@example.com")
    other = House(code="DMG-H2", name="Other Damage House", email="dmg2@example.com")
    db.add_all([house, other])
    await db.flush()
    product = Product(
        product_code="SIM-DMG-1",
        category="SIM",
        product_name="Damage SIM",
        status="Active",
    )
    db.add(product)
    await db.flush()
    employee = Employee(
        house_id=house.id,
        dms_code="DMG-RSO-1",
        employee_name="Damage RSO",
        employee_type="rso",
        status="Active",
        employee_id="DMG-RSO-1",
        itop_number="1915270102",
    )
    other_employee = Employee(
        house_id=house.id,
        dms_code="DMG-RSO-2",
        employee_name="Second RSO",
        employee_type="rso",
        status="Active",
        employee_id="DMG-RSO-2",
    )
    db.add_all([employee, other_employee])
    await db.commit()
    return {
        "house": house,
        "other": other,
        "product": product,
        "employee": employee,
        "other_employee": other_employee,
    }


def _headers(data) -> dict:
    return {"X-House-ID": str(data["house"].id)}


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


async def _damage_movements(db) -> list[str]:
    rows = (
        await db.execute(
            select(InventoryLedger.movement_type)
            .where(InventoryLedger.movement_type.like("damage_mark%"))
            .order_by(InventoryLedger.id)
        )
    ).scalars().all()
    return list(rows)


async def _receive_and_issue(client, data, quantity: int = 5) -> None:
    headers = _headers(data)
    received = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": data["product"].id, "quantity": quantity},
    )
    assert received.status_code == 201, received.text
    issued = await client.post(
        "/api/v1/inventory/issues",
        headers=headers,
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": quantity,
        },
    )
    assert issued.status_code == 201, issued.text


async def test_mark_damaged_moves_stock(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 5)

    res = await client.post(
        "/api/v1/inventory/damages",
        json={
            "employee_id": data["employee"].id,
            "reason": "handling",
            "lines": [{"product_id": data["product"].id, "quantity": 2}],
        },
        headers=_headers(data),
    )
    assert res.status_code == 201, res.text
    doc = res.json()["data"]
    assert doc["document_type"] == "damage"
    assert doc["document_no"].startswith("DMG-")
    assert await _qty(db, data, "employee_damaged") == 2
    assert await _qty(db, data, "employee") == 3
    assert await _damage_movements(db) == ["damage_mark_out", "damage_mark_in"]


async def test_mark_damaged_insufficient(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 5)

    res = await client.post(
        "/api/v1/inventory/damages",
        json={
            "employee_id": data["employee"].id,
            "reason": "handling",
            "lines": [{"product_id": data["product"].id, "quantity": 99}],
        },
        headers=_headers(data),
    )
    assert res.status_code == 409
    assert res.json()["detail"]["code"] == "INSUFFICIENT_STOCK"
    assert await _qty(db, data, "employee_damaged") == 0
    assert (
        await db.execute(
            select(func.count(StockDocument.id)).where(
                StockDocument.document_type == "damage"
            )
        )
    ).scalar_one() == 0


async def test_mark_damaged_idempotent(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 5)
    payload = {
        "employee_id": data["employee"].id,
        "reason": "handling",
        "idempotency_key": "dmg-key-1",
        "lines": [{"product_id": data["product"].id, "quantity": 2}],
    }
    first = await client.post(
        "/api/v1/inventory/damages", json=payload, headers=_headers(data)
    )
    second = await client.post(
        "/api/v1/inventory/damages", json=payload, headers=_headers(data)
    )
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    assert first.json()["data"]["id"] == second.json()["data"]["id"]
    assert await _qty(db, data, "employee_damaged") == 2
    assert len(await _damage_movements(db)) == 2


async def test_rso_cannot_mark_another_employee(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 5)
    profile = SimpleNamespace(id=data["employee"].id, employee_type="rso")
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        ("inventory.view", "inventory.damaged.view", "inventory.damaged.mark"),
        profile=profile,
    )

    res = await client.post(
        "/api/v1/inventory/damages",
        json={
            "employee_id": data["other_employee"].id,
            "reason": "handling",
            "lines": [{"product_id": data["product"].id, "quantity": 1}],
        },
        headers=_headers(data),
    )
    assert res.status_code == 403
    assert (
        await db.execute(
            select(func.count(StockDocument.id)).where(
                StockDocument.document_type == "damage"
            )
        )
    ).scalar_one() == 0


async def test_good_return_damaged_split_credits_employee_bucket(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 3)
    created = await client.post(
        "/api/v1/inventory/returns",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 3,
        },
    )
    assert created.status_code == 201, created.text
    ret_doc = created.json()["data"]
    verified = await client.post(
        f"/api/v1/inventory/returns/{ret_doc['id']}/verify",
        headers=_headers(data),
        json={
            "lines": [
                {
                    "line_id": ret_doc["lines"][0]["id"],
                    "accepted_quantity": 1,
                    "damaged_quantity": 2,
                    "rejected_quantity": 0,
                }
            ]
        },
    )
    assert verified.status_code == 200, verified.text
    assert await _qty(db, data, "house") == 1
    assert await _qty(db, data, "employee_damaged") == 2
    assert await _qty(db, data, "quarantine") == 0


async def test_damaged_return_requires_damaged_balance(api, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    res = await client.post(
        "/api/v1/inventory/damaged/returns",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 1,
        },
    )
    assert res.status_code == 409
    assert res.json()["detail"]["code"] == "INSUFFICIENT_STOCK"


async def test_damaged_return_verify_moves_to_house(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 5)
    marked = await client.post(
        "/api/v1/inventory/damages",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "reason": "handling",
            "lines": [{"product_id": data["product"].id, "quantity": 2}],
        },
    )
    assert marked.status_code == 201, marked.text
    created = await client.post(
        "/api/v1/inventory/damaged/returns",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 2,
        },
    )
    assert created.status_code == 201, created.text
    ret_doc = created.json()["data"]
    assert ret_doc["return_kind"] == "damaged"
    verified = await client.post(
        f"/api/v1/inventory/damaged/returns/{ret_doc['id']}/verify",
        headers=_headers(data),
        json={
            "lines": [
                {
                    "line_id": ret_doc["lines"][0]["id"],
                    "approved_quantity": 2,
                    "rejected_quantity": 0,
                }
            ]
        },
    )
    assert verified.status_code == 200, verified.text
    assert await _qty(db, data, "quarantine") == 2
    assert await _qty(db, data, "employee_damaged") == 0


async def test_damaged_return_rejects_foreign_employee(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 5)
    marked = await client.post(
        "/api/v1/inventory/damages",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "reason": "handling",
            "lines": [{"product_id": data["product"].id, "quantity": 2}],
        },
    )
    assert marked.status_code == 201, marked.text
    created = await client.post(
        "/api/v1/inventory/damaged/returns",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 2,
        },
    )
    assert created.status_code == 201, created.text
    ret_doc = created.json()["data"]

    profile = SimpleNamespace(id=data["other_employee"].id, employee_type="rso")
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        ("inventory.damaged.view", "inventory.damaged.verify"),
        profile=profile,
    )
    listed = await client.get(
        "/api/v1/inventory/damaged/returns", headers=_headers(data)
    )
    assert listed.status_code == 200
    assert listed.json()["data"] == []
    verify = await client.post(
        f"/api/v1/inventory/damaged/returns/{ret_doc['id']}/verify",
        headers=_headers(data),
        json={
            "lines": [
                {
                    "line_id": ret_doc["lines"][0]["id"],
                    "approved_quantity": 2,
                    "rejected_quantity": 0,
                }
            ]
        },
    )
    assert verify.status_code == 403


async def test_damaged_report_totals_match_ledger(api, data, db):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 5)
    marked = await client.post(
        "/api/v1/inventory/damages",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "reason": "handling",
            "lines": [{"product_id": data["product"].id, "quantity": 2}],
        },
    )
    assert marked.status_code == 201, marked.text
    created = await client.post(
        "/api/v1/inventory/damaged/returns",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 1,
        },
    )
    ret_doc = created.json()["data"]
    verified = await client.post(
        f"/api/v1/inventory/damaged/returns/{ret_doc['id']}/verify",
        headers=_headers(data),
        json={
            "lines": [
                {
                    "line_id": ret_doc["lines"][0]["id"],
                    "approved_quantity": 1,
                    "rejected_quantity": 0,
                }
            ]
        },
    )
    assert verified.status_code == 200, verified.text

    res = await client.get(
        "/api/v1/inventory/damaged/report", headers=_headers(data)
    )
    assert res.status_code == 200, res.text
    row = res.json()["data"][0]
    assert row["marked"] == 2
    assert row["returned_to_house"] == 1
    assert row["on_hand_employee"] == 1
    assert row["on_hand_house"] == 1


async def test_damaged_records_paginates_combined_marks_and_returns(api, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 6)
    for index in range(3):
        res = await client.post(
            "/api/v1/inventory/damages",
            headers=_headers(data),
            json={
                "employee_id": data["employee"].id,
                "reason": "handling",
                "idempotency_key": f"dmg-record-{index}",
                "lines": [{"product_id": data["product"].id, "quantity": 1}],
            },
        )
        assert res.status_code == 201, res.text
    for index in range(2):
        res = await client.post(
            "/api/v1/inventory/damaged/returns",
            headers=_headers(data),
            json={
                "employee_id": data["employee"].id,
                "product_id": data["product"].id,
                "quantity": 1,
                "idempotency_key": f"dmg-ret-record-{index}",
            },
        )
        assert res.status_code == 201, res.text

    seen = []
    for page in (1, 2, 3):
        res = await client.get(
            "/api/v1/inventory/damaged/records",
            headers=_headers(data),
            params={"page": page, "per_page": 2},
        )
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["pagination"]["total"] == 5
        assert body["pagination"]["total_pages"] == 3
        assert body["pagination"]["has_next"] == (page < 3)
        assert len(body["data"]) == (1 if page == 3 else 2)
        seen.extend((row["document_type"], row["status"]) for row in body["data"])

    assert seen.count(("damage", "posted")) == 3
    assert seen.count(("return", "submitted")) == 2


async def test_damaged_records_filters_and_scopes(api, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ALL_PERMISSIONS
    )
    await _receive_and_issue(client, data, 3)
    marked = await client.post(
        "/api/v1/inventory/damages",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "reason": "handling",
            "lines": [{"product_id": data["product"].id, "quantity": 2}],
        },
    )
    assert marked.status_code == 201, marked.text
    created = await client.post(
        "/api/v1/inventory/damaged/returns",
        headers=_headers(data),
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 1,
        },
    )
    assert created.status_code == 201, created.text

    posted = await client.get(
        "/api/v1/inventory/damaged/records",
        headers=_headers(data),
        params={"status": "posted", "employee_id": data["employee"].id},
    )
    assert posted.status_code == 200, posted.text
    assert [row["document_type"] for row in posted.json()["data"]] == ["damage"]

    submitted = await client.get(
        "/api/v1/inventory/damaged/records",
        headers=_headers(data),
        params={"status": "submitted"},
    )
    assert submitted.status_code == 200, submitted.text
    assert [row["document_type"] for row in submitted.json()["data"]] == ["return"]

    other_house = await client.get(
        "/api/v1/inventory/damaged/records",
        headers={"X-House-ID": str(data["other"].id)},
    )
    assert other_house.status_code == 403

    profile = SimpleNamespace(id=data["other_employee"].id, employee_type="rso")
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        ("inventory.damaged.view",),
        profile=profile,
    )
    scoped = await client.get(
        "/api/v1/inventory/damaged/records", headers=_headers(data)
    )
    assert scoped.status_code == 200, scoped.text
    assert scoped.json()["data"] == []

    app.dependency_overrides[get_current_user] = lambda: _user(data["house"], ())
    no_perm = await client.get(
        "/api/v1/inventory/damaged/records",
        headers=_headers(data),
    )
    assert no_perm.status_code == 403
