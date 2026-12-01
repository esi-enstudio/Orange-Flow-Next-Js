from datetime import date
from decimal import Decimal
from typing import List, Literal, Optional

from pydantic import BaseModel, Field

PaymentStatus = Literal["cash", "due", "partial", "other"]


class SaleItem(BaseModel):
    product_id: int
    quantity: int = Field(..., gt=0)
    unit_price: Decimal = Field(default=Decimal("0"), ge=0)
    notes: Optional[str] = Field(None, max_length=500)


class SaleCreate(BaseModel):
    employee_id: Optional[int] = None
    retailer_id: Optional[int] = None
    route: Optional[str] = Field(None, max_length=120)
    business_date: Optional[date] = None
    payment_status: PaymentStatus = "cash"
    paid_amount: Optional[Decimal] = Field(None, ge=0)
    items: List[SaleItem] = Field(..., min_length=1, max_length=50)
    notes: Optional[str] = Field(None, max_length=2000)
    idempotency_key: Optional[str] = Field(None, max_length=120)
    submit: bool = False


class SaleUpdate(BaseModel):
    employee_id: Optional[int] = None
    retailer_id: Optional[int] = None
    route: Optional[str] = Field(None, max_length=120)
    business_date: Optional[date] = None
    payment_status: Optional[PaymentStatus] = None
    paid_amount: Optional[Decimal] = Field(None, ge=0)
    items: Optional[List[SaleItem]] = Field(None, min_length=1, max_length=50)
    notes: Optional[str] = Field(None, max_length=2000)
    submit: bool = False


class SaleReject(BaseModel):
    reason: str = Field(..., min_length=3, max_length=500)
