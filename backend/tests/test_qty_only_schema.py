"""Task 1: additive qty-only stock balance model and backfill migration."""

from datetime import date

import pytest
from sqlalchemy import func, inspect, select, text

from app.models.employee import Employee
from app.models.house import House
from app.models.product import Product
from app.models.stock import SerialUnit, StockLocation
from app.services import db_service
from app.utils.timezone import now_naive
from conftest import test_engine


def _column_names(connection, table: str) -> set[str]:
    return {column["name"] for column in inspect(connection).get_columns(table)}


def _unique_constraints(connection, table: str):
    inspector = inspect(connection)
    uniques = []
    for uc in inspector.get_unique_constraints(table):
        uniques.append(tuple(uc.get("column_names") or []))
    # SQLite may expose uniques via indexes.
    for idx in inspector.get_indexes(table):
        if idx.get("unique"):
            uniques.append(tuple(idx.get("column_names") or []))
    return uniques


@pytest.mark.asyncio
async def test_qty_migration_backfills_balance_from_serial_statuses(db):
    # Seed two available + one assigned serial for one house/product.
    house = House(code="QTY-H1", name="Qty House", email="qty@example.com")
    db.add(house)
    await db.flush()

    product = Product(
        product_code="SIM-QTY-1",
        category="SIM",
        product_name="Qty SIM",
        status="Active",
    )
    db.add(product)
    await db.flush()

    employee = Employee(
        house_id=house.id,
        dms_code="RSO-QTY-1",
        employee_name="Qty RSO",
        employee_type="rso",
        status="Active",
        employee_id="RSO-QTY-1",
    )
    db.add(employee)
    await db.flush()

    house_loc = StockLocation(
        house_id=house.id,
        location_type="house",
        location_key="house",
        name="House",
    )
    emp_loc = StockLocation(
        house_id=house.id,
        location_type="employee",
        location_key=f"employee:{employee.id}",
        employee_id=employee.id,
        name="Qty RSO",
    )
    db.add_all([house_loc, emp_loc])
    await db.flush()

    now = now_naive()
    db.add_all(
        [
            SerialUnit(
                house_id=house.id,
                product_id=product.id,
                serial_number="QTY-SIM-001",
                status="available",
                current_location_id=house_loc.id,
                received_at=now,
                status_updated_at=now,
            ),
            SerialUnit(
                house_id=house.id,
                product_id=product.id,
                serial_number="QTY-SIM-002",
                status="available",
                current_location_id=house_loc.id,
                received_at=now,
                status_updated_at=now,
            ),
            SerialUnit(
                house_id=house.id,
                product_id=product.id,
                serial_number="QTY-SIM-003",
                status="assigned",
                current_location_id=emp_loc.id,
                current_employee_id=employee.id,
                received_at=now,
                status_updated_at=now,
            ),
        ]
    )
    await db.commit()

    async with test_engine.begin() as conn:
        await conn.run_sync(
            lambda sync_conn: db_service._apply_alembic_revision(
                "2026_12_01_qty_only_stock_sales.py",
                "qty_only_stock_sales_migration",
                sync_conn,
            )
        )

    async with test_engine.begin() as conn:
        cols = await conn.run_sync(_column_names, "stock_balances")
        assert {
            "id",
            "house_id",
            "product_id",
            "employee_id",
            "location_key",
            "quantity",
            "created_at",
            "updated_at",
        }.issubset(cols)
        uniques = await conn.run_sync(_unique_constraints, "stock_balances")
        assert ("house_id", "product_id", "location_key") in uniques

        rows = (
            await conn.execute(
                text(
                    "SELECT location_key, quantity, employee_id "
                    "FROM stock_balances ORDER BY location_key"
                )
            )
        ).all()
        assert rows == [
            (f"employee:{employee.id}", 1, employee.id),
            ("house", 2, None),
        ]

        # Second upgrade() invocation leaves those rows unchanged.
        await conn.run_sync(
            lambda sync_conn: db_service._apply_alembic_revision(
                "2026_12_01_qty_only_stock_sales.py",
                "qty_only_stock_sales_migration",
                sync_conn,
            )
        )
        rows_after = (
            await conn.execute(
                text(
                    "SELECT location_key, quantity, employee_id "
                    "FROM stock_balances ORDER BY location_key"
                )
            )
        ).all()
        assert rows_after == rows


@pytest.mark.asyncio
async def test_qty_migration_maps_null_employee_assigned_returned_to_quarantine(db):
    house = House(code="QTY-H2", name="Qty House 2", email="qty2@example.com")
    db.add(house)
    await db.flush()

    product = Product(
        product_code="SIM-QTY-2",
        category="SIM",
        product_name="Qty SIM 2",
        status="Active",
    )
    db.add(product)
    await db.flush()

    now = now_naive()
    db.add_all(
        [
            SerialUnit(
                house_id=house.id,
                product_id=product.id,
                serial_number="QTY-SIM-NULL-A1",
                status="assigned",
                current_employee_id=None,
                received_at=now,
                status_updated_at=now,
            ),
            SerialUnit(
                house_id=house.id,
                product_id=product.id,
                serial_number="QTY-SIM-NULL-R1",
                status="returned",
                current_employee_id=None,
                received_at=now,
                status_updated_at=now,
            ),
        ]
    )
    await db.commit()

    async with test_engine.begin() as conn:
        await conn.run_sync(
            lambda sync_conn: db_service._apply_alembic_revision(
                "2026_12_01_qty_only_stock_sales.py",
                "qty_only_stock_sales_migration",
                sync_conn,
            )
        )

    async with test_engine.begin() as conn:
        row = (
            await conn.execute(
                text(
                    "SELECT location_key, quantity, employee_id "
                    "FROM stock_balances WHERE house_id = :house_id AND product_id = :product_id"
                ),
                {"house_id": house.id, "product_id": product.id},
            )
        ).one()
        assert row == ("quarantine", 2, None)
