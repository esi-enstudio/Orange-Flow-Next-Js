"""HTTP checks for /api/v1/sales (permissions, workflow, quantity payloads)."""

from datetime import datetime
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select

from app.models.employee import Employee
from app.models.field_sales import Sale
from app.models.house import House
from app.models.itopup_balance import ITopUpBalance
from app.models.product import Product
from app.models.retailer import Retailer
from app.models.route import EmployeeRoute, Route
from app.models.stock import InventoryLedger, StockBalance
from app.routers.deps import get_current_user, get_db
from app.routers.field_sales import router
from app.routers.inventory import router as inventory_router
from app.schemas.stock import IssueCreate, ReceiptCreate
from app.services import inventory_service as inv
from app.utils.timezone import now_naive

ALL_SALES_PERMS = (
    "field_sales.view",
    "field_sales.create",
    "field_sales.edit",
    "field_sales.submit",
    "field_sales.approve",
    "field_sales.reject",
)


def _user(house, permissions=ALL_SALES_PERMS, employee=None):
    return SimpleNamespace(
        id=11,
        name="Sales Tester",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                name="operator",
                permissions=[SimpleNamespace(name=name) for name in permissions],
            )
        ],
        employee_profile=employee,
    )


@pytest.fixture
async def api(db):
    app = FastAPI()
    app.include_router(router)
    app.include_router(inventory_router)

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield app, client


@pytest.fixture
async def data(db):
    house = House(code="FS-H1", name="Field Sales House", email="fs1@example.com")
    other = House(code="FS-H2", name="Other Field House", email="fs2@example.com")
    db.add_all([house, other])
    await db.flush()

    product = Product(
        product_code="SIM-FS-1",
        category="SIM",
        product_name="FS SIM",
        mrp=60,
        ret_lifting_price=55,
        status="Active",
    )
    unstocked = Product(
        product_code="SIM-FS-2", category="SIM", product_name="FS SIM 2", status="Active"
    )
    retailer = Retailer(house_id=house.id, retailer_code="R-FS-1", name="FS Retailer")
    employee = Employee(
        house_id=house.id,
        dms_code="FS-RSO-1",
        employee_name="FS RSO",
        itop_number="8801700000001",
        photo_url="/uploads/employee_photos/test-rso.jpg",
        pool_number="POOL-1001",
        employee_type="rso",
        status="Active",
        employee_id="FS-RSO-1",
    )
    route = Route(
        house_id=house.id,
        code="FS-H1_ROUTE001",
        name="Friday Route",
        is_active=True,
        is_deleted=False,
        visit_days=["saturday", "sunday", "monday", "tuesday", "wednesday", "thursday", "friday"],
    )
    db.add_all([product, unstocked, retailer, employee])
    await db.flush()
    db.add(route)
    await db.flush()
    db.add(
        EmployeeRoute(
            house_id=house.id,
            employee_id=employee.id,
            route_id=route.id,
            status="active",
        )
    )
    await db.commit()

    receipt = await inv.create_receipt(
        db,
        house_id=house.id,
        user_id=1,
        data=ReceiptCreate(product_id=product.id, quantity=2),
    )
    await db.commit()
    await inv.post_receipt(db, house_id=house.id, doc_id=receipt.id, user_id=1)
    await db.commit()
    await inv.issue_stock(
        db,
        house_id=house.id,
        user_id=1,
        data=IssueCreate(
            employee_id=employee.id, product_id=product.id, quantity=2
        ),
    )
    await db.commit()

    return {
        "house": house,
        "other": other,
        "product": product,
        "unstocked": unstocked,
        "retailer": retailer,
        "employee": employee,
        "route": route,
    }


def _payload(data, quantity=1, submit=True):
    return {
        "employee_id": data["employee"].id,
        "retailer_id": data["retailer"].id,
        "submit": submit,
        "payment_status": "cash",
        "items": [
            {
                "product_id": data["product"].id,
                "quantity": quantity,
                "unit_price": 55,
            }
        ],
    }


async def _employee_quantity(db, data):
    return int(
        (
            await db.execute(
                select(func.coalesce(func.sum(StockBalance.quantity), 0)).where(
                    StockBalance.house_id == data["house"].id,
                    StockBalance.employee_id == data["employee"].id,
                )
            )
        ).scalar_one()
        or 0
    )


