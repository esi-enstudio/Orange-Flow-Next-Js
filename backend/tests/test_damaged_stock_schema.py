"""Schema guard for the damaged-stock / replacement foundation.

These assert the ORM metadata (what ``create_all`` builds in tests and what the
Alembic revision must mirror on a deployed database).
"""

from app.models.base import Base


def test_replacement_table_columns():
    table = Base.metadata.tables["retailer_replacement_requests"]
    for name in (
        "id",
        "house_id",
        "request_no",
        "status",
        "employee_id",
        "retailer_id",
        "sale_id",
        "product_id",
        "requested_quantity",
        "approved_quantity",
        "delivered_quantity",
        "damage_reason",
        "reason_details",
        "reported_date",
        "business_date",
        "issue_document_id",
        "notes",
        "verification_notes",
        "reject_reason",
        "idempotency_key",
        "received_by",
        "received_at",
        "verified_by",
        "verified_at",
        "delivered_by",
        "delivered_at",
        "rejected_by",
        "rejected_at",
        "created_by",
        "created_at",
        "updated_at",
        "is_deleted",
        "deleted_at",
        "deleted_by",
    ):
        assert name in table.columns, f"missing column {name}"


def test_replacement_table_is_house_scoped_and_idempotent():
    table = Base.metadata.tables["retailer_replacement_requests"]
    assert table.columns["house_id"].nullable is False
    uniques = {c.name for c in table.constraints if getattr(c, "name", None)}
    assert "uq_retailer_replacement_idempotency" in uniques
    assert table.columns["request_no"].unique is True


def test_stock_documents_has_return_kind():
    col = Base.metadata.tables["stock_documents"].columns["return_kind"]
    assert col.nullable is False
    assert col.server_default is not None
