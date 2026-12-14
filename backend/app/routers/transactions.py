import logging
from datetime import date
from io import BytesIO
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Border, Side
from openpyxl.utils import get_column_letter

from app.routers.deps import get_db, has_permission, get_house_context
from app.models.user import User
from app.models.house import House
from app.services.transaction_report_service import TransactionReportService, parse_date, VALID_REPORT_TYPES
from app.services.transactions_report_cache import (
    CACHE_TTL as TRANSACTIONS_CACHE_TTL,
    daily_cache_key,
)
from app.services.cache_service import cache_service
from app.schemas.pagination import PaginationParams

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["transactions"])


def _parse_type_amounts(report_types: list[str], amounts: Optional[str]) -> dict[str, float]:
    """Map each selected report type to its own threshold amount.

    `amounts` is a comma-separated list aligned with `report_types` order
    (e.g. report_types=C2C,C2S&amounts=0,500). Missing/invalid values default to 0.
    """
    raw = [a.strip() for a in amounts.split(",")] if amounts else []
    result: dict[str, float] = {}
    for i, rt in enumerate(report_types):
        val = 0.0
        if i < len(raw) and raw[i] != "":
            try:
                val = max(float(raw[i]), 0)
            except ValueError:
                val = 0.0
        result[rt] = val
    return result



async def _resolve_house(
    db: AsyncSession,
    current_user: User,
    q_house_id: Optional[int],
    header_house_id: Optional[int],
) -> Optional[int]:
    if q_house_id and q_house_id != header_house_id:
        from app.utils.access_control import is_admin_user

        if not is_admin_user(current_user):
            user_house_ids = [h.id for h in current_user.houses]
            if q_house_id not in user_house_ids:
                raise HTTPException(status_code=403, detail="You do not have access to this house")
    target_house_id = q_house_id or header_house_id
    if not target_house_id:
        user_house_ids = [h.id for h in current_user.houses]
        if user_house_ids:
            target_house_id = user_house_ids[0]
    if not target_house_id:
        house_res = await db.execute(select(House.id).limit(1))
        target_house_id = house_res.scalar_one_or_none()
    return target_house_id


def _build_service(
    db: AsyncSession,
    target_house_id: Optional[int],
    report_type: Optional[str],
    start_date: Optional[date],
    end_date: Optional[date],
    rso_id: Optional[int],
    retailer_id: Optional[int],
) -> TransactionReportService:
    if start_date and end_date and start_date > end_date:
        raise HTTPException(status_code=400, detail="start_date cannot be after end_date")
    return TransactionReportService(
        db,
        target_house_id,
        report_type=report_type,
        start_date=start_date,
        end_date=end_date,
        rso_id=rso_id,
        retailer_id=retailer_id,
    )


