import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from fastapi import FastAPI

from app.models.activity_log import ActivityLog
from app.models.payment import Payment, PAYMENT_STATUS_PENDING
from app.models.role import Role
from app.models.user import User
from app.routers import billing
from app.routers.deps import get_current_user, get_db, get_house_context
from app.utils.timezone import now_naive

from conftest import make_invoice


async def make_user(db, role_name: str, username: str) -> User:
    role = Role(name=role_name)
    user = User(
        username=username,
        hashed_password="x",
        name="Invoice Reviewer",
        status="Active",
    )
    user.roles.append(role)
    db.add(user)
    await db.commit()
    return (
        await db.execute(
            select(User)
            .options(selectinload(User.roles).selectinload(Role.permissions))
            .where(User.id == user.id)
        )
    ).scalar_one()


def build_client(db, user, house_id: int) -> httpx.AsyncClient:
    app = FastAPI()
    app.include_router(billing.router)

    async def override_db():
        yield db

    async def override_user():
        return user

    async def override_house():
        return house_id

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_house_context] = override_house

    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://testserver",
    )


@pytest.mark.asyncio
async def test_super_admin_can_soft_delete_open_invoice_and_audit(db, house, plan, sub):
    user = await make_user(db, "Super Admin", "invoice-delete-admin")
    invoice = await make_invoice(db, sub, plan, status="issued")

    async with build_client(db, user, house.id) as client:
        response = await client.delete(f"/api/v1/billing/invoices/{invoice.id}")

    assert response.status_code == 200, response.text
    await db.refresh(invoice)
    assert invoice.is_deleted is True
    assert invoice.status == "void"
    assert invoice.deleted_by == user.id

    log = (
        await db.execute(
            select(ActivityLog).where(
                ActivityLog.module == "billing",
                ActivityLog.action == "delete",
                ActivityLog.record_id == invoice.id,
            )
        )
    ).scalar_one()
    assert log.record_identifier == invoice.invoice_no


@pytest.mark.asyncio
async def test_super_admin_can_reject_open_invoice_without_deleting_it(db, house, plan, sub):
    user = await make_user(db, "Super Admin", "invoice-reject-admin")
    invoice = await make_invoice(db, sub, plan, status="unpaid")

    async with build_client(db, user, house.id) as client:
        response = await client.post(f"/api/v1/billing/invoices/{invoice.id}/reject")

    assert response.status_code == 200, response.text
    await db.refresh(invoice)
    assert invoice.status == "void"
    assert invoice.is_deleted is False

    log = (
        await db.execute(
            select(ActivityLog).where(
                ActivityLog.module == "billing",
                ActivityLog.action == "reject",
                ActivityLog.record_id == invoice.id,
            )
        )
    ).scalar_one()
    assert log.record_identifier == invoice.invoice_no


@pytest.mark.asyncio
@pytest.mark.parametrize("paid_status", ["paid", "partially_paid"])
async def test_paid_invoice_cannot_be_deleted_or_rejected(db, house, plan, sub, paid_status):
    user = await make_user(db, "Super Admin", "paid-invoice-admin")
    invoice = await make_invoice(db, sub, plan, status=paid_status)

    async with build_client(db, user, house.id) as client:
        deleted = await client.delete(f"/api/v1/billing/invoices/{invoice.id}")
        rejected = await client.post(f"/api/v1/billing/invoices/{invoice.id}/reject")

    assert deleted.status_code == 409
    assert rejected.status_code == 409
    await db.refresh(invoice)
    assert invoice.status == paid_status
    assert invoice.is_deleted is False


@pytest.mark.asyncio
async def test_payment_approval_cannot_pay_void_invoice(db, house, plan, sub):
    from app.services import payment_requests
    from app.services.payment_requests import PaymentRequestError

    invoice = await make_invoice(db, sub, plan, status="issued")
    payment = await payment_requests.submit_request(
        db, invoice, house_id=house.id, method="cash", payment_date=now_naive().date()
    )
    invoice.status = "void"
    await db.commit()

    with pytest.raises(PaymentRequestError) as exc:
        await payment_requests.approve_request(db, payment, approved_by=1)

    assert exc.value.code == "INVOICE_NOT_PAYABLE"
    await db.refresh(invoice)
    await db.refresh(payment)
    assert invoice.status == "void"
    assert payment.status == PAYMENT_STATUS_PENDING


@pytest.mark.asyncio
async def test_only_super_admin_can_manage_invoice_records(db, house, plan, sub):
    user = await make_user(db, "Admin", "tenant-admin-invoice-action")
    invoice = await make_invoice(db, sub, plan, status="issued")

    async with build_client(db, user, house.id) as client:
        deleted = await client.delete(f"/api/v1/billing/invoices/{invoice.id}")
        rejected = await client.post(f"/api/v1/billing/invoices/{invoice.id}/reject")

    assert deleted.status_code == 403
    assert rejected.status_code == 403
    await db.refresh(invoice)
    assert invoice.status == "issued"
    assert invoice.is_deleted is False


@pytest.mark.asyncio
async def test_invoice_with_pending_payment_cannot_be_deleted_or_rejected(db, house, plan, sub):
    user = await make_user(db, "Super Admin", "pending-payment-invoice-admin")
    invoice = await make_invoice(db, sub, plan, status="issued")
    db.add(
        Payment(
            house_id=house.id,
            invoice_id=invoice.id,
            amount=invoice.total,
            currency=invoice.currency,
            status=PAYMENT_STATUS_PENDING,
            gateway="manual",
        )
    )
    await db.commit()

    async with build_client(db, user, house.id) as client:
        deleted = await client.delete(f"/api/v1/billing/invoices/{invoice.id}")
        rejected = await client.post(f"/api/v1/billing/invoices/{invoice.id}/reject")

    assert deleted.status_code == 409
    assert rejected.status_code == 409
    await db.refresh(invoice)
    assert invoice.status == "issued"
    assert invoice.is_deleted is False
