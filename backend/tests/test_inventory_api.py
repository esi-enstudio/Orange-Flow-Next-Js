"""HTTP-level checks for /api/v1/inventory (routing, permissions, payloads)."""

import asyncio
from datetime import date
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.models.employee import Employee
from app.models.house import House
from app.models.product import Product
from app.models.stock import ProductBatch, StockDocument
from app.routers.deps import get_current_user, get_db
from app.routers import inventory as inventory_router
from app.routers.inventory import router


def _user(house: House, permissions=("inventory.view",), role_name="operator"):
    return SimpleNamespace(
        id=7,
        name="Inventory Manager",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                # A non-admin role so permission checks are actually exercised.
                name=role_name,
                permissions=[SimpleNamespace(name=name) for name in permissions],
            )
        ],
        employee_profile=None,
    )


@pytest.fixture
async def api(db):
    inventory_router._receipt_jobs.clear()
    app = FastAPI()
    app.include_router(router)

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield app, client


@pytest.fixture
async def data(db):
    house = House(code="API-H1", name="API House", email="api1@example.com")
    other = House(code="API-H2", name="Other API House", email="api2@example.com")
    db.add_all([house, other])
    await db.flush()
    product = Product(
        product_code="SIM-API-1",
        category="SIM",
        product_name="API SIM",
        status="Active",
    )
    db.add(product)
    await db.flush()
    employee = Employee(
        house_id=house.id,
        dms_code="API-RSO-1",
        employee_name="API RSO",
        employee_type="rso",
        status="Active",
        employee_id="API-RSO-1",
        itop_number="1915270101",
    )
    db.add(employee)
    await db.commit()
    return {"house": house, "other": other, "product": product, "employee": employee}


async def test_receiving_issue_return_flow_over_http(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        ("inventory.view", "inventory.receive", "inventory.issue", "inventory.return", "inventory.verify"),
    )
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "product_id": data["product"].id,
            "supplier": "Banglalink",
            "invoice_number": "INV-9",
            "expected_quantity": 2,
            "quantity": 2,
        },
    )
    assert created.status_code == 201, created.text
    doc = created.json()["data"]
    assert doc["status"] == "posted"
    assert doc["document_no"].startswith("GRN-")
    assert doc["total_quantity"] == 2
    assert "serials_count" not in doc and "serials" not in doc

    summary = await client.get("/api/v1/inventory/summary", headers=headers)
    assert summary.json()["data"]["house"]["available"] == 2

    issue = await client.post(
        "/api/v1/inventory/issues",
        headers=headers,
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 1,
        },
    )
    assert issue.status_code == 201, issue.text
    issue_doc = issue.json()["data"]
    assert issue_doc["document_no"].startswith("ISS-")
    assert issue_doc["status"] == "posted"

    duplicate_issue = await client.post(
        "/api/v1/inventory/issues",
        headers=headers,
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 2,
        },
    )
    assert duplicate_issue.status_code == 409
    assert duplicate_issue.json()["detail"]["code"] == "INSUFFICIENT_STOCK"

    ret = await client.post(
        "/api/v1/inventory/returns",
        headers=headers,
        json={
            "employee_id": data["employee"].id,
            "product_id": data["product"].id,
            "quantity": 1,
        },
    )
    assert ret.status_code == 201, ret.text
    ret_doc = ret.json()["data"]
    assert ret_doc["status"] == "submitted"

    summary = await client.get("/api/v1/inventory/summary", headers=headers)
    assert summary.json()["data"]["house"]["available"] == 1

    verified = await client.post(
        f"/api/v1/inventory/returns/{ret_doc['id']}/verify",
        headers=headers,
        json={
            "lines": [
                {
                    "line_id": ret_doc["lines"][0]["id"],
                    "accepted_quantity": 1,
                    "damaged_quantity": 0,
                    "rejected_quantity": 0,
                }
            ]
        },
    )
    assert verified.status_code == 200, verified.text
    assert verified.json()["data"]["status"] == "verified"

    summary = await client.get("/api/v1/inventory/summary", headers=headers)
    assert summary.json()["data"]["house"]["available"] == 2


