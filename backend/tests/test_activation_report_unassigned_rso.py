"""Activation Report: an RSO who owns no retailer has zero achievement.

The RSO scope is "the retailers owned by this employee". An empty ownership
set must mean "nothing to count", not "do not filter" - otherwise an RSO with
no retailer and no assisted code shows the whole house's activation total
(58 in RYZBRB01 instead of 0).
"""
from datetime import date
from unittest.mock import AsyncMock, patch

from app.models.activation import Activation
from app.models.employee import Employee
from app.models.retailer import Retailer
from app.services.activation_report_service import ActivationReportService

REPORT_TODAY = date(2026, 12, 3)


async def test_rso_without_retailer_or_assisted_code_has_zero_achievement(db, house):
    assigned = Employee(
        house_id=house.id, employee_name="Assigned RSO", dms_code="RS000001",
        employee_type="rso", status="Active",
    )
    unassigned = Employee(
        house_id=house.id, employee_name="Unassigned RSO", dms_code="RS061940",
        employee_type="rso", status="Active",
    )
    db.add_all([assigned, unassigned])
    await db.commit()
    await db.refresh(assigned)
    await db.refresh(unassigned)

    shop = Retailer(
        house_id=house.id, retailer_code="R000001", name="Assigned Shop",
        employee_id=assigned.id,
    )
    db.add(shop)
    await db.commit()
    await db.refresh(shop)

    db.add_all([
        Activation(
            house_id=house.id, retailer_id=shop.id, employee_id=assigned.id,
            activation_date=date(2026, 12, 1), retailer_code="R000001",
            retailer_name="Assigned Shop", sim_no="SIM-1",
        ),
        Activation(
            house_id=house.id, retailer_id=shop.id, employee_id=assigned.id,
            activation_date=date(2026, 12, 2), retailer_code="R000001",
            retailer_name="Assigned Shop", sim_no="SIM-2",
        ),
    ])
    await db.commit()

    with patch(
        "app.services.activation_report_service.get_effective_rule_conditions",
        new=AsyncMock(return_value={}),
    ):
        svc = ActivationReportService(db, house_id=house.id, month=12, year=2026)
        svc.today = REPORT_TODAY
        rows = {r["id"]: r for r in await svc.get_rso_performance()}

    # The owner of the two activations keeps them.
    assert rows[assigned.id]["achievement"] == 2
    assert rows[assigned.id]["market_activation"] == 2

    # No retailer and no assisted code: nothing belongs to this RSO.
    assert rows[unassigned.id]["achievement"] == 0
    assert rows[unassigned.id]["market_activation"] == 0
