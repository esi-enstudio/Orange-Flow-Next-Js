"""iTopUp daily cycle: issue amount, sale sold/returned, settlements, recoveries.

Revision ID: 2026_12_08_itopup_daily_cycle
Revises: 2026_12_01_qty_only_stock_sales
Create Date: 2026-12-08 00:00:00.000000

Every DDL object is guarded independently so replaying the revision is safe, and
SQLite (used by the test suite) is handled where it cannot ALTER TABLE.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_08_itopup_daily_cycle"
down_revision: Union[str, None] = "2026_12_01_qty_only_stock_sales"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    if table not in _tables():
        return set()
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _indexes(table: str) -> set[str]:
    if table not in _tables():
        return set()
    return {index["name"] for index in sa.inspect(op.get_bind()).get_indexes(table)}


def _unique_constraints(table: str) -> set[str]:
    if table not in _tables():
        return set()
    return {
        uc["name"]
        for uc in sa.inspect(op.get_bind()).get_unique_constraints(table)
        if uc.get("name")
    }


def _add_amount_column(table: str, column: str) -> None:
    if table not in _tables():
        return
    if column in _columns(table):
        return
    op.add_column(
        table,
        sa.Column(column, sa.Numeric(14, 2), nullable=False, server_default="0"),
    )


def _ensure_settlements_table() -> None:
    if "itopup_daily_settlements" not in _tables():
        op.create_table(
            "itopup_daily_settlements",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("house_id", sa.Integer(), sa.ForeignKey("houses.id"), nullable=False),
            sa.Column("employee_id", sa.Integer(), sa.ForeignKey("employees.id"), nullable=False),
            sa.Column("sale_id", sa.Integer(), sa.ForeignKey("sales.id"), nullable=False),
            sa.Column("business_date", sa.Date(), nullable=False),
            sa.Column("sold_amount", sa.Numeric(14, 2), nullable=False, server_default="0"),
            sa.Column("returned_amount", sa.Numeric(14, 2), nullable=False, server_default="0"),
            sa.Column("balance_before_return", sa.Numeric(14, 2), nullable=False, server_default="0"),
            sa.Column("shortage_amount", sa.Numeric(14, 2), nullable=False, server_default="0"),
            sa.Column("status", sa.String(length=20), nullable=False, server_default="settled"),
            sa.Column("notes", sa.Text(), nullable=True),
            sa.Column("settled_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("settled_at", sa.DateTime(), server_default=sa.func.now()),
            sa.Column("voided_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("voided_at", sa.DateTime(), nullable=True),
            sa.Column("void_reason", sa.String(length=500), nullable=True),
            sa.Column("created_at", sa.DateTime(), server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
        )

    if "itopup_daily_settlements" not in _tables():
        return

    existing_indexes = _indexes("itopup_daily_settlements")
    for name, columns in (
        ("ix_itopup_daily_settlements_house_id", ["house_id"]),
        ("ix_itopup_daily_settlements_employee_id", ["employee_id"]),
        ("ix_itopup_daily_settlements_sale_id", ["sale_id"]),
        ("ix_itopup_daily_settlements_business_date", ["business_date"]),
        ("ix_itopup_daily_settlements_status", ["status"]),
        ("ix_itopup_settlements_house_date", ["house_id", "business_date"]),
        ("ix_itopup_settlements_house_employee_date", ["house_id", "employee_id", "business_date"]),
    ):
        if name not in existing_indexes:
            op.create_index(name, "itopup_daily_settlements", columns)

    if "uq_itopup_settlement_sale" not in existing_indexes:
        op.create_index(
            "uq_itopup_settlement_sale",
            "itopup_daily_settlements",
            ["house_id", "sale_id"],
            unique=True,
            postgresql_where=sa.text("status <> 'voided'"),
            sqlite_where=sa.text("status <> 'voided'"),
        )


def _ensure_recoveries_table() -> None:
    if "itopup_shortage_recoveries" not in _tables():
        op.create_table(
            "itopup_shortage_recoveries",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("house_id", sa.Integer(), sa.ForeignKey("houses.id"), nullable=False),
            sa.Column(
                "settlement_id",
                sa.Integer(),
                sa.ForeignKey("itopup_daily_settlements.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("amount", sa.Numeric(14, 2), nullable=False),
            sa.Column("note", sa.String(length=255), nullable=True),
            sa.Column("created_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("created_at", sa.DateTime(), server_default=sa.func.now()),
        )

    if "itopup_shortage_recoveries" not in _tables():
        return

    existing_indexes = _indexes("itopup_shortage_recoveries")
    for name, columns in (
        ("ix_itopup_shortage_recoveries_house_id", ["house_id"]),
        ("ix_itopup_shortage_recoveries_settlement_id", ["settlement_id"]),
        ("ix_itopup_recoveries_house_settlement", ["house_id", "settlement_id"]),
    ):
        if name not in existing_indexes:
            op.create_index(name, "itopup_shortage_recoveries", columns)


def upgrade() -> None:
    _add_amount_column("stock_documents", "itopup_amount")
    _add_amount_column("sales", "itopup_sold")
    _add_amount_column("sales", "itopup_returned")

    if "itopup_transfers" in _tables():
        transfer_columns = _columns("itopup_transfers")
        if "business_date" not in transfer_columns:
            op.add_column("itopup_transfers", sa.Column("business_date", sa.Date(), nullable=True))
        if "reference_type" not in transfer_columns:
            op.add_column(
                "itopup_transfers", sa.Column("reference_type", sa.String(length=30), nullable=True)
            )
        if "reference_id" not in transfer_columns:
            op.add_column("itopup_transfers", sa.Column("reference_id", sa.Integer(), nullable=True))
        if "idempotency_key" not in transfer_columns:
            op.add_column(
                "itopup_transfers",
                sa.Column("idempotency_key", sa.String(length=120), nullable=True),
            )

        existing_indexes = _indexes("itopup_transfers")
        if "ix_itopup_transfers_house_date" not in existing_indexes:
            op.create_index(
                "ix_itopup_transfers_house_date", "itopup_transfers", ["house_id", "business_date"]
            )
        if "ix_itopup_transfers_business_date" not in existing_indexes:
            op.create_index(
                "ix_itopup_transfers_business_date", "itopup_transfers", ["business_date"]
            )

        if "uq_itopup_transfer_idempotency" not in _unique_constraints("itopup_transfers"):
            bind = op.get_bind()
            if bind.dialect.name == "sqlite":
                # SQLite cannot ALTER TABLE ADD CONSTRAINT; a unique index is equivalent.
                if "uq_itopup_transfer_idempotency" not in _indexes("itopup_transfers"):
                    op.create_index(
                        "uq_itopup_transfer_idempotency",
                        "itopup_transfers",
                        ["house_id", "idempotency_key"],
                        unique=True,
                    )
            else:
                op.create_unique_constraint(
                    "uq_itopup_transfer_idempotency",
                    "itopup_transfers",
                    ["house_id", "idempotency_key"],
                )

    _ensure_settlements_table()
    _ensure_recoveries_table()


def downgrade() -> None:
    if "itopup_shortage_recoveries" in _tables():
        op.drop_table("itopup_shortage_recoveries")

    if "itopup_daily_settlements" in _tables():
        op.drop_table("itopup_daily_settlements")

    if "itopup_transfers" in _tables():
        existing_indexes = _indexes("itopup_transfers")
        for name in ("ix_itopup_transfers_house_date", "ix_itopup_transfers_business_date"):
            if name in existing_indexes:
                op.drop_index(name, table_name="itopup_transfers")
        if "uq_itopup_transfer_idempotency" in _unique_constraints("itopup_transfers"):
            op.drop_constraint(
                "uq_itopup_transfer_idempotency", "itopup_transfers", type_="unique"
            )
        transfer_columns = _columns("itopup_transfers")
        removable = [
            name
            for name in ("idempotency_key", "reference_id", "reference_type", "business_date")
            if name in transfer_columns
        ]
        if removable:
            with op.batch_alter_table("itopup_transfers") as batch_op:
                for name in removable:
                    batch_op.drop_column(name)

    for table, column in (
        ("sales", "itopup_returned"),
        ("sales", "itopup_sold"),
        ("stock_documents", "itopup_amount"),
    ):
        if column in _columns(table):
            with op.batch_alter_table(table) as batch_op:
                batch_op.drop_column(column)
