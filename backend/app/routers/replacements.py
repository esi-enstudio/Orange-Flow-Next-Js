"""Retailer damaged-SIM replacement API."""

from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.retailer_replacement import RetailerReplacementRequest
from app.models.user import User
from app.routers.deps import get_db, has_permission, require_house_context
from app.routers.inventory import _pagination
from app.schemas.replacement import (
    ReplacementApproveRequest,
    ReplacementCreate,
    ReplacementDeliverRequest,
    ReplacementRejectRequest,
)
from app.services import inventory_service as inv_svc
from app.services import replacement_service as svc
from app.utils.activity_logger import log_activity

router = APIRouter(prefix="/api/v1/inventory/replacements", tags=["inventory"])

VIEW = has_permission("inventory.replacement.view")
CREATE = has_permission("inventory.replacement.create")
VERIFY = has_permission("inventory.replacement.verify")
DELIVER = has_permission("inventory.replacement.deliver")


def _request_out(request: RetailerReplacementRequest) -> dict:
    employee = request.employee
    retailer = request.retailer
    product = request.product
    sale = request.sale
    issue_document = request.issue_document
    return {
        "id": request.id,
        "request_no": request.request_no,
        "status": request.status,
        "employee_id": request.employee_id,
        "employee_name": getattr(employee, "employee_name", None),
        "dms_code": getattr(employee, "dms_code", None),
        "employee_type": getattr(employee, "employee_type", None),
        "retailer_id": request.retailer_id,
        "retailer_name": getattr(retailer, "name", None),
        "retailer_code": getattr(retailer, "retailer_code", None),
        "product_id": request.product_id,
        "product_name": getattr(product, "product_name", None),
        "product_code": getattr(product, "product_code", None),
        "sale_id": request.sale_id,
        "sale_no": getattr(sale, "sale_no", None),
        "requested_quantity": int(request.requested_quantity or 0),
        "approved_quantity": int(request.approved_quantity or 0),
        "delivered_quantity": int(request.delivered_quantity or 0),
        "damage_reason": request.damage_reason,
        "reason_details": request.reason_details,
        "reported_date": request.reported_date.isoformat() if request.reported_date else None,
        "business_date": request.business_date.isoformat() if request.business_date else None,
        "notes": request.notes,
        "verification_notes": request.verification_notes,
        "reject_reason": request.reject_reason,
        "issue_document_id": request.issue_document_id,
        "issue_document_no": getattr(issue_document, "document_no", None),
        "created_at": request.created_at.isoformat() if request.created_at else None,
        "received_at": request.received_at.isoformat() if request.received_at else None,
        "verified_at": request.verified_at.isoformat() if request.verified_at else None,
        "delivered_at": request.delivered_at.isoformat() if request.delivered_at else None,
        "rejected_at": request.rejected_at.isoformat() if request.rejected_at else None,
    }


def _require_scope(current_user: User, request: RetailerReplacementRequest) -> None:
    scope = inv_svc.employee_scope_id(current_user)
    if scope is not None and request.employee_id != scope:
        raise HTTPException(status_code=403, detail="You do not have access to this request")


