"""Drop billing and subscription module (plans, invoices, payments, entitlements).

Revision ID: 2026_12_30_drop_billing
Revises: 2026_12_28_return_reject
Create Date: 2026-12-30 00:00:00.000000

This removes the billing/subscription feature completely:
- drops subscription/billing tables
- removes house billing columns (subscription_date, deactivated_for_billing)
- removes billing/subscription/plan/payment/invoice permissions

The migration is guarded so it can be replayed safely.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_30_drop_billing"
down_revision: Union[str, None] = "2026_12_28_return_reject"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    if table not in _tables():
        return set()
    return {c["name"] for c in sa.inspect(op.get_bind()).get_columns(table)}


def _drop_table(name: str) -> None:
    if name not in _tables():
        return
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        op.drop_table(name)
    else:
        bind.execute(sa.text(f'DROP TABLE IF EXISTS "{name}" CASCADE'))


def _drop_column(table: str, column: str) -> None:
    if table not in _tables() or column not in _columns(table):
        return
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        with op.batch_alter_table(table) as batch_op:
            batch_op.drop_column(column)
    else:
        bind.execute(sa.text(f'ALTER TABLE "{table}" DROP COLUMN IF EXISTS "{column}"'))


def _remove_permissions() -> None:
    tables = _tables()
    if "permissions" not in tables:
        return
    patterns = ("billing.%", "subscription.%", "plans.%", "payments.%", "invoices.%")
    for pattern in patterns:
        if "roles_permissions" in tables:
            op.execute(sa.text(
                "DELETE FROM roles_permissions WHERE permission_id IN "
                "(SELECT id FROM permissions WHERE name LIKE :p)"
            ).bindparams(p=pattern))
        op.execute(sa.text("DELETE FROM permissions WHERE name LIKE :p").bindparams(p=pattern))


def upgrade() -> None:
    # child tables first
    for table in [
        "refunds",
        "payments",
        "invoices",
        "subscription_renewals",
        "subscription_change_logs",
        "house_subscriptions",
        "subscription_packages",
        "payment_methods",
    ]:
        _drop_table(table)

    _drop_column("houses", "subscription_date")
    _drop_column("houses", "deactivated_for_billing")
    _remove_permissions()


def downgrade() -> None:
    # Irreversible: billing/subscription data cannot be reconstructed.
    pass
