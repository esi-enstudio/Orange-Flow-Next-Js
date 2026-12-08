from sqlalchemy import (
    Column,
    Integer,
    String,
    Numeric,
    Boolean,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.orm import relationship

from app.models.base import Base


class ITopUpBalance(Base):
    """Current iTopUp money balance held by a house mother SIM (employee_id NULL) or an RSO."""

    __tablename__ = "itopup_balances"
    __table_args__ = (
        UniqueConstraint("house_id", "employee_id", name="uq_itopup_balance_holder"),
    )

    id = Column(Integer, primary_key=True, index=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)  # NULL = mother SIM
    balance = Column(Numeric(14, 2), nullable=False, default=0.0)

    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, onupdate=func.now())

    house = relationship("House")
    employee = relationship("Employee")


class ITopUpBalanceLedger(Base):
    """Append-only ledger of every iTopUp balance movement."""

    __tablename__ = "itopup_balance_ledger"

    id = Column(Integer, primary_key=True, index=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)
    movement_type = Column(String(30), nullable=False, index=True)  # lifting_in | transfer_in | transfer_out | adjustment
    amount = Column(Numeric(14, 2), nullable=False)  # signed
    balance_after = Column(Numeric(14, 2), nullable=False)
    reference_type = Column(String(30), nullable=True)
    reference_id = Column(Integer, nullable=True)
    reason = Column(String(255), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, server_default=func.now(), index=True)

    house = relationship("House")
    employee = relationship("Employee")
    creator = relationship("User", foreign_keys=[created_by])


class ITopUpTransfer(Base):
    """Transfer record between mother SIM and RSO (or RSO to RSO)."""

    __tablename__ = "itopup_transfers"
    __table_args__ = (
        UniqueConstraint("house_id", "idempotency_key", name="uq_itopup_transfer_idempotency"),
        Index("ix_itopup_transfers_house_date", "house_id", "business_date"),
    )

    id = Column(Integer, primary_key=True, index=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    from_employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)
    to_employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)
    amount = Column(Numeric(14, 2), nullable=False)
    movement = Column(String(20), nullable=False, default="other")  # morning | evening | other
    business_date = Column(Date, nullable=True, index=True)
    reference_type = Column(String(30), nullable=True)
    reference_id = Column(Integer, nullable=True)
    idempotency_key = Column(String(120), nullable=True)
    notes = Column(String(255), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, server_default=func.now(), index=True)

    is_deleted = Column(Boolean, default=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    house = relationship("House")
    from_employee = relationship("Employee", foreign_keys=[from_employee_id])
    to_employee = relationship("Employee", foreign_keys=[to_employee_id])
    creator = relationship("User", foreign_keys=[created_by])


SETTLEMENT_STATUSES = ("settled", "shortage", "recovered", "voided")


class ITopUpDailySettlement(Base):
    """One iTopUp settlement per approved sale (append-only, void to correct)."""

    __tablename__ = "itopup_daily_settlements"
    __table_args__ = (
        Index(
            "uq_itopup_settlement_sale",
            "house_id",
            "sale_id",
            unique=True,
            postgresql_where=text("status <> 'voided'"),
            sqlite_where=text("status <> 'voided'"),
        ),
        Index("ix_itopup_settlements_house_date", "house_id", "business_date"),
        Index(
            "ix_itopup_settlements_house_employee_date",
            "house_id",
            "employee_id",
            "business_date",
        ),
    )

    id = Column(Integer, primary_key=True, index=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=False, index=True)
    sale_id = Column(Integer, ForeignKey("sales.id"), nullable=False, index=True)
    business_date = Column(Date, nullable=False, index=True)
    sold_amount = Column(Numeric(14, 2), nullable=False, default=0)
    returned_amount = Column(Numeric(14, 2), nullable=False, default=0)
    balance_before_return = Column(Numeric(14, 2), nullable=False, default=0)
    shortage_amount = Column(Numeric(14, 2), nullable=False, default=0)
    status = Column(String(20), nullable=False, default="settled", index=True)
    notes = Column(Text, nullable=True)
    settled_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    settled_at = Column(DateTime, server_default=func.now())
    voided_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    voided_at = Column(DateTime, nullable=True)
    void_reason = Column(String(500), nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, onupdate=func.now())

    house = relationship("House")
    employee = relationship("Employee")
    sale = relationship("Sale")
    recoveries = relationship("ITopUpShortageRecovery", cascade="all, delete-orphan")


class ITopUpShortageRecovery(Base):
    """A partial or full recovery of a settlement shortage (debt)."""

    __tablename__ = "itopup_shortage_recoveries"
    __table_args__ = (
        Index("ix_itopup_recoveries_house_settlement", "house_id", "settlement_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)
    settlement_id = Column(
        Integer,
        ForeignKey("itopup_daily_settlements.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    amount = Column(Numeric(14, 2), nullable=False)
    note = Column(String(255), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, server_default=func.now())

    house = relationship("House")
    creator = relationship("User", foreign_keys=[created_by])
