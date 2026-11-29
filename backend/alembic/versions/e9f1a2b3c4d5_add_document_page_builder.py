"""add multi-page document studio tables

Revision ID: e9f1a2b3c4d5
Revises: c7d8e9f0a1b2
Create Date: 2026-11-29 00:00:00.000000

Two new tables back the multi-page document studio:

``template_pages``             one independent page per template row
``generated_document_pages``   frozen resolved page snapshot per document

``generated_documents`` also gains soft-delete columns so a deleted generated
document disappears from lists without destroying its immutable PDF versions.
Every object is guarded independently so the boot path can replay this revision
on a partially migrated database.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision: str = "e9f1a2b3c4d5"
down_revision: Union[str, None] = "c7d8e9f0a1b2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _indexes(table: str) -> set[str]:
    return {index["name"] for index in sa.inspect(op.get_bind()).get_indexes(table)}


def upgrade() -> None:
    existing = _tables()
    if "template_pages" not in existing:
        op.create_table(
            "template_pages",
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("template_id", sa.Integer(), nullable=False),
            sa.Column("page_order", sa.Integer(), nullable=False),
            sa.Column("orientation", sa.String(length=12), nullable=False),
            sa.Column("margin_type", sa.String(length=20), nullable=False),
            sa.Column("page_type", sa.String(length=32), nullable=False),
            sa.Column(
                "config_json",
                postgresql.JSONB(astext_type=sa.Text()),
                nullable=False,
                server_default=sa.text("'{}'::jsonb"),
            ),
            sa.Column("created_by", sa.Integer(), nullable=True),
            sa.Column("updated_by", sa.Integer(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.Column(
                "is_deleted", sa.Boolean(), server_default=sa.text("false"), nullable=False
            ),
            sa.Column("deleted_at", sa.DateTime(), nullable=True),
            sa.Column("deleted_by", sa.Integer(), nullable=True),
            sa.ForeignKeyConstraint(["template_id"], ["document_templates.id"]),
            sa.ForeignKeyConstraint(["created_by"], ["users.id"]),
            sa.ForeignKeyConstraint(["updated_by"], ["users.id"]),
            sa.ForeignKeyConstraint(["deleted_by"], ["users.id"]),
            sa.PrimaryKeyConstraint("id"),
        )
    if "template_pages" in _tables():
        for column in ("template_id", "is_deleted"):
            index_name = f"ix_template_pages_{column}"
            if index_name not in _indexes("template_pages"):
                op.create_index(index_name, "template_pages", [column], unique=False)
        if "ix_template_pages_template_active" not in _indexes("template_pages"):
            op.create_index(
                "ix_template_pages_template_active",
                "template_pages",
                ["template_id", "is_deleted"],
                unique=False,
            )
        if "uq_template_page_order_active" not in _indexes("template_pages"):
            op.create_index(
                "uq_template_page_order_active",
                "template_pages",
                ["template_id", "page_order"],
                unique=True,
                postgresql_where=sa.text("is_deleted = false"),
            )

    if "generated_document_pages" not in _tables():
        op.create_table(
            "generated_document_pages",
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("generated_document_id", sa.Integer(), nullable=False),
            sa.Column("source_page_id", sa.Integer(), nullable=True),
            sa.Column("page_order", sa.Integer(), nullable=False),
            sa.Column("orientation", sa.String(length=12), nullable=False),
            sa.Column("margin_type", sa.String(length=20), nullable=False),
            sa.Column("page_type", sa.String(length=32), nullable=False),
            sa.Column(
                "content_json",
                postgresql.JSONB(astext_type=sa.Text()),
                nullable=False,
                server_default=sa.text("'{}'::jsonb"),
            ),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(
                ["generated_document_id"], ["generated_documents.id"]
            ),
            sa.ForeignKeyConstraint(["source_page_id"], ["template_pages.id"]),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint(
                "generated_document_id",
                "page_order",
                name="uq_generated_document_page_order",
            ),
        )
    if "generated_document_pages" in _tables():
        if "ix_generated_document_pages_generated_document_id" not in _indexes(
            "generated_document_pages"
        ):
            op.create_index(
                "ix_generated_document_pages_generated_document_id",
                "generated_document_pages",
                ["generated_document_id"],
                unique=False,
            )
        if "ix_generated_document_pages_document_order" not in _indexes(
            "generated_document_pages"
        ):
            op.create_index(
                "ix_generated_document_pages_document_order",
                "generated_document_pages",
                ["generated_document_id", "page_order"],
                unique=False,
            )

    if "generated_documents" in _tables():
        columns = _columns("generated_documents")
        if "is_deleted" not in columns:
            op.add_column(
                "generated_documents",
                sa.Column(
                    "is_deleted",
                    sa.Boolean(),
                    server_default=sa.text("false"),
                    nullable=False,
                ),
            )
        if "deleted_at" not in columns:
            op.add_column(
                "generated_documents", sa.Column("deleted_at", sa.DateTime(), nullable=True)
            )
        if "deleted_by" not in columns:
            op.add_column(
                "generated_documents", sa.Column("deleted_by", sa.Integer(), nullable=True)
            )
        if "ix_generated_documents_is_deleted" not in _indexes("generated_documents"):
            op.create_index(
                "ix_generated_documents_is_deleted",
                "generated_documents",
                ["is_deleted"],
                unique=False,
            )


def downgrade() -> None:
    if "generated_documents" in _tables():
        if "ix_generated_documents_is_deleted" in _indexes("generated_documents"):
            op.drop_index("ix_generated_documents_is_deleted", table_name="generated_documents")
        columns = _columns("generated_documents")
        for column in ("deleted_by", "deleted_at", "is_deleted"):
            if column in columns:
                op.drop_column("generated_documents", column)
    if "generated_document_pages" in _tables():
        op.drop_table("generated_document_pages")
    if "template_pages" in _tables():
        op.drop_table("template_pages")
