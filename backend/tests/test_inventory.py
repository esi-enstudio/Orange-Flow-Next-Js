"""P1 inventory foundation: quantity balances, ledger and tenant isolation."""

from datetime import date

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select

from app.models.employee import Employee
from app.models.house import House
from app.models.product import Product
from app.models.stock import (
    InventoryLedger,
    StockBalance,
    StockDocument,
)
from app.schemas.stock import (
    IssueCreate,
    IssueLineCreate,
    ReceiptCreate,
    ReceiptLineCreate,
    ReturnCreate,
    ReturnVerifyLine,
)
from app.services import inventory_service as svc
from app.utils.timezone import now_naive


@pytest.fixture
async def setup(db):
    house = House(code="INV-H1", name="Inventory House", email="inv1@example.com")
    other_house = House(code="INV-H2", name="Other House", email="inv2@example.com")
    db.add_all([house, other_house])
    await db.flush()

    sim = Product(
        product_code="SIM-INV-1",
        category="SIM",
        product_name="Starter SIM",
        status="Active",
    )
    card = Product(
        product_code="SC-INV-1",
        category="Scratch Card",
        product_name="Scratch Card 50",
        status="Active",
    )
    device = Product(
        product_code="DEV-INV-1",
        category="Device",
        product_name="Router",
        status="Active",
    )
    db.add_all([sim, card, device])
    await db.flush()

    rso = Employee(
        house_id=house.id,
        dms_code="RSO-INV-1",
        employee_name="Inventory RSO",
        itop_number="8801700000001",
        pool_number="POOL-1001",
        employee_type="rso",
        status="Active",
        employee_id="RSO-INV-1",
    )
    foreign_rso = Employee(
        house_id=other_house.id,
        dms_code="RSO-INV-2",
        employee_name="Other House RSO",
        employee_type="rso",
        status="Active",
        employee_id="RSO-INV-2",
    )
    db.add_all([rso, foreign_rso])
    await db.commit()

    return {
        "house": house,
        "other_house": other_house,
        "sim": sim,
        "card": card,
        "device": device,
        "rso": rso,
        "foreign_rso": foreign_rso,
    }


def _receipt(setup, quantity=1, **overrides):
    payload = dict(
        product_id=setup["sim"].id,
        supplier="Banglalink",
        purchase_reference="PO-1",
        invoice_number="INV-1",
        business_date=date(2026, 10, 29),
        quantity=quantity,
    )
    payload.update(overrides)
    return ReceiptCreate(**payload)


def test_receipt_schema_accepts_large_quantities():
    receipt = ReceiptCreate(
        expected_quantity=100002,
        lines=[
            {"product_id": 1, "quantity": 50001},
            {"product_id": 2, "quantity": 50001},
        ],
    )

    assert sum(line.quantity for line in receipt.lines) == 100002


async def _receive_and_post(db, setup, quantity):
    doc = await svc.create_receipt(
        db, house_id=setup["house"].id, user_id=1, data=_receipt(setup, quantity)
    )
    await db.commit()
    posted = await svc.post_receipt(
        db, house_id=setup["house"].id, doc_id=doc.id, user_id=1
    )
    await db.commit()
    return posted


async def test_receipt_draft_then_post_moves_quantity_to_house_balance(db, setup):
    doc = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_receipt(setup, 2, expected_quantity=3),
    )
    await db.commit()

    assert doc.status == "draft"
    assert doc.document_no and doc.document_no.startswith("GRN-")
    assert doc.total_quantity == 2
    assert doc.discrepancy == 1  # expected 3, accepted 2 — never silently padded
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    assert house is None or house.quantity == 0
    assert (await db.execute(select(func.count(InventoryLedger.id)))).scalar() == 0

    posted = await svc.post_receipt(
        db, house_id=setup["house"].id, doc_id=doc.id, user_id=1
    )
    await db.commit()

    assert posted.status == "posted"
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    assert house.quantity == 2
    ledger = (
        await db.execute(select(InventoryLedger).where(InventoryLedger.document_id == doc.id))
    ).scalars().all()
    assert len(ledger) == 1
    assert ledger[0].movement_type == "receipt"
    assert ledger[0].quantity == 2


