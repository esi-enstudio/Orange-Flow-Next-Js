"""Remove the retired SIM Inventory module schema.

Revision ID: 2026_12_27_drop_sim_inventory
Revises: 2026_12_16_sale_line_unit_price_precision
Create Date: 2026-12-27 00:00:00.000000

Drops the ``sim_inventory`` table, the ``sim_inventory_id`` foreign keys on
``sim_replacement_requests`` and ``sim_stock_movements``, the SIM Inventory
permission rows, and the retired ``/sim-inventory`` page grant from plans.
Every object is guarded independently so replaying the revision is safe.
"""

from typing import Sequence, Union
import json

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_27_drop_sim_inventory"
down_revision: Union[str, None] = "2026_12_16_sale_line_unit_price_precision"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_SIM_INVENTORY_COLUMNS = (
    ("sim_replacement_requests", "sim_inventory_id"),
    ("sim_stock_movements", "sim_inventory_id"),
)


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    if table not in _tables():
        return set()
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _drop_columns() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"
    for table, column in _SIM_INVENTORY_COLUMNS:
        if table not in _tables() or column not in _columns(table):
            continue
        if is_sqlite:
            with op.batch_alter_table(table) as batch_op:
                batch_op.drop_column(column)
            continue
        for fk in sa.inspect(bind).get_foreign_keys(table):
            if column in (fk.get("constrained_columns") or ()) and fk.get("name"):
                op.execute(sa.text(
                    f'ALTER TABLE "{table}" DROP CONSTRAINT IF EXISTS "{fk["name"]}"'
                ))
        op.execute(sa.text(f'ALTER TABLE "{table}" DROP COLUMN IF EXISTS "{column}"'))


def _drop_table() -> None:
    if "sim_inventory" not in _tables():
        return
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        op.drop_table("sim_inventory")
    else:
        bind.execute(sa.text('DROP TABLE IF EXISTS "sim_inventory" CASCADE'))


def _remove_permissions() -> None:
    tables = _tables()
    if "permissions" not in tables:
        return
    if "roles_permissions" in tables:
        op.execute(sa.text(
            "DELETE FROM roles_permissions WHERE permission_id IN "
            "(SELECT id FROM permissions WHERE name LIKE 'sim_inventory.%')"
        ))
    op.execute(sa.text("DELETE FROM permissions WHERE name LIKE 'sim_inventory.%'"))


def _remove_plan_grants() -> None:
    if "subscription_packages" not in _tables():
        return
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"
    rows = bind.execute(sa.text(
        "SELECT id, allowed_modules FROM subscription_packages "
        "WHERE allowed_modules IS NOT NULL"
    )).fetchall()
    for pkg_id, current in rows:
        modules = current
        if is_sqlite and isinstance(modules, str):
            try:
                modules = json.loads(modules)
            except ValueError:
                continue
        if not isinstance(modules, list) or "/sim-inventory" not in modules:
            continue
        updated = [key for key in modules if key != "/sim-inventory"]
        bind.execute(
            sa.text(
                "UPDATE subscription_packages SET allowed_modules = :mods WHERE id = :id"
            ),
            {"mods": json.dumps(updated), "id": pkg_id},
        )


def upgrade() -> None:
    _drop_columns()
    _drop_table()
    _remove_permissions()
    _remove_plan_grants()


def downgrade() -> None:
    # Irreversible: the deleted stock rows cannot be reconstructed.
    pass
