"""P2 field sales: quantity reservation, approval-only stock impact, scoping."""

from datetime import date
from decimal import Decimal

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select

from app.models.employee import Employee
from app.models.field_sales import Sale
from app.models.house import House
from app.models.itopup_balance import ITopUpBalance
from app.models.product import Product
from app.models.retailer import Retailer
from app.models.stock import InventoryLedger, StockBalance
from app.schemas.field_sales import SaleCreate, SaleItem, SaleUpdate
from app.schemas.stock import IssueCreate, ReceiptCreate
from app.services import field_sales_service as fs
from app.services import inventory_service as inv


@pytest.fixture
async def setup(db):
    house = House(code="SALE-H1", name="Sales House", email="sale1@example.com")
    other_house = House(code="SALE-H2", name="Other Sales House", email="sale2@example.com")
    db.add_all([house, other_house])
    await db.flush()

    sim = Product(
        product_code="SIM-SALE-1",
        category="SIM",
        product_name="Sales SIM",
        mrp=60,
        ret_lifting_price=50,
        status="Active",
    )
    sim2 = Product(
        product_code="SIM-SALE-2",
        category="SIM",
        product_name="Sales SIM 2",
        status="Active",
    )
    db.add_all([sim, sim2])
    await db.flush()

    rso = Employee(
        house_id=house.id,
        dms_code="SALE-RSO-1",
        employee_name="Sales RSO",
        employee_type="rso",
        status="Active",
        employee_id="SALE-RSO-1",
    )
    colleague = Employee(
        house_id=house.id,
        dms_code="SALE-RSO-2",
        employee_name="Colleague RSO",
        employee_type="rso",
        status="Active",
        employee_id="SALE-RSO-2",
    )
    db.add_all([rso, colleague])
    await db.flush()

    retailer = Retailer(
        house_id=house.id,
        retailer_code="R-SALE-1",
        name="Sales Retailer",
        route="Route A",
    )
    db.add(retailer)
    await db.commit()

    return {
        "house": house,
        "other": other_house,
        "sim": sim,
        "sim2": sim2,
        "rso": rso,
        "colleague": colleague,
        "retailer": retailer,
    }


async def _assign_quantity(db, setup, quantity, employee=None, product=None):
    employee = employee or setup["rso"]
    product = product or setup["sim"]
    receipt = await inv.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReceiptCreate(
            product_id=product.id,
            supplier="Banglalink",
            quantity=quantity,
        ),
    )
    await db.commit()
    await inv.post_receipt(
        db, house_id=setup["house"].id, doc_id=receipt.id, user_id=1
    )
    await db.commit()
    await inv.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(
            employee_id=employee.id,
            product_id=product.id,
            quantity=quantity,
        ),
    )
    await db.commit()


async def _employee_balance(db, setup, employee=None):
    employee = employee or setup["rso"]
    row = (
        await db.execute(
            select(StockBalance).where(
                StockBalance.house_id == setup["house"].id,
                StockBalance.product_id == setup["sim"].id,
                StockBalance.location_key == f"employee:{employee.id}",
            )
        )
    ).scalar_one_or_none()
    return int(row.quantity or 0) if row else 0


async def _set_itopup_balance(db, setup, amount, employee=None):
    employee = employee or setup["rso"]
    from sqlalchemy import select
    existing = (
        await db.execute(
            select(ITopUpBalance).where(
                ITopUpBalance.house_id == setup["house"].id,
                ITopUpBalance.employee_id == employee.id,
            )
        )
    ).scalar_one_or_none()
    if existing:
        existing.balance = Decimal(str(amount))
    else:
        db.add(
            ITopUpBalance(
                house_id=setup["house"].id,
                employee_id=employee.id,
                balance=Decimal(str(amount)),
            )
        )
    await db.commit()


def _sale(setup, quantity, **overrides):
    payload = dict(
        employee_id=setup["rso"].id,
        retailer_id=setup["retailer"].id,
        business_date=date(2026, 10, 29),
        payment_status="cash",
        items=[
            SaleItem(
                product_id=setup["sim"].id,
                quantity=quantity,
                unit_price=Decimal("50"),
            )
        ],
    )
    payload.update(overrides)
    return SaleCreate(**payload)


