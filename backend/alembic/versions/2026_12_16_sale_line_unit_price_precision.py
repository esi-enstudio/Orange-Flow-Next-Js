"""Keep four-decimal lifting prices on sale lines.

Revision ID: 2026_12_16_sale_line_unit_price_precision
Revises: 2026_12_16_sale_line_payment_status
Create Date: 2026-12-16 00:00:00.000000

Retailer lifting prices carry four decimals (29 Tk card -> 28.2025). A
``Numeric(14, 2)`` unit_price rounded the price before multiplying by quantity
and made the stored sale total disagree with the sale form. The revision is
guarded so replaying it is safe.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_16_sale_line_unit_price_precision"
down_revision: Union[str, None] = "2026_12_16_sale_line_payment_status"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _unit_price_column():
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "sale_lines" not in set(inspector.get_table_names()):
        return None
    for column in inspector.get_columns("sale_lines"):
        if column["name"] == "unit_price":
            return column
    return None


def _has_scale(column, minimum: int) -> bool:
    column_type = column.get("type")
    scale = getattr(column_type, "scale", None)
    return isinstance(column_type, sa.Numeric) and (scale or 0) >= minimum


def upgrade() -> None:
    column = _unit_price_column()
    if column is None or _has_scale(column, 4):
        return
    with op.batch_alter_table("sale_lines") as batch_op:
        batch_op.alter_column(
            "unit_price",
            existing_type=column["type"],
            type_=sa.Numeric(14, 4),
            existing_nullable=False,
            existing_server_default=None,
        )


def downgrade() -> None:
    column = _unit_price_column()
    if column is None or not isinstance(column.get("type"), sa.Numeric):
        return
    with op.batch_alter_table("sale_lines") as batch_op:
        batch_op.alter_column(
            "unit_price",
            existing_type=column["type"],
            type_=sa.Numeric(14, 2),
            existing_nullable=False,
            existing_server_default=None,
        )
