"""Cache plumbing for the daily transaction report.

The report aggregates the whole ``itopup_details`` table for a house and
period, so recomputing it on every page load is expensive. The response is
cached in Redis and every writer of ``itopup_details`` invalidates the affected
house's entries right after it commits, so the page never shows data older than
the last import or truncate. The TTL is only a safety net for writes that
bypass the application (raw SQL, restore points); freshness is kept by
invalidation, not by expiry.

Keys are always house-scoped (``transactions_report:daily:<house_id>:...``), so
one tenant's cached report can never be served to another even though the
report itself carries no per-user data scope.
"""

from datetime import date
from typing import Iterable, Optional

from app.services.cache_service import cache_service

CACHE_PREFIX = "transactions_report"
CACHE_TTL = 120


def _segment(value: object) -> str:
    """Render one cache-key segment.

    ``None``/empty never collapse into the neighbouring segment, so the house id
    always sits at a fixed position and the invalidation pattern stays exact.
    """
    if value is None or value == "":
        return "-"
    return str(value)


def daily_cache_key(
    *,
    house_id: Optional[int],
    report_type: Optional[str],
    start_date: Optional[date],
    end_date: Optional[date],
    rso_id: Optional[int],
    retailer_id: Optional[int],
    page: int,
    per_page: int,
) -> str:
    return ":".join(
        [
            CACHE_PREFIX,
            "daily",
            _segment(house_id),
            _segment(report_type),
            _segment(start_date),
            _segment(end_date),
            _segment(rso_id),
            _segment(retailer_id),
            _segment(page),
            _segment(per_page),
        ]
    )


async def invalidate_transactions_report(
    house_ids: Optional[Iterable[int]] = None,
) -> None:
    """Drop cached daily reports.

    ``house_ids=None`` clears every house (a schema-wide write). Passing the
    affected house ids keeps the other tenants' caches warm.
    """
    if house_ids is None:
        await cache_service.invalidate_pattern(f"{CACHE_PREFIX}:*")
        return
    ids = sorted({int(house_id) for house_id in house_ids if house_id is not None})
    if not ids:
        return
    for house_id in ids:
        await cache_service.invalidate_pattern(f"{CACHE_PREFIX}:*:{house_id}:*")