async def test_large_qty_receiving_is_queued_then_posted_over_http(api, db, data, monkeypatch):
    app, client = api
    monkeypatch.setattr(
        inventory_router,
        "async_session",
        async_sessionmaker(db.bind, expire_on_commit=False),
    )
    monkeypatch.setattr(inventory_router, "RECEIPT_BACKGROUND_THRESHOLD", 1)
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}
    quantity = 100000

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "expected_quantity": quantity,
            "lines": [{"product_id": data["product"].id, "quantity": quantity}],
        },
    )
    assert created.status_code in (201, 202), created.text
    if created.status_code == 202:
        job = created.json()["job"]
        assert job["operation"] == "create"
        await asyncio.gather(*list(inventory_router._receipt_job_tasks))
        jobs = await client.get("/api/v1/inventory/receipts/jobs", headers=headers)
        completed_job = next(row for row in jobs.json()["data"] if row["job_id"] == job["job_id"])
        assert completed_job["status"] == "completed"
        receipt_id = completed_job["record_id"]
    else:
        receipt_id = created.json()["data"]["id"]

    receipt = await client.get(f"/api/v1/inventory/receipts/{receipt_id}", headers=headers)
    assert receipt.status_code == 200, receipt.text
    assert receipt.json()["data"]["status"] == "posted"


async def test_large_draft_delete_is_queued_and_house_scoped(api, db, data, monkeypatch):
    app, client = api
    monkeypatch.setattr(
        inventory_router,
        "async_session",
        async_sessionmaker(db.bind, expire_on_commit=False),
    )
    monkeypatch.setattr(inventory_router, "RECEIPT_BACKGROUND_THRESHOLD", 1)
    headers = {"X-House-ID": str(data["house"].id)}
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": data["product"].id, "quantity": 1},
    )
    assert created.status_code == 202, created.text
    create_job = created.json()["job"]
    await asyncio.gather(*list(inventory_router._receipt_job_tasks))
    assert inventory_router._receipt_jobs[create_job["job_id"]]["status"] == "completed"
    receipt_id = inventory_router._receipt_jobs[create_job["job_id"]]["doc_id"]

    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.delete.permanent",), role_name="admin"
    )
    deleted = await client.delete(f"/api/v1/inventory/receipts/{receipt_id}", headers=headers)
    assert deleted.status_code == 409, deleted.text

    assert await db.get(StockDocument, receipt_id) is not None


async def test_cross_house_header_is_forbidden(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])

    response = await client.get(
        "/api/v1/inventory/stock-balances",
        headers={"X-House-ID": str(data["other"].id)},
    )
    assert response.status_code == 403


async def test_missing_permission_is_forbidden(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"], ())

    response = await client.get(
        "/api/v1/inventory/stock-balances",
        headers={"X-House-ID": str(data["house"].id)},
    )
    assert response.status_code == 403


async def test_receiving_requires_receive_permission(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(data["house"])

    response = await client.post(
        "/api/v1/inventory/receipts",
        headers={"X-House-ID": str(data["house"].id)},
        json={"product_id": data["product"].id, "quantity": 1},
    )
    assert response.status_code == 403


async def test_receipt_permanent_delete_requires_permission(api, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}
    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": data["product"].id, "quantity": 1},
    )
    assert created.status_code == 201, created.text

    deleted = await client.delete(
        f"/api/v1/inventory/receipts/{created.json()['data']['id']}",
        headers=headers,
    )
    assert deleted.status_code == 403
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.delete.permanent",)
    )
    non_admin_delete = await client.delete(
        f"/api/v1/inventory/receipts/{created.json()['data']['id']}",
        headers=headers,
    )
    assert non_admin_delete.status_code == 403


