"""iTopUp balance summary: house + employee holders with display fields."""

from decimal import Decimal
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.models.employee import Employee
from app.models.house import House
from app.models.itopup_balance import ITopUpBalance
from app.routers.deps import get_current_user, get_db
from app.routers.itopup_balance import router as itopup_router


def _user(house):
    return SimpleNamespace(
        id=11,
        name="Balance Tester",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                name="operator",
                permissions=[SimpleNamespace(name="itopup_balance.view")],
            )
        ],
        employee_profile=None,
    )


@pytest.fixture
async def api(db):
    app = FastAPI()
    app.include_router(itopup_router)

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield app, client


@pytest.fixture
async def data(db):
    house = House(code="BAL-H1", name="Balance House", email="balance@example.com")
    other = House(code="BAL-H2", name="Other Balance House", email="balance2@example.com")
    db.add_all([house, other])
    await db.flush()

    employee = Employee(
        house_id=house.id,
        dms_code="RS044898",
        employee_name="Md Karim Uddin",
        itop_number="01712345678",
        employee_type="rso",
        status="Active",
        employee_id="RSO-0002",
    )
    db.add(employee)
    await db.flush()

    db.add_all(
        [
            ITopUpBalance(
                house_id=house.id, employee_id=None, balance=Decimal("15000.00")
            ),
            ITopUpBalance(
                house_id=house.id, employee_id=employee.id, balance=Decimal("2500.00")
            ),
        ]
    )
    await db.commit()
    return {"house": house, "other": other, "employee": employee}


async def test_summary_returns_employee_name_dms_code_and_itop_number(api, db, data):
    app, client = api
    house = data["house"]
    app.dependency_overrides[get_current_user] = lambda: _user(house)

    response = await client.get(
        "/api/itopup-balance", headers={"X-House-ID": str(house.id)}
    )

    assert response.status_code == 200
    payload = response.json()["data"]
    assert payload["mother"] == [
        {"house_id": house.id, "house_name": "Balance House", "balance": 15000.0}
    ]
    assert len(payload["rso"]) == 1
    holder = payload["rso"][0]
    assert holder["name"] == "Md Karim Uddin"
    assert holder["dms_code"] == "RS044898"
    assert holder["itop_number"] == "01712345678"
    assert holder["balance"] == 2500.0


async def test_summary_is_scoped_to_the_requested_house(api, db, data):
    app, client = api
    house = data["house"]
    app.dependency_overrides[get_current_user] = lambda: _user(house)

    response = await client.get(
        "/api/itopup-balance", headers={"X-House-ID": str(house.id)}
    )

    assert response.status_code == 200
    payload = response.json()["data"]
    house_ids = {row["house_id"] for row in payload["rso"]}
    assert house_ids <= {house.id}