@router.get("/reports/transactions")
async def get_transactions_report(
    pagination: PaginationParams = Depends(),
    report_type: Optional[str] = Query(None, pattern="^(C2C|C2S|Balance)$", description="Report type"),
    start_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    end_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    rso_id: Optional[int] = Query(None, description="RSO employee ID"),
    retailer_id: Optional[int] = Query(None, description="Retailer ID"),
    q_house_id: Optional[int] = Query(None, alias="house_id"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(has_permission("transactions.view")),
    header_house_id: Optional[int] = Depends(get_house_context),
):
    try:
        sd = parse_date(start_date, "start_date")
        ed = parse_date(end_date, "end_date")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    if sd and ed and sd > ed:
        raise HTTPException(status_code=400, detail="start_date cannot be after end_date")

    target_house_id = await _resolve_house(db, current_user, q_house_id, header_house_id)

    cache_key = daily_cache_key(
        house_id=target_house_id,
        report_type=report_type,
        start_date=sd,
        end_date=ed,
        rso_id=rso_id,
        retailer_id=retailer_id,
        page=pagination.page,
        per_page=pagination.per_page,
    )
    cached = await cache_service.get(cache_key)
    if cached is not None:
        return cached

    service = _build_service(db, target_house_id, report_type, sd, ed, rso_id, retailer_id)

    summary = await service.get_summary()
    trend = await service.get_daily_trend()
    groups, total = await service.get_daily_groups(pagination.page, pagination.per_page)
    enabled_retailers = await service.get_enabled_retailer_count()

    total_pages = max(1, (total + pagination.per_page - 1) // pagination.per_page)
    payload = {
        "success": True,
        "house_id": target_house_id,
        "summary": summary,
        "trend": trend,
        "data": groups,
        "enabled_retailers": enabled_retailers,
        "pagination": {
            "page": pagination.page,
            "per_page": pagination.per_page,
            "total": total,
            "total_pages": total_pages,
            "has_next": pagination.page < total_pages,
            "has_prev": pagination.page > 1,
        },
    }
    await cache_service.set(cache_key, payload, ttl=TRANSACTIONS_CACHE_TTL)
    return payload


@router.get("/reports/transactions/entities")
async def get_transaction_entities(
    entity_type: str = Query("rso", pattern="^(rso|retailer)$"),
    search: Optional[str] = Query(None),
    report_type: Optional[str] = Query(None, pattern="^(C2C|C2S|Balance)$", description="Report type"),
    start_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    end_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    q_house_id: Optional[int] = Query(None, alias="house_id"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(has_permission("transactions.view")),
    header_house_id: Optional[int] = Depends(get_house_context),
):
    try:
        sd = parse_date(start_date, "start_date")
        ed = parse_date(end_date, "end_date")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    target_house_id = await _resolve_house(db, current_user, q_house_id, header_house_id)
    # The period/report type narrow the retailer list down to retailers that
    # actually have transactions there; the RSO list ignores them.
    service = _build_service(db, target_house_id, report_type, sd, ed, None, None)
    return {"success": True, "data": await service.get_entities(entity_type, search)}


@router.get("/reports/transactions/retailer-threshold")
async def get_retailers_below_threshold(
    report_types: Optional[str] = Query(None, description="Comma-separated, e.g. C2C,C2S,Balance"),
    amounts: Optional[str] = Query(None, description="Comma-separated per-type thresholds aligned with report_types, e.g. 0,500,0"),
    start_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    end_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    search: Optional[str] = Query(None, description="Search by retailer code/name/itop"),
    rso_id: Optional[int] = Query(None, description="RSO employee ID"),
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    q_house_id: Optional[int] = Query(None, alias="house_id"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(has_permission("transactions.view")),
    header_house_id: Optional[int] = Depends(get_house_context),
):
    types = []
    if report_types:
        types = [t.strip() for t in report_types.split(",") if t.strip() in VALID_REPORT_TYPES]
    else:
        types = list(VALID_REPORT_TYPES)
    if not types:
        raise HTTPException(status_code=400, detail="At least one valid report type is required (C2C, C2S, Balance)")
    amount_map = _parse_type_amounts(types, amounts)

    try:
        sd = parse_date(start_date, "start_date")
        ed = parse_date(end_date, "end_date")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if sd and ed and sd > ed:
        raise HTTPException(status_code=400, detail="start_date cannot be after end_date")

    target_house_id = await _resolve_house(db, current_user, q_house_id, header_house_id)
    service = TransactionReportService(
        db,
        target_house_id,
        start_date=sd,
        end_date=ed,
    )
    rows, total = await service.get_threshold_retailers(types, amount_map, search, page, per_page, rso_id=rso_id)

    total_pages = max(1, (total + per_page - 1) // per_page)
    return {
        "success": True,
        "house_id": target_house_id,
        "report_types": types,
        "amounts": amount_map,
        "data": rows,
        "pagination": {
            "page": page,
            "per_page": per_page,
            "total": total,
            "total_pages": total_pages,
            "has_next": page < total_pages,
            "has_prev": page > 1,
        },
    }


@router.get("/reports/transactions/retailer-threshold/export")
async def export_retailers_below_threshold(
    report_types: Optional[str] = Query(None, description="Comma-separated, e.g. C2C,C2S,Balance"),
    amounts: Optional[str] = Query(None, description="Comma-separated per-type thresholds aligned with report_types, e.g. 0,500,0"),
    start_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    end_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    rso_id: Optional[int] = Query(None, description="RSO employee ID"),
    q_house_id: Optional[int] = Query(None, alias="house_id"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(has_permission("transactions.export")),
    header_house_id: Optional[int] = Depends(get_house_context),
):
    types = []
    if report_types:
        types = [t.strip() for t in report_types.split(",") if t.strip() in VALID_REPORT_TYPES]
    else:
        types = list(VALID_REPORT_TYPES)
    if not types:
        raise HTTPException(status_code=400, detail="At least one valid report type is required (C2C, C2S, Balance)")
    amount_map = _parse_type_amounts(types, amounts)

    try:
        sd = parse_date(start_date, "start_date")
        ed = parse_date(end_date, "end_date")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if sd and ed and sd > ed:
        raise HTTPException(status_code=400, detail="start_date cannot be after end_date")

    target_house_id = await _resolve_house(db, current_user, q_house_id, header_house_id)
    service = TransactionReportService(
        db,
        target_house_id,
        start_date=sd,
        end_date=ed,
    )
    rows, _total = await service.get_threshold_retailers(types, amount_map, None, 1, 100000, rso_id=rso_id)

    house_code = ""
    if target_house_id:
        house_res = await db.execute(select(House.code).where(House.id == target_house_id))
        house_code = house_res.scalar_one_or_none() or ""

    wb = Workbook()
    ws = wb.active
    ws.title = "Retailer Threshold"

    header_font = Font(bold=True, size=11, color="FFFFFF")
    header_fill = PatternFill(start_color="EA580C", end_color="EA580C", fill_type="solid")
    thin_border = Border(
        left=Side(style="thin"), right=Side(style="thin"),
        top=Side(style="thin"), bottom=Side(style="thin"),
    )

    fmt_d = lambda d: d.strftime("%d %b %Y") if d else "..."
    date_label = f"{fmt_d(sd)} to {fmt_d(ed)}"

    cols = ["House Code", "Retailer Code", "Retailer Name", "Retailer Itop Number", "RSO DMS Code", "RSO Itop Number", "RSO Name"]
    for rt in types:
        cols.append(f"{rt} Value (BDT)")
    cols += ["Total Value (BDT)", "Transactions", "Active Days", "Balance (BDT)"]

    threshold_label = " | ".join(f"{rt} ≤ {amount_map.get(rt, 0)}" for rt in types)
    ws.cell(row=1, column=1, value=f"Retailer Threshold Report - {date_label}").font = Font(bold=True, size=14)
    ws.cell(row=2, column=1, value=f"House: {house_code} | Thresholds: {threshold_label} BDT | Types: {', '.join(types)}").font = Font(bold=False, size=10)
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=len(cols))

    for col, h in enumerate(cols, 1):
        cell = ws.cell(row=4, column=col, value=h)
        cell.font = header_font
        cell.fill = header_fill
        cell.border = thin_border

    for i, r in enumerate(rows):
        row_idx = 5 + i
        ws.cell(row=row_idx, column=1, value=house_code).border = thin_border
        ws.cell(row=row_idx, column=2, value=r["retailer_code"]).border = thin_border
        ws.cell(row=row_idx, column=3, value=r["retailer_name"]).border = thin_border
        ws.cell(row=row_idx, column=4, value=r["itop_number"]).border = thin_border
        ws.cell(row=row_idx, column=5, value=r["rso_dms_code"]).border = thin_border
        ws.cell(row=row_idx, column=6, value=r["rso_itop_number"]).border = thin_border
        ws.cell(row=row_idx, column=7, value=r["rso_name"]).border = thin_border
        col_idx = 8
        for rt in types:
            ws.cell(row=row_idx, column=col_idx, value=r["type_totals"].get(rt, 0)).border = thin_border
            col_idx += 1
        ws.cell(row=row_idx, column=col_idx, value=r["total_value"]).border = thin_border
        ws.cell(row=row_idx, column=col_idx + 1, value=r["record_count"]).border = thin_border
        ws.cell(row=row_idx, column=col_idx + 2, value=r["active_days"]).border = thin_border
        ws.cell(row=row_idx, column=col_idx + 3, value=r.get("balance", 0)).border = thin_border

    for col_idx in range(1, ws.max_column + 1):
        col = ws[get_column_letter(col_idx)]
        max_len = max((len(str(c.value)) if c.value is not None else 0) for c in col)
        ws.column_dimensions[get_column_letter(col_idx)].width = min(max_len + 2, 40)

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    return Response(
        content=buf.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename=retailer_threshold_report.xlsx"},
    )


@router.get("/reports/transactions/export")
async def export_transactions_report(
    report_type: Optional[str] = Query(None, pattern="^(C2C|C2S|Balance)$"),
    start_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    end_date: Optional[str] = Query(None, description="YYYY-MM-DD"),
    rso_id: Optional[int] = Query(None),
    retailer_id: Optional[int] = Query(None),
    q_house_id: Optional[int] = Query(None, alias="house_id"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(has_permission("transactions.export")),
    header_house_id: Optional[int] = Depends(get_house_context),
):
    try:
        sd = parse_date(start_date, "start_date")
        ed = parse_date(end_date, "end_date")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    target_house_id = await _resolve_house(db, current_user, q_house_id, header_house_id)
    service = _build_service(db, target_house_id, report_type, sd, ed, rso_id, retailer_id)

    summary = await service.get_summary()
    rows = await service.get_export_rows()

    wb = Workbook()
    ws = wb.active
    ws.title = "Transactions"

    header_font = Font(bold=True, size=11, color="FFFFFF")
    header_fill = PatternFill(start_color="2563EB", end_color="2563EB", fill_type="solid")
    thin_border = Border(
        left=Side(style="thin"), right=Side(style="thin"),
        top=Side(style="thin"), bottom=Side(style="thin"),
    )

    label = f"Transaction Report ({report_type or 'All Types'})"
    fmt_d = lambda d: d.strftime("%d %b %Y") if d else "..."
    date_label = f"{fmt_d(sd)} to {fmt_d(ed)}"
    ws.cell(row=1, column=1, value=f"{label} - {date_label}").font = Font(bold=True, size=14)
    ws.merge_cells("A1:J1")

    ws.cell(row=3, column=1, value="Summary").font = Font(bold=True, size=12)
    summary_headers = ["Metric", "Value"]
    for col, h in enumerate(summary_headers, 1):
        cell = ws.cell(row=4, column=col, value=h)
        cell.font = header_font
        cell.fill = header_fill
        cell.border = thin_border

    summary_rows = [
        ("Total Value (BDT)", summary["total_value"]),
        ("Total Transactions", summary["total_records"]),
        ("Active Days", summary["active_days"]),
        ("Active Retailers", summary["active_retailers"]),
        ("Daily Average", summary["daily_average"]),
    ]
    for i, (label_txt, val) in enumerate(summary_rows):
        ws.cell(row=5 + i, column=1, value=label_txt).border = thin_border
        ws.cell(row=5 + i, column=2, value=val).border = thin_border

    ws.cell(row=12, column=1, value="Transactions").font = Font(bold=True, size=12)
    cols = ["House Code", "Date", "RSO Name", "DMS Code", "RSO Itopup Number", "Retailer Code", "Retailer Itopup Number", "Retailer Name", "Amount", "Report Type"]
    for col, h in enumerate(cols, 1):
        cell = ws.cell(row=13, column=col, value=h)
        cell.font = header_font
        cell.fill = header_fill
        cell.border = thin_border

    for i, r in enumerate(rows):
        row_idx = 14 + i
        ws.cell(row=row_idx, column=1, value=r["house_code"]).border = thin_border
        ws.cell(row=row_idx, column=2, value=r["date"]).border = thin_border
        ws.cell(row=row_idx, column=3, value=r["rso_name"]).border = thin_border
        ws.cell(row=row_idx, column=4, value=r["rso_dms_code"]).border = thin_border
        ws.cell(row=row_idx, column=5, value=r["rso_itop_number"]).border = thin_border
        ws.cell(row=row_idx, column=6, value=r["retailer_code"]).border = thin_border
        ws.cell(row=row_idx, column=7, value=r["retailer_itop_number"]).border = thin_border
        ws.cell(row=row_idx, column=8, value=r["retailer_name"]).border = thin_border
        ws.cell(row=row_idx, column=9, value=r["amount"]).border = thin_border
        ws.cell(row=row_idx, column=10, value=r["report_type"]).border = thin_border

    for col_idx in range(1, ws.max_column + 1):
        col = ws[get_column_letter(col_idx)]
        max_len = max((len(str(c.value)) if c.value is not None else 0) for c in col)
        ws.column_dimensions[get_column_letter(col_idx)].width = min(max_len + 2, 40)

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    return Response(
        content=buf.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename=transactions_report.xlsx"},
    )