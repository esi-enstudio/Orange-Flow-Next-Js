import logging
from datetime import date, datetime
from typing import Optional, Sequence

from sqlalchemy import select, func, and_, or_, cast, String, case
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from app.models.itopup_detail import ITopUpDetail
from app.models.retailer import Retailer
from app.models.employee import Employee
from app.models.house import House
from app.models.route import RetailerRoute, Route
from app.models.user import User

logger = logging.getLogger("app.services.TransactionReport")

VALID_REPORT_TYPES = ("C2C", "C2S", "Balance")


def non_zero_value_condition():
    """SQL condition keeping only rows where a transaction actually happened.

    A 0 (or NULL) amount means the retailer did not transact in that period, so
    such rows must not show up in the records, the daily counts, the trend or the
    export. The threshold report intentionally keeps them — it measures how many
    retailers stay at or below a limit.
    """
    return func.coalesce(ITopUpDetail.daily_value, 0) != 0


def parse_date(value: Optional[str], field: str) -> Optional[date]:
    if not value:
        return None
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except ValueError:
        raise ValueError(f"Invalid {field} format (use YYYY-MM-DD)")


class TransactionReportService:
    def __init__(
        self,
        db: AsyncSession,
        house_id: Optional[int],
        report_type: Optional[str] = None,
        start_date: Optional[date] = None,
        end_date: Optional[date] = None,
        rso_id: Optional[int] = None,
        retailer_id: Optional[int] = None,
    ):
        self.db = db
        self.house_id = house_id
        self.report_type = report_type if report_type in VALID_REPORT_TYPES else None
        self.start_date = start_date
        self.end_date = end_date
        self.rso_id = rso_id
        self.retailer_id = retailer_id

    def _build_filters(self) -> list:
        conditions = [non_zero_value_condition()]
        if self.house_id:
            conditions.append(ITopUpDetail.house_id == self.house_id)
        if self.report_type:
            conditions.append(ITopUpDetail.report_type == self.report_type)
        if self.start_date:
            conditions.append(ITopUpDetail.report_date >= self.start_date)
        if self.end_date:
            conditions.append(ITopUpDetail.report_date <= self.end_date)
        if self.retailer_id:
            conditions.append(ITopUpDetail.retailer_id == self.retailer_id)
        elif self.rso_id:
            conditions.append(ITopUpDetail.retailer.has(Retailer.employee_id == self.rso_id))
        return conditions

    async def get_summary(self) -> dict:
        conditions = self._build_filters()
        base = select(
            func.coalesce(func.sum(ITopUpDetail.daily_value), 0),
            func.count(ITopUpDetail.id),
            func.count(func.distinct(ITopUpDetail.retailer_id)),
            func.count(func.distinct(ITopUpDetail.report_date)),
        ).select_from(ITopUpDetail)
        if conditions:
            base = base.where(and_(*conditions))
        res = await self.db.execute(base)
        total_value, total_records, active_retailers, active_days = res.one()

        total_value = float(total_value or 0)
        total_records = int(total_records or 0)
        active_retailers = int(active_retailers or 0)
        active_days = int(active_days or 0)

        daily_average = round(total_value / active_days, 2) if active_days else 0
        return {
            "total_value": total_value,
            "total_records": total_records,
            "active_days": active_days,
            "active_retailers": active_retailers,
            "daily_average": daily_average,
        }

    async def get_enabled_retailer_count(self) -> Optional[int]:
        """Total enabled retailers owned by the selected RSO in the active house.

        The Daily Transactions table renders "active / total" in its Retailers
        column, so the frontend needs the RSO's full enabled retailer base — which
        is independent of the chosen date range and report type. Returns None when
        the report is not narrowed down to a single RSO.
        """
        if not self.rso_id or self.retailer_id:
            return None
        query = (
            select(func.count(Retailer.id))
            .select_from(Retailer)
            .where(
                Retailer.employee_id == self.rso_id,
                Retailer.enabled.ilike("y%"),
            )
        )
        if self.house_id:
            query = query.where(Retailer.house_id == self.house_id)
        return int((await self.db.execute(query)).scalar() or 0)

    async def get_daily_groups(
        self, page: int = 1, per_page: int = 20
    ) -> tuple[list[dict], int]:
        conditions = self._build_filters()

        count_query = select(func.count(func.distinct(ITopUpDetail.report_date))).select_from(ITopUpDetail)
        if conditions:
            count_query = count_query.where(and_(*conditions))
        count_res = await self.db.execute(count_query)
        total = int(count_res.scalar() or 0)

        rows_query = (
            select(
                ITopUpDetail.report_date,
                func.coalesce(func.sum(ITopUpDetail.daily_value), 0),
                func.count(ITopUpDetail.id),
                func.count(func.distinct(ITopUpDetail.retailer_id)),
            )
            .select_from(ITopUpDetail)
            .group_by(ITopUpDetail.report_date)
            .order_by(ITopUpDetail.report_date.desc())
        )
        if conditions:
            rows_query = rows_query.where(and_(*conditions))

        offset = (page - 1) * per_page
        rows_result = await self.db.execute(rows_query.offset(offset).limit(per_page))
        rows = rows_result.all()

        groups: list[dict] = []
        if rows:
            date_list = [r[0] for r in rows]
            detail_query = (
                select(
                    ITopUpDetail.report_date,
                    ITopUpDetail.retailer_id,
                    Retailer.retailer_code,
                    Retailer.name,
                    Retailer.itop_number,
                    ITopUpDetail.daily_value,
                )
                .join(Retailer, ITopUpDetail.retailer_id == Retailer.id)
                .where(ITopUpDetail.report_date.in_(date_list))
                .where(non_zero_value_condition())
                .order_by(ITopUpDetail.report_date.desc(), Retailer.name.asc())
            )
            if self.house_id:
                detail_query = detail_query.where(ITopUpDetail.house_id == self.house_id)
            if self.report_type:
                detail_query = detail_query.where(ITopUpDetail.report_type == self.report_type)
            if self.retailer_id:
                detail_query = detail_query.where(ITopUpDetail.retailer_id == self.retailer_id)
            elif self.rso_id:
                detail_query = detail_query.where(Retailer.employee_id == self.rso_id)
            detail_res = await self.db.execute(detail_query)
            detail_rows = detail_res.all()

            retailer_ids = sorted({r_id for _, r_id, *_ in detail_rows if r_id is not None})
            route_map = await self._get_active_routes_for_retailers(retailer_ids)

            detail_map: dict = {}
            for d_date, r_id, r_code, r_name, itop, value in detail_rows:
                key = d_date.isoformat()
                route = route_map.get(r_id) or {}
                detail_map.setdefault(key, []).append(
                    {
                        "retailer_id": r_id,
                        "retailer_code": r_code or "",
                        "retailer_name": r_name or "",
                        "itop_number": itop or "",
                        "route_code": route.get("code", ""),
                        "route_name": route.get("name", ""),
                        "value": float(value or 0),
                    }
                )

            for r_date, total_value, record_count, retailer_count in rows:
                key = r_date.isoformat()
                groups.append(
                    {
                        "date": key,
                        "total_value": float(total_value or 0),
                        "record_count": int(record_count or 0),
                        "retailer_count": int(retailer_count or 0),
                        "retailers": detail_map.get(key, []),
                    }
                )

        return groups, total

    async def get_daily_trend(self) -> list[dict]:
        conditions = self._build_filters()
        query = (
            select(
                ITopUpDetail.report_date,
                func.coalesce(func.sum(ITopUpDetail.daily_value), 0),
                func.count(ITopUpDetail.id),
            )
            .select_from(ITopUpDetail)
            .group_by(ITopUpDetail.report_date)
            .order_by(ITopUpDetail.report_date.asc())
        )
        if conditions:
            query = query.where(and_(*conditions))
        res = await self.db.execute(query)
        return [
            {
                "date": r[0].isoformat(),
                "value": float(r[1] or 0),
                "count": int(r[2] or 0),
            }
            for r in res.all()
        ]

    async def _get_active_routes_for_retailers(self, retailer_ids: list[int]) -> dict[int, dict[str, str]]:
        """Return the primary active route (code/name) per retailer.

        A retailer may have multiple active route links; we prefer the primary one,
        then fall back to the lowest route code for deterministic display.
        """
        if not retailer_ids:
            return {}

        query = (
            select(
                RetailerRoute.retailer_id,
                Route.code,
                Route.name,
                RetailerRoute.is_primary,
            )
            .join(Route, RetailerRoute.route_id == Route.id)
            .where(
                RetailerRoute.retailer_id.in_(retailer_ids),
                RetailerRoute.status == "active",
                Route.is_deleted.is_(False),
            )
            .order_by(
                RetailerRoute.retailer_id.asc(),
                RetailerRoute.is_primary.desc(),
                Route.code.asc(),
            )
        )
        res = await self.db.execute(query)
        route_map: dict[int, dict[str, str]] = {}
        for retailer_id, code, name, _is_primary in res.all():
            if retailer_id in route_map:
                continue
            route_map[int(retailer_id)] = {
                "code": code or "",
                "name": name or "",
            }
        return route_map

    async def get_entities(self, entity_type: str, search: Optional[str], limit: int = 50) -> list[dict]:
        p = f"%{search}%" if search else None
        if entity_type == "retailer":
            query = select(Retailer).options(
                joinedload(Retailer.employee).joinedload(Employee.user)
            ).where(
                Retailer.house_id == self.house_id,
                Retailer.enabled.ilike("y%"),
            )
            # Offer only retailers that actually transacted in the selected period
            # and report type — the picker must match what the report can show.
            txn_conditions = self._build_filters()
            if txn_conditions:
                query = query.where(
                    Retailer.id.in_(
                        select(ITopUpDetail.retailer_id).where(and_(*txn_conditions))
                    )
                )
            if p:
                query = query.where(
                    or_(
                        Retailer.retailer_code.ilike(p),
                        Retailer.name.ilike(p),
                        Retailer.itop_number.ilike(p),
                    )
                )
            res = await self.db.execute(query.order_by(Retailer.name.asc()).limit(limit))
            retailers = res.scalars().all()
            return [
                {
                    "id": r.id,
                    "code": r.retailer_code,
                    "name": r.name,
                    "itop_number": r.itop_number or "",
                    "rso_name": (
                        (r.employee.employee_name or r.employee.dms_code or "")
                        if r.employee else ""
                    ),
                    "rso_itop_number": r.employee.itop_number if r.employee and r.employee.itop_number else "",
                }
                for r in retailers
            ]
        query = select(Employee).options(joinedload(Employee.user)).where(
            Employee.employee_type == "rso",
            Employee.status == "Active",
        )
        if self.house_id:
            query = query.where(Employee.house_id == self.house_id)
        if p:
            query = query.where(
                or_(
                    Employee.dms_code.ilike(p),
                    Employee.itop_number.ilike(p),
                    Employee.employee_name.ilike(p),
                )
            )
        res = await self.db.execute(query.order_by(Employee.dms_code.asc()).limit(limit))
        employees = res.scalars().all()
        return [
            {
                "id": e.id,
                "code": e.dms_code or "",
                "name": e.employee_name or e.dms_code or f"#{e.id}",
                "itop_number": e.itop_number or "",
            }
            for e in employees
        ]

    async def get_threshold_retailers(
        self,
        report_types: list[str],
        amounts: dict[str, float],
        search: Optional[str] = None,
        page: int = 1,
        per_page: int = 20,
        rso_id: Optional[int] = None,
    ) -> tuple[list[dict], int]:
        """Retailers whose total transaction value for EVERY selected type is at or below
        that type's own threshold (AND semantics).

        Only enabled (enabled ILIKE 'y%') retailers in the house are considered. Retailers
        with no rows at all for a selected type are treated as 0, so zero-transaction
        retailers are included when the threshold is 0.
        """
        types = [rt for rt in report_types if rt in VALID_REPORT_TYPES]
        if not types:
            return [], 0
        type_thresholds = {rt: max(float(amounts.get(rt, 0) or 0), 0) for rt in types}

        p = f"%{search}%" if search else None

        def _type_sum(rt: str):
            return func.coalesce(
                func.sum(case((ITopUpDetail.report_type == rt, ITopUpDetail.daily_value), else_=None)),
                0,
            )

        where_conds = [
            Retailer.house_id == self.house_id,
            Retailer.enabled.ilike("y%"),
        ]
        if rso_id:
            where_conds.append(Retailer.employee_id == rso_id)

        join_conds = [
            ITopUpDetail.retailer_id == Retailer.id,
            ITopUpDetail.house_id == self.house_id,
            ITopUpDetail.report_type.in_(types),
        ]
        if self.start_date:
            join_conds.append(ITopUpDetail.report_date >= self.start_date)
        if self.end_date:
            join_conds.append(ITopUpDetail.report_date <= self.end_date)

        total_expr = func.coalesce(func.sum(ITopUpDetail.daily_value), 0)

        query = (
            select(
                Retailer.id,
                Retailer.retailer_code,
                Retailer.name,
                Retailer.itop_number,
                Employee.employee_name,
                Employee.dms_code,
                Employee.itop_number,
                *[_type_sum(rt) for rt in types],
                func.count(ITopUpDetail.id),
                func.count(func.distinct(ITopUpDetail.report_date)),
                total_expr,
            )
            .select_from(Retailer)
            .outerjoin(ITopUpDetail, and_(*join_conds))
            .outerjoin(Employee, Retailer.employee_id == Employee.id)
            .where(and_(*where_conds))
            .group_by(
                Retailer.id,
                Retailer.retailer_code,
                Retailer.name,
                Retailer.itop_number,
                Employee.employee_name,
                Employee.dms_code,
                Employee.itop_number,
            )
            .having(and_(*[_type_sum(rt) <= type_thresholds[rt] for rt in types]))
        )
        if p:
            query = query.where(
                or_(
                    Retailer.retailer_code.ilike(p),
                    Retailer.name.ilike(p),
                    Retailer.itop_number.ilike(p),
                )
            )

        count_q = select(func.count()).select_from(query.subquery())
        total = int((await self.db.execute(count_q)).scalar() or 0)

        offset = (page - 1) * per_page
        query = query.order_by(total_expr.asc(), Retailer.name.asc()).offset(offset).limit(per_page)
        res = await self.db.execute(query)
        rows = res.all()

        # Retailer's latest available Balance value (most recent report_date), used as the
        # common "Balance" column at the end of the report. Independent of the date range.
        balance_map: dict[int, float] = {}
        page_ids = [row[0] for row in rows if row[0] is not None]
        if page_ids:
            latest_balance = (
                select(
                    ITopUpDetail.retailer_id.label("retailer_id"),
                    func.max(ITopUpDetail.report_date).label("max_date"),
                )
                .where(
                    ITopUpDetail.retailer_id.in_(page_ids),
                    ITopUpDetail.report_type == "Balance",
                )
                .group_by(ITopUpDetail.retailer_id)
                .subquery()
            )
            balance_q = select(ITopUpDetail.retailer_id, ITopUpDetail.daily_value).join(
                latest_balance,
                and_(
                    ITopUpDetail.retailer_id == latest_balance.c.retailer_id,
                    ITopUpDetail.report_date == latest_balance.c.max_date,
                    ITopUpDetail.report_type == "Balance",
                ),
            )
            if self.house_id:
                balance_q = balance_q.where(ITopUpDetail.house_id == self.house_id)
            balance_res = await self.db.execute(balance_q)
            balance_map = {r_id: float(val or 0) for r_id, val in balance_res.all()}

        results = []
        for row in rows:
            n = 7 + len(types)
            results.append(
                {
                    "retailer_id": row[0],
                    "retailer_code": row[1] or "",
                    "retailer_name": row[2] or "",
                    "itop_number": row[3] or "",
                    "rso_name": row[4] or "",
                    "rso_dms_code": row[5] or "",
                    "rso_itop_number": row[6] or "",
                    "type_totals": {rt: float(row[7 + i] or 0) for i, rt in enumerate(types)},
                    "record_count": int(row[n] or 0),
                    "active_days": int(row[n + 1] or 0),
                    "total_value": float(row[n + 2] or 0),
                    "balance": balance_map.get(row[0], 0.0),
                }
            )
        return results, total

    async def get_export_rows(self, limit: int = 20000) -> list[dict]:
        conditions = self._build_filters()
        query = (
            select(
                House.code,
                ITopUpDetail.report_date,
                func.coalesce(Employee.employee_name, Employee.dms_code, "").label("rso_name"),
                Employee.dms_code,
                Employee.itop_number,
                Retailer.retailer_code,
                Retailer.itop_number,
                Retailer.name,
                ITopUpDetail.daily_value,
                ITopUpDetail.report_type,
            )
            .join(House, ITopUpDetail.house_id == House.id)
            .outerjoin(Retailer, ITopUpDetail.retailer_id == Retailer.id)
            .outerjoin(Employee, Retailer.employee_id == Employee.id)
            .order_by(ITopUpDetail.report_date.desc(), Retailer.name.asc())
        )
        if conditions:
            query = query.where(and_(*conditions))
        res = await self.db.execute(query.limit(limit))
        return [
            {
                "house_code": r[0] or "",
                "date": r[1].strftime("%d %b %Y") if r[1] else "",
                "rso_name": r[2] or "-",
                "rso_dms_code": r[3] or "",
                "rso_itop_number": r[4] or "",
                "retailer_code": r[5] or "",
                "retailer_itop_number": r[6] or "",
                "retailer_name": r[7] or "",
                "amount": float(r[8] or 0),
                "report_type": r[9] or "",
            }
            for r in res.all()
        ]