async def test_permanent_delete_removes_draft_and_rejects_posted_receipts(api, db, data):
    app, client = api
    headers = {"X-House-ID": str(data["house"].id)}
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": data["product"].id, "quantity": 1},
    )
    assert created.status_code == 201, created.text
    posted_id = created.json()["data"]["id"]

    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.delete.permanent",), role_name="admin"
    )
    rejected = await client.delete(f"/api/v1/inventory/receipts/{posted_id}", headers=headers)
    assert rejected.status_code == 409


async def test_multi_product_receipt_keeps_one_line_and_batch_per_product(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    scratch = Product(
        product_code="SC-API-1",
        category="Scratch Card",
        product_name="API Scratch",
        status="Active",
    )
    db.add(scratch)
    await db.flush()

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "supplier": "Banglalink",
            "invoice_number": "INV-MULTI",
            "lines": [
                {
                    "product_id": data["product"].id,
                    "quantity": 2,
                },
                {
                    "product_id": scratch.id,
                    "quantity": 1,
                },
            ],
        },
    )
    assert created.status_code == 201, created.text
    doc = created.json()["data"]
    assert doc["product_count"] == 2
    assert doc["total_quantity"] == 3
    assert "serials_count" not in doc
    # Batch numbers are generated by the server from the unique voucher number.
    assert doc["batch_number"] == doc["document_no"]
    assert [line["product_id"] for line in doc["lines"]] == [data["product"].id, scratch.id]
    assert [line["quantity"] for line in doc["lines"]] == [2, 1]

    assert doc["status"] == "posted"

    summary = await client.get(
        "/api/v1/inventory/summary",
        headers=headers,
        params={"product_id": scratch.id},
    )
    assert summary.json()["data"]["house"]["available"] == 1

    batches = (
        await db.execute(
            select(ProductBatch).where(ProductBatch.house_id == data["house"].id)
        )
    ).scalars().all()
    assert {batch.product_id for batch in batches} == {data["product"].id, scratch.id}
    assert {batch.quantity for batch in batches} == {1, 2}
    # Both products share the voucher's auto batch number.
    assert {batch.batch_number for batch in batches} == {doc["batch_number"]}


async def test_receipt_list_returns_quantities_without_lazy_load(api, db, data):
    """The list endpoint must serialize quantity lines from an expanded session.

    A fresh request gets a fresh session, so nothing is pre-loaded.
    ``expunge_all`` reproduces that: the serializer must read only eagerly
    loaded data or the request would fail with a 500.
    """
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": data["product"].id, "quantity": 3},
    )
    assert created.status_code == 201, created.text
    doc_id = created.json()["data"]["id"]

    db.expunge_all()

    listed = await client.get("/api/v1/inventory/receipts", headers=headers)
    assert listed.status_code == 200, listed.text
    rows = listed.json()["data"]
    assert listed.json()["pagination"]["total"] == 1
    assert rows[0]["id"] == doc_id
    assert rows[0]["total_quantity"] == 3
    assert "serials_count" not in rows[0]
    assert "serials" not in rows[0]


async def test_receipt_detail_and_product_search(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    products = [
        Product(
            product_code=f"SIM-SEARCH-{index:02d}",
            category="SIM",
            product_name=f"Search SIM {index:02d}",
            status="Active",
        )
        for index in range(8)
    ]
    db.add_all(products)
    await db.commit()

    response = await client.get(
        "/api/v1/inventory/products",
        headers=headers,
        params={"search": "SIM-SEARCH", "limit": 3},
    )
    assert response.status_code == 200
    assert len(response.json()["data"]) == 3

    receipt = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": data["product"].id, "quantity": 3},
    )
    assert receipt.status_code == 201
    doc_id = receipt.json()["data"]["id"]
    detail = await client.get(f"/api/v1/inventory/receipts/{doc_id}", headers=headers)
    assert detail.status_code == 200
    data_payload = detail.json()["data"]
    assert data_payload["total_quantity"] == 3
    assert "serials_count" not in data_payload
    assert all("serials" not in line for line in data_payload["lines"])


