"""Document Automation models (templates, letterheads, generated documents).

Nine tables cover the whole flow:

``document_types``             what kind of paper this is (NOC, RELEASE, ...)
``document_fields``            dynamic field / image-source registry
``document_templates``         template metadata, global (house_id NULL) or house-scoped
``document_template_versions`` immutable AST + variable schema, append-only
``document_letterheads``       organisation branding, global or house-scoped
``document_signatories``       signature blocks, global or house-scoped
``generated_documents``        the document record (number, data, status)
``document_versions``          immutable rendered PDF + HTML + data snapshot
``document_number_sequences``  transactional per house/type/year counter

Design notes
------------
* Primary keys are ``Integer`` like every other table in this project - the
  existing schema is not UUID based.
* A row with ``house_id IS NULL`` is *global*; a row with a house id belongs to
  that house and takes precedence when resolving a template/letterhead.
* Template and document versions are append-only. Editing a template or
  regenerating a PDF creates a new version, so an old PDF is never overwritten.
* Raw HTML is never stored. Template bodies are a structured Document AST
  (``content_json``, ``schema_version`` in the root) rendered by
  ``app/services/document_render.py``; letterheads are structured fields too.
"""

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB

from app.models.base import Base
from app.utils.timezone import now_naive

TEMPLATE_MODES = ("PREDEFINED", "VISUAL")
LETTERHEAD_MODES = ("none", "global", "house")
DOCUMENT_STATUSES = ("DRAFT", "GENERATED", "VOID")


class DocumentType(Base):
    """A kind of document the house can issue (NOC, RESIGNATION, ...)."""

    __tablename__ = "document_types"

    id = Column(Integer, primary_key=True)
    # Scoped uniqueness is enforced by the partial indexes created in
    # `_migrate_document_type_scope()`: a house override reuses its global
    # type's code, so a single global UNIQUE constraint cannot apply here.
    code = Column(String(50), nullable=False, comment="Stable code, e.g. NOC")
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=True, index=True)
    base_type_id = Column(Integer, ForeignKey("document_types.id"), nullable=True, index=True)
    name = Column(String(150), nullable=False)
    name_bn = Column(String(150), nullable=True)
    number_prefix = Column(String(20), nullable=False, default="DOC", comment="Used in NOC-2026-0001")
    description = Column(Text, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True, index=True)

    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)


class DocumentField(Base):
    """A dynamic field / image source in the document generation registry.

    ``house_id IS NULL`` marks a global built-in; a row with a house id overrides
    the global field with the same ``key``. Scoped uniqueness is enforced by the
    partial indexes created in `_migrate_document_fields()` (PostgreSQL treats
    NULL house ids as distinct, so a plain unique constraint cannot cover the
    global scope) and by service validation for every dialect.
    """

    __tablename__ = "document_fields"

    id = Column(Integer, primary_key=True)
    # No standalone index: ix_document_fields_scope (house_id, is_active) is
    # the leading-column index for every house-scoped lookup on this table.
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=True)
    key = Column(String(100), nullable=False, comment="Stable registry key")
    label = Column(String(200), nullable=False)
    label_bn = Column(String(200), nullable=True)
    source = Column(
        String(200), nullable=True, comment="Dotted resolver path; NULL means user input"
    )
    # The API exposes this as `type`; the ORM/DB column is `field_type` per the
    # approved design's column list.
    field_type = Column(
        String(20),
        nullable=False,
        default="text",
        comment="Form widget: text/textarea/date/number/select/image",
    )
    data_type = Column(
        String(20),
        nullable=False,
        default="text",
        comment="Value category; image sources use 'image'",
    )
    options_json = Column(JSONB, nullable=False, default=list)
    default_value = Column(String(500), nullable=True)
    is_readonly = Column(Boolean, nullable=False, default=False)
    is_required = Column(Boolean, nullable=False, default=False)
    is_active = Column(Boolean, nullable=False, default=True, index=True)
    is_built_in = Column(Boolean, nullable=False, default=False)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    __table_args__ = (Index("ix_document_fields_scope", "house_id", "is_active"),)


class DocumentTemplate(Base):
    """Template metadata. ``house_id IS NULL`` means it is the global template."""

    __tablename__ = "document_templates"

    id = Column(Integer, primary_key=True)
    document_type_id = Column(
        Integer, ForeignKey("document_types.id"), nullable=False, index=True
    )
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=True, index=True)
    name = Column(String(200), nullable=False)
    template_mode = Column(String(20), nullable=False, default="PREDEFINED")
    # Generation branding mode. ``house`` preserves the legacy house-image-first
    # behaviour; the boot migration backfills old rows to the same value.
    letterhead_mode = Column(String(16), nullable=False, default="house")
    description = Column(Text, nullable=True)
    is_default = Column(Boolean, nullable=False, default=False)
    is_active = Column(Boolean, nullable=False, default=True, index=True)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    __table_args__ = (
        CheckConstraint(
            "template_mode IN ('PREDEFINED', 'VISUAL')",
            name="ck_document_templates_mode",
        ),
        # Unique per scope is enforced by partial indexes in the startup
        # migration (PostgreSQL treats NULL house_id values as distinct, so a
        # plain unique constraint cannot cover the global scope) and by the
        # service layer for every dialect.
        Index(
            "ix_document_templates_scope",
            "house_id",
            "document_type_id",
            "is_active",
        ),
    )


