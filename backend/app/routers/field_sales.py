"""Field sales API (P2).

Sale entry is quantity-validated against the employee's stock; approval is a
separate permission so a field user can submit but never approve their own
sale.
"""

from datetime import date
from typing import Optional, Sequence

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.constants.field_sales import ITOPUP_SERVICE_CHARGE_RATE
from app.models.activity_log import ActivityLog
from app.models.field_sales import Sale
from app.models.itopup_balance import ITopUpDailySettlement
from app.models.product import Product
from app.models.route import Route
from app.models.user import User
from app.routers.deps import get_db, has_permission, require_house_context
from app.schemas.field_sales import SaleCreate, SaleReject, SaleUpdate
from app.services import field_sales_service as svc
from app.utils.access_control import is_admin_user, user_has_permission
from app.utils.activity_logger import log_activity
from app.utils.timezone import to_bst_naive

router = APIRouter(prefix="/api/v1/sales", tags=["field-sales"])

VIEW = has_permission("field_sales.view")
CREATE = has_permission("field_sales.create")
EDIT = has_permission("field_sales.edit")
SUBMIT = has_permission("field_sales.submit")
APPROVE = has_permission("field_sales.approve")
REJECT = has_permission("field_sales.reject")


def _sales_scope(user: User) -> Optional[int]:
    """Non-admin field users only see/create their own sales."""
    if is_admin_user(user):
        return None
    profile = getattr(user, "employee_profile", None)
    if profile and (profile.employee_type or "").lower() in {"rso", "bp", "supervisor"}:
        return profile.id
    return None


def _pagination(page: int, per_page: int, total: int) -> dict:
    total_pages = (total + per_page - 1) // per_page if per_page else 0
    return {
        "page": page,
        "per_page": per_page,
        "total": total,
        "total_pages": total_pages,
        "has_next": page < total_pages,
        "has_prev": page > 1,
    }


def _sale_out(
    sale: Sale,
    route_name: Optional[str] = None,
    rejections: Optional[list[dict]] = None,
) -> dict:
    employee = sale.employee
    retailer = sale.retailer
    history = list(rejections or [])
    if not history and sale.reject_reason:
        history.append(
            {
                "id": None,
                "reason": sale.reject_reason,
                "rejected_at": sale.rejected_at.isoformat() if sale.rejected_at else None,
                "rejected_by_name": None,
            }
        )
    return {
        "id": sale.id,
        "sale_no": sale.sale_no,
        "status": sale.status,
        "business_date": sale.business_date.isoformat() if sale.business_date else None,
        "employee_id": sale.employee_id,
        "employee_name": getattr(employee, "employee_name", None),
        "dms_code": getattr(employee, "dms_code", None),
        "itop_number": getattr(employee, "itop_number", None),
        "photo_url": getattr(employee, "photo_url", None),
        "employee_type": getattr(employee, "employee_type", None),
        "retailer_id": sale.retailer_id,
        "retailer_name": getattr(retailer, "name", None),
        "retailer_code": getattr(retailer, "retailer_code", None),
        "route": sale.route,
        "route_name": route_name,
        "payment_status": sale.payment_status,
        "total_quantity": sale.total_quantity,
        "total_amount": float(sale.total_amount or 0),
        "paid_amount": float(sale.paid_amount or 0),
        "itopup_sold": float(sale.itopup_sold or 0),
        "itopup_returned": float(sale.itopup_returned or 0),
        "notes": sale.notes,
        "reject_reason": sale.reject_reason,
        "rejections": history,
        "created_at": sale.created_at.isoformat() if sale.created_at else None,
        "submitted_at": sale.submitted_at.isoformat() if sale.submitted_at else None,
        "approved_at": sale.approved_at.isoformat() if sale.approved_at else None,
        "lines": [
            {
                "id": line.id,
                "product_id": line.product_id,
                "product_name": getattr(line.product, "product_name", None),
                "product_code": getattr(line.product, "product_code", None),
                "quantity": line.quantity,
                "unit_price": float(line.unit_price or 0),
                "total_amount": float(line.total_amount or 0),
                "payment_status": line.payment_status or "cash",
            }
            for line in sale.lines
        ],
    }