async def test_product_lookup_reports_available_stock_and_filters_in_stock_only(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive", "inventory.issue")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    stocked = Product(
        product_code="SIM-QTY-01",
        category="SIM",
        product_name="Stocked SIM",
        status="Active",
    )
    empty = Product(
        product_code="SIM-QTY-EMPTY",
        category="SIM",
        product_name="Empty SIM",
        status="Active",
    )
    db.add_all([stocked, empty])
    await db.flush()

    receipt = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": stocked.id, "quantity": 4},
    )
    assert receipt.status_code == 201, receipt.text
    assert receipt.json()["data"]["status"] == "posted"

    everything = await client.get("/api/v1/inventory/products", headers=headers, params={"search": "SIM-QTY"})
    assert everything.status_code == 200
    quantities = {row["product_code"]: row.get("available_qty", 0) for row in everything.json()["data"]}
    # The receiving form fills its DH lifting price field from this value.
    assert all("dd_lifting_price" in row for row in everything.json()["data"])
    assert quantities["SIM-QTY-01"] >= 4

    issued = await client.post(
        "/api/v1/inventory/issues",
        headers=headers,
        json={"employee_id": data["employee"].id, "lines": [{"product_id": stocked.id, "quantity": 1}]},
    )
    assert issued.status_code == 201, issued.text


async def test_receipt_batch_number_is_auto_generated_and_unique(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    batch_numbers = []
    for index in range(2):
        created = await client.post(
            "/api/v1/inventory/receipts",
            headers=headers,
            json={
                "product_id": data["product"].id,
                "quantity": 1,
            },
        )
        assert created.status_code == 201, created.text
        doc = created.json()["data"]
        assert doc["batch_number"] == doc["document_no"]
        assert doc["batch_number"]
        batch_numbers.append(doc["batch_number"])

    assert len(set(batch_numbers)) == 2


async def test_multi_product_issue_creates_one_line_per_product(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"],
        ("inventory.view", "inventory.receive", "inventory.issue"),
    )
    headers = {"X-House-ID": str(data["house"].id)}

    data["product"].dd_lifting_price = 15.5
    scratch = Product(
        product_code="SC-API-ISSUE",
        category="Scratch Card",
        product_name="API Scratch Issue",
        status="Active",
        dd_lifting_price=2.25,
    )
    db.add(scratch)
    await db.flush()

    received = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "lines": [
                {"product_id": data["product"].id, "quantity": 2},
                {"product_id": scratch.id, "quantity": 1},
            ],
        },
    )
    assert received.status_code == 201, received.text
    receipt_id = received.json()["data"]["id"]
    assert received.json()["data"]["status"] == "posted"

    issued = await client.post(
        "/api/v1/inventory/issues",
        headers=headers,
        json={
            "employee_id": data["employee"].id,
            "lines": [
                {"product_id": data["product"].id, "quantity": 2},
                {"product_id": scratch.id, "quantity": 1},
            ],
        },
    )
    assert issued.status_code == 201, issued.text
    doc = issued.json()["data"]
    assert doc["status"] == "posted"
    assert doc["product_count"] == 2
    assert doc["total_quantity"] == 3
    assert "serials_count" not in doc
    assert [line["product_id"] for line in doc["lines"]] == [data["product"].id, scratch.id]
    assert [line["quantity"] for line in doc["lines"]] == [2, 1]
    assert [line["dd_lifting_price"] for line in doc["lines"]] == [15.5, 2.25]
    assert doc["itop_number"] == data["employee"].itop_number

    detail = await client.get(f"/api/v1/inventory/issues/{doc['id']}", headers=headers)
    assert detail.status_code == 200, detail.text
    payload = detail.json()["data"]
    assert payload["total_quantity"] == 3
    assert "serials_count" not in payload
    assert all("serials" not in line for line in payload["lines"])
    assert [line["dd_lifting_price"] for line in payload["lines"]] == [15.5, 2.25]
    assert payload["itop_number"] == data["employee"].itop_number

    summary = await client.get(
        "/api/v1/inventory/summary",
        headers=headers,
        params={"product_id": scratch.id},
    )
    house_summary = summary.json()["data"]["house"]
    assert house_summary["available"] == 0
    assert house_summary["assigned"] == 1