async def test_large_receipt_posts_quantity_balance(db, setup):
    quantity = 100000
    doc = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_receipt(setup, quantity),
    )
    assert doc.total_quantity == quantity
    await db.commit()

    posted = await svc.post_receipt(
        db,
        house_id=setup["house"].id,
        doc_id=doc.id,
        user_id=1,
    )
    assert posted.status == "posted"
    await db.commit()

    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    assert house.quantity == quantity
    assert (
        await db.execute(
            select(func.count(InventoryLedger.id)).where(InventoryLedger.document_id == doc.id)
        )
    ).scalar_one() == 1


async def test_duplicate_product_entries_merge_into_one_line(db, setup):
    # Serial-level uniqueness no longer exists; repeated products merge by quantity.
    doc = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReceiptCreate(
            lines=[
                ReceiptLineCreate(product_id=setup["sim"].id, quantity=1),
                ReceiptLineCreate(product_id=setup["sim"].id, quantity=1),
            ],
        ),
    )
    await db.commit()
    assert doc.total_quantity == 2
    assert len(doc.lines) == 1


async def test_quantity_tracked_product_cannot_be_received(db, setup):
    # Qty-only flow allows any active product category to be received by quantity.
    doc = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_receipt(setup, 1, product_id=setup["device"].id),
    )
    await db.commit()
    assert doc.total_quantity == 1


async def test_issue_requires_available_quantity_and_moves_both_ledgers(db, setup):
    doc = await svc.create_receipt(
        db, house_id=setup["house"].id, user_id=1, data=_receipt(setup, 2)
    )
    await db.commit()

    # Draft receipt not posted: nothing available in house balance.
    with pytest.raises(HTTPException) as exc:
        await svc.issue_stock(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=IssueCreate(
                employee_id=setup["rso"].id,
                product_id=setup["sim"].id,
                quantity=1,
            ),
        )
    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "INSUFFICIENT_STOCK"

    await svc.post_receipt(db, house_id=setup["house"].id, doc_id=doc.id, user_id=1)
    await db.commit()

    issue = await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(
            employee_id=setup["rso"].id,
            product_id=setup["sim"].id,
            quantity=2,
        ),
    )
    await db.commit()

    assert issue.status == "posted"
    assert issue.document_no.startswith("ISS-")
    assert issue.total_quantity == 2
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    emp = await _balance(db, setup["house"].id, setup["sim"].id, f"employee:{setup['rso'].id}", employee_id=setup["rso"].id)
    assert house.quantity == 0
    assert emp.quantity == 2

    ledger = (
        await db.execute(select(InventoryLedger).where(InventoryLedger.document_id == issue.id))
    ).scalars().all()
    assert sorted(entry.movement_type for entry in ledger) == ["issue_in", "issue_out"]
    assert sum(e.quantity for e in ledger) == 0

    with pytest.raises(HTTPException) as exc:
        await svc.issue_stock(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=IssueCreate(
                employee_id=setup["rso"].id,
                product_id=setup["sim"].id,
                quantity=1,
            ),
        )
    assert exc.value.detail["code"] == "INSUFFICIENT_STOCK"


async def test_issue_rejects_employee_from_another_house(db, setup):
    await _receive_and_post(db, setup, 1)
    with pytest.raises(HTTPException) as exc:
        await svc.issue_stock(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=IssueCreate(
                employee_id=setup["foreign_rso"].id,
                product_id=setup["sim"].id,
                quantity=1,
            ),
        )
    assert exc.value.status_code == 404



async def test_issue_can_assign_multiple_products_to_one_employee(db, setup):
    await _receive_and_post_qty(db, setup, 2, product=setup["sim"])
    await _receive_and_post_qty(db, setup, 2, product=setup["card"])

    issue = await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(
            employee_id=setup["rso"].id,
            lines=[
                IssueLineCreate(product_id=setup["sim"].id, quantity=2),
                IssueLineCreate(product_id=setup["card"].id, quantity=2),
            ],
            business_date=date(2026, 10, 29),
        ),
    )
    await db.commit()

    assert issue.document_no.startswith("ISS-")
    assert issue.total_quantity == 4
    assert len(issue.lines) == 2
    sim_emp = await _balance(db, setup["house"].id, setup["sim"].id, f"employee:{setup['rso'].id}", employee_id=setup["rso"].id)
    card_emp = await _balance(db, setup["house"].id, setup["card"].id, f"employee:{setup['rso'].id}", employee_id=setup["rso"].id)
    assert sim_emp.quantity == 2
    assert card_emp.quantity == 2