async def test_sale_draft_and_submit_do_not_change_stock(db, setup):
    await _assign_quantity(db, setup, 2)

    sale = await fs.create_sale(
        db, house_id=setup["house"].id, user_id=1, data=_sale(setup, 1)
    )
    await db.commit()

    assert sale.status == "draft"
    assert sale.sale_no.startswith("SAL-")
    assert sale.total_quantity == 1
    assert sale.total_amount == Decimal("50.00")
    assert sale.route == "Route A"
    assert await _employee_balance(db, setup) == 2

    sale_ledger = (
        await db.execute(
            select(func.count(InventoryLedger.id)).where(
                InventoryLedger.movement_type == "sale"
            )
        )
    ).scalar()
    assert sale_ledger == 0

    submitted = await fs.submit_sale(
        db, house_id=setup["house"].id, sale_id=sale.id, scope_employee_id=None
    )
    await db.commit()
    assert submitted.status == "submitted"
    assert await _employee_balance(db, setup) == 2


async def test_approval_decrements_employee_balance_and_writes_ledger(db, setup):
    await _assign_quantity(db, setup, 2)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(setup, 2, submit=True),
    )
    await db.commit()

    approved = await fs.approve_sale(
        db, house_id=setup["house"].id, sale_id=sale.id, user_id=2
    )
    await db.commit()

    assert approved.status == "approved"
    assert await _employee_balance(db, setup) == 0

    ledger = (
        await db.execute(
            select(InventoryLedger).where(InventoryLedger.movement_type == "sale")
        )
    ).scalars().all()
    assert len(ledger) == 1
    assert ledger[0].quantity == -2
    assert ledger[0].location_key == f"employee:{setup['rso'].id}"

    summary = await inv.stock_summary(db, house_id=setup["house"].id)
    assert summary["house"]["assigned"] == 0

    # Approving twice is refused.
    with pytest.raises(HTTPException) as exc:
        await fs.approve_sale(db, house_id=setup["house"].id, sale_id=sale.id, user_id=2)
    assert exc.value.detail["code"] == "INVALID_STATUS"


async def test_pending_sale_quantity_is_reserved(db, setup):
    await _assign_quantity(db, setup, 1)
    first = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(setup, 1, submit=True),
    )
    await db.commit()

    # The unit is pending in another submission and cannot be sold twice.
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db, house_id=setup["house"].id, user_id=1, data=_sale(setup, 1)
        )
    assert exc.value.detail["code"] == "INSUFFICIENT_STOCK"
    assert (await db.execute(select(func.count(Sale.id)))).scalar() == 1
    assert first.status == "submitted"


async def test_sale_quantity_above_employee_balance_is_rejected(db, setup):
    await _assign_quantity(db, setup, 1, employee=setup["colleague"])
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db, house_id=setup["house"].id, user_id=1, data=_sale(setup, 1)
        )
    assert exc.value.detail["code"] == "INSUFFICIENT_STOCK"


async def test_rejected_sale_keeps_quantity_and_can_be_resubmitted(db, setup):
    await _assign_quantity(db, setup, 1)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(setup, 1, submit=True),
    )
    await db.commit()

    rejected = await fs.reject_sale(
        db,
        house_id=setup["house"].id,
        sale_id=sale.id,
        user_id=2,
        reason="Wrong retailer",
    )
    await db.commit()
    assert rejected.status == "rejected"
    assert rejected.reject_reason == "Wrong retailer"
    assert await _employee_balance(db, setup) == 1

    resubmitted = await fs.submit_sale(
        db, house_id=setup["house"].id, sale_id=sale.id, scope_employee_id=None
    )
    await db.commit()
    assert resubmitted.status == "submitted"
    assert resubmitted.submitted_at is not None


async def test_rejected_sale_can_be_corrected_before_resubmission(db, setup):
    await _assign_quantity(db, setup, 2)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(setup, 1, submit=True),
    )
    await db.commit()
    await fs.reject_sale(
        db, house_id=setup["house"].id, sale_id=sale.id, user_id=2, reason="Missing item"
    )
    await db.commit()

    updated = await fs.update_sale(
        db,
        house_id=setup["house"].id,
        sale_id=sale.id,
        data=SaleUpdate(
            items=[
                SaleItem(
                    product_id=setup["sim"].id,
                    quantity=2,
                    unit_price=Decimal("50"),
                )
            ],
            submit=True,
        ),
        scope_employee_id=None,
    )
    await db.commit()

    assert updated.status == "submitted"
    assert updated.total_quantity == 2
    assert updated.total_amount == Decimal("100.00")
    assert len(updated.lines) == 1


async def test_scope_blocks_creating_for_another_employee(db, setup):
    await _assign_quantity(db, setup, 1)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_sale(setup, 1, employee_id=setup["colleague"].id),
            scope_employee_id=setup["rso"].id,
        )
    assert exc.value.status_code == 403


