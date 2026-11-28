"""Scoped document types: global rows, house overrides and type migration.

These tests exercise the real SQLite session used by the suite (no HTTP layer):
the service enforces the same invariants that the partial indexes enforce on
PostgreSQL, including tenant isolation and immutable type codes.
"""

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import inspect, select, text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import StaticPool

from app.models.base import Base
from conftest import make_house
from app.models.activity_log import ActivityLog
from app.models.documents import DocumentTemplate, DocumentType
from app.routers.deps import get_current_user, get_db
from app.routers.documents import router as documents_router
from app.services import db_service, document_service, document_types

USER = SimpleNamespace(id=77)

EXPECTED_INDEXES = {
    "uq_document_types_global_code",
    "uq_document_types_house_code",
    "uq_document_types_house_override",
    "uq_document_types_global_name",
    "uq_document_types_house_name",
}


async def _global_type(db, code="NOC", name="No Objection Certificate"):
    return await document_types.create_document_type(
        db,
        house_id=None,
        code=code,
        name=name,
        name_bn=None,
        number_prefix=code,
        description=None,
        is_active=True,
        user=USER,
    )


async def _override(db, house_id, base_type_id, *, name="House NOC"):
    return await document_types.create_type_override(
        db,
        house_id=house_id,
        base_type_id=base_type_id,
        name=name,
        name_bn=None,
        number_prefix="HNOC",
        description=None,
        is_active=True,
        user=USER,
    )


# --------------------------------------------------------------------------- #
# Scoped uniqueness / overrides
# --------------------------------------------------------------------------- #


async def test_global_and_house_codes_coexist(db, house):
    global_type = await _global_type(db)
    override = await _override(db, house.id, global_type.id)

    rows = (await db.execute(select(DocumentType).order_by(DocumentType.id))).scalars().all()
    assert [row.id for row in rows] == [global_type.id, override.id]
    assert [row.code for row in rows] == ["NOC", "NOC"]
    assert global_type.house_id is None and global_type.base_type_id is None
    assert override.house_id == house.id
    assert override.base_type_id == global_type.id
    assert override.is_deleted is False


async def test_override_rejects_second_override_and_foreign_base(db, house):
    other_house = await make_house(db, code="H002", name="Other House")
    global_type = await _global_type(db, code="NOC")
    other_global = await _global_type(db, code="REL", name="Release Letter")
    await _override(db, house.id, global_type.id)
    foreign_row = await _override(db, other_house.id, other_global.id, name="Other House NOC")

    for base_id in (global_type.id, foreign_row.id):
        with pytest.raises(document_types.DocumentTypeError) as caught:
            await _override(db, house.id, base_id, name="Duplicate NOC")
        assert caught.value.status_code == 422
        assert caught.value.code == "INVALID_OVERRIDE"


async def test_get_effective_type_prefers_house_row(db, house):
    other_house = await make_house(db, code="H002", name="Other House")
    global_type = await _global_type(db)
    override = await _override(db, house.id, global_type.id)

    by_code = await document_types.get_effective_type(db, house.id, code="NOC")
    assert by_code.id == override.id
    assert (await document_types.get_effective_type(db, other_house.id, code="NOC")).id == global_type.id
    assert (await document_types.get_effective_type(db, None, code="noc")).id == global_type.id
    assert (await document_types.get_effective_type(db, house.id, type_id=global_type.id)).id == override.id

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.get_effective_type(db, house.id, code="MISSING")
    assert caught.value.status_code == 404
    assert caught.value.code == "TYPE_NOT_FOUND"


async def test_get_effective_type_never_pk_loads_foreign_row(db, house, monkeypatch):
    other_house = await make_house(db, code="H002", name="Other House")
    global_type = await _global_type(db)
    house_row = await _override(db, house.id, global_type.id)
    original_get = db.get

    async def _guarded_get(entity, key, *args, **kwargs):
        if entity is DocumentType and key == house_row.id:
            raise AssertionError("get_effective_type must never PK-load another house's row")
        return await original_get(entity, key, *args, **kwargs)

    monkeypatch.setattr(db, "get", _guarded_get)

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.get_effective_type(db, other_house.id, type_id=house_row.id)
    assert caught.value.code == "TYPE_NOT_FOUND"
    assert (
        await document_types.get_effective_type(db, other_house.id, type_id=global_type.id)
    ).id == global_type.id