class DocumentTemplateVersion(Base):
    """Immutable snapshot of a template body (Document AST) and its variables."""

    __tablename__ = "document_template_versions"

    id = Column(Integer, primary_key=True)
    template_id = Column(
        Integer, ForeignKey("document_templates.id"), nullable=False, index=True
    )
    version_number = Column(Integer, nullable=False)
    content_json = Column(JSONB, nullable=False, comment="Document AST (schema_version in root)")
    variables_schema = Column(JSONB, nullable=False, default=lambda: {"fields": []})
    version_notes = Column(Text, nullable=True)

    # A saved version is a draft until published; only published versions are
    # resolved for generation. Publishing is a status transition, never an
    # edit of the stored body.
    is_published = Column(Boolean, nullable=False, default=False, index=True)
    published_at = Column(DateTime, nullable=True)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)

    __table_args__ = (
        UniqueConstraint(
            "template_id", "version_number", name="uq_document_template_version"
        ),
    )


class DocumentTemplateAsset(Base):
    """A private image uploaded for use in a template's manual image blocks.

    ``house_id IS NULL`` marks a global asset; every other row belongs to one
    house. ``storage_path`` is relative to ``private_uploads`` so the shared
    guarded renderer helper can embed it without accepting client paths.
    """

    __tablename__ = "document_template_assets"

    id = Column(Integer, primary_key=True)
    template_id = Column(
        Integer, ForeignKey("document_templates.id"), nullable=False, index=True
    )
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=True, index=True)
    file_name = Column(String(255), nullable=False)
    storage_path = Column(String(500), nullable=False)
    content_type = Column(String(100), nullable=False)
    size_bytes = Column(BigInteger, nullable=False)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    __table_args__ = (
        Index(
            "ix_document_template_assets_scope",
            "house_id",
            "template_id",
            "is_deleted",
        ),
    )


class DocumentLetterhead(Base):
    """Organisation branding printed above the document body."""

    __tablename__ = "document_letterheads"

    id = Column(Integer, primary_key=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=True, index=True)
    name = Column(String(200), nullable=False)
    logo_path = Column(String(500), nullable=True, comment="Relative path inside private_uploads")
    organization_name = Column(String(200), nullable=False)
    subtitle = Column(String(200), nullable=True, comment="e.g. Authorized Distributor of Banglalink")
    address = Column(Text, nullable=True)
    phone_numbers = Column(JSONB, nullable=False, default=list)
    email = Column(String(255), nullable=True)
    footer_text = Column(Text, nullable=True)
    style_config = Column(JSONB, nullable=False, default=dict)

    is_default = Column(Boolean, nullable=False, default=False)
    is_active = Column(Boolean, nullable=False, default=True, index=True)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)


class DocumentSignatory(Base):
    """A person whose name and signature close the document."""

    __tablename__ = "document_signatories"

    id = Column(Integer, primary_key=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=True, index=True)
    name = Column(String(200), nullable=False)
    designation = Column(String(150), nullable=False)
    phone = Column(String(30), nullable=True)
    signature_path = Column(String(500), nullable=True)
    is_default = Column(Boolean, nullable=False, default=False)
    is_active = Column(Boolean, nullable=False, default=True, index=True)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)


class DocumentTemplatePage(Base):
    """One page of a multi-page ("PAGES") template.

    Pages are stored independently of one another: each row carries its own
    orientation, margin preset, page type and ``config_json``. The editor saves
    the whole set, but never shares state between rows, so editing one page can
    never change another.

    ``page_order`` is 1-based and unique per template. Replacing the page set
    soft-deletes the old rows and inserts new ones; generated documents keep
    their own immutable snapshot rows, so a later edit never rewrites a file
    that was already produced.
    """

    __tablename__ = "template_pages"

    id = Column(Integer, primary_key=True)
    template_id = Column(
        Integer, ForeignKey("document_templates.id"), nullable=False, index=True
    )
    page_order = Column(Integer, nullable=False, comment="1-based page order")
    orientation = Column(String(12), nullable=False, default="portrait")
    margin_type = Column(String(20), nullable=False, default="normal")
    page_type = Column(String(32), nullable=False)
    # Per-page type config: asset id / employee doc category / designed HTML.
    config_json = Column(JSONB, nullable=False, default=dict)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    __table_args__ = (
        # Only active rows compete for an order. Soft-deleted rows keep their
        # history without blocking the replacement page set.
        Index(
            "uq_template_page_order_active",
            "template_id",
            "page_order",
            unique=True,
            postgresql_where=text("is_deleted = false"),
            sqlite_where=text("is_deleted = 0"),
        ),
        Index("ix_template_pages_template_active", "template_id", "is_deleted"),
    )