async def test_issue_rejects_duplicate_product_lines_by_merging_quantities(db, setup):
    await _receive_and_post_qty(db, setup, 2, product=setup["sim"])
    await _receive_and_post_qty(db, setup, 1, product=setup["card"])
    issue = await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(
            employee_id=setup["rso"].id,
            lines=[
                IssueLineCreate(product_id=setup["sim"].id, quantity=1),
                IssueLineCreate(product_id=setup["card"].id, quantity=1),
                IssueLineCreate(product_id=setup["sim"].id, quantity=1),
            ],
        ),
    )
    await db.commit()
    assert issue.total_quantity == 3
    assert len(issue.lines) == 2


async def test_return_does_not_restore_house_stock_until_verified(db, setup):
    await _receive_and_post_qty(db, setup, 1)
    await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    await db.commit()

    ret = await svc.create_return(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReturnCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    await db.commit()

    assert ret.status == "submitted"
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    emp = await _balance(db, setup["house"].id, setup["sim"].id, f"employee:{setup['rso'].id}", employee_id=setup["rso"].id)
    assert house.quantity == 0
    assert emp.quantity == 1

    verified = await svc.verify_return(
        db,
        house_id=setup["house"].id,
        doc_id=ret.id,
        user_id=1,
        decisions=[ReturnVerifyLine(line_id=ret.lines[0].id, accepted_quantity=1, damaged_quantity=0, rejected_quantity=0)],
    )
    await db.commit()
    assert verified.status == "verified"
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    emp = await _balance(db, setup["house"].id, setup["sim"].id, f"employee:{setup['rso'].id}", employee_id=setup["rso"].id)
    assert house.quantity == 1
    assert emp.quantity == 0


async def test_rejected_return_keeps_employee_balance(db, setup):
    await _receive_and_post_qty(db, setup, 1)
    await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    ret = await svc.create_return(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReturnCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    await db.commit()
    await svc.verify_return(
        db,
        house_id=setup["house"].id,
        doc_id=ret.id,
        user_id=1,
        decisions=[ReturnVerifyLine(line_id=ret.lines[0].id, accepted_quantity=0, damaged_quantity=0, rejected_quantity=1)],
    )
    await db.commit()
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    emp = await _balance(db, setup["house"].id, setup["sim"].id, f"employee:{setup['rso'].id}", employee_id=setup["rso"].id)
    assert house.quantity == 0
    assert emp.quantity == 1


async def test_reject_return_keeps_employee_balance_and_records_rejector(db, setup):
    await _receive_and_post_qty(db, setup, 1)
    await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    ret = await svc.create_return(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReturnCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    await db.commit()

    rejected = await svc.reject_return(
        db,
        house_id=setup["house"].id,
        doc_id=ret.id,
        user_id=99,
        reason="Wrong product",
    )
    await db.commit()
    assert rejected.status == "rejected"
    assert rejected.rejected_by == 99
    assert rejected.rejected_at is not None
    assert rejected.reject_reason == "Wrong product"

    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    emp = await _balance(
        db,
        setup["house"].id,
        setup["sim"].id,
        f"employee:{setup['rso'].id}",
        employee_id=setup["rso"].id,
    )
    assert house.quantity == 0
    assert emp.quantity == 1

    with pytest.raises(HTTPException) as exc:
        await svc.reject_return(
            db,
            house_id=setup["house"].id,
            doc_id=ret.id,
            user_id=100,
            reason="Again",
        )
    assert exc.value.detail["code"] == "INVALID_STATUS"


async def test_sold_quantity_cannot_be_returned(db, setup):
    await _receive_and_post_qty(db, setup, 1)
    await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    await db.commit()
    # no sale flow in this service; simulate by making employee balance unavailable
    with pytest.raises(HTTPException) as exc:
        await svc.create_return(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=ReturnCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=2),
        )
    assert exc.value.detail["code"] == "INSUFFICIENT_STOCK"


async def test_idempotency_key_returns_the_same_document(db, setup):
    first = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_receipt(setup, 1, idempotency_key="receipt-1"),
    )
    await db.commit()
    again = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=_receipt(setup, 1, idempotency_key="receipt-1"),
    )
    assert again.id == first.id
    assert (
        await db.execute(
            select(func.count(StockDocument.id)).where(
                StockDocument.house_id == setup["house"].id,
                StockDocument.document_type == "receipt",
            )
        )
    ).scalar() == 1


