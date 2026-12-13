from datetime import date

import httpx
from fastapi import FastAPI

from app.models.activation import Activation
from app.models.employee import Employee
from app.models.house import House
from app.models.retailer import Retailer
from app.models.role import Permission, Role
from app.models.user import User
from app.routers import ga_query
from app.routers.deps import get_current_user, get_db


async def _user_with_permissions(db, house, permissions):
    role = Role(name="GA Query Viewer")
    for name in permissions:
        permission = Permission(name=name)
        db.add(permission)
        await db.flush()
        role.permissions.append(permission)

    user = User(
        username="ga-query-tester",
        hashed_password="x",
        name="GA Query Tester",
        status="Active",
    )
    user.roles.append(role)
    user.houses.append(house)
    db.add(user)
    await db.commit()
    return user


def _client(db, user):
    app = FastAPI()
    app.include_router(ga_query.router)

    async def override_db():
        yield db

    async def override_user():
        return user

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://testserver",
    )


async def _seed_activations(db, house):
    db.add_all(
        [
            Employee(
                house_id=house.id,
                employee_name="Active RSO",
                dms_code="DMS-RSO",
                employee_type="rso",
                status="Active",
                assisted_retailer_code="R-ASSIST-RSO",
            ),
            Employee(
                house_id=house.id,
                employee_name="Active BP",
                dms_code="DMS-BP",
                employee_type="bp",
                status="Active",
                assisted_retailer_code="R-ASSIST-BP",
            ),
            Employee(
                house_id=house.id,
                employee_name="Resigned RSO",
                dms_code="DMS-OLD",
                employee_type="rso",
                status="Resigned",
                assisted_retailer_code="R-ASSIST-OLD",
            ),
        ]
    )
    await db.commit()

    db.add_all(
        [
            Activation(
                house_id=house.id,
                activation_date=date(2026, 1, 1),
                retailer_code="R-ASSIST-RSO",
                retailer_name="RSO assisted retailer",
                sim_no="SIM-RSO",
                product_code="P1",
            ),
            Activation(
                house_id=house.id,
                activation_date=date(2026, 1, 1),
                retailer_code="R-ASSIST-BP",
                retailer_name="BP assisted retailer",
                sim_no="SIM-BP",
                product_code="P1",
            ),
            Activation(
                house_id=house.id,
                activation_date=date(2026, 1, 1),
                retailer_code="R-ASSIST-OLD",
                retailer_name="Resigned owner retailer",
                sim_no="SIM-OLD",
                product_code="P1",
            ),
            Activation(
                house_id=house.id,
                activation_date=date(2026, 1, 1),
                retailer_code="R-PLAIN",
                retailer_name="No assisted owner",
                sim_no="SIM-PLAIN",
                product_code="P1",
            ),
        ]
    )
    await db.commit()