async def test_sale_is_house_scoped(db, setup):
    await _assign_quantity(db, setup, 1)
    sale = await fs.create_sale(
        db, house_id=setup["house"].id, user_id=1, data=_sale(setup, 1)
    )
    await db.commit()

    with pytest.raises(HTTPException) as exc:
        await fs.get_sale(db, setup["other"].id, sale.id)
    assert exc.value.status_code == 404

    rows, total = await fs.list_sales(
        db, house_id=setup["other"].id, page=1, per_page=20
    )
    assert rows == [] and total == 0


async def test_idempotency_key_returns_same_sale(db, setup):
    await _assign_quantity(db, setup, 1)
    payload = _sale(setup, 1, idempotency_key="sale-req-1")
    first = await fs.create_sale(
        db, house_id=setup["house"].id, user_id=1, data=payload
    )
    await db.commit()
    second = await fs.create_sale(
        db, house_id=setup["house"].id, user_id=1, data=payload
    )
    await db.commit()

    assert first.id == second.id
    assert (await db.execute(select(func.count(Sale.id)))).scalar() == 1


async def test_employee_dashboard_reports_own_stock_and_sales(db, setup):
    await _assign_quantity(db, setup, 2)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=SaleCreate(
            employee_id=setup["rso"].id,
            submit=True,
            items=[
                SaleItem(
                    product_id=setup["sim"].id,
                    quantity=1,
                    unit_price=Decimal("50"),
                )
            ],
        ),
    )
    await db.commit()
    await fs.approve_sale(db, house_id=setup["house"].id, sale_id=sale.id, user_id=2)
    await db.commit()

    dashboard = await fs.sales_dashboard(
        db, house_id=setup["house"].id, employee_id=setup["rso"].id
    )
    assert dashboard["scope"] == "employee"
    assert dashboard["employee"]["id"] == setup["rso"].id
    assert dashboard["stock"]["assigned"] == 1
    assert dashboard["stock"]["sold"] == 1
    assert dashboard["today"]["sold_units"] == 1
    assert dashboard["today"]["sales_amount"] == 50.0
    assert len(dashboard["recent_sales"]) == 1

    house_dashboard = await fs.sales_dashboard(
        db, house_id=setup["house"].id, employee_id=None
    )
    assert house_dashboard["scope"] == "house"
    assert house_dashboard["today"]["pending_submissions"] == 0


async def test_line_payment_status_drives_sale_status_and_paid_amount(db, setup):
    await _assign_quantity(db, setup, 2)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            payment_status="cash",
            paid_amount=None,
            items=[
                SaleItem(
                    product_id=setup["sim"].id,
                    quantity=1,
                    unit_price=Decimal("50"),
                    payment_status="due",
                )
            ],
        ),
    )
    await db.commit()

    assert sale.lines[0].payment_status == "due"
    # The sale-level status is derived from the lines, never from the payload.
    assert sale.payment_status == "due"
    assert sale.paid_amount == Decimal("0.00")


async def test_mixed_line_payment_status_derives_partial(db, setup):
    await _assign_quantity(db, setup, 1, product=setup["sim"])
    await _assign_quantity(db, setup, 1, product=setup["sim2"])
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            payment_status="due",
            paid_amount=None,
            items=[
                SaleItem(
                    product_id=setup["sim"].id,
                    quantity=1,
                    unit_price=Decimal("50"),
                    payment_status="cash",
                ),
                SaleItem(
                    product_id=setup["sim2"].id,
                    quantity=1,
                    unit_price=Decimal("70"),
                    payment_status="due",
                ),
            ],
        ),
    )
    await db.commit()

    assert {line.payment_status for line in sale.lines} == {"cash", "due"}
    assert sale.payment_status == "partial"
    assert sale.total_amount == Decimal("120.00")
    assert sale.paid_amount == Decimal("0.00")


async def test_update_replaces_line_payment_status_and_resyncs_sale(db, setup):
    await _assign_quantity(db, setup, 2)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            items=[
                SaleItem(
                    product_id=setup["sim"].id,
                    quantity=1,
                    unit_price=Decimal("50"),
                    payment_status="due",
                )
            ],
        ),
    )
    await db.commit()

    updated = await fs.update_sale(
        db,
        house_id=setup["house"].id,
        sale_id=sale.id,
        data=SaleUpdate(
            items=[
                SaleItem(
                    product_id=setup["sim"].id,
                    quantity=1,
                    unit_price=Decimal("50"),
                    payment_status="cash",
                )
            ]
        ),
        scope_employee_id=None,
    )
    await db.commit()

    assert updated.lines[0].payment_status == "cash"
    assert updated.payment_status == "cash"