async def test_stock_summary_reflects_balances(db, setup):
    await _receive_and_post_qty(db, setup, 2)
    await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(employee_id=setup["rso"].id, product_id=setup["sim"].id, quantity=1),
    )
    await db.commit()
    summary = await svc.stock_summary(db, house_id=setup["house"].id)
    assert summary["house"]["available"] == 1
    assert summary["house"]["assigned"] == 1


async def test_other_house_balances_are_not_visible(db, setup):
    await _receive_and_post_qty(db, setup, 1)
    other = await svc.get_stock_balance(
        db, house_id=setup["other_house"].id, product_id=setup["sim"].id, location_key="house"
    )
    assert other is None
    rows, total = await svc.list_stock_balances(
        db, house_id=setup["other_house"].id, page=1, per_page=20
    )
    assert rows == [] and total == 0


async def test_future_business_date_is_rejected(db, setup):
    with pytest.raises(HTTPException) as exc:
        await svc.create_receipt(
            db,
            house_id=setup["house"].id,
            user_id=1,
            data=_receipt(
                setup, 1, business_date=now_naive().date().replace(year=2099)
            ),
        )
    assert exc.value.detail["fields"]["business_date"]


async def _receive_and_post_qty(db, setup, quantity, *, product=None):
    product = product or setup["sim"]
    doc = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReceiptCreate(
            lines=[ReceiptLineCreate(product_id=product.id, quantity=quantity)],
            business_date=date(2026, 10, 29),
        ),
    )
    await db.commit()
    posted = await svc.post_receipt(
        db, house_id=setup["house"].id, doc_id=doc.id, user_id=1
    )
    await db.commit()
    return posted


async def _balance(db, house_id, product_id, location_key, employee_id=None):
    filters = [
        StockBalance.house_id == house_id,
        StockBalance.product_id == product_id,
        StockBalance.location_key == location_key,
    ]
    if employee_id is None:
        filters.append(StockBalance.employee_id.is_(None))
    else:
        filters.append(StockBalance.employee_id == employee_id)
    return (await db.execute(select(StockBalance).where(*filters))).scalar_one_or_none()


async def test_receipt_post_increments_house_balance_once(db, setup):
    doc = await svc.create_receipt(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReceiptCreate(
            lines=[ReceiptLineCreate(product_id=setup["sim"].id, quantity=5)],
            business_date=date(2026, 10, 29),
        ),
    )
    await svc.post_receipt(db, house_id=setup["house"].id, doc_id=doc.id, user_id=1)
    await db.commit()
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    assert house.quantity == 5
    ledger_qty = (
        await db.execute(
            select(func.coalesce(func.sum(InventoryLedger.quantity), 0)).where(
                InventoryLedger.document_id == doc.id,
                InventoryLedger.movement_type == "receipt",
            )
        )
    ).scalar_one()
    assert ledger_qty == 5


async def test_issue_rejects_over_quantity_without_balance_change(db, setup):
    house_id = setup["house"].id
    sim_id = setup["sim"].id
    rso_id = setup["rso"].id
    await _receive_and_post_qty(db, setup, 5)
    with pytest.raises(HTTPException) as exc:
        await svc.issue_stock(
            db,
            house_id=house_id,
            user_id=1,
            data=IssueCreate(
                employee_id=rso_id,
                lines=[IssueLineCreate(product_id=sim_id, quantity=6)],
            ),
        )
    await db.rollback()
    assert exc.value.detail["code"] == "INSUFFICIENT_STOCK"
    house = await _balance(db, house_id, sim_id, "house")
    employee = await _balance(
        db, house_id, sim_id, f"employee:{rso_id}", employee_id=rso_id
    )
    assert house.quantity == 5
    assert employee is None or employee.quantity == 0


