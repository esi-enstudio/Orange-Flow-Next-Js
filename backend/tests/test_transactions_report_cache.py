"""Caching for the daily transaction report.

The report is expensive (it aggregates every ``itopup_details`` row of a house
for the period), so the API serves it from Redis. These tests pin the two
properties the cache must have:

1. Keys are house- and filter-scoped, so a page cached for one house/period can
   never be served for another.
2. Every writer of ``itopup_details`` invalidates the affected house's entries
   after it commits, so the page never keeps showing data that was replaced.
"""

import fnmatch
from datetime import date
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import select

from app.models.house import House
from app.models.itopup_detail import ITopUpDetail
from app.models.retailer import Retailer
from app.models.role import Role
from app.models.user import User
from app.routers import reports, transactions
from app.routers.deps import get_current_user, get_db
from app.services import transactions_report_cache as report_cache
from app.services.Automation import dms_report_excel
from app.services.transactions_report_cache import (
    daily_cache_key,
    invalidate_transactions_report,
)


# --------------------------------------------------------------------- helpers


async def _admin_user(db, house) -> User:
    user = User(
        username="txn-report-tester",
        hashed_password="x",
        name="Txn Report Tester",
        status="Active",
    )
    user.roles.append(Role(name="admin"))
    user.houses.append(house)
    db.add(user)
    await db.commit()
    return user


def _client(db, user, router):
    app = FastAPI()
    app.include_router(router)

    async def override_db():
        yield db

    async def override_user():
        return user

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://testserver",
    )


def _fake_cache(monkeypatch):
    """Replace Redis with a dict that honours the glob patterns used by the app."""
    store: dict = {}

    async def fake_get(key):
        return store.get(key)

    async def fake_set(key, value, ttl=None):
        store[key] = value

    async def fake_delete(key):
        store.pop(key, None)

    async def fake_invalidate(pattern):
        for key in [k for k in store if fnmatch.fnmatchcase(k, pattern)]:
            store.pop(key, None)

    monkeypatch.setattr(report_cache.cache_service, "get", fake_get)
    monkeypatch.setattr(report_cache.cache_service, "set", fake_set)
    monkeypatch.setattr(report_cache.cache_service, "delete", fake_delete)
    monkeypatch.setattr(report_cache.cache_service, "invalidate_pattern", fake_invalidate)
    return store


async def _seed_transaction(db, house, value=500.0):
    retailer = Retailer(
        house_id=house.id,
        retailer_code="R001",
        name="Retailer One",
        enabled="Yes",
    )
    db.add(retailer)
    await db.commit()
    await db.refresh(retailer)

    detail = ITopUpDetail(
        house_id=house.id,
        retailer_id=retailer.id,
        report_type="C2C",
        report_date=date(2026, 12, 10),
        daily_value=value,
    )
    db.add(detail)
    await db.commit()
    await db.refresh(detail)
    return detail


# ------------------------------------------------------------------ cache keys


def test_cache_key_is_house_and_filter_scoped():
    base = dict(
        house_id=1,
        report_type="C2C",
        start_date=date(2026, 12, 1),
        end_date=date(2026, 12, 10),
        rso_id=None,
        retailer_id=None,
        page=1,
        per_page=15,
    )
    key = daily_cache_key(**base)

    assert key.startswith("transactions_report:daily:1:")
    assert key != daily_cache_key(**{**base, "house_id": 2})
    assert key != daily_cache_key(**{**base, "page": 2})
    assert key != daily_cache_key(**{**base, "report_type": "C2S"})
    assert key != daily_cache_key(**{**base, "rso_id": 7})
    # A missing filter keeps its slot, so the house id never shifts position.
    assert key.split(":")[2] == "1"


async def test_invalidation_is_scoped_to_the_given_houses(monkeypatch):
    patterns: list[str] = []

    async def record(pattern):
        patterns.append(pattern)

    monkeypatch.setattr(report_cache.cache_service, "invalidate_pattern", record)

    await invalidate_transactions_report({3, 4})
    assert patterns == [
        "transactions_report:*:3:*",
        "transactions_report:*:4:*",
    ]

    await invalidate_transactions_report()
    assert patterns[-1] == "transactions_report:*"


