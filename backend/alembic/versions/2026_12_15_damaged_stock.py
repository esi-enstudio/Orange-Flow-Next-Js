"""Damaged stock + retailer replacement schema.

Revision ID: 2026_12_15_damaged_stock
Revises: 2026_12_08_itopup_daily_cycle
Create Date: 2026-12-15 00:00:00.000000

Every DDL object is guarded independently so replaying the revision is safe.
Adds ``stock_documents.return_kind`` and creates ``retailer_replacement_requests``
with its indexes and the ``(house_id, idempotency_key)`` unique constraint.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "2026_12_15_damaged_stock"
down_revision: Union[str, None] = "2026_12_08_itopup_daily_cycle"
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


def _ensure_return_kind() -> None:
    if "stock_documents" not in _tables():
        return
    if "return_kind" in _columns("stock_documents"):
        return
    op.add_column(
        "stock_documents",
        sa.Column("return_kind", sa.String(length=12), nullable=False, server_default="good"),
    )


def _ensure_replacement_table() -> None:
    if "retailer_replacement_requests" not in _tables():
        op.create_table(
            "retailer_replacement_requests",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("house_id", sa.Integer(), sa.ForeignKey("houses.id"), nullable=False),
            sa.Column("request_no", sa.String(length=40), nullable=True),
            sa.Column("status", sa.String(length=24), nullable=False, server_default="submitted"),
            sa.Column("employee_id", sa.Integer(), sa.ForeignKey("employees.id"), nullable=False),
            sa.Column("retailer_id", sa.Integer(), sa.ForeignKey("retailers.id"), nullable=False),
            sa.Column("sale_id", sa.Integer(), sa.ForeignKey("sales.id"), nullable=True),
            sa.Column("product_id", sa.Integer(), sa.ForeignKey("products.id"), nullable=False),
            sa.Column("requested_quantity", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("approved_quantity", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("delivered_quantity", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("damage_reason", sa.String(length=40), nullable=False),
            sa.Column("reason_details", sa.Text(), nullable=True),
            sa.Column("reported_date", sa.Date(), nullable=False),
            sa.Column("business_date", sa.Date(), nullable=False),
            sa.Column("issue_document_id", sa.Integer(), sa.ForeignKey("stock_documents.id"), nullable=True),
            sa.Column("notes", sa.Text(), nullable=True),
            sa.Column("verification_notes", sa.Text(), nullable=True),
            sa.Column("reject_reason", sa.String(length=255), nullable=True),
            sa.Column("idempotency_key", sa.String(length=120), nullable=True),
            sa.Column("created_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("received_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("received_at", sa.DateTime(), nullable=True),
            sa.Column("verified_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("verified_at", sa.DateTime(), nullable=True),
            sa.Column("delivered_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("delivered_at", sa.DateTime(), nullable=True),
            sa.Column("rejected_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.Column("rejected_at", sa.DateTime(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.Column("is_deleted", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("deleted_at", sa.DateTime(), nullable=True),
            sa.Column("deleted_by", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
            sa.UniqueConstraint(
                "house_id", "idempotency_key", name="uq_retailer_replacement_idempotency"
            ),
        )

    if "retailer_replacement_requests" not in _tables():
        return

    existing_indexes = _indexes("retailer_replacement_requests")
    index_specs = (
        ("ix_retailer_replacement_requests_house_id", ["house_id"]),
        ("ix_retailer_replacement_requests_request_no", ["request_no"], True),
        ("ix_retailer_replacement_requests_status", ["status"]),
        ("ix_retailer_replacement_requests_employee_id", ["employee_id"]),
        ("ix_retailer_replacement_requests_retailer_id", ["retailer_id"]),
        ("ix_retailer_replacement_requests_sale_id", ["sale_id"]),
        ("ix_retailer_replacement_requests_product_id", ["product_id"]),
        ("ix_retailer_replacement_requests_is_deleted", ["is_deleted"]),
        ("ix_retailer_replacement_house_status", ["house_id", "status", "id"]),
        ("ix_retailer_replacement_house_date", ["house_id", "business_date"]),
    )
    for spec in index_specs:
        name, columns = spec[0], spec[1]
        unique = spec[2] if len(spec) > 2 else False
        if name not in existing_indexes:
            op.create_index(name, "retailer_replacement_requests", columns, unique=unique)

    if "uq_retailer_replacement_idempotency" not in _unique_constraints(
        "retailer_replacement_requests"
    ):
        bind = op.get_bind()
        if bind.dialect.name == "sqlite":
            if "uq_retailer_replacement_idempotency" not in _indexes(
                "retailer_replacement_requests"
            ):
                op.create_index(
                    "uq_retailer_replacement_idempotency",
                    "retailer_replacement_requests",
                    ["house_id", "idempotency_key"],
                    unique=True,
                )
        else:
            op.create_unique_constraint(
                "uq_retailer_replacement_idempotency",
                "retailer_replacement_requests",
                ["house_id", "idempotency_key"],
            )


def upgrade() -> None:
    _ensure_return_kind()
    _ensure_replacement_table()


def downgrade() -> None:
    if "retailer_replacement_requests" in _tables():
        op.drop_table("retailer_replacement_requests")
    if "stock_documents" in _tables() and "return_kind" in _columns("stock_documents"):
        with op.batch_alter_table("stock_documents") as batch_op:
            batch_op.drop_column("return_kind")
