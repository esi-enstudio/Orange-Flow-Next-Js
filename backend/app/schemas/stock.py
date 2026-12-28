from datetime import date
from decimal import Decimal
from typing import List, Literal, Optional

from pydantic import BaseModel, Field, model_validator


class ReceiptLineCreate(BaseModel):
    """One product (with quantity) inside a multi-product receiving."""

    product_id: int
    quantity: int = Field(..., gt=0)
    expected_quantity: Optional[int] = Field(None, ge=0)
    notes: Optional[str] = Field(None, max_length=500)


class ReceiptCreate(BaseModel):
    # Legacy single-product payload. Kept for old clients; new clients should
    # send `lines` so one voucher can receive several products at once.
    # `batch_number` is no longer accepted: the server generates it from the
    # unique receiving document number.
    product_id: Optional[int] = None
    quantity: Optional[int] = Field(None, gt=0)
    supplier: Optional[str] = Field(None, max_length=200)
    purchase_reference: Optional[str] = Field(None, max_length=100)
    invoice_number: Optional[str] = Field(None, max_length=100)
    business_date: Optional[date] = None
    expected_quantity: Optional[int] = Field(None, ge=0)
    lines: Optional[List[ReceiptLineCreate]] = Field(None, min_length=1, max_length=100)
    notes: Optional[str] = Field(None, max_length=2000)
    idempotency_key: Optional[str] = Field(None, max_length=120)

    @model_validator(mode="after")
    def _require_product_lines(self):
        if self.lines:
            return self
        if self.product_id and self.quantity is not None:
            return self
        raise ValueError("Send either `lines` or `product_id` with `quantity`")


class IssueLineCreate(BaseModel):
    """One product (with quantity) inside a multi-product issue."""

    product_id: int
    quantity: int = Field(..., gt=0)


class IssueCreate(BaseModel):
    # Legacy single-product payload. Kept for old clients; new clients should
    # send `lines` so one employee can receive several products at once.
    employee_id: int
    product_id: Optional[int] = None
    quantity: Optional[int] = Field(None, gt=0)
    business_date: Optional[date] = None
    lines: Optional[List[IssueLineCreate]] = Field(None, max_length=100)
    itopup_amount: Decimal = Field(default=Decimal("0"), ge=0)
    notes: Optional[str] = Field(None, max_length=2000)
    idempotency_key: Optional[str] = Field(None, max_length=120)

    @model_validator(mode="after")
    def _require_product_lines(self):
        if self.lines:
            return self
        if self.product_id and self.quantity is not None:
            return self
        if self.itopup_amount and self.itopup_amount > 0:
            return self
        raise ValueError("Send either `lines`, `product_id` with `quantity`, or `itopup_amount`")


class ReturnLineCreate(BaseModel):
    """One product (with quantity) inside a multi-product return."""

    product_id: int
    quantity: int = Field(..., gt=0)


class ReturnCreate(BaseModel):
    # Legacy single-product payload. Kept for old clients; new clients should
    # send `lines` so one employee can return several products at once.
    employee_id: int
    product_id: Optional[int] = None
    quantity: Optional[int] = Field(None, gt=0)
    lines: Optional[List[ReturnLineCreate]] = Field(None, min_length=1, max_length=100)
    business_date: Optional[date] = None
    reason: Optional[str] = Field(None, max_length=255)
    notes: Optional[str] = Field(None, max_length=2000)
    idempotency_key: Optional[str] = Field(None, max_length=120)
    return_kind: Literal["good", "damaged"] = "good"

    @model_validator(mode="after")
    def _require_product_lines(self):
        if self.lines:
            return self
        if self.product_id and self.quantity is not None:
            return self
        raise ValueError("Send either `lines` or `product_id` with `quantity`")


class ReturnVerifyLine(BaseModel):
    line_id: int
    accepted_quantity: int = Field(..., ge=0)
    damaged_quantity: int = Field(..., ge=0)
    rejected_quantity: int = Field(..., ge=0)


class ReturnVerifyRequest(BaseModel):
    lines: List[ReturnVerifyLine] = Field(..., min_length=1, max_length=5000)
    notes: Optional[str] = Field(None, max_length=2000)


class ReturnRejectRequest(BaseModel):
    reason: Optional[str] = Field(None, max_length=500)
