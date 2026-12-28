"""Quantity-based inventory foundation (P1).

Stock is tracked per house/product/location as a whole-unit balance. Every
movement is appended to :class:`InventoryLedger`. Posted documents are never
deleted or edited: corrections are made with a new document so the ledger stays
auditable.
"""

from sqlalchemy import (
    Boolean,
    Column,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import relationship

from app.models.base import Base
from app.utils.timezone import now_naive

DOCUMENT_TYPES = ("receipt", "issue", "return", "adjustment", "damage", "replacement")

# Return vouchers are either good stock coming back, or damaged stock the
# employee carried and is handing over to the house.
RETURN_KINDS = ("good", "damaged")

DOCUMENT_STATUSES = ("draft", "posted", "submitted", "verified", "rejected", "cancelled")


class ProductBatch(Base):
    """A received batch of a product (supplier invoice / purchase reference)."""

    __tablename__ = "product_batches"
    __table_args__ = (
        UniqueConstraint(
            "house_id", "product_id", "batch_number",
            name="uq_product_batch_number",
        ),
        Index("ix_product_batches_house_product", "house_id", "product_id"),
    )

    id = Column(Integer, primary_key=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=False, index=True)
    batch_number = Column(String(100), nullable=False)
    supplier = Column(String(200), nullable=True)
    purchase_reference = Column(String(100), nullable=True)
    invoice_number = Column(String(100), nullable=True)
    received_date = Column(Date, nullable=True)
    quantity = Column(Integer, nullable=False, default=0)
    notes = Column(Text, nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)

    house = relationship("House")
    product = relationship("Product")


class StockDocument(Base):
    """Receipt / issue / return voucher.

    Receiving and issue vouchers may carry several product lines (multi-product
    receiving / issue); return vouchers still use one product line each.
    """

    __tablename__ = "stock_documents"
    __table_args__ = (
        UniqueConstraint("house_id", "idempotency_key", name="uq_stock_document_idempotency"),
        Index("ix_stock_documents_house_type_status", "house_id", "document_type", "status"),
        Index("ix_stock_documents_house_date", "house_id", "business_date"),
        # Voucher lists page through one house + document type ordered by id.
        Index("ix_stock_documents_house_type_id", "house_id", "document_type", "id"),
    )

    id = Column(Integer, primary_key=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    document_no = Column(String(40), unique=True, nullable=True, index=True)
    document_type = Column(String(20), nullable=False, index=True)
    status = Column(String(20), nullable=False, default="draft", index=True)
    return_kind = Column(String(12), nullable=False, default="good", server_default="good")
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)
    supplier = Column(String(200), nullable=True)
    purchase_reference = Column(String(100), nullable=True)
    invoice_number = Column(String(100), nullable=True)
    batch_number = Column(String(100), nullable=True)
    business_date = Column(Date, nullable=False)
    expected_quantity = Column(Integer, nullable=False, default=0)
    total_quantity = Column(Integer, nullable=False, default=0)
    itopup_amount = Column(Numeric(14, 2), nullable=False, default=0, server_default="0")
    notes = Column(Text, nullable=True)
    reason = Column(String(255), nullable=True)
    idempotency_key = Column(String(120), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    posted_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    posted_at = Column(DateTime, nullable=True)
    verified_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    verified_at = Column(DateTime, nullable=True)
    rejected_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    rejected_at = Column(DateTime, nullable=True)
    reject_reason = Column(String(500), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)
    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    house = relationship("House")
    employee = relationship("Employee")
    verified_by_user = relationship("User", foreign_keys=[verified_by])
    rejected_by_user = relationship("User", foreign_keys=[rejected_by])
    lines = relationship(
        "StockDocumentLine", back_populates="document", cascade="all, delete-orphan"
    )

    @property
    def discrepancy(self) -> int:
        return (self.expected_quantity or 0) - (self.total_quantity or 0)


class StockDocumentLine(Base):
    __tablename__ = "stock_document_lines"

    id = Column(Integer, primary_key=True)
    document_id = Column(
        Integer, ForeignKey("stock_documents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    product_id = Column(Integer, ForeignKey("products.id"), nullable=False, index=True)
    batch_id = Column(Integer, ForeignKey("product_batches.id"), nullable=True)
    quantity = Column(Integer, nullable=False, default=0)
    notes = Column(String(500), nullable=True)
    created_at = Column(DateTime, default=now_naive)

    document = relationship("StockDocument", back_populates="lines")
    product = relationship("Product", lazy="joined")


class InventoryLedger(Base):
    """Append-only stock movement history. No update/delete API exists."""

    __tablename__ = "inventory_ledger"
    __table_args__ = (
        Index("ix_inventory_ledger_house_created", "house_id", "created_at"),
        Index("ix_inventory_ledger_house_product", "house_id", "product_id"),
    )

    id = Column(Integer, primary_key=True)
    # ``product_id`` and ``created_at`` single-column indexes are covered by
    # ``(house_id, product_id)`` / ``(house_id, created_at)``.
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=False)
    document_id = Column(Integer, ForeignKey("stock_documents.id"), nullable=True, index=True)
    document_no = Column(String(40), nullable=True)
    movement_type = Column(String(30), nullable=False, index=True)
    quantity = Column(Integer, nullable=False, default=0)
    location_key = Column(String(80), nullable=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)
    note = Column(String(500), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)

    house = relationship("House")
    product = relationship("Product", lazy="joined")
    employee = relationship("Employee")
    document = relationship("StockDocument")


class StockBalance(Base):
    """Current quantity snapshot per house/product/location.

    Transactionally maintained by stock and sales posting logic; rows have no
    independent user-facing delete/restore lifecycle (see docs/agents/database.md
    soft-delete exemptions).
    """

    __tablename__ = "stock_balances"
    __table_args__ = (
        UniqueConstraint(
            "house_id",
            "product_id",
            "location_key",
            name="uq_stock_balance_house_product_location",
        ),
        Index("ix_stock_balances_house_location", "house_id", "location_key"),
        Index("ix_stock_balances_house_employee", "house_id", "employee_id"),
    )

    id = Column(Integer, primary_key=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=False, index=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True)
    location_key = Column(String(80), nullable=False)
    quantity = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)

    house = relationship("House")
    product = relationship("Product", lazy="joined")
    employee = relationship("Employee")
