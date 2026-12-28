"""Allow counter sales without an employee.

Revision ID: 2026_12_28_counter_sales
Revises: 2026_12_27_drop_sim_inventory
Create Date: 2026-12-28 00:00:00.000000

A counter sale is not tied to a field employee; it draws and returns the
house's own stock (``location_key = 'house'``, ``employee_id = NULL``). The
revision is guarded so replaying it on a partially migrated database is safe.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_28_counter_sales"
down_revision: Union[str, None] = "2026_12_27_drop_sim_inventory"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _employee_id_column():
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "sales" not in set(inspector.get_table_names()):
        return None
    for column in inspector.get_columns("sales"):
        if column["name"] == "employee_id":
            return column
    return None


def upgrade() -> None:
    column = _employee_id_column()
    if column is None or column.get("nullable"):
        return
    with op.batch_alter_table("sales") as batch_op:
        batch_op.alter_column(
            "employee_id",
            existing_type=sa.Integer(),
            nullable=True,
            existing_nullable=False,
        )


def downgrade() -> None:
    column = _employee_id_column()
    if column is None or not column.get("nullable"):
        return
    bind = op.get_bind()
    null_count = bind.execute(
        sa.text("SELECT count(*) FROM sales WHERE employee_id IS NULL")
    ).scalar_one()
    if null_count:
        raise RuntimeError(
            f"Cannot make sales.employee_id NOT NULL while {null_count} counter sale(s) exist"
        )
    with op.batch_alter_table("sales") as batch_op:
        batch_op.alter_column(
            "employee_id",
            existing_type=sa.Integer(),
            nullable=False,
            existing_nullable=True,
        )
