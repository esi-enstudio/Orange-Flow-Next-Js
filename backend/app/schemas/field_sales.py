from datetime import date
from decimal import Decimal
from typing import List, Literal, Optional

from pydantic import BaseModel, Field, model_validator

PaymentStatus = Literal["cash", "due", "partial", "other"]


class SaleItem(BaseModel):
    product_id: int
    quantity: int = Field(..., gt=0)
    unit_price: Decimal = Field(default=Decimal("0"), ge=0)
    payment_status: PaymentStatus = "cash"
    notes: Optional[str] = Field(None, max_length=500)


class SaleCreate(BaseModel):
    employee_id: Optional[int] = None
    retailer_id: Optional[int] = None
    route: Optional[str] = Field(None, max_length=120)
    business_date: Optional[date] = None
    payment_status: PaymentStatus = "cash"
    paid_amount: Optional[Decimal] = Field(None, ge=0)
    items: Optional[List[SaleItem]] = Field(None, max_length=50)
    itopup_sold: Decimal = Field(default=Decimal("0"), ge=0)
    itopup_returned: Decimal = Field(default=Decimal("0"), ge=0)
    notes: Optional[str] = Field(None, max_length=2000)
    idempotency_key: Optional[str] = Field(None, max_length=120)
    submit: bool = False

    @model_validator(mode="after")
    def _require_items_or_itopup(self):
        if self.items or self.itopup_sold > 0 or self.itopup_returned > 0:
            return self
        raise ValueError(
            "Add at least one product, an iTopUp sold amount, or an iTopUp returned amount"
        )


class SaleUpdate(BaseModel):
    employee_id: Optional[int] = None
    retailer_id: Optional[int] = None
    route: Optional[str] = Field(None, max_length=120)
    business_date: Optional[date] = None
    payment_status: Optional[PaymentStatus] = None
    paid_amount: Optional[Decimal] = Field(None, ge=0)
    items: Optional[List[SaleItem]] = Field(None, min_length=1, max_length=50)
    itopup_sold: Optional[Decimal] = Field(None, ge=0)
    itopup_returned: Optional[Decimal] = Field(None, ge=0)
    notes: Optional[str] = Field(None, max_length=2000)
    submit: bool = False


class SaleReject(BaseModel):
    reason: str = Field(..., min_length=3, max_length=500)