async def test_create_sale_with_itopup_sold_is_rejected_when_balance_is_zero(db, setup):
    """A forced itopup_sold cannot be written for a holder with no balance."""
    await _assign_quantity(db, setup, 1)

    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_sale(setup, 1, itopup_sold=Decimal("50")),
        )

    assert exc.value.status_code == 400
    assert exc.value.detail["code"] == "INSUFFICIENT_ITOPUP"
    assert "itopup_sold" in exc.value.detail["fields"]


async def test_update_sale_cannot_add_itopup_sold_when_balance_is_zero(db, setup):
    await _assign_quantity(db, setup, 1)
    sale = await fs.create_sale(
        db, house_id=setup["house"].id, user_id=1, data=_sale(setup, 1)
    )
    await db.commit()

    with pytest.raises(HTTPException) as exc:
        await fs.update_sale(
            db,
            house_id=setup["house"].id,
            sale_id=sale.id,
            data=SaleUpdate(itopup_sold=Decimal("50")),
            scope_employee_id=None,
        )

    assert exc.value.status_code == 400
    assert exc.value.detail["code"] == "INSUFFICIENT_ITOPUP"
    assert "itopup_sold" in exc.value.detail["fields"]


async def test_cash_paid_amount_includes_itopup_net_of_service_charge(db, setup):
    await _assign_quantity(db, setup, 1)
    await _set_itopup_balance(db, setup, 100)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            payment_status="cash",
            paid_amount=None,
            itopup_sold=Decimal("100"),
        ),
    )
    await db.commit()

    # 50 products + 100 iTopUp less the 2.75% service charge.
    assert sale.total_amount == Decimal("50.00")
    assert sale.paid_amount == Decimal("147.25")


async def test_paid_amount_may_include_itopup_net_but_not_exceed_it(db, setup):
    await _assign_quantity(db, setup, 1)
    await _set_itopup_balance(db, setup, 200)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            paid_amount=Decimal("147.25"),
            itopup_sold=Decimal("100"),
        ),
    )
    await db.commit()
    assert sale.paid_amount == Decimal("147.25")

    await _assign_quantity(db, setup, 1)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_sale(
                setup,
                1,
                paid_amount=Decimal("147.26"),
                itopup_sold=Decimal("100"),
            ),
        )
    assert exc.value.status_code == 400
    assert exc.value.detail["code"] == "VALIDATION_ERROR"
    assert exc.value.detail["fields"]["max_paid_amount"] == "147.25"
    assert "147.25" in exc.value.detail["fields"]["paid_amount"]


async def test_paid_amount_normal_product_sale_without_itopup(db, setup):
    await _assign_quantity(db, setup, 1)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(setup, 1, payment_status="cash", paid_amount=Decimal("50.00")),
    )
    await db.commit()
    assert sale.total_amount == Decimal("50.00")
    assert sale.paid_amount == Decimal("50.00")


async def test_paid_amount_product_sale_rejects_one_paisa_over(db, setup):
    await _assign_quantity(db, setup, 1)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_sale(setup, 1, paid_amount=Decimal("50.01")),
        )
    assert exc.value.status_code == 400
    assert exc.value.detail["fields"]["max_paid_amount"] == "50.00"


async def test_paid_amount_itopup_only_sale_uses_service_charge_net(db, setup):
    await _set_itopup_balance(db, setup, 100)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=SaleCreate(
            employee_id=setup["rso"].id,
            payment_status="cash",
            paid_amount=Decimal("97.25"),
            itopup_sold=Decimal("100"),
            items=[],
        ),
    )
    await db.commit()
    assert sale.total_amount == Decimal("0.00")
    assert sale.paid_amount == Decimal("97.25")


async def test_paid_amount_itopup_only_rejects_one_paisa_over(db, setup):
    await _set_itopup_balance(db, setup, 100)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=SaleCreate(
                employee_id=setup["rso"].id,
                paid_amount=Decimal("97.26"),
                itopup_sold=Decimal("100"),
                items=[],
            ),
        )
    assert exc.value.status_code == 400
    assert exc.value.detail["fields"]["max_paid_amount"] == "97.25"


