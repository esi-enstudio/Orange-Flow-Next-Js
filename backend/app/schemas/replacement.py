from datetime import date
from typing import Optional

from pydantic import BaseModel, Field

from app.schemas.damaged_stock import DamageReason


class ReplacementCreate(BaseModel):
    employee_id: Optional[int] = None
    retailer_id: int
    product_id: int
    requested_quantity: int = Field(..., gt=0)
    sale_id: Optional[int] = None
    damage_reason: DamageReason
    reason_details: Optional[str] = Field(None, max_length=2000)
    reported_date: date
    notes: Optional[str] = Field(None, max_length=2000)
    idempotency_key: Optional[str] = Field(None, max_length=120)


class ReplacementApproveRequest(BaseModel):
    approved_quantity: int = Field(..., gt=0)
    verification_notes: Optional[str] = Field(None, max_length=2000)


class ReplacementRejectRequest(BaseModel):
    reject_reason: str = Field(..., min_length=1, max_length=255)


class ReplacementDeliverRequest(BaseModel):
    delivered_quantity: int = Field(..., gt=0)
    notes: Optional[str] = Field(None, max_length=2000)