async def _sales_out(db: AsyncSession, sales: Sequence[Sale], house_id: int) -> list[dict]:
    route_codes = {sale.route for sale in sales if sale.route}
    route_names: dict[str, Optional[str]] = {}
    if route_codes:
        rows = await db.execute(
            select(Route.code, Route.name).where(
                Route.house_id == house_id,
                Route.code.in_(route_codes),
            )
        )
        route_names = {code: name for code, name in rows}
    sale_ids = [sale.id for sale in sales]
    rejections_by_sale: dict[int, list[dict]] = {}
    if sale_ids:
        log_rows = (
            await db.execute(
                select(
                    ActivityLog.record_id,
                    ActivityLog.new_values,
                    ActivityLog.created_at,
                    ActivityLog.user_name,
                )
                .where(
                    ActivityLog.module == "field_sales",
                    ActivityLog.action == "reject",
                    ActivityLog.record_id.in_(sale_ids),
                )
                .order_by(ActivityLog.created_at.desc(), ActivityLog.id.desc())
            )
        ).all()
        for log in log_rows:
            new_values = log.new_values if isinstance(log.new_values, dict) else {}
            reason = new_values.get("reason")
            if not reason:
                continue
            rejections_by_sale.setdefault(log.record_id, []).append(
                {
                    "id": None,
                    "reason": reason,
                    "rejected_at": (
                        to_bst_naive(log.created_at).isoformat()
                        if log.created_at
                        else None
                    ),
                    "rejected_by_name": log.user_name,
                }
            )
    return [
        _sale_out(
            sale,
            route_names.get(sale.route) if sale.route else None,
            rejections_by_sale.get(sale.id),
        )
        for sale in sales
    ]