async def test_paid_amount_fractional_itopup_rounds_half_up_like_backend(db, setup):
    await _assign_quantity(db, setup, 1)
    await _set_itopup_balance(db, setup, 200)
    # 33.33 * 0.9725 = 32.413425 -> 32.41 net (ROUND_HALF_UP at 2dp)
    # total collectable = 50.00 + 32.41 = 82.41
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            payment_status="cash",
            paid_amount=Decimal("82.41"),
            itopup_sold=Decimal("33.33"),
        ),
    )
    await db.commit()
    assert sale.paid_amount == Decimal("82.41")

    await _assign_quantity(db, setup, 1)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_sale(
                setup,
                1,
                paid_amount=Decimal("82.42"),
                itopup_sold=Decimal("33.33"),
            ),
        )
    assert exc.value.status_code == 400
    assert exc.value.detail["fields"]["max_paid_amount"] == "82.41"


async def test_paid_amount_rounds_sold_to_money_before_net(db, setup):
    """A sold amount with >2 decimals is normalized to money before netting.

    This is the mismatch case: raw 100.994 would JS-round to a 98.22 paid amount,
    but the authoritative sold is money-rounded to 100.99 => net 98.21.
    """
    await _set_itopup_balance(db, setup, 200)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=SaleCreate(
            employee_id=setup["rso"].id,
            payment_status="cash",
            paid_amount=Decimal("98.21"),
            itopup_sold=Decimal("100.994"),
            items=[],
        ),
    )
    await db.commit()
    assert sale.itopup_sold == Decimal("100.99")
    assert sale.paid_amount == Decimal("98.21")

    await _set_itopup_balance(db, setup, 200)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=SaleCreate(
                employee_id=setup["rso"].id,
                paid_amount=Decimal("98.22"),
                itopup_sold=Decimal("100.994"),
                items=[],
            ),
        )
    assert exc.value.status_code == 400
    assert exc.value.detail["fields"]["max_paid_amount"] == "98.21"


async def test_fractional_lifting_price_is_not_rounded_before_totals(db, setup):
    """A four-decimal lifting price keeps its precision in the sale total."""
    setup["sim"].ret_lifting_price = 28.2025
    await db.commit()
    await _assign_quantity(db, setup, 100)

    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(setup, 100, payment_status="cash", paid_amount=Decimal("2820.25")),
    )
    await db.commit()

    assert sale.total_amount == Decimal("2820.25")
    assert sale.paid_amount == Decimal("2820.25")
    assert sale.lines[0].unit_price == Decimal("28.2025")
    assert sale.lines[0].total_amount == Decimal("2820.25")

    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_sale(setup, 100, paid_amount=Decimal("2820.26")),
        )
    assert exc.value.status_code == 400
    assert exc.value.detail["fields"]["max_paid_amount"] == "2820.25"


async def test_service_charge_applies_only_to_itopup_sold(db, setup):
    """Product total keeps its exact lifting price; only iTopUp sold is netted."""
    setup["sim"].ret_lifting_price = 28.2025
    await db.commit()
    await _assign_quantity(db, setup, 100)
    await _set_itopup_balance(db, setup, 200)

    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            100,
            payment_status="cash",
            paid_amount=Decimal("2917.50"),
            itopup_sold=Decimal("100"),
        ),
    )
    await db.commit()

    # 2820.25 products (no service charge on products) + 97.25 iTopUp net.
    assert sale.total_amount == Decimal("2820.25")
    assert sale.paid_amount == Decimal("2917.50")

    await _assign_quantity(db, setup, 100)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_sale(
                setup,
                100,
                paid_amount=Decimal("2917.51"),
                itopup_sold=Decimal("100"),
            ),
        )
    assert exc.value.status_code == 400
    assert exc.value.detail["fields"]["max_paid_amount"] == "2917.50"


async def test_unit_price_is_always_the_retailer_lifting_price(db, setup):
    """The client cannot pick a price; the retailer lifting price wins."""
    await _assign_quantity(db, setup, 2)
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            items=[
                SaleItem(
                    product_id=setup["sim"].id,
                    quantity=2,
                    unit_price=Decimal("999"),
                )
            ],
        ),
    )
    await db.commit()

    assert sale.total_amount == Decimal("100.00")
    assert [line.unit_price for line in sale.lines] == [Decimal("50.00")]


async def test_unit_price_falls_back_to_submitted_when_no_lifting_price(db, setup):
    """Products imported before lifting prices keep the submitted price."""
    await _assign_quantity(db, setup, 1, product=setup["sim2"])
    sale = await fs.create_sale(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_sale(
            setup,
            1,
            items=[
                SaleItem(
                    product_id=setup["sim2"].id,
                    quantity=1,
                    unit_price=Decimal("70"),
                )
            ],
        ),
    )
    await db.commit()

    assert sale.total_amount == Decimal("70.00")
    assert sale.lines[0].unit_price == Decimal("70.00")
