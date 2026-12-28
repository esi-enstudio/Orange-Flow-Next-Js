"""Record who rejected a stock return and why.

Revision ID: 2026_12_28_return_reject
Revises: 2026_12_28_counter_sales
Create Date: 2026-12-28 00:00:00.000000

A return can now be rejected as a whole voucher. The rejection keeps the
employee balance untouched and stores the rejecting user, time and reason.
The revision is guarded so replaying it on a partially migrated database is
safe.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_28_return_reject"
down_revision: Union[str, None] = "2026_12_28_counter_sales"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_COLUMNS = (
    ("rejected_by", sa.Integer(), {"nullable": True}),
    ("rejected_at", sa.DateTime(), {"nullable": True}),
    ("reject_reason", sa.String(500), {"nullable": True}),
)


def _existing_columns() -> set[str]:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "stock_documents" not in set(inspector.get_table_names()):
        return set()
    return {column["name"] for column in inspector.get_columns("stock_documents")}


def upgrade() -> None:
    existing = _existing_columns()
    if not existing:
        return
    for name, type_, options in _COLUMNS:
        if name not in existing:
            op.add_column("stock_documents", sa.Column(name, type_, **options))


def downgrade() -> None:
    existing = _existing_columns()
    for name, _type, _options in reversed(_COLUMNS):
        if name in existing:
            op.drop_column("stock_documents", name)
