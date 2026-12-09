"""Qty-only stock balances: backfill, then drop the serial schema.

Revision ID: 2026_12_01_qty_only_stock_sales
Revises: e9f1a2b3c4d5
Create Date: 2026-12-01 00:00:00.000000

Order matters: balances are backfilled from ``serial_units`` first, then the
serial tables/columns are dropped. Every DDL object is guarded independently so
replaying the revision is safe.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_01_qty_only_stock_sales"
down_revision: Union[str, None] = "b6c7d8e9f0a1"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

SERIAL_TABLES = ("stock_serial_lines", "sale_serial_lines", "serial_units", "stock_locations")
SERIAL_LEDGER_COLUMNS = (
    "serial_unit_id",
    "serial_number",
    "location_id",
    "status_before",
    "status_after",
)
SERIAL_LEDGER_INDEXES = (
    "ix_inventory_ledger_serial_unit_id",
    "ix_inventory_ledger_serial_number",
)


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _indexes(table: str) -> set[str]:
    return {index["name"] for index in sa.inspect(op.get_bind()).get_indexes(table)}


def _unique_constraints(table: str) -> set[str]:
    return {
        uc["name"]
        for uc in sa.inspect(op.get_bind()).get_unique_constraints(table)
        if uc.get("name")
    }


def _ensure_stock_balances() -> None:
    if "stock_balances" not in _tables():
        op.create_table(
            "stock_balances",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("house_id", sa.Integer(), sa.ForeignKey("houses.id"), nullable=False),
            sa.Column("product_id", sa.Integer(), sa.ForeignKey("products.id"), nullable=False),
            sa.Column("employee_id", sa.Integer(), sa.ForeignKey("employees.id"), nullable=True),
            sa.Column("location_key", sa.String(length=80), nullable=False),
            sa.Column("quantity", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
        )

    if "stock_balances" not in _tables():
        return

    existing_indexes = _indexes("stock_balances")
    index_specs = [
        ("ix_stock_balances_house_id", ["house_id"], False),
        ("ix_stock_balances_product_id", ["product_id"], False),
        ("ix_stock_balances_house_location", ["house_id", "location_key"], False),
        ("ix_stock_balances_house_employee", ["house_id", "employee_id"], False),
    ]
    for name, cols, unique in index_specs:
        if name not in existing_indexes:
            op.create_index(name, "stock_balances", cols, unique=unique)

    existing_uniques = _unique_constraints("stock_balances")
    if "uq_stock_balance_house_product_location" not in existing_uniques:
        bind = op.get_bind()
        if bind.dialect.name == "sqlite":
            # SQLite cannot ALTER TABLE ADD CONSTRAINT; create unique index instead.
            if "uq_stock_balance_house_product_location" not in _indexes("stock_balances"):
                op.create_index(
                    "uq_stock_balance_house_product_location",
                    "stock_balances",
                    ["house_id", "product_id", "location_key"],
                    unique=True,
                )
        else:
            op.create_unique_constraint(
                "uq_stock_balance_house_product_location",
                "stock_balances",
                ["house_id", "product_id", "location_key"],
            )


def _ensure_ledger_location_key() -> None:
    if "inventory_ledger" not in _tables():
        return
    if "location_key" not in _columns("inventory_ledger"):
        op.add_column(
            "inventory_ledger",
            sa.Column("location_key", sa.String(length=80), nullable=True),
        )


def _backfill_stock_balances() -> None:
    if "stock_balances" not in _tables():
        return

    tables = _tables()
    if "serial_units" in tables:
        # Backfill from the serial ledger before it is dropped.
        # available -> house, assigned/returned with employee -> employee:<id>,
        # damaged/quarantine (and assigned/returned without employee) -> quarantine,
        # sold -> no current balance.
        op.execute(
            sa.text(
                """
                INSERT INTO stock_balances (
                    house_id, product_id, employee_id, location_key, quantity, created_at, updated_at
                )
                SELECT
                    src.house_id,
                    src.product_id,
                    src.employee_id,
                    src.location_key,
                    src.quantity,
                    CURRENT_TIMESTAMP,
                    CURRENT_TIMESTAMP
                FROM (
                    SELECT
                        su.house_id,
                        su.product_id,
                        CASE
                            WHEN su.status IN ('assigned', 'returned')
                                AND su.current_employee_id IS NOT NULL
                                THEN su.current_employee_id
                            ELSE NULL
                        END AS employee_id,
                        CASE
                            WHEN su.status = 'available' THEN 'house'
                            WHEN su.status IN ('damaged', 'quarantine') THEN 'quarantine'
                            WHEN su.status IN ('assigned', 'returned')
                                AND su.current_employee_id IS NOT NULL
                                THEN 'employee:' || CAST(su.current_employee_id AS VARCHAR(40))
                            WHEN su.status IN ('assigned', 'returned')
                                AND su.current_employee_id IS NULL
                                THEN 'quarantine'
                            ELSE NULL
                        END AS location_key,
                        COUNT(*) AS quantity
                    FROM serial_units su
                    WHERE su.status IN ('available', 'assigned', 'returned', 'damaged', 'quarantine')
                    GROUP BY
                        su.house_id,
                        su.product_id,
                        CASE
                            WHEN su.status IN ('assigned', 'returned')
                                AND su.current_employee_id IS NOT NULL
                                THEN su.current_employee_id
                            ELSE NULL
                        END,
                        CASE
                            WHEN su.status = 'available' THEN 'house'
                            WHEN su.status IN ('damaged', 'quarantine') THEN 'quarantine'
                            WHEN su.status IN ('assigned', 'returned')
                                AND su.current_employee_id IS NOT NULL
                                THEN 'employee:' || CAST(su.current_employee_id AS VARCHAR(40))
                            WHEN su.status IN ('assigned', 'returned')
                                AND su.current_employee_id IS NULL
                                THEN 'quarantine'
                            ELSE NULL
                        END
                ) src
                WHERE src.location_key IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM stock_balances sb
                      WHERE sb.house_id = src.house_id
                        AND sb.product_id = src.product_id
                        AND sb.location_key = src.location_key
                  )
                """
            )
        )

    if "inventory_ledger" in tables and "stock_locations" in tables:
        ledger_columns = _columns("inventory_ledger")
        if "location_key" in ledger_columns and "location_id" in ledger_columns:
            op.execute(
                sa.text(
                    """
                    UPDATE inventory_ledger
                    SET location_key = (
                        SELECT sl.location_key
                        FROM stock_locations sl
                        WHERE sl.id = inventory_ledger.location_id
                    )
                    WHERE location_key IS NULL
                      AND location_id IS NOT NULL
                    """
                )
            )


def _drop_serial_schema() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    # The ledger's serial columns (and the FK constraints they create) must go
    # before the serial tables: PostgreSQL refuses to drop a table while another
    # table still references it.
    if "inventory_ledger" in _tables():
        existing_indexes = _indexes("inventory_ledger")
        for name in SERIAL_LEDGER_INDEXES:
            if name in existing_indexes:
                op.drop_index(name, table_name="inventory_ledger")

        ledger_columns = _columns("inventory_ledger")
        removable = [name for name in SERIAL_LEDGER_COLUMNS if name in ledger_columns]
        if removable:
            with op.batch_alter_table("inventory_ledger") as batch_op:
                for name in removable:
                    batch_op.drop_column(name)

    # Children first, and CASCADE on PostgreSQL so any FK still pointing at a
    # serial table (for example a leftover constraint) cannot block the drop.
    tables = _tables()
    for table in SERIAL_TABLES:
        if table not in tables:
            continue
        if is_sqlite:
            op.drop_table(table)
        else:
            bind.execute(sa.text(f'DROP TABLE IF EXISTS "{table}" CASCADE'))


def upgrade() -> None:
    _ensure_stock_balances()
    _ensure_ledger_location_key()
    _backfill_stock_balances()
    _drop_serial_schema()


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "inventory_ledger" in inspector.get_table_names():
        if "location_key" in {c["name"] for c in inspector.get_columns("inventory_ledger")}:
            with op.batch_alter_table("inventory_ledger") as batch_op:
                batch_op.drop_column("location_key")
    if "stock_balances" in inspector.get_table_names():
        op.drop_table("stock_balances")
