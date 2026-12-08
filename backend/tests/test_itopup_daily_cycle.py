"""iTopUp daily cycle: issue -> sale -> settle -> shortage."""

from datetime import date, timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.models.employee import Employee
from app.models.finance import DailyClosing
from app.models.field_sales import Sale
from app.models.house import House
from app.models.itopup_balance import (
    ITopUpBalance,
    ITopUpBalanceLedger,  # noqa: F401  (used by later tasks)
    ITopUpDailySettlement,
    ITopUpShortageRecovery,  # noqa: F401  (used by later tasks)
)
from app.models.product import Product
from app.models.stock import StockDocument
from app.routers.deps import get_current_user, get_db
from app.routers.field_sales import router as sales_router
from app.routers.finance import router as finance_router
from app.routers.inventory import router as inventory_router
from app.schemas.stock import ReceiptCreate
from app.services import inventory_service as inv

TODAY = date.today()
YESTERDAY = TODAY - timedelta(days=1)

ITOPUP_PERMS = (
    "itopup_balance.view",
    "itopup_balance.create",
    "itopup_balance.edit",
    "itopup_balance.verify",
)
SALES_PERMS = (
    "field_sales.view",
    "field_sales.create",
    "field_sales.edit",
    "field_sales.submit",
    "field_sales.approve",
    "field_sales.reject",
)
INVENTORY_PERMS = ("inventory.view", "inventory.issue")


def _user(house, permissions=ITOPUP_PERMS + SALES_PERMS + INVENTORY_PERMS, employee=None):
    return SimpleNamespace(
        id=11,
        name="Cycle Tester",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                name="operator",
                permissions=[SimpleNamespace(name=p) for p in permissions],
            )
        ],
        employee_profile=employee,
    )


@pytest.fixture
async def api(db):
    app = FastAPI()
    app.include_router(inventory_router)
    app.include_router(sales_router)
    app.include_router(finance_router)

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield app, client


@pytest.fixture
async def data(db):
    house = House(code="CYC-H1", name="Cycle House", email="cycle1@example.com")
    other = House(code="CYC-H2", name="Other Cycle House", email="cycle2@example.com")
    db.add_all([house, other])
    await db.flush()

    product = Product(
        product_code="CYC-P1", category="SIM", product_name="Cycle SIM", status="Active"
    )
    employee = Employee(
        house_id=house.id,
        dms_code="CYC-RSO-1",
        employee_name="Cycle RSO",
        employee_type="rso",
        status="Active",
        employee_id="CYC-RSO-1",
    )
    db.add_all([product, employee])
    await db.flush()
    db.add(ITopUpBalance(house_id=house.id, employee_id=None, balance=Decimal("10000.00")))
    await db.commit()

    receipt = await inv.create_receipt(
        db, house_id=house.id, user_id=1, data=ReceiptCreate(product_id=product.id, quantity=10)
    )
    await db.commit()
    await inv.post_receipt(db, house_id=house.id, doc_id=receipt.id, user_id=1)
    await db.commit()

    return {
        "house": house,
        "other": other,
        "product": product,
        "employee": employee,
        "receipt": receipt,
    }


async def test_settlement_columns_and_partial_unique_index(db, data):
    house_id = data["house"].id
    employee_id = data["employee"].id
    sale = Sale(
        house_id=house_id,
        employee_id=employee_id,
        business_date=TODAY,
        itopup_sold=Decimal("100.00"),
        itopup_returned=Decimal("0.00"),
    )
    db.add(sale)
    await db.flush()
    sale_id = sale.id

    settlement = ITopUpDailySettlement(
        house_id=house_id,
        employee_id=employee_id,
        sale_id=sale_id,
        business_date=TODAY,
        sold_amount=Decimal("100.00"),
        returned_amount=Decimal("0.00"),
        balance_before_return=Decimal("0.00"),
        shortage_amount=Decimal("0.00"),
        status="settled",
    )
    db.add(settlement)
    await db.commit()

    duplicate = ITopUpDailySettlement(
        house_id=house_id,
        employee_id=employee_id,
        sale_id=sale_id,
        business_date=TODAY,
        status="settled",
    )
    db.add(duplicate)
    with pytest.raises(IntegrityError):
        await db.commit()
    await db.rollback()

    settlement = (await db.execute(select(ITopUpDailySettlement))).scalar_one()
    settlement.status = "voided"
    await db.commit()

    db.add(
        ITopUpDailySettlement(
            house_id=house_id,
            employee_id=employee_id,
            sale_id=sale_id,
            business_date=TODAY,
            status="settled",
        )
    )
    await db.commit()

    assert (
        await db.execute(select(func.count(ITopUpDailySettlement.id)))
    ).scalar_one() == 2


async def test_stock_document_itopup_amount_column(db, data):
    doc = StockDocument(
        house_id=data["house"].id,
        document_type="issue",
        status="posted",
        employee_id=data["employee"].id,
        business_date=TODAY,
        itopup_amount=Decimal("500.00"),
    )
    db.add(doc)
    await db.commit()
    await db.refresh(doc)
    assert doc.itopup_amount == Decimal("500.00")