# --------------------------------------------------------------------------- #
# Migration
# --------------------------------------------------------------------------- #


async def test_migration_document_type_scope_is_idempotent(monkeypatch):
    """A dedicated engine keeps this fresh-DB check independent of test order."""
    fresh_engine = create_async_engine(
        "sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    try:
        async with fresh_engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        monkeypatch.setattr(db_service, "engine", fresh_engine)
        fatal_before = len(db_service.STARTUP_FATAL_ERRORS)

        def _read_columns(sync_conn):
            return {column["name"] for column in inspect(sync_conn).get_columns("document_types")}

        async def _read_indexes():
            # SQLAlchemy's SQLite inspector skips expression-based indexes, so
            # read names straight from the catalog the migration writes to.
            async with fresh_engine.connect() as conn:
                result = await conn.execute(text(
                    "SELECT name FROM sqlite_master "
                    "WHERE type = 'index' AND tbl_name = 'document_types'"
                ))
                return {row[0] for row in result}

        assert EXPECTED_INDEXES.isdisjoint(await _read_indexes())

        await db_service._migrate_document_type_scope()
        await db_service._migrate_document_type_scope()

        async with fresh_engine.connect() as conn:
            columns = await conn.run_sync(_read_columns)
        assert EXPECTED_INDEXES <= await _read_indexes()
        assert {"house_id", "base_type_id"} <= columns
        assert len(db_service.STARTUP_FATAL_ERRORS) == fatal_before
    finally:
        await fresh_engine.dispose()


async def test_migration_backfills_only_legacy_rows(monkeypatch):
    """A replay on a live database must not wipe overrides created after it."""
    legacy_engine = create_async_engine(
        "sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    try:
        async with legacy_engine.begin() as conn:
            await conn.exec_driver_sql(
                "CREATE TABLE document_types ("
                "id INTEGER PRIMARY KEY, code VARCHAR(50) NOT NULL, "
                "name VARCHAR(150) NOT NULL, is_deleted BOOLEAN NOT NULL DEFAULT false)"
            )
            await conn.exec_driver_sql(
                "INSERT INTO document_types (code, name) VALUES ('NOC', 'Global NOC')"
            )
        monkeypatch.setattr(db_service, "engine", legacy_engine)
        fatal_before = len(db_service.STARTUP_FATAL_ERRORS)

        await db_service._migrate_document_type_scope()
        async with legacy_engine.begin() as conn:
            await conn.exec_driver_sql(
                "INSERT INTO document_types (code, name, house_id, base_type_id) "
                "VALUES ('NOC', 'House NOC', 9, 1)"
            )
        await db_service._migrate_document_type_scope()

        async with legacy_engine.begin() as conn:
            rows = (
                await conn.exec_driver_sql(
                    "SELECT code, house_id, base_type_id FROM document_types ORDER BY id"
                )
            ).all()
        assert rows == [("NOC", None, None), ("NOC", 9, 1)]
        assert len(db_service.STARTUP_FATAL_ERRORS) == fatal_before
    finally:
        await legacy_engine.dispose()


async def test_migration_backfills_each_added_column_independently(monkeypatch):
    """A partially migrated DB must keep house_id when only base_type_id is new."""
    partial_engine = create_async_engine(
        "sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    try:
        async with partial_engine.begin() as conn:
            await conn.exec_driver_sql(
                "CREATE TABLE document_types ("
                "id INTEGER PRIMARY KEY, code VARCHAR(50) NOT NULL, "
                "name VARCHAR(150) NOT NULL, house_id INTEGER, "
                "is_deleted BOOLEAN NOT NULL DEFAULT false)"
            )
            await conn.exec_driver_sql(
                "INSERT INTO document_types (code, name, house_id) VALUES "
                "('NOC', 'Global NOC', NULL), ('NOC', 'House NOC', 9)"
            )
        monkeypatch.setattr(db_service, "engine", partial_engine)
        fatal_before = len(db_service.STARTUP_FATAL_ERRORS)

        await db_service._migrate_document_type_scope()

        async with partial_engine.begin() as conn:
            rows = (
                await conn.exec_driver_sql(
                    "SELECT code, house_id, base_type_id FROM document_types ORDER BY id"
                )
            ).all()
        assert rows == [("NOC", None, None), ("NOC", 9, None)]
        assert len(db_service.STARTUP_FATAL_ERRORS) == fatal_before
    finally:
        await partial_engine.dispose()


# --------------------------------------------------------------------------- #
# Listing, validation, update and delete
# --------------------------------------------------------------------------- #


async def test_list_document_types_overlays_house_rows_only(db, house):
    other_house = await make_house(db, code="H002", name="Other House")
    noc = await _global_type(db, code="NOC", name="No Objection Certificate")
    release = await _global_type(db, code="RELEASE", name="Release Letter")
    override = await _override(db, house.id, noc.id, name="House NOC")
    foreign_override = await _override(
        db, other_house.id, release.id, name="Other House Release"
    )

    rows, total = await document_types.list_document_types(
        db, house_id=house.id, page=1, per_page=10, search=None
    )
    assert total == 2
    assert {row.id for row in rows} == {override.id, release.id}
    assert foreign_override.id not in {row.id for row in rows}

    rows, total = await document_types.list_document_types(
        db, house_id=house.id, page=1, per_page=10, search="release"
    )
    assert total == 1
    assert [row.id for row in rows] == [release.id]

    rows, total = await document_types.list_document_types(
        db, house_id=house.id, page=2, per_page=1, search=None
    )
    assert total == 2
    assert [row.id for row in rows] == [release.id]

    rows, total = await document_types.list_document_types(
        db, house_id=None, page=1, per_page=10, search=None
    )
    assert total == 2
    assert {row.id for row in rows} == {noc.id, release.id}


async def test_create_document_type_rejects_house_scope_and_duplicates(db, house):
    global_type = await _global_type(db)
    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.create_document_type(
            db,
            house_id=house.id,
            code="STANDALONE",
            name="Standalone",
            name_bn=None,
            number_prefix="STD",
            description=None,
            is_active=True,
            user=USER,
        )
    assert caught.value.code == "INVALID_SCOPE"

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await _global_type(db)
    assert caught.value.status_code == 409
    assert caught.value.code == "TYPE_CODE_TAKEN"

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await _global_type(db, code="DIFFERENT", name="No Objection Certificate")
    assert caught.value.code == "TYPE_NAME_TAKEN"


async def test_update_document_type_is_scope_checked_and_code_is_immutable(db, house):
    other_house = await make_house(db, code="H002", name="Other House")
    global_type = await _global_type(db)
    override = await _override(db, house.id, global_type.id)

    updated = await document_types.update_document_type(
        db, override, house_id=house.id, user=USER,
        changes={"name": "Renamed NOC", "is_active": False},
    )
    assert updated.name == "Renamed NOC"
    assert updated.is_active is False

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.update_document_type(
            db, override, house_id=house.id, user=USER, changes={"code": "CHANGED"}
        )
    assert caught.value.code == "CODE_IMMUTABLE"

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.update_document_type(
            db, override, house_id=other_house.id, user=USER, changes={"name": "Stolen"}
        )
    assert caught.value.status_code == 403
    assert caught.value.code == "TYPE_FORBIDDEN"

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.update_document_type(
            db, global_type, house_id=None, user=USER, changes={"name": "  "}
        )
    assert caught.value.code == "VALIDATION_ERROR"
    assert "name" in caught.value.fields


async def test_global_type_writes_require_no_house_context(db, house):
    global_type = await _global_type(db)

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.update_document_type(
            db, global_type, house_id=house.id, user=USER, changes={"name": "Stolen"}
        )
    assert caught.value.status_code == 403
    assert caught.value.code == "TYPE_FORBIDDEN"
    assert global_type.name == "No Objection Certificate"

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.delete_document_type(db, global_type, house_id=house.id, user=USER)
    assert caught.value.status_code == 403
    assert caught.value.code == "TYPE_FORBIDDEN"
    assert global_type.is_deleted is False

    # Super-admin path: no house context means a global write is allowed.
    renamed = await document_types.update_document_type(
        db, global_type, house_id=None, user=USER, changes={"name": "Super Admin Rename"}
    )
    assert renamed.name == "Super Admin Rename"
    await document_types.delete_document_type(db, global_type, house_id=None, user=USER)
    assert global_type.is_deleted is True


async def test_name_uniqueness_matches_lower_index_semantics(db):
    await _global_type(db, code="ASCII", name="STRASSE")
    other = await _global_type(db, code="UNICODE", name="Straße")
    assert other.name == "Straße"

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await _global_type(db, code="THIRD", name="strasse")
    assert caught.value.code == "TYPE_NAME_TAKEN"


async def test_delete_document_type_soft_deletes_and_blocks_references(db, house):
    noc = await _global_type(db, code="NOC")
    release = await _global_type(db, code="RELEASE", name="Release Letter")
    noc_override = await _override(db, house.id, noc.id)
    release_override = await _override(
        db, house.id, release.id, name="House Release"
    )

    await document_types.delete_document_type(db, noc_override, house_id=house.id, user=USER)
    await db.flush()
    assert noc_override.is_deleted is True
    assert noc_override.deleted_at is not None
    assert noc_override.deleted_by == USER.id
    assert (await document_types.get_effective_type(db, house.id, code="NOC")).id == noc.id
    # A soft-deleted override frees the per-house code/override slot.
    new_override = await _override(db, house.id, noc.id, name="New NOC")
    assert new_override.id != noc_override.id

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.delete_document_type(db, noc, house_id=None, user=USER)
    assert caught.value.code == "TYPE_HAS_OVERRIDES"
    assert "Delete/soft-delete" in caught.value.message

    await document_types.delete_document_type(db, new_override, house_id=house.id, user=USER)
    db.add(
        DocumentTemplate(
            document_type_id=noc.id,
            house_id=None,
            name="Global NOC template",
            template_mode="PREDEFINED",
            is_active=True,
        )
    )
    await db.flush()
    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.delete_document_type(db, noc, house_id=None, user=USER)
    assert caught.value.code == "TYPE_IN_USE"

    with pytest.raises(document_types.DocumentTypeError) as caught:
        await document_types.delete_document_type(db, release, house_id=None, user=USER)
    assert caught.value.code == "TYPE_HAS_OVERRIDES"

    await document_types.delete_document_type(db, release_override, house_id=house.id, user=USER)
    await document_types.delete_document_type(db, release, house_id=None, user=USER)
    await db.flush()
    assert release.is_deleted is True


# --------------------------------------------------------------------------- #
# HTTP API: scoped list, permissions and audit
# --------------------------------------------------------------------------- #

TYPE_VIEW = "documents.types.view"
TYPE_MANAGE = "documents.types.manage"
API_PERMISSIONS = (
    "documents.templates.view",
    "documents.templates.manage",
    TYPE_VIEW,
    TYPE_MANAGE,
)


def _api_user(house=None, *, permissions=API_PERMISSIONS, role="Distributor", user_id=1):
    return SimpleNamespace(
        id=user_id,
        name=f"User {user_id}",
        status="Active",
        houses=[house] if house is not None else [],
        roles=[
            SimpleNamespace(
                name=role,
                permissions=[SimpleNamespace(name=permission) for permission in permissions],
            )
        ],
    )


@pytest.fixture
async def client(db):
    app = FastAPI()
    app.include_router(documents_router)
    state = {"user": _api_user()}

    async def _get_db():
        yield db

    async def _current_user():
        return state["user"]

    app.dependency_overrides[get_db] = _get_db
    app.dependency_overrides[get_current_user] = _current_user
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as http_client:
        yield http_client, state


@pytest.fixture
async def global_type(db):
    return await _global_type(db)


@pytest.fixture
async def override(db, house, global_type):
    return await _override(db, house.id, global_type.id)


@pytest.fixture
async def other_house_type(db, global_type):
    other_house = await make_house(db, code="H002", name="Other House")
    row = await _override(db, other_house.id, global_type.id, name="Foreign NOC")
    return SimpleNamespace(house=other_house, row=row, global_type=global_type)


@pytest.fixture
async def role_without_types_manage(client, house):
    http_client, state = client
    permissions = tuple(p for p in API_PERMISSIONS if p != TYPE_MANAGE)
    state["user"] = _api_user(house, permissions=permissions)
    return http_client, state, house


def _override_payload(base_type_id, name="House NOC"):
    return {
        "scope": "house",
        "base_type_id": base_type_id,
        "name": name,
        "name_bn": None,
        "number_prefix": "HNOC",
        "description": "House override",
        "is_active": True,
    }


async def test_override_code_and_foreign_type_id_resolve_safely(
    client, db, house, global_type, override, other_house_type
):
    http_client, state = client
    state["user"] = _api_user(house, permissions=API_PERMISSIONS)
    headers = {"X-House-ID": str(house.id)}

    response = await http_client.get("/api/v1/documents/types", headers=headers)
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    codes = [row["code"] for row in data]
    assert len(codes) == len(set(codes))
    own = next(row for row in data if row["code"] == "NOC")
    assert own["id"] == override.id
    assert own["name"] == override.name
    assert other_house_type.row.id not in {row["id"] for row in data}
    assert "Foreign NOC" not in {row["name"] for row in data}

    filtered = await http_client.get(
        "/api/v1/documents/types", headers=headers, params={"search": "Foreign"}
    )
    assert filtered.status_code == 200
    assert filtered.json()["data"] == []

    global_only = await http_client.get("/api/v1/documents/types")
    assert global_only.status_code == 200
    assert global_type.id in {row["id"] for row in global_only.json()["data"]}
    assert override.id not in {row["id"] for row in global_only.json()["data"]}

    global_write = await http_client.patch(
        f"/api/v1/documents/types/{global_type.id}",
        headers=headers,
        json={"name": "Stolen"},
    )
    assert global_write.status_code == 403
    assert global_write.json()["detail"]["code"] == "TYPE_FORBIDDEN"

    duplicate = await http_client.post(
        "/api/v1/documents/types",
        headers=headers,
        json=_override_payload(global_type.id, name="Second override"),
    )
    assert duplicate.status_code == 422
    assert duplicate.json()["detail"]["code"] == "INVALID_OVERRIDE"
    assert "base_type_id" in duplicate.json()["detail"]["fields"]

    foreign_id = other_house_type.row.id
    patch = await http_client.patch(
        f"/api/v1/documents/types/{foreign_id}", headers=headers, json={"name": "Stolen"}
    )
    assert patch.status_code == 404
    assert patch.json()["detail"]["code"] == "TYPE_NOT_FOUND"
    delete = await http_client.delete(
        f"/api/v1/documents/types/{foreign_id}", headers=headers
    )
    assert delete.status_code == 404
    assert delete.json()["detail"]["code"] == "TYPE_NOT_FOUND"

    await db.refresh(other_house_type.row)
    assert other_house_type.row.name == "Foreign NOC"
    assert other_house_type.row.is_deleted is False


async def test_delete_type_with_dependents_is_blocked(client, db, house, global_type, override):
    http_client, state = client
    global_headers = {}
    state["user"] = _api_user(
        None, permissions=API_PERMISSIONS, role="Super Admin", user_id=50
    )

    with_override = await http_client.delete(
        f"/api/v1/documents/types/{global_type.id}", headers=global_headers
    )
    assert with_override.status_code == 409
    assert with_override.json()["detail"]["code"] in {
        "TYPE_HAS_OVERRIDES",
        "DOCUMENT_TYPE_IN_USE",
    }

    state["user"] = _api_user(house, permissions=API_PERMISSIONS, user_id=51)
    headers = {"X-House-ID": str(house.id)}
    removed = await http_client.delete(f"/api/v1/documents/types/{override.id}", headers=headers)
    assert removed.status_code == 200, removed.text

    db.add(
        DocumentTemplate(
            document_type_id=global_type.id,
            house_id=None,
            name="Global NOC template",
            template_mode="PREDEFINED",
            is_active=True,
        )
    )
    await db.flush()

    state["user"] = _api_user(
        None, permissions=API_PERMISSIONS, role="Super Admin", user_id=50
    )
    with_template = await http_client.delete(
        f"/api/v1/documents/types/{global_type.id}", headers=global_headers
    )
    assert with_template.status_code == 409
    assert with_template.json()["detail"]["code"] in {
        "TYPE_IN_USE",
        "DOCUMENT_TYPE_IN_USE",
    }


async def test_type_list_is_paginated(client, db, house):
    http_client, state = client
    state["user"] = _api_user(house, permissions=API_PERMISSIONS)
    headers = {"X-House-ID": str(house.id)}
    created = [
        await _global_type(db, code=code, name=name)
        for code, name in (
            ("ALPHA", "Alpha Letter"),
            ("BETA", "Beta Letter"),
            ("GAMMA", "Gamma Letter"),
        )
    ]

    first = await http_client.get(
        "/api/v1/documents/types", headers=headers, params={"page": 1, "per_page": 2}
    )
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["success"] is True
    assert body["page"] == 1 and body["per_page"] == 2 and body["total"] == 3
    assert len(body["data"]) == 2
    assert set(body["data"][0]) == set(
        document_service.serialize_type(created[0])
    )

    second = await http_client.get(
        "/api/v1/documents/types", headers=headers, params={"page": 2, "per_page": 2}
    )
    assert second.status_code == 200
    assert len(second.json()["data"]) == 1
    first_ids = {row["id"] for row in body["data"]}
    assert first_ids.isdisjoint({row["id"] for row in second.json()["data"]})


async def test_type_mutations_require_permission(role_without_types_manage, db, global_type):
    http_client, state, house = role_without_types_manage
    headers = {"X-House-ID": str(house.id)}
    own_type = await _override(db, house.id, global_type.id, name="House NOC")
    second_global = await _global_type(db, code="EXTRA", name="Extra Letter")
    permission_denial = "You do not have permission to perform this action."

    # A house-scoped mutation with a valid header would succeed without the
    # permission gate, so these 403s can only come from has_permission.
    created = await http_client.post(
        "/api/v1/documents/types",
        headers=headers,
        json=_override_payload(second_global.id, name="Unauthorized NOC"),
    )
    assert created.status_code == 403
    assert created.json()["detail"] == permission_denial

    patched = await http_client.patch(
        f"/api/v1/documents/types/{own_type.id}", headers=headers, json={"name": "Stolen"}
    )
    assert patched.status_code == 403
    assert patched.json()["detail"] == permission_denial

    deleted = await http_client.delete(
        f"/api/v1/documents/types/{own_type.id}", headers=headers
    )
    assert deleted.status_code == 403
    assert deleted.json()["detail"] == permission_denial

    listed = await http_client.get("/api/v1/documents/types", headers=headers)
    assert listed.status_code == 200


async def test_type_mutations_write_audit_log(client, db, house, global_type):
    http_client, state = client
    state["user"] = _api_user(house, permissions=API_PERMISSIONS, user_id=99)
    headers = {"X-House-ID": str(house.id)}

    created = await http_client.post(
        "/api/v1/documents/types", headers=headers, json=_override_payload(global_type.id)
    )
    assert created.status_code == 201, created.text
    type_id = created.json()["data"]["id"]

    updated = await http_client.patch(
        f"/api/v1/documents/types/{type_id}", headers=headers, json={"name": "Audited NOC"}
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["data"]["name"] == "Audited NOC"

    deleted = await http_client.delete(
        f"/api/v1/documents/types/{type_id}", headers=headers
    )
    assert deleted.status_code == 200, deleted.text

    logs = (
        await db.execute(
            select(ActivityLog)
            .where(
                ActivityLog.module == "documents",
                ActivityLog.action.in_(["create", "edit", "delete"]),
                ActivityLog.record_id == type_id,
            )
            .order_by(ActivityLog.id)
        )
    ).scalars().all()
    assert [log.action for log in logs] == ["create", "edit", "delete"]
    assert all(log.user_id == 99 for log in logs)
