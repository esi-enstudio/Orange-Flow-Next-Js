"""Qty-only stock/sales schema checks and the serial-schema migration."""

import pytest
from pydantic import ValidationError
from sqlalchemy import inspect, text

from app.models.employee import Employee
from app.models.house import House
from app.models.product import Product
from app.schemas.field_sales import SaleItem
from app.schemas.stock import (
    IssueLineCreate,
    ReceiptLineCreate,
    ReturnCreate,
    ReturnVerifyLine,
    ReturnVerifyRequest,
)
from app.services import db_service
from conftest import test_engine

REVISION = (
    "2026_12_01_qty_only_stock_sales.py",
    "qty_only_stock_sales_migration",
)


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


def _table_names(connection) -> set[str]:
    return set(inspect(connection).get_table_names())


async def _create_legacy_serial_tables(connection) -> None:
    """Recreate the dropped serial tables so the migration can be replayed."""
    await connection.execute(text("DROP TABLE IF EXISTS stock_serial_lines"))
    await connection.execute(text("DROP TABLE IF EXISTS sale_serial_lines"))
    await connection.execute(text("DROP TABLE IF EXISTS serial_units"))
    await connection.execute(text("DROP TABLE IF EXISTS stock_locations"))
    await connection.execute(
        text(
            "CREATE TABLE stock_locations ("
            "id INTEGER PRIMARY KEY, house_id INTEGER NOT NULL, "
            "location_type VARCHAR(20), location_key VARCHAR(80), employee_id INTEGER, "
            "name VARCHAR(200), is_active BOOLEAN DEFAULT 1, created_at DATETIME)"
        )
    )
    await connection.execute(
        text(
            "CREATE TABLE serial_units ("
            "id INTEGER PRIMARY KEY, house_id INTEGER NOT NULL, product_id INTEGER NOT NULL, "
            "serial_number VARCHAR(100) NOT NULL, status VARCHAR(20) NOT NULL, "
            "current_location_id INTEGER, current_employee_id INTEGER, "
            "received_at DATETIME, status_updated_at DATETIME)"
        )
    )


async def _run_revision() -> None:
    async with test_engine.begin() as conn:
        await conn.run_sync(
            lambda sync_conn: db_service._apply_alembic_revision(
                REVISION[0], REVISION[1], sync_conn
            )
        )


@pytest.mark.asyncio
async def test_qty_migration_backfills_balances_then_drops_serial_schema(db):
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
    await db.commit()

    async with test_engine.begin() as conn:
        await _create_legacy_serial_tables(conn)
        serial_rows = [
            (house.id, product.id, "QTY-SIM-001", "available", None, None),
            (house.id, product.id, "QTY-SIM-002", "available", None, None),
            (house.id, product.id, "QTY-SIM-003", "assigned", None, employee.id),
        ]
        for house_id, product_id, serial_number, status, location_id, employee_id in serial_rows:
            await conn.execute(
                text(
                    "INSERT INTO serial_units "
                    "(house_id, product_id, serial_number, status, current_location_id, "
                    "current_employee_id) VALUES (:house_id, :product_id, :serial_number, "
                    ":status, :location_id, :employee_id)"
                ),
                {
                    "house_id": house_id,
                    "product_id": product_id,
                    "serial_number": serial_number,
                    "status": status,
                    "location_id": location_id,
                    "employee_id": employee_id,
                },
            )

    await _run_revision()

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

        # The serial schema is gone after the backfill.
        tables = await conn.run_sync(_table_names)
        assert {"serial_units", "stock_serial_lines", "sale_serial_lines", "stock_locations"}.isdisjoint(tables)
        ledger_columns = await conn.run_sync(_column_names, "inventory_ledger")
        assert {
            "serial_unit_id",
            "serial_number",
            "location_id",
            "status_before",
            "status_after",
        }.isdisjoint(ledger_columns)
        assert "location_key" in ledger_columns

        # Second upgrade() invocation leaves those rows unchanged.
        await conn.run_sync(
            lambda sync_conn: db_service._apply_alembic_revision(
                REVISION[0], REVISION[1], sync_conn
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
    await db.commit()

    async with test_engine.begin() as conn:
        await _create_legacy_serial_tables(conn)
        for serial_number, status in (
            ("QTY-SIM-NULL-A1", "assigned"),
            ("QTY-SIM-NULL-R1", "returned"),
        ):
            await conn.execute(
                text(
                    "INSERT INTO serial_units "
                    "(house_id, product_id, serial_number, status, current_employee_id) "
                    "VALUES (:house_id, :product_id, :serial_number, :status, NULL)"
                ),
                {
                    "house_id": house.id,
                    "product_id": product.id,
                    "serial_number": serial_number,
                    "status": status,
                },
            )

    await _run_revision()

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


def test_stock_schemas_accept_quantity_only():
    assert "serials" not in ReceiptLineCreate.model_fields
    assert "serials" not in IssueLineCreate.model_fields
    assert "serials" not in ReturnCreate.model_fields
    with pytest.raises(ValidationError):
        ReceiptLineCreate(product_id=1, quantity=0)
    with pytest.raises(ValidationError):
        ReturnCreate(employee_id=1, product_id=1, quantity=-1)


def test_sale_item_accepts_positive_quantity_only():
    assert "serials" not in SaleItem.model_fields
    assert SaleItem(product_id=1, quantity=3).quantity == 3
    with pytest.raises(ValidationError):
        SaleItem(product_id=1, quantity=0)


def test_return_verify_line_validates_nonnegative_split():
    assert ReturnVerifyLine(
        line_id=1, accepted_quantity=1, damaged_quantity=0, rejected_quantity=0
    ).accepted_quantity == 1
    with pytest.raises(ValidationError):
        ReturnVerifyLine(
            line_id=1, accepted_quantity=-1, damaged_quantity=0, rejected_quantity=0
        )
    with pytest.raises(ValidationError):
        ReturnVerifyRequest(lines=[])
