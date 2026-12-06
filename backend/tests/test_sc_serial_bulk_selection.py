"""Bulk selection (filter based) delete/update for scratch card serials.

Regression cover for the live bug where "Select all matching" + Delete sent
224k IDs in one request: the body was ~1.6 MB and the SQL `IN (...)` clause
exceeded asyncpg's 32767 bind-parameter limit, so every large bulk delete
failed.
"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, text

from app.models.scratch_card_serial import ScratchCardSerial
from app.routers import scratch_card_serials as serial_router
from app.routers.scratch_card_serials import (
    batch_update_serials,
    bulk_delete_serials,
    bulk_permanent_delete,
    select_all_serials,
)
from app.schemas.scratch_card_serial import (
    BatchSerialUpdate,
    SerialSelection,
    SerialSelectionFilter,
)


def _user(house_ids=(1,), admin=False):
    roles = [SimpleNamespace(name="tester")] if not admin else [SimpleNamespace(name="admin")]
    return SimpleNamespace(
        id=1,
        name="Tester",
        roles=roles,
        houses=[SimpleNamespace(id=house_id) for house_id in house_ids],
    )


async def _insert_serials(db, rows):
    """rows: (id, house_id, serial_number, status)."""
    values = ", ".join(
        f"({row[0]}, {row[1]}, 1, '{row[2]}', '{row[3]}')" for row in rows
    )
    await db.execute(
        text(
            "INSERT INTO scratch_card_serials "
            "(id, house_id, product_id, serial_number, status) "
            f"VALUES {values}"
        )
    )


async def _remaining_ids(db):
    result = await db.execute(select(ScratchCardSerial.id).order_by(ScratchCardSerial.id))
    return result.scalars().all()


@pytest.mark.asyncio
async def test_bulk_delete_by_filter_only_matches_rows_in_house_scope(db):
    await _insert_serials(
        db,
        [
            (1, 1, "used-1", "used"),
            (2, 1, "used-2", "used"),
            (3, 1, "available-1", "available"),
            (4, 2, "used-other-house", "used"),
        ],
    )
    user = _user(house_ids=(1,))

    result = await bulk_delete_serials(
        payload=SerialSelection(filter=SerialSelectionFilter(status="used")),
        house_context=1,
        db=db,
        current_user=user,
    )

    assert result["data"]["count"] == 2
    assert await _remaining_ids(db) == [3, 4]


@pytest.mark.asyncio
async def test_bulk_delete_by_filter_without_header_stays_inside_user_houses(db):
    await _insert_serials(
        db,
        [
            (1, 1, "used-1", "used"),
            (2, 2, "used-2", "used"),
        ],
    )
    user = _user(house_ids=(1,))

    result = await bulk_delete_serials(
        payload=SerialSelection(filter=SerialSelectionFilter(status="used")),
        house_context=None,
        db=db,
        current_user=user,
    )

    assert result["data"]["count"] == 1
    assert await _remaining_ids(db) == [2]


@pytest.mark.asyncio
async def test_bulk_delete_by_filter_honours_excluded_ids(db):
    await _insert_serials(
        db,
        [
            (1, 1, "used-1", "used"),
            (2, 1, "used-2", "used"),
        ],
    )

    result = await bulk_delete_serials(
        payload=SerialSelection(
            filter=SerialSelectionFilter(status="used"),
            exclude_ids=[1],
        ),
        house_context=1,
        db=db,
        current_user=_user(),
    )

    assert result["data"]["count"] == 1
    assert await _remaining_ids(db) == [1]


@pytest.mark.asyncio
async def test_bulk_delete_by_filter_search_uses_same_exact_match_as_select_all(db):
    await _insert_serials(
        db,
        [
            (1, 1, "111", "used"),
            (2, 1, "1110", "used"),
        ],
    )

    await bulk_delete_serials(
        payload=SerialSelection(filter=SerialSelectionFilter(search="111")),
        house_context=1,
        db=db,
        current_user=_user(),
    )

    assert await _remaining_ids(db) == [2]


@pytest.mark.asyncio
async def test_explicit_ids_are_deleted_in_chunks(db, monkeypatch):
    monkeypatch.setattr(serial_router, "_BULK_CHUNK_SIZE", 3)
    await _insert_serials(
        db,
        [(i, 1, f"serial-{i}", "used") for i in range(1, 11)],
    )

    result = await bulk_delete_serials(
        payload=list(range(1, 11)),
        house_context=1,
        db=db,
        current_user=_user(),
    )

    assert result["data"]["count"] == 10
    total = (await db.execute(select(func.count()).select_from(ScratchCardSerial))).scalar()
    assert total == 0


@pytest.mark.asyncio
async def test_explicit_ids_above_limit_are_rejected(db, monkeypatch):
    monkeypatch.setattr(serial_router, "_MAX_EXPLICIT_IDS", 5)

    with pytest.raises(HTTPException) as exc:
        await bulk_delete_serials(
            payload=list(range(1, 7)),
            house_context=1,
            db=db,
            current_user=_user(),
        )

    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_explicit_ids_from_another_house_are_rejected(db):
    await _insert_serials(db, [(1, 2, "foreign", "used")])

    with pytest.raises(HTTPException) as exc:
        await bulk_delete_serials(
            payload=[1],
            house_context=1,
            db=db,
            current_user=_user(house_ids=(1,)),
        )

    assert exc.value.status_code == 403
    assert await _remaining_ids(db) == [1]


@pytest.mark.asyncio
async def test_filter_selection_rejects_too_many_excluded_ids(db, monkeypatch):
    monkeypatch.setattr(serial_router, "_MAX_EXPLICIT_IDS", 3)

    with pytest.raises(HTTPException) as exc:
        await bulk_delete_serials(
            payload=SerialSelection(
                filter=SerialSelectionFilter(),
                exclude_ids=[1, 2, 3, 4],
            ),
            house_context=1,
            db=db,
            current_user=_user(),
        )

    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_bulk_permanent_delete_by_filter_only_deletes_used_serials(db):
    await _insert_serials(
        db,
        [
            (1, 1, "used-1", "used"),
            (2, 1, "available-1", "available"),
        ],
    )

    result = await bulk_permanent_delete(
        payload=SerialSelection(filter=SerialSelectionFilter()),
        house_context=1,
        db=db,
        current_user=_user(),
    )

    assert result["data"]["count"] == 1
    assert await _remaining_ids(db) == [2]


@pytest.mark.asyncio
async def test_bulk_permanent_delete_rejects_non_used_filter(db):
    with pytest.raises(HTTPException) as exc:
        await bulk_permanent_delete(
            payload=SerialSelection(filter=SerialSelectionFilter(status="available")),
            house_context=1,
            db=db,
            current_user=_user(),
        )

    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_bulk_update_by_filter_only_updates_matching_rows(db):
    await _insert_serials(
        db,
        [
            (1, 1, "available-1", "available"),
            (2, 1, "used-1", "used"),
            (3, 2, "available-other-house", "available"),
        ],
    )

    result = await batch_update_serials(
        payload=BatchSerialUpdate(
            filter=SerialSelectionFilter(status="available"),
            exit_order_no="EO-1",
            rf_no="RF-1",
        ),
        house_context=1,
        db=db,
        current_user=_user(house_ids=(1,)),
    )

    assert result["data"]["count"] == 1
    rows = (
        await db.execute(
            select(ScratchCardSerial.id, ScratchCardSerial.exit_order_no).order_by(
                ScratchCardSerial.id
            )
        )
    ).all()
    assert rows == [(1, "EO-1"), (2, None), (3, None)]


@pytest.mark.asyncio
async def test_select_all_count_only_returns_total_without_id_payload(db):
    await _insert_serials(
        db,
        [
            (1, 1, "used-1", "used"),
            (2, 1, "used-2", "used"),
            (3, 1, "available-1", "available"),
        ],
    )

    result = await select_all_serials(
        product_id=None,
        mrp=None,
        status="used",
        date_from=None,
        date_to=None,
        search=None,
        serial_from=None,
        serial_to=None,
        count_only=True,
        house_context=1,
        db=db,
        current_user=_user(),
    )

    assert result["data"] == {"total": 2}
