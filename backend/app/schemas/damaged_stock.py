from datetime import date
from typing import List, Literal, Optional

from pydantic import BaseModel, Field

DamageReason = Literal[
    "customer_return",
    "transit_damage",
    "handling",
    "activation_failure",
    "other",
]


class DamageMarkLine(BaseModel):
    product_id: int
    quantity: int = Field(..., gt=0)


class DamageMarkCreate(BaseModel):
    employee_id: int
    business_date: Optional[date] = None
    reason: DamageReason
    notes: Optional[str] = Field(None, max_length=2000)
    idempotency_key: Optional[str] = Field(None, max_length=120)
    lines: List[DamageMarkLine] = Field(..., min_length=1, max_length=100)


class DamagedReturnVerifyLine(BaseModel):
    line_id: int
    approved_quantity: int = Field(..., ge=0)
    rejected_quantity: int = Field(..., ge=0)


class DamagedReturnVerifyRequest(BaseModel):
    lines: List[DamagedReturnVerifyLine] = Field(..., min_length=1, max_length=5000)
    notes: Optional[str] = Field(None, max_length=2000)
