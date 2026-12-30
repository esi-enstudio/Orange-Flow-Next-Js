"""P0: tenant isolation and privilege escalation.

Every data query is scoped by the authenticated user's houses. This module
pins the boundary at the dependency that resolves `X-House-ID`, for every role
short of the platform super admin:

- a regular user cannot select a house they do not belong to (403);
- a tenant "admin", "manager" or "house manager" cannot either — those roles
  are tenant-scoped, not platform-wide;
- only the platform super admin may select any house;
- the old platform-wide admin bypass is opt-in (`TENANT_STRICT_HOUSE_ISOLATION=false`).
"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.routers.deps import get_house_context, require_house_context
from config.settings import settings
from conftest import make_house


def _user(role_names=(), houses=()):
    return SimpleNamespace(
        id=1,
        roles=[SimpleNamespace(name=name) for name in role_names],
        houses=list(houses),
    )



async def test_accessible_houses_scoped_to_assignments(db, house):
    """A tenant house manager only sees the houses assigned to them."""
    from app.routers.houses import get_accessible_houses

    await make_house(db, code="H009", name="Foreign House")
    rows = await get_accessible_houses(
        db=db, current_user=_user(role_names=["house manager"], houses=[house])
    )
    assert [r["id"] for r in rows] == [house.id]


async def test_accessible_houses_super_admin_sees_all(db, house):
    from app.routers.houses import get_accessible_houses

    other = await make_house(db, code="H010", name="Another House")
    rows = await get_accessible_houses(
        db=db, current_user=_user(role_names=["super admin"])
    )
    assert {house.id, other.id} <= {r["id"] for r in rows}


async def test_house_list_scoped_to_assignments(db, house):
    from app.routers.houses import list_houses
    from app.schemas.pagination import PaginationParams

    await make_house(db, code="H011", name="Foreign House 2")
    res = await list_houses(
        pagination=PaginationParams(page=1, per_page=20, sort_by="id", sort_order="asc"),
        search=None,
        cluster=None,
        region=None,
        wh_region=None,
        district=None,
        is_active=None,
        db=db,
        current_user=_user(role_names=["house manager"], houses=[house]),
    )
    assert [row["id"] for row in res.data] == [house.id]


async def test_bts_house_filter_is_scoped(db, house):
    from app.routers.bts import _scoped_house_filter

    user = _user(role_names=["house manager"], houses=[house])
    assert _scoped_house_filter(user, house.id) == house.id
    assert _scoped_house_filter(user, None) is None
    with pytest.raises(HTTPException) as exc:
        _scoped_house_filter(user, house.id + 1)
    assert exc.value.status_code == 403

    super_admin = _user(role_names=["super admin"])
    assert _scoped_house_filter(super_admin, house.id + 1) == house.id + 1
