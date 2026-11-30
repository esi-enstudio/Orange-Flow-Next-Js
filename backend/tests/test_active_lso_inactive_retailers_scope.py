"""Active LSO: the inactive-retailer lists must cover every 0-6 Day bucket.

The "RSO Target vs Achievement / Retailer Count" table shows buckets for each
day from 0 to ``active_days - 1``. Clicking a row's "View Inactive Retailers"
button (and the house-wide download) must list all of those below-threshold
retailers. Near month end the old ``active_days - days_remaining`` lower bound
dropped the low-day buckets, so the list no longer matched the columns the
user clicked through from.
"""
from datetime import timedelta

from app.models.employee import Employee
from app.models.itopup_detail import ITopUpDetail
from app.models.retailer import Retailer
from app.services.active_lso_report_service import ActiveLsoReportService
from app.utils.timezone import now_naive

# Seven-day period ending today leaves one selling day remaining. With the
# default threshold of seven selling days the old lower bound was six, which
# excluded the 0-5 Day buckets the report table still displays.
TODAY = now_naive().date()
START = TODAY - timedelta(days=6)
END = TODAY
PRODUCT_VALUE = 100.0


async def _seed(db, house):
    rso = Employee(
        house_id=house.id,
        employee_name="RSO One",
        dms_code="R001",
        employee_id="RSO-001",
        employee_type="rso",
        status="Active",
        itop_number="1915270001",
    )
    db.add(rso)
    await db.commit()
    await db.refresh(rso)

    for days_sold in range(8):
        code = f"R-DAY-{days_sold}"
        retailer = Retailer(
            house_id=house.id,
            employee_id=rso.id,
            retailer_code=code,
            name=f"Retailer {code}",
            enabled="Yes",
        )
        db.add(retailer)
        await db.commit()
        await db.refresh(retailer)
        for offset in range(days_sold):
            db.add(
                ITopUpDetail(
                    house_id=house.id,
                    retailer_id=retailer.id,
                    report_type="C2S",
                    report_date=START + timedelta(days=offset),
                    daily_value=PRODUCT_VALUE,
                )
            )
    await db.commit()
    return rso


async def test_view_inactive_retailers_includes_all_day_buckets(db, house):
    rso = await _seed(db, house)
    service = ActiveLsoReportService(db, house.id, START, END)

    retailers = await service.get_inactive_retailers(rso.id)

    assert {r["retailer_code"]: r["days_sold"] for r in retailers} == {
        f"R-DAY-{n}": n for n in range(7)
    }


async def test_grouped_inactive_retailers_includes_all_day_buckets(db, house):
    await _seed(db, house)
    service = ActiveLsoReportService(db, house.id, START, END)

    groups = await service.get_all_inactive_retailers_grouped()

    assert len(groups) == 1
    assert {r["retailer_code"]: r["days_sold"] for r in groups[0]["retailers"]} == {
        f"R-DAY-{n}": n for n in range(7)
    }
