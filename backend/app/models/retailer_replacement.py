"""Retailer damaged-SIM replacement requests (quantity based).

A request is *not* a sale and *not* a stock return: it records that a retailer
reported N defective units of one product, and tracks the cashier's verification
plus the two stock movements (house -> employee replacement stock, then employee
replacement stock -> retailer). No row here ever creates revenue.
"""

from sqlalchemy import (
    Boolean,
    Column,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import relationship

from app.models.base import Base
from app.utils.timezone import now_naive

REPLACEMENT_STATUSES = (
    "submitted",
    "received",
    "replacement_issued",
    "rejected",
    "partially_delivered",
    "completed",
)

# Statuses from which a request may still be approved or rejected.
REPLACEMENT_APPROVABLE_STATUSES = ("submitted", "received")

# Statuses from which a delivery confirmation is allowed.
REPLACEMENT_DELIVERABLE_STATUSES = ("replacement_issued", "partially_delivered")


class RetailerReplacementRequest(Base):
    __tablename__ = "retailer_replacement_requests"
    __table_args__ = (
        UniqueConstraint(
            "house_id", "idempotency_key", name="uq_retailer_replacement_idempotency"
        ),
        Index("ix_retailer_replacement_house_status", "house_id", "status", "id"),
        Index("ix_retailer_replacement_house_date", "house_id", "business_date"),
    )

    id = Column(Integer, primary_key=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    request_no = Column(String(40), unique=True, nullable=True, index=True)
    status = Column(String(24), nullable=False, default="submitted", index=True)

    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=False, index=True)
    retailer_id = Column(Integer, ForeignKey("retailers.id"), nullable=False, index=True)
    sale_id = Column(Integer, ForeignKey("sales.id"), nullable=True, index=True)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=False, index=True)

    requested_quantity = Column(Integer, nullable=False, default=0)
    approved_quantity = Column(Integer, nullable=False, default=0)
    delivered_quantity = Column(Integer, nullable=False, default=0)

    damage_reason = Column(String(40), nullable=False)
    reason_details = Column(Text, nullable=True)

    reported_date = Column(Date, nullable=False)
    business_date = Column(Date, nullable=False)

    issue_document_id = Column(Integer, ForeignKey("stock_documents.id"), nullable=True)

    notes = Column(Text, nullable=True)
    verification_notes = Column(Text, nullable=True)
    reject_reason = Column(String(255), nullable=True)

    idempotency_key = Column(String(120), nullable=True)

    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    received_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    received_at = Column(DateTime, nullable=True)
    verified_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    verified_at = Column(DateTime, nullable=True)
    delivered_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    delivered_at = Column(DateTime, nullable=True)
    rejected_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    rejected_at = Column(DateTime, nullable=True)

    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)

    is_deleted = Column(Boolean, nullable=False, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    house = relationship("House")
    employee = relationship("Employee")
    retailer = relationship("Retailer")
    product = relationship("Product")
    sale = relationship("Sale")
    issue_document = relationship("StockDocument")