async def test_sales_employees_include_identifiers_and_routes(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}

    response = await client.get("/api/v1/sales/employees", headers=headers)

    assert response.status_code == 200
    employee = next(row for row in response.json()["data"] if row["id"] == data["employee"].id)
    assert employee["itop_number"] == "8801700000001"
    assert employee["pool_number"] == "POOL-1001"
    assert employee["routes"] == [
        {
            "id": data["route"].id,
            "code": "FS-H1_ROUTE001",
            "name": "Friday Route",
            "visit_days": [
                "saturday",
                "sunday",
                "monday",
                "tuesday",
                "wednesday",
                "thursday",
                "friday",
            ],
        }
    ]


async def test_products_endpoint_lists_only_employee_available_stock(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}

    catalog = await client.get("/api/v1/sales/products", headers=headers)
    assert catalog.status_code == 200, catalog.text
    assert {row["id"] for row in catalog.json()["data"]} == {
        data["product"].id,
        data["unstocked"].id,
    }

    listed = await client.get(
        "/api/v1/sales/products",
        headers=headers,
        params={"employee_id": data["employee"].id},
    )
    assert listed.status_code == 200, listed.text
    rows = listed.json()["data"]
    assert [row["id"] for row in rows] == [data["product"].id]
    assert rows[0]["available_quantity"] == 2
    assert rows[0]["ret_lifting_price"] == 55.0

    created = await client.post(
        "/api/v1/sales", headers=headers, json=_payload(data, quantity=2)
    )
    assert created.status_code == 201, created.text

    exhausted = await client.get(
        "/api/v1/sales/products",
        headers=headers,
        params={"employee_id": data["employee"].id},
    )
    assert exhausted.status_code == 200, exhausted.text
    assert exhausted.json()["data"] == []


async def test_forced_itopup_sold_with_zero_balance_writes_no_sale(api, db, data):
    """A caller bypassing the disabled UI cannot inject an iTopUp amount."""
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}
    payload = {**_payload(data, quantity=1), "itopup_sold": 100}

    response = await client.post("/api/v1/sales", headers=headers, json=payload)

    assert response.status_code == 400, response.text
    assert response.json()["detail"]["code"] == "INSUFFICIENT_ITOPUP"
    assert "itopup_sold" in response.json()["detail"]["fields"]
    assert (
        await db.execute(select(func.count(Sale.id)))
    ).scalar_one() == 0