@router.get("/dashboard")
async def sales_dashboard(
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    data = await svc.sales_dashboard(db, house_id=house_id, employee_id=_sales_scope(current_user))
    return {
        "success": True,
        "data": {
            **{key: value for key, value in data.items() if key != "recent_sales"},
            "recent_sales": await _sales_out(db, data["recent_sales"], house_id),
        },
    }


@router.get("/retailers")
async def search_retailers(
    search: Optional[str] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    retailers = await svc.search_retailers(db, house_id=house_id, search=search)
    return {
        "success": True,
        "data": [
            {
                "id": retailer.id,
                "name": retailer.name,
                "retailer_code": retailer.retailer_code,
                "route": retailer.route,
                "thana": retailer.thana,
                "itop_number": retailer.itop_number,
            }
            for retailer in retailers
        ],
    }


@router.get("/employees")
async def sales_employees(
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    scope = _sales_scope(current_user)
    rows = await svc.sale_employees(db, house_id=house_id)
    if scope:
        rows = [row for row in rows if row["id"] == scope]
    return {"success": True, "data": rows}


@router.get("/settings")
async def sales_settings(current_user: User = Depends(VIEW)):
    """Money rules the sale form must display, owned by the API."""
    return {
        "success": True,
        "data": {
            "itopup_service_charge_rate": float(ITOPUP_SERVICE_CHARGE_RATE),
        },
    }


@router.get("/products")
async def sales_products(
    employee_id: Optional[int] = Query(None),
    stock_location: Optional[str] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    # ``stock_location=house`` serves counter sales from the house's own stock.
    if stock_location is not None:
        if stock_location != "house":
            raise HTTPException(status_code=400, detail="Invalid stock location")
        if _sales_scope(current_user):
            raise HTTPException(status_code=403, detail="Counter sales are not available for your role")
        return {
            "success": True,
            "data": await svc.employee_sale_products(
                db, house_id=house_id, employee_id=None
            ),
        }

    # With an employee the list is limited to what that employee can still sell;
    # without one it stays the full active catalog (kept for other callers).
    effective_employee = _sales_scope(current_user) or employee_id
    if effective_employee:
        rows = await svc.employee_sale_products(
            db, house_id=house_id, employee_id=effective_employee
        )
        return {"success": True, "data": rows}

    products = (
        await db.execute(
            select(Product)
            .where(
                Product.category.in_(svc.SALE_PRODUCT_CATEGORIES),
                Product.status == "Active",
            )
            .order_by(Product.category, Product.product_name)
        )
    ).scalars().all()
    return {
        "success": True,
        "data": [
            {
                "id": product.id,
                "product_code": product.product_code,
                "product_name": product.product_name,
                "category": product.category,
                "mrp": product.mrp,
                "ret_lifting_price": product.ret_lifting_price,
            }
            for product in products
        ],
    }


@router.get("")
async def list_sales(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    employee_id: Optional[int] = Query(None),
    retailer_id: Optional[int] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    rows, total = await svc.list_sales(
        db,
        house_id=house_id,
        page=page,
        per_page=per_page,
        search=search,
        status=status_filter,
        employee_id=employee_id,
        retailer_id=retailer_id,
        date_from=date_from,
        date_to=date_to,
        scope_employee_id=_sales_scope(current_user),
    )
    return {
        "success": True,
        "data": await _sales_out(db, rows, house_id),
        "pagination": _pagination(page, per_page, total),
    }


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_sale(
    payload: SaleCreate,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(CREATE),
):
    sale = await svc.create_sale(
        db,
        house_id=house_id,
        user_id=current_user.id,
        data=payload,
        scope_employee_id=_sales_scope(current_user),
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="field_sales",
        action="create",
        record_id=sale.id,
        record_identifier=sale.sale_no,
        new_values={
            "status": sale.status,
            "employee_id": sale.employee_id,
            "quantity": sale.total_quantity,
            "amount": float(sale.total_amount or 0),
        },
        request=request,
        status_code=201,
    )
    return {"success": True, "data": (await _sales_out(db, [sale], house_id))[0]}


@router.get("/{sale_id}")
async def sale_detail(
    sale_id: int,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    sale = await svc.get_sale(db, house_id, sale_id)
    scope = _sales_scope(current_user)
    if scope and sale.employee_id != scope:
        raise HTTPException(status_code=403, detail="You do not have access to this sale")
    return {"success": True, "data": (await _sales_out(db, [sale], house_id))[0]}


@router.patch("/{sale_id}")
async def update_sale(
    sale_id: int,
    payload: SaleUpdate,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(EDIT),
):
    sale = await svc.update_sale(
        db,
        house_id=house_id,
        sale_id=sale_id,
        data=payload,
        scope_employee_id=_sales_scope(current_user),
    )
    await db.commit()
    return {"success": True, "data": (await _sales_out(db, [sale], house_id))[0]}


@router.post("/{sale_id}/submit")
async def submit_sale(
    sale_id: int,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(SUBMIT),
):
    sale = await svc.submit_sale(
        db, house_id=house_id, sale_id=sale_id, scope_employee_id=_sales_scope(current_user)
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="field_sales",
        action="edit",
        record_id=sale.id,
        record_identifier=sale.sale_no,
        new_values={"status": "submitted", "quantity": sale.total_quantity},
        request=request,
    )
    return {"success": True, "data": (await _sales_out(db, [sale], house_id))[0]}


@router.post("/{sale_id}/approve")
async def approve_sale(
    sale_id: int,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(APPROVE),
):
    scope = _sales_scope(current_user)
    sale = await svc.get_sale(db, house_id, sale_id)
    if scope and sale.employee_id == scope:
        raise HTTPException(
            status_code=403,
            detail="You cannot approve your own sale submission",
        )
    has_itopup = (sale.itopup_sold or 0) > 0 or (sale.itopup_returned or 0) > 0
    if has_itopup and not user_has_permission(current_user, "itopup_balance.create"):
        raise HTTPException(
            status_code=403,
            detail="You do not have permission to settle iTopUp balance.",
        )
    sale = await svc.approve_sale(db, house_id=house_id, sale_id=sale_id, user_id=current_user.id)
    settlement = None
    if has_itopup:
        settlement = (
            await db.execute(
                select(ITopUpDailySettlement).where(
                    ITopUpDailySettlement.house_id == house_id,
                    ITopUpDailySettlement.sale_id == sale.id,
                    ITopUpDailySettlement.status != "voided",
                )
            )
        ).scalar_one_or_none()
    await db.commit()
    sale_audit_values = {
        "status": "approved",
        "quantity": sale.total_quantity,
        "itopup_sold": float(sale.itopup_sold or 0),
        "itopup_returned": float(sale.itopup_returned or 0),
        "itopup_shortage": float(settlement.shortage_amount or 0) if settlement else 0.0,
    }
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="field_sales",
        action="approve",
        record_id=sale.id,
        record_identifier=sale.sale_no,
        new_values=sale_audit_values,
        request=request,
    )
    if settlement:
        await log_activity(
            db,
            user_id=current_user.id,
            user_name=current_user.name,
            module="finance",
            action="create",
            record_id=settlement.id,
            record_identifier=sale.sale_no,
            new_values={
                "itopup_sold": float(settlement.sold_amount or 0),
                "itopup_returned": float(settlement.returned_amount or 0),
                "itopup_shortage": float(settlement.shortage_amount or 0),
            },
            request=request,
        )
    return {"success": True, "data": (await _sales_out(db, [sale], house_id))[0]}


@router.post("/{sale_id}/reject")
async def reject_sale(
    sale_id: int,
    payload: SaleReject,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(REJECT),
):
    scope = _sales_scope(current_user)
    existing = await svc.get_sale(db, house_id, sale_id)
    if scope and existing.employee_id == scope:
        raise HTTPException(status_code=403, detail="You cannot reject your own sale submission")
    sale = await svc.reject_sale(
        db,
        house_id=house_id,
        sale_id=sale_id,
        user_id=current_user.id,
        reason=payload.reason,
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="field_sales",
        action="reject",
        record_id=sale.id,
        record_identifier=sale.sale_no,
        new_values={"status": "rejected", "reason": payload.reason},
        request=request,
    )
    return {"success": True, "data": (await _sales_out(db, [sale], house_id))[0]}