class GeneratedDocumentPage(Base):
    """Frozen snapshot of one generated page.

    ``content_json`` holds the fully resolved page (HTML fragment, image path,
    employee document category and warnings) at generation time. It exists so a
    generated document keeps rendering exactly as it did even after its template
    is edited, re-ordered or deleted.
    """

    __tablename__ = "generated_document_pages"

    id = Column(Integer, primary_key=True)
    generated_document_id = Column(
        Integer, ForeignKey("generated_documents.id"), nullable=False, index=True
    )
    # Traceability only; the snapshot never reads the template page again.
    source_page_id = Column(Integer, ForeignKey("template_pages.id"), nullable=True)
    page_order = Column(Integer, nullable=False)
    orientation = Column(String(12), nullable=False, default="portrait")
    margin_type = Column(String(20), nullable=False, default="normal")
    page_type = Column(String(32), nullable=False)
    content_json = Column(JSONB, nullable=False, default=dict)

    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)

    __table_args__ = (
        UniqueConstraint(
            "generated_document_id",
            "page_order",
            name="uq_generated_document_page_order",
        ),
        Index(
            "ix_generated_document_pages_document_order",
            "generated_document_id",
            "page_order",
        ),
    )


class GeneratedDocument(Base):
    """A document record. ``status`` is DRAFT until a PDF version exists."""

    __tablename__ = "generated_documents"

    id = Column(Integer, primary_key=True)
    document_number = Column(String(100), nullable=False)
    document_type_id = Column(
        Integer, ForeignKey("document_types.id"), nullable=False, index=True
    )
    template_id = Column(Integer, ForeignKey("document_templates.id"), nullable=False)
    template_version_id = Column(
        Integer, ForeignKey("document_template_versions.id"), nullable=False
    )
    letterhead_id = Column(Integer, ForeignKey("document_letterheads.id"), nullable=True)
    signatory_id = Column(Integer, ForeignKey("document_signatories.id"), nullable=True)

    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)
    document_title = Column(String(255), nullable=False)
    document_data = Column(JSONB, nullable=False, default=dict)

    status = Column(String(20), nullable=False, default="DRAFT")
    current_version = Column(Integer, nullable=False, default=0)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    __table_args__ = (
        CheckConstraint(
            "status IN ('DRAFT', 'GENERATED', 'VOID')",
            name="ck_generated_documents_status",
        ),
        UniqueConstraint("house_id", "document_number", name="uq_generated_document_number"),
        Index("ix_generated_documents_house_created", "house_id", "created_at"),
        Index("ix_generated_documents_type_status", "document_type_id", "status"),
    )


class DocumentVersion(Base):
    """One rendered PDF. Append-only: a regeneration adds a row, never updates."""

    __tablename__ = "document_versions"

    id = Column(Integer, primary_key=True)
    document_id = Column(
        Integer, ForeignKey("generated_documents.id"), nullable=False, index=True
    )
    version_number = Column(Integer, nullable=False)
    pdf_path = Column(Text, nullable=False, comment="Relative path inside private_uploads")
    html_snapshot = Column(Text, nullable=False)
    document_data_snapshot = Column(JSONB, nullable=False)
    template_version_id = Column(
        Integer, ForeignKey("document_template_versions.id"), nullable=False
    )
    letterhead_snapshot = Column(JSONB, nullable=True)
    signatory_snapshot = Column(JSONB, nullable=True)
    file_checksum = Column(String(64), nullable=False, comment="SHA-256 of the PDF bytes")
    file_size = Column(Integer, nullable=True)

    generated_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    generated_at = Column(DateTime, default=now_naive)

    __table_args__ = (
        UniqueConstraint("document_id", "version_number", name="uq_document_version"),
    )


class DocumentNumberSequence(Base):
    """Per house / type / year counter used for collision-free document numbers."""

    __tablename__ = "document_number_sequences"

    id = Column(Integer, primary_key=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False)
    document_type_id = Column(Integer, ForeignKey("document_types.id"), nullable=False)
    year = Column(Integer, nullable=False)
    last_number = Column(BigInteger, nullable=False, default=0)

    __table_args__ = (
        UniqueConstraint(
            "house_id", "document_type_id", "year", name="uq_document_number_sequence"
        ),
    )