async def test_sales_settings_exposes_itopup_service_charge(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])

    response = await client.get(
        "/api/v1/sales/settings", headers={"X-House-ID": str(data["house"].id)}
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["itopup_service_charge_rate"] == 0.0275


async def test_sale_create_submit_approve_over_http(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post("/api/v1/sales", headers=headers, json=_payload(data))
    assert created.status_code == 201, created.text
    sale = created.json()["data"]
    assert sale["status"] == "submitted"
    assert sale["sale_no"].startswith("SAL-")
    assert sale["employee_name"] == "FS RSO"
    assert sale["dms_code"] == "FS-RSO-1"
    assert sale["itop_number"] == "8801700000001"
    assert sale["photo_url"] == "/uploads/employee_photos/test-rso.jpg"
    assert sale["submitted_at"] is not None
    assert sale["total_quantity"] == 1
    assert sale["total_amount"] == 55.0
    assert sale["lines"][0]["quantity"] == 1
    assert sale["lines"][0]["payment_status"] == "cash"
    assert "serials" not in sale["lines"][0]
    assert await _employee_quantity(db, data) == 2

    listed = await client.get("/api/v1/sales", headers=headers, params={"status": "submitted"})
    assert listed.status_code == 200
    assert listed.json()["pagination"]["total"] == 1
    listed_sale = listed.json()["data"][0]
    assert listed_sale["itop_number"] == "8801700000001"
    assert listed_sale["photo_url"] == "/uploads/employee_photos/test-rso.jpg"
    assert listed_sale["submitted_at"] is not None

    approved = await client.post(
        f"/api/v1/sales/{sale['id']}/approve", headers=headers
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["data"]["status"] == "approved"
    assert await _employee_quantity(db, data) == 1

    dashboard = await client.get("/api/v1/sales/dashboard", headers=headers)
    assert dashboard.status_code == 200
    assert dashboard.json()["data"]["scope"] == "house"
    assert dashboard.json()["data"]["today"]["sold_units"] == 1


async def test_sale_response_includes_house_scoped_route_name_and_code(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}
    db.add(
        Route(
            house_id=data["other"].id,
            code=data["route"].code,
            name="Other House Route",
            is_active=True,
            is_deleted=False,
        )
    )
    await db.commit()

    payload = _payload(data, submit=False)
    payload["route"] = data["route"].code
    created = await client.post("/api/v1/sales", headers=headers, json=payload)

    assert created.status_code == 201, created.text
    sale = created.json()["data"]
    assert sale["route"] == "FS-H1_ROUTE001"
    assert sale["route_name"] == "Friday Route"

    listed = await client.get("/api/v1/sales", headers=headers)
    assert listed.status_code == 200, listed.text
    assert listed.json()["data"][0]["route_name"] == "Friday Route"


async def test_sale_lines_carry_payment_status_over_http(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}
    payload = _payload(data, submit=False)
    payload.pop("payment_status")
    payload["items"][0]["payment_status"] = "due"

    created = await client.post("/api/v1/sales", headers=headers, json=payload)
    assert created.status_code == 201, created.text
    sale = created.json()["data"]
    assert sale["lines"][0]["payment_status"] == "due"
    assert sale["payment_status"] == "due"
    assert sale["paid_amount"] == 0.0


async def test_sale_payload_rejects_serial_field(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    payload = _payload(data)
    payload["items"][0]["serials"] = ["FSSIM001"]
    payload["items"][0].pop("quantity")

    response = await client.post(
        "/api/v1/sales",
        headers={"X-House-ID": str(data["house"].id)},
        json=payload,
    )
    assert response.status_code == 422


async def test_field_user_cannot_approve_own_sale(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        employee=SimpleNamespace(id=data["employee"].id, employee_type="rso"),
    )
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post("/api/v1/sales", headers=headers, json=_payload(data))
    assert created.status_code == 201, created.text
    sale_id = created.json()["data"]["id"]

    approved = await client.post(f"/api/v1/sales/{sale_id}/approve", headers=headers)
    assert approved.status_code == 403
    assert "cannot approve your own" in approved.json()["detail"]

    # A field user only ever sees their own sales.
    other = await client.post(
        "/api/v1/sales",
        headers=headers,
        json=_payload(data, quantity=1),
    )
    assert other.status_code == 201, other.text


async def test_sales_require_create_permission(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], permissions=("field_sales.view",)
    )
    response = await client.post(
        "/api/v1/sales",
        headers={"X-House-ID": str(data["house"].id)},
        json=_payload(data),
    )
    assert response.status_code == 403


async def test_cross_house_sales_are_forbidden(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    response = await client.get(
        "/api/v1/sales", headers={"X-House-ID": str(data["other"].id)}
    )
    assert response.status_code == 403


async def test_reject_requires_reason(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post("/api/v1/sales", headers=headers, json=_payload(data))
    sale_id = created.json()["data"]["id"]

    bad = await client.post(
        f"/api/v1/sales/{sale_id}/reject", headers=headers, json={"reason": "x"}
    )
    assert bad.status_code == 422

    rejected = await client.post(
        f"/api/v1/sales/{sale_id}/reject",
        headers=headers,
        json={"reason": "Wrong retailer"},
    )
    assert rejected.status_code == 200
    assert rejected.json()["data"]["status"] == "rejected"
    assert await _employee_quantity(db, data) == 2


async def test_sale_returns_all_rejections_after_resubmission_and_reject_again(
    api, db, data
):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post("/api/v1/sales", headers=headers, json=_payload(data))
    sale_id = created.json()["data"]["id"]

    first = await client.post(
        f"/api/v1/sales/{sale_id}/reject",
        headers=headers,
        json={"reason": "Wrong retailer"},
    )
    assert first.status_code == 200, first.text
    assert first.json()["data"]["rejections"][0]["reason"] == "Wrong retailer"

    resubmitted = await client.post(f"/api/v1/sales/{sale_id}/submit", headers=headers)
    assert resubmitted.status_code == 200, resubmitted.text

    second = await client.post(
        f"/api/v1/sales/{sale_id}/reject",
        headers=headers,
        json={"reason": "Amount mismatch"},
    )
    assert second.status_code == 200, second.text
    rejections = second.json()["data"]["rejections"]
    assert [item["reason"] for item in rejections] == [
        "Amount mismatch",
        "Wrong retailer",
    ]
    assert all(item["rejected_at"] for item in rejections)
    latest_rejected_at = datetime.fromisoformat(rejections[0]["rejected_at"])
    assert abs((now_naive() - latest_rejected_at).total_seconds()) < 300

    detail = await client.get(f"/api/v1/sales/{sale_id}", headers=headers)
    assert detail.status_code == 200, detail.text
    assert [item["reason"] for item in detail.json()["data"]["rejections"]] == [
        "Amount mismatch",
        "Wrong retailer",
    ]


async def _house_quantity(db, data):
    return int(
        (
            await db.execute(
                select(func.coalesce(func.sum(StockBalance.quantity), 0)).where(
                    StockBalance.house_id == data["house"].id,
                    StockBalance.product_id == data["product"].id,
                    StockBalance.location_key == "house",
                    StockBalance.employee_id.is_(None),
                )
            )
        ).scalar_one()
        or 0
    )


async def _receive_house_stock(db, data, quantity):
    receipt = await inv.create_receipt(
        db,
        house_id=data["house"].id,
        user_id=1,
        data=ReceiptCreate(product_id=data["product"].id, quantity=quantity),
    )
    await db.commit()
    await inv.post_receipt(db, house_id=data["house"].id, doc_id=receipt.id, user_id=1)
    await db.commit()


def _counter_payload(data, quantity=1, submit=True):
    return {
        "employee_id": None,
        "submit": submit,
        "items": [
            {
                "product_id": data["product"].id,
                "quantity": quantity,
                "unit_price": 55,
            }
        ],
    }


async def test_counter_sale_uses_house_stock_without_employee(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}
    await _receive_house_stock(db, data, 3)
    assert await _house_quantity(db, data) == 3

    products = await client.get(
        "/api/v1/sales/products", headers=headers, params={"stock_location": "house"}
    )
    assert products.status_code == 200, products.text
    assert [row["id"] for row in products.json()["data"]] == [data["product"].id]
    assert products.json()["data"][0]["available_quantity"] == 3

    created = await client.post(
        "/api/v1/sales", headers=headers, json=_counter_payload(data, quantity=2)
    )
    assert created.status_code == 201, created.text
    sale = created.json()["data"]
    assert sale["employee_id"] is None
    assert sale["employee_name"] is None
    assert sale["status"] == "submitted"
    assert sale["total_amount"] == 110.0

    # Submitted counter sales reserve house stock only.
    products = await client.get(
        "/api/v1/sales/products", headers=headers, params={"stock_location": "house"}
    )
    assert products.json()["data"][0]["available_quantity"] == 1

    exceeded = await client.post(
        "/api/v1/sales", headers=headers, json=_counter_payload(data, quantity=2)
    )
    assert exceeded.status_code == 409, exceeded.text
    assert exceeded.json()["detail"]["code"] == "INSUFFICIENT_STOCK"

    approved = await client.post(f"/api/v1/sales/{sale['id']}/approve", headers=headers)
    assert approved.status_code == 200, approved.text
    assert await _house_quantity(db, data) == 1
    assert await _employee_quantity(db, data) == 2

    ledger = (
        await db.execute(
            select(InventoryLedger).where(
                InventoryLedger.house_id == data["house"].id,
                InventoryLedger.movement_type == "sale",
            )
        )
    ).scalar_one()
    assert ledger.location_key == "house"
    assert ledger.employee_id is None
    assert ledger.quantity == -2

    dashboard = await client.get("/api/v1/sales/dashboard", headers=headers)
    assert dashboard.status_code == 200
    assert dashboard.json()["data"]["today"]["sold_units"] == 2


async def test_counter_sale_rejects_itopup_and_is_unavailable_to_field_users(
    api, db, data
):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}
    await _receive_house_stock(db, data, 2)

    bad = await client.post(
        "/api/v1/sales",
        headers=headers,
        json={**_counter_payload(data), "itopup_sold": 100},
    )
    assert bad.status_code == 400, bad.text
    assert bad.json()["detail"]["code"] == "VALIDATION_ERROR"
    assert "itopup_sold" in bad.json()["detail"]["fields"]

    scoped = lambda: _user(
        data["house"],
        employee=SimpleNamespace(id=data["employee"].id, employee_type="rso"),
    )
    app.dependency_overrides[get_current_user] = scoped
    blocked = await client.get(
        "/api/v1/sales/products", headers=headers, params={"stock_location": "house"}
    )
    assert blocked.status_code == 403
    created = await client.post(
        "/api/v1/sales", headers=headers, json=_counter_payload(data)
    )
    assert created.status_code == 201, created.text
    assert created.json()["data"]["employee_id"] == data["employee"].id


async def test_editing_employee_sale_to_counter_switches_stock_bucket(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])
    headers = {"X-House-ID": str(data["house"].id)}
    await _receive_house_stock(db, data, 3)

    created = await client.post(
        "/api/v1/sales", headers=headers, json=_payload(data, quantity=1, submit=False)
    )
    assert created.status_code == 201, created.text
    sale_id = created.json()["data"]["id"]

    updated = await client.patch(
        f"/api/v1/sales/{sale_id}",
        headers=headers,
        json=_counter_payload(data, quantity=2, submit=True),
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["data"]["employee_id"] is None
    assert updated.json()["data"]["status"] == "submitted"
    assert await _house_quantity(db, data) == 3
    assert await _employee_quantity(db, data) == 2