# ------------------------------------------------------------------- API cache


async def test_report_served_from_cache_until_invalidated(db, house, monkeypatch):
    store = _fake_cache(monkeypatch)
    user = await _admin_user(db, house)
    detail = await _seed_transaction(db, house, value=500.0)

    async with _client(db, user, transactions.router) as client:
        params = {
            "report_type": "C2C",
            "start_date": "2026-12-01",
            "end_date": "2026-12-31",
            "house_id": house.id,
            "page": 1,
            "per_page": 15,
        }
        first = await client.get(
            "/api/reports/transactions",
            params=params,
            headers={"X-House-ID": str(house.id)},
        )
        assert first.status_code == 200
        assert first.json()["summary"]["total_value"] == 500.0
        assert any(
            key.startswith(f"transactions_report:daily:{house.id}:") for key in store
        )

        # The database changes, but the cached page is still what the API returns.
        detail.daily_value = 900.0
        await db.commit()

        second = await client.get(
            "/api/reports/transactions",
            params=params,
            headers={"X-House-ID": str(house.id)},
        )
        assert second.json()["summary"]["total_value"] == 500.0

        # A writer invalidates the house's entries, so the next read is fresh.
        await invalidate_transactions_report([house.id])

        third = await client.get(
            "/api/reports/transactions",
            params=params,
            headers={"X-House-ID": str(house.id)},
        )
        assert third.json()["summary"]["total_value"] == 900.0


async def test_truncate_endpoint_invalidates_house_cache(db, house, monkeypatch):
    _fake_cache(monkeypatch)
    user = await _admin_user(db, house)
    await _seed_transaction(db, house)

    patterns: list[str] = []

    async def record(pattern):
        patterns.append(pattern)

    monkeypatch.setattr(report_cache.cache_service, "invalidate_pattern", record)

    async with _client(db, user, reports.router) as client:
        response = await client.delete(
            "/api/itopup-details/truncate",
            params={"house_id": house.id},
            headers={"X-House-ID": str(house.id)},
        )

    assert response.status_code == 200
    assert patterns == [f"transactions_report:*:{house.id}:*"]
    remaining = (
        await db.execute(select(ITopUpDetail).where(ITopUpDetail.house_id == house.id))
    ).scalars().all()
    assert remaining == []


# ------------------------------------------------------------------ write path


async def test_dms_import_invalidates_after_commit(tmp_path, monkeypatch):
    """The import path is the source of the daily numbers, so it must reset the cache."""
    import pandas as pd

    file_path = tmp_path / "dms.xlsx"
    pd.DataFrame(
        [
            {
                "DISTRIBUTORCODE": "H001",
                "RETAILER_CODE": "R001",
                "01-Dec-26": "750",
            }
        ]
    ).to_excel(file_path, index=False)

    house_row = SimpleNamespace(code="H001", id=11)
    retailer_row = SimpleNamespace(retailer_code="R001", id=99)

    class FakeResult:
        def __init__(self, rows):
            self._rows = rows

        def all(self):
            return self._rows

    class FakeSession:
        def __init__(self):
            self.commits = 0
            self.calls = 0

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def execute(self, statement, params=None):
            self.calls += 1
            if self.calls == 1:
                return FakeResult([house_row])
            if self.calls == 2:
                return FakeResult([retailer_row])
            return FakeResult([])

        async def commit(self):
            self.commits += 1

    session = FakeSession()
    invalidated: list[set] = []

    async def record(house_ids):
        assert session.commits == 1, "cache must be cleared only after the commit"
        invalidated.append(set(house_ids))

    monkeypatch.setattr(dms_report_excel, "async_session", lambda: session)
    monkeypatch.setattr(dms_report_excel, "invalidate_transactions_report", record)

    count, error = await dms_report_excel.process_dms_report_excel(
        str(file_path), "C2C"
    )

    assert error is None
    assert count == 1
    assert invalidated == [{11}]