async def _codes(client, house, params):
    response = await client.get(
        "/api/ga-query/activations",
        headers={"X-House-ID": str(house.id)},
        params={"start_date": "2026-01-01", "end_date": "2026-01-31", **params},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    return body["pagination"]["total"], {row["sim_no"] for row in body["data"]}


async def test_assisted_only_returns_assisted_code_activations(db, house):
    await _seed_activations(db, house)
    user = await _user_with_permissions(db, house, ("ga_query.view",))

    async with _client(db, user) as client:
        total, codes = await _codes(
            client, house, {"assisted_only": "true", "assisted_types": "rso,bp"}
        )
        assert total == 2
        assert codes == {"SIM-RSO", "SIM-BP"}

        # No type given means every employee type, but still Active owners only.
        total_all_types, codes_all_types = await _codes(
            client, house, {"assisted_only": "true"}
        )
        assert total_all_types == 2
        assert codes_all_types == {"SIM-RSO", "SIM-BP"}


async def test_assisted_type_narrows_to_bp(db, house):
    await _seed_activations(db, house)
    user = await _user_with_permissions(db, house, ("ga_query.view",))

    async with _client(db, user) as client:
        total, codes = await _codes(
            client, house, {"assisted_only": "true", "assisted_types": "bp"}
        )
        assert total == 1
        assert codes == {"SIM-BP"}


async def test_without_assisted_only_returns_every_activation(db, house):
    await _seed_activations(db, house)
    user = await _user_with_permissions(db, house, ("ga_query.view",))

    async with _client(db, user) as client:
        total, codes = await _codes(client, house, {})
        assert total == 4
        assert codes == {"SIM-RSO", "SIM-BP", "SIM-OLD", "SIM-PLAIN"}


async def test_invalid_assisted_type_is_rejected(db, house):
    await _seed_activations(db, house)
    user = await _user_with_permissions(db, house, ("ga_query.view",))

    async with _client(db, user) as client:
        response = await client.get(
            "/api/ga-query/activations",
            headers={"X-House-ID": str(house.id)},
            params={"assisted_only": "true", "assisted_types": "rso;drop"},
        )

    assert response.status_code == 400


async def test_assisted_filter_applies_to_summary(db, house):
    await _seed_activations(db, house)
    user = await _user_with_permissions(db, house, ("ga_query.view",))

    async with _client(db, user) as client:
        response = await client.get(
            "/api/ga-query/summary",
            headers={"X-House-ID": str(house.id)},
            params={
                "start_date": "2026-01-01",
                "end_date": "2026-01-31",
                "assisted_only": "true",
                "assisted_types": "rso",
            },
        )

    assert response.status_code == 200, response.text
    assert response.json()["total_activations"] == 1


async def test_summary_applies_search_and_column_filters(db, house):
    """The cards must describe the same record set as the table, so summary
    accepts the table's search / column filters."""
    employee = Employee(
        house_id=house.id,
        employee_name="Rahim",
        dms_code="DMS-RAHIM",
        employee_type="rso",
        status="Active",
    )
    db.add(employee)
    await db.flush()
    retailer = Retailer(
        house_id=house.id,
        employee_id=employee.id,
        retailer_code="R-A",
        name="A Retailer",
    )
    db.add(retailer)
    await db.flush()
    db.add_all(
        [
            Activation(
                house_id=house.id,
                retailer_id=retailer.id,
                activation_date=date(2026, 1, 1),
                retailer_code="R-A",
                sim_no="SIM-A",
                product_code="P1",
                product_name="Alpha Plan",
            ),
            Activation(
                house_id=house.id,
                activation_date=date(2026, 1, 2),
                retailer_code="R-B",
                sim_no="SIM-B",
                product_code="P2",
                product_name="Beta Plan",
            ),
        ]
    )
    await db.commit()
    user = await _user_with_permissions(db, house, ("ga_query.view",))

    async def summary(client, extra):
        response = await client.get(
            "/api/ga-query/summary",
            headers={"X-House-ID": str(house.id)},
            params={"start_date": "2026-01-01", "end_date": "2026-01-31", **extra},
        )
        assert response.status_code == 200, response.text
        return response.json()

    async with _client(db, user) as client:
        baseline = await summary(client, {})
        assert baseline["total_activations"] == 2
        assert [p["code"] for p in baseline["product_breakdown"]] == ["P1", "P2"]
        assert len(baseline["daily_breakdown"]) == 2

        searched = await summary(client, {"search": "Beta"})
        assert searched["total_activations"] == 1
        assert [p["code"] for p in searched["product_breakdown"]] == ["P2"]
        assert len(searched["daily_breakdown"]) == 1

        by_product = await summary(client, {"f_product": "P1"})
        assert by_product["total_activations"] == 1
        assert [p["code"] for p in by_product["product_breakdown"]] == ["P1"]

        by_rso = await summary(client, {"f_rso": "Rahim"})
        assert by_rso["total_activations"] == 1
        assert [p["code"] for p in by_rso["product_breakdown"]] == ["P1"]


async def test_assisted_owner_must_belong_to_active_house(db, house):
    other_house = House(code="GA-OTHER", name="Other House", email="other@example.com")
    db.add(other_house)
    await db.commit()

    # Assisted code owned by an employee of another house must not leak in.
    db.add(
        Employee(
            house_id=other_house.id,
            employee_name="Foreign RSO",
            dms_code="DMS-FOREIGN",
            employee_type="rso",
            status="Active",
            assisted_retailer_code="R-FOREIGN",
        )
    )
    await db.commit()
    user = await _user_with_permissions(db, house, ("ga_query.view",))

    async with _client(db, user) as client:
        total, codes = await _codes(
            client, house, {"assisted_only": "true", "assisted_types": "rso"}
        )

    assert total == 0
    assert codes == set()
