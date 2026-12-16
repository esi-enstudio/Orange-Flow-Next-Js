"""Per-line payment status on sale lines.

Revision ID: 2026_12_16_sale_line_payment_status
Revises: 2026_12_15_damaged_stock
Create Date: 2026-12-16 00:00:00.000000

Payment status is captured per product line; the sale-level ``sales.payment_status``
column stays as the derived summary so existing reports keep working. Every DDL
object is guarded independently so replaying the revision is safe.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_16_sale_line_payment_status"
down_revision: Union[str, None] = "2026_12_15_damaged_stock"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    if table not in _tables():
        return set()
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table)}


def upgrade() -> None:
    if "sale_lines" not in _tables():
        return
    if "payment_status" in _columns("sale_lines"):
        return
    op.add_column(
        "sale_lines",
        sa.Column(
            "payment_status", sa.String(length=20), nullable=False, server_default="cash"
        ),
    )


def downgrade() -> None:
    if "sale_lines" not in _tables() or "payment_status" not in _columns("sale_lines"):
        return
    with op.batch_alter_table("sale_lines") as batch_op:
        batch_op.drop_column("payment_status")