@router.get("/lookups/retailers")
async def replacement_retailer_lookup(
    search: Optional[str] = Query(None),
    limit: int = Query(30, ge=1, le=100),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    retailers = await svc.search_house_retailers(
        db, house_id=house_id, search=search, limit=limit
    )
    return {
        "success": True,
        "data": [
            {
                "id": retailer.id,
                "name": retailer.name,
                "retailer_code": retailer.retailer_code,
                "employee_id": retailer.employee_id,
                "itop_number": retailer.itop_number,
                "thana": retailer.thana,
            }
            for retailer in retailers
        ],
    }


@router.get("/eligibility")
async def replacement_eligibility(
    retailer_id: int = Query(...),
    product_id: int = Query(...),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    data = await svc.replacement_eligibility(
        db, house_id=house_id, retailer_id=retailer_id, product_id=product_id
    )
    return {"success": True, "data": data}


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_replacement(
    payload: ReplacementCreate,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(CREATE),
):
    scope = inv_svc.employee_scope_id(current_user)
    created = await svc.create_replacement_request(
        db,
        house_id=house_id,
        user_id=current_user.id,
        data=payload,
        scope_employee_id=scope,
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="create",
        record_id=created.id,
        record_identifier=created.request_no,
        new_values={
            "document_type": "replacement_request",
            "employee_id": created.employee_id,
            "retailer_id": created.retailer_id,
            "product_id": created.product_id,
            "requested_quantity": created.requested_quantity,
            "damage_reason": created.damage_reason,
        },
        request=request,
        status_code=201,
    )
    return {"success": True, "data": _request_out(created)}


@router.get("")
async def list_replacements(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    status_filter: Optional[str] = Query(None, alias="status"),
    retailer_id: Optional[int] = Query(None),
    employee_id: Optional[int] = Query(None),
    product_id: Optional[int] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    search: Optional[str] = Query(None),
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    scope = inv_svc.employee_scope_id(current_user)
    rows, total = await svc.list_replacement_requests(
        db,
        house_id=house_id,
        page=page,
        per_page=per_page,
        status=status_filter,
        retailer_id=retailer_id,
        employee_id=employee_id,
        product_id=product_id,
        date_from=date_from,
        date_to=date_to,
        search=search,
        scope_employee_id=scope,
    )
    return {
        "success": True,
        "data": [_request_out(row) for row in rows],
        "pagination": _pagination(page, per_page, total),
    }


@router.get("/{request_id}")
async def replacement_detail(
    request_id: int,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VIEW),
):
    row = await svc.get_replacement_request(db, house_id=house_id, request_id=request_id)
    _require_scope(current_user, row)
    return {"success": True, "data": _request_out(row)}


@router.post("/{request_id}/receive")
async def receive_replacement(
    request_id: int,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VERIFY),
):
    existing = await svc.get_replacement_request(db, house_id=house_id, request_id=request_id)
    _require_scope(current_user, existing)
    row = await svc.receive_replacement(
        db, house_id=house_id, request_id=request_id, user_id=current_user.id
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="edit",
        record_id=row.id,
        record_identifier=row.request_no,
        new_values={"status": row.status},
        request=request,
    )
    return {"success": True, "data": _request_out(row)}


@router.post("/{request_id}/approve")
async def approve_replacement(
    request_id: int,
    payload: ReplacementApproveRequest,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VERIFY),
):
    existing = await svc.get_replacement_request(db, house_id=house_id, request_id=request_id)
    _require_scope(current_user, existing)
    row = await svc.approve_replacement(
        db,
        house_id=house_id,
        request_id=request_id,
        user_id=current_user.id,
        approved_quantity=payload.approved_quantity,
        notes=payload.verification_notes,
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="approve",
        record_id=row.id,
        record_identifier=row.request_no,
        new_values={
            "status": row.status,
            "approved_quantity": row.approved_quantity,
            "issue_document_id": row.issue_document_id,
        },
        request=request,
    )
    return {"success": True, "data": _request_out(row)}


@router.post("/{request_id}/reject")
async def reject_replacement(
    request_id: int,
    payload: ReplacementRejectRequest,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(VERIFY),
):
    existing = await svc.get_replacement_request(db, house_id=house_id, request_id=request_id)
    _require_scope(current_user, existing)
    row = await svc.reject_replacement(
        db,
        house_id=house_id,
        request_id=request_id,
        user_id=current_user.id,
        reject_reason=payload.reject_reason,
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="reject",
        record_id=row.id,
        record_identifier=row.request_no,
        new_values={"status": row.status, "reject_reason": row.reject_reason},
        request=request,
    )
    return {"success": True, "data": _request_out(row)}


@router.post("/{request_id}/deliver")
async def deliver_replacement(
    request_id: int,
    payload: ReplacementDeliverRequest,
    request: Request,
    house_id: int = Depends(require_house_context),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(DELIVER),
):
    existing = await svc.get_replacement_request(db, house_id=house_id, request_id=request_id)
    _require_scope(current_user, existing)
    row = await svc.deliver_replacement(
        db,
        house_id=house_id,
        request_id=request_id,
        user_id=current_user.id,
        delivered_quantity=payload.delivered_quantity,
        notes=payload.notes,
    )
    await db.commit()
    await log_activity(
        db,
        user_id=current_user.id,
        user_name=current_user.name,
        module="inventory",
        action="edit",
        record_id=row.id,
        record_identifier=row.request_no,
        new_values={
            "status": row.status,
            "delivered_quantity": row.delivered_quantity,
        },
        request=request,
    )
    return {"success": True, "data": _request_out(row)}