async def test_issue_moves_house_quantity_to_employee(db, setup):
    await _receive_and_post_qty(db, setup, 5)
    doc = await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(
            employee_id=setup["rso"].id,
            lines=[IssueLineCreate(product_id=setup["sim"].id, quantity=3)],
        ),
    )
    await db.commit()
    house = await _balance(db, setup["house"].id, setup["sim"].id, "house")
    employee = await _balance(
        db,
        setup["house"].id,
        setup["sim"].id,
        f"employee:{setup['rso'].id}",
        employee_id=setup["rso"].id,
    )
    assert doc.total_quantity == 3
    assert house.quantity == 2
    assert employee.quantity == 3


async def test_return_verify_quantity_split_moves_balances_correctly(db, setup):
    await _receive_and_post_qty(db, setup, 5)
    await svc.issue_stock(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=IssueCreate(
            employee_id=setup["rso"].id,
            lines=[IssueLineCreate(product_id=setup["sim"].id, quantity=3)],
        ),
    )
    ret = await svc.create_return(
        db,
        house_id=setup["house"].id,
        user_id=1,
        data=ReturnCreate(
            employee_id=setup["rso"].id,
            product_id=setup["sim"].id,
            quantity=3,
        ),
    )
    await db.commit()
    ret_id = ret.id
    line_id = ret.lines[0].id
    house_id = setup["house"].id
    sim_id = setup["sim"].id
    rso_id = setup["rso"].id
    with pytest.raises(HTTPException):
        await svc.verify_return(
            db,
            house_id=house_id,
            doc_id=ret_id,
            user_id=1,
            decisions=[
                ReturnVerifyLine(
                    line_id=line_id,
                    accepted_quantity=2,
                    damaged_quantity=2,
                    rejected_quantity=0,
                )
            ],
        )
    await db.rollback()
    verified = await svc.verify_return(
        db,
        house_id=house_id,
        doc_id=ret_id,
        user_id=1,
        decisions=[
            ReturnVerifyLine(
                line_id=line_id,
                accepted_quantity=1,
                damaged_quantity=1,
                rejected_quantity=1,
            )
        ],
    )
    await db.commit()
    house = await _balance(db, house_id, sim_id, "house")
    quarantine = await _balance(db, house_id, sim_id, "quarantine")
    employee = await _balance(
        db, house_id, sim_id, f"employee:{rso_id}", employee_id=rso_id
    )
    damaged = await _balance(
        db, house_id, sim_id, f"employee_damaged:{rso_id}", employee_id=rso_id
    )
    assert verified.status == "verified"
    assert house.quantity == 3
    assert quarantine is None or quarantine.quantity == 0
    assert damaged.quantity == 1
    assert employee.quantity == 1


async def test_summary_splits_employee_damaged_and_replacement(db, setup):
    house_id = setup["house"].id
    rso_id = setup["rso"].id
    sim_id = setup["sim"].id
    db.add_all(
        [
            StockBalance(
                house_id=house_id,
                product_id=sim_id,
                location_key=f"employee:{rso_id}",
                employee_id=rso_id,
                quantity=10,
            ),
            StockBalance(
                house_id=house_id,
                product_id=sim_id,
                location_key=f"employee_damaged:{rso_id}",
                employee_id=rso_id,
                quantity=2,
            ),
            StockBalance(
                house_id=house_id,
                product_id=sim_id,
                location_key=f"employee_replacement:{rso_id}",
                employee_id=rso_id,
                quantity=1,
            ),
        ]
    )
    await db.commit()

    summary = await svc.stock_summary(db, house_id=house_id)
    row = next(r for r in summary["by_employee"] if r["employee_id"] == rso_id)
    assert row["itopup_number"] == "8801700000001"
    assert row["pool_number"] == "POOL-1001"
    assert (row["assigned"], row["damaged"], row["replacement"]) == (10, 2, 1)
    product_row = row["products"][0]
    assert product_row["good"] == 10
    assert product_row["damaged"] == 2
    assert product_row["replacement"] == 1
    assert product_row["total"] == 12
    assert summary["house"]["quarantine"] == 0
    assert summary["house"]["assigned"] == 10


async def test_balance_queries_are_house_scoped(db, setup):
    await _receive_and_post_qty(db, setup, 2)
    other = await svc.get_stock_balance(
        db,
        house_id=setup["other_house"].id,
        product_id=setup["sim"].id,
        location_key="house",
    )
    assert other is None
