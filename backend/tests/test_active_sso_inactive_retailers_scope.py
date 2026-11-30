"""Active SSO: the inactive-retailer lists must cover the 0 GA and 1 GA buckets.

The "RSO Target vs Achievement / Retailer Count" table shows a 0 GA and a 1 GA
column. Clicking a row's "View Inactive Retailers" button (and the house-wide
download) must list every below-threshold retailer — including those with zero
activations. Near month end the old ``threshold - days_remaining`` lower bound
dropped the 0 GA bucket, so the modal showed 1 GA retailers only.
"""
from datetime import timedelta

from app.models.activation import Activation
from app.models.employee import Employee
from app.models.retailer import Retailer
from app.services.active_sso_report_service import ActiveSsoReportService
from app.utils.timezone import now_naive

# A two-day period ending today leaves exactly one day remaining. With the
# default threshold of 2 the old lower bound was 1, which excluded 0 GA.
TODAY = now_naive().date()
START = TODAY - timedelta(days=1)
END = TODAY
PRODUCT = "SIM-001"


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

    retailers = {}
    for code, activations in (("R-ZERO", 0), ("R-ONE", 1), ("R-ACH", 2)):
        retailer = Retailer(
            house_id=house.id,
            employee_id=rso.id,
            retailer_code=code,
            name=f"Retailer {code}",
            enabled="Yes",
            sim_seller="Yes",
        )
        db.add(retailer)
        await db.commit()
        await db.refresh(retailer)
        retailers[code] = retailer
        for i in range(activations):
            db.add(
                Activation(
                    house_id=house.id,
                    retailer_id=retailer.id,
                    retailer_code=code,
                    activation_date=START,
                    product_code=PRODUCT,
                    sim_no=f"{code}-{i}",
                )
            )
    await db.commit()
    return rso


async def test_view_inactive_retailers_includes_zero_and_one_ga(db, house):
    rso = await _seed(db, house)
    service = ActiveSsoReportService(db, house.id, START, END)

    retailers = await service.get_inactive_retailers(rso.id)

    assert {r["retailer_code"]: r["activations_done"] for r in retailers} == {
        "R-ZERO": 0,
        "R-ONE": 1,
    }


async def test_grouped_inactive_retailers_includes_zero_and_one_ga(db, house):
    await _seed(db, house)
    service = ActiveSsoReportService(db, house.id, START, END)

    groups = await service.get_all_inactive_retailers_grouped()

    assert len(groups) == 1
    assert {r["retailer_code"]: r["activations_done"] for r in groups[0]["retailers"]} == {
        "R-ZERO": 0,
        "R-ONE": 1,
    }