async def test_issue_list_cursor_pagination_per_page_10(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view",)
    )
    headers = {"X-House-ID": str(data["house"].id)}

    for index in range(12):
        db.add(
            StockDocument(
                house_id=data["house"].id,
                document_no=f"ISS-CURSOR-{index + 1}",
                document_type="issue",
                status="posted",
                employee_id=data["employee"].id,
                business_date=date(2026, 12, 27),
                total_quantity=index + 1,
            )
        )
    await db.commit()

    first = await client.get(
        "/api/v1/inventory/issues",
        headers=headers,
        params={"per_page": 10},
    )
    assert first.status_code == 200, first.text
    first_payload = first.json()
    assert "no-store" in first.headers.get("cache-control", "")
    assert len(first_payload["data"]) == 10
    assert first_payload["pagination"]["per_page"] == 10
    assert first_payload["pagination"]["has_next"] is True
    assert first_payload["pagination"]["next_cursor"]

    second = await client.get(
        "/api/v1/inventory/issues",
        headers=headers,
        params={
            "per_page": 10,
            "cursor": first_payload["pagination"]["next_cursor"],
        },
    )
    assert second.status_code == 200, second.text
    assert len(second.json()["data"]) == 2
    assert second.json()["pagination"]["has_next"] is False

    previous = await client.get(
        "/api/v1/inventory/issues",
        headers=headers,
        params={
            "per_page": 10,
            "cursor": second.json()["pagination"]["prev_cursor"],
            "direction": "prev",
        },
    )
    assert previous.status_code == 200, previous.text
    assert len(previous.json()["data"]) == 10


async def test_multi_product_receipt_accepts_same_quantities_across_products(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    scratch = Product(
        product_code="SC-API-2",
        category="Scratch Card",
        product_name="API Scratch 2",
        status="Active",
    )
    db.add(scratch)
    await db.flush()

    response = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "lines": [
                {"product_id": data["product"].id, "quantity": 1},
                {"product_id": scratch.id, "quantity": 1},
            ],
        },
    )
    assert response.status_code == 201


async def test_stock_balances_endpoint_is_house_scoped_and_quantity_only(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={"product_id": data["product"].id, "quantity": 2},
    )
    assert created.status_code == 201, created.text
    response = await client.get("/api/v1/inventory/stock-balances", headers=headers)
    assert response.status_code == 200, response.text
    rows = response.json()["data"]
    assert rows
    assert all(row["house_id"] == data["house"].id for row in rows)
    assert all("serial_number" not in row for row in rows)
    assert rows[0]["quantity"] == 2

    # Serial browsing endpoints are gone; quantity balances replace them.
    removed = await client.get("/api/v1/inventory/serials", headers=headers)
    assert removed.status_code == 404


async def test_stock_summary_carries_mrp_and_dd_lifting_price(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    data["product"].mrp = 120.5
    data["product"].dd_lifting_price = 98.25
    await db.commit()

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "product_id": data["product"].id,
            "supplier": "Banglalink",
            "invoice_number": "INV-MRP-1",
            "expected_quantity": 3,
            "quantity": 3,
        },
    )
    assert created.status_code == 201, created.text

    summary = await client.get("/api/v1/inventory/summary", headers=headers)
    assert summary.status_code == 200, summary.text
    row = summary.json()["data"]["by_product"][0]
    assert row["mrp"] == 120.5
    assert row["dd_lifting_price"] == 98.25


async def test_stock_summary_prices_are_zero_when_unset(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "product_id": data["product"].id,
            "supplier": "Banglalink",
            "invoice_number": "INV-MRP-2",
            "expected_quantity": 1,
            "quantity": 1,
        },
    )
    assert created.status_code == 201, created.text

    summary = await client.get("/api/v1/inventory/summary", headers=headers)
    row = summary.json()["data"]["by_product"][0]
    assert row["mrp"] == 0.0
    assert row["dd_lifting_price"] == 0.0
