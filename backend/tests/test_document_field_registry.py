"""Document field registry: schema, seed and scoped uniqueness.

These tests exercise the real SQLite session used by the suite (no HTTP layer):
the model persists global registry rows, the seed creates one built-in per
static variable without overwriting edits, and the migration index keeps keys
unique inside each house scope.
"""

import re
from copy import deepcopy
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from PIL import Image
from sqlalchemy import inspect, select
from sqlalchemy.dialects.sqlite import dialect as sqlite_dialect
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import StaticPool
from sqlalchemy.schema import CreateTable

from app.models import documents as document_models
from app.models.activity_log import ActivityLog
from app.models.base import Base
from app.models.employee import Employee
from app.models.employee_document import EmployeeDocument
from app.routers import deps
from app.routers.documents import router as documents_router
from app.services import (
    db_service,
    document_ast,
    document_images,
    document_numbering,
    document_pdf,
    document_registry,
    document_render,
    document_seed,
    document_service as svc,
    employee_documents,
)
from conftest import make_house, test_engine


async def test_document_fields_table_and_indexes(db):
    row = document_models.DocumentField(
        key="employee_name",
        label="Employee Name",
        label_bn="label_bn_value",
        source="employee.employee_name",
        field_type="text",
        data_type="text",
        is_built_in=True,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)

    stored = (await db.execute(select(document_models.DocumentField))).scalar_one()
    assert stored.house_id is None
    assert stored.key == "employee_name"
    assert stored.label_bn == "label_bn_value"
    assert stored.is_built_in is True

    connection = await db.connection()
    indexes = await connection.run_sync(
        lambda sync_conn: {
            index["name"] for index in inspect(sync_conn).get_indexes("document_fields")
        }
    )
    assert "ix_document_fields_scope" in indexes


async def test_seed_creates_one_builtin_row_per_variable(db):
    await document_seed.seed_field_registry(db)
    # The seed must not commit the caller's transaction; the module seed owns it.
    assert db.in_transaction() is True

    builtins = (
        await db.execute(
            select(document_models.DocumentField).where(
                document_models.DocumentField.house_id.is_(None),
                document_models.DocumentField.is_built_in.is_(True),
            )
        )
    ).scalars().all()
    assert {row.key for row in builtins} == set(document_ast.VARIABLES)

    edited = next(row for row in builtins if row.key == "employee_name")
    edited.label = "Edited label"
    deleted = next(row for row in builtins if row.key == "fathers_name")
    deleted.is_deleted = True
    await db.commit()

    await document_seed.seed_field_registry(db)
    after = (
        await db.execute(
            select(document_models.DocumentField).where(
                document_models.DocumentField.house_id.is_(None),
                document_models.DocumentField.is_built_in.is_(True),
            )
        )
    ).scalars().all()
    assert len(after) == len(document_ast.VARIABLES)
    await db.refresh(edited)
    assert edited.label == "Edited label"

    deleted_rows = (
        await db.execute(
            select(document_models.DocumentField).where(
                document_models.DocumentField.key == "fathers_name"
            )
        )
    ).scalars().all()
    assert len(deleted_rows) == 1
    assert deleted_rows[0].is_deleted is True


async def test_field_scope_uniqueness(db, house, monkeypatch):
    house_id = house.id
    monkeypatch.setattr(db_service, "engine", test_engine)
    fatal_before = len(db_service.STARTUP_FATAL_ERRORS)

    await db_service._migrate_document_fields()
    await db_service._migrate_document_fields()
    assert len(db_service.STARTUP_FATAL_ERRORS) == fatal_before

    db.add_all(
        [
            document_models.DocumentField(
                key="custom_field",
                label="Global",
                field_type="text",
                data_type="text",
            ),
            document_models.DocumentField(
                house_id=house_id,
                key="custom_field",
                label="House",
                field_type="text",
                data_type="text",
            ),
        ]
    )
    await db.commit()

    rows = (await db.execute(select(document_models.DocumentField))).scalars().all()
    assert {(row.house_id, row.key) for row in rows} == {
        (None, "custom_field"),
        (house.id, "custom_field"),
    }

    db.add(
        document_models.DocumentField(
            key="custom_field",
            label="Duplicate global field",
            field_type="text",
            data_type="text",
        )
    )
    with pytest.raises(IntegrityError):
        await db.commit()
    await db.rollback()

    db.add(
        document_models.DocumentField(
            house_id=house_id,
            key="custom_field",
            label="Duplicate house field",
            field_type="text",
            data_type="text",
        )
    )
    with pytest.raises(IntegrityError):
        await db.commit()


async def test_migration_rejects_drifted_document_field_index(monkeypatch):
    drifted_engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    try:
        async with drifted_engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
            await conn.exec_driver_sql("DROP INDEX IF EXISTS uq_document_fields_house_key")
            await conn.exec_driver_sql(
                "CREATE UNIQUE INDEX uq_document_fields_house_key "
                "ON document_fields (key) WHERE is_deleted = false"
            )

        monkeypatch.setattr(db_service, "engine", drifted_engine)
        monkeypatch.setattr(db_service, "STARTUP_FATAL_ERRORS", [])
        await db_service._migrate_document_fields()
        assert len(db_service.STARTUP_FATAL_ERRORS) == 1
        assert "index definition mismatch" in db_service.STARTUP_FATAL_ERRORS[0]
    finally:
        await drifted_engine.dispose()


async def test_migration_rejects_invalid_document_field_column_schema(monkeypatch):
    drifted_engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    try:
        async with drifted_engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
            await conn.exec_driver_sql("DROP TABLE document_fields")
            ddl = str(
                CreateTable(Base.metadata.tables["document_fields"]).compile(
                    dialect=sqlite_dialect()
                )
            )
            ddl = re.sub(r"\bhouse_id INTEGER,", "house_id INTEGER NOT NULL,", ddl, count=1)
            await conn.exec_driver_sql(ddl)

        monkeypatch.setattr(db_service, "engine", drifted_engine)
        monkeypatch.setattr(db_service, "STARTUP_FATAL_ERRORS", [])
        await db_service._migrate_document_fields()
        assert len(db_service.STARTUP_FATAL_ERRORS) == 1
        assert "column definition mismatch" in db_service.STARTUP_FATAL_ERRORS[0]
    finally:
        await drifted_engine.dispose()


def test_document_field_index_parser_handles_postgres_catalog_text():
    shape = db_service._document_field_index_shape(
        "CREATE UNIQUE INDEX uq_document_fields_house_key "
        "ON public.document_fields USING btree (house_id, key) "
        "WHERE ((house_id IS NOT NULL) AND (is_deleted = false))"
    )
    assert shape == (
        True,
        ("house_id", "key"),
        db_service._canonical_sql_fragment("house_id IS NOT NULL AND is_deleted = false"),
    )


# --------------------------------------------------------------------------- #
# Merged registry in validation, preview image resolution and version snapshots
# --------------------------------------------------------------------------- #


@pytest.fixture
async def registry(db, house):
    await document_seed.seed_field_registry(db)
    return await document_registry.load_registry(db, house.id)


@pytest.fixture
async def registry_with_house_row(db, house):
    await document_seed.seed_field_registry(db)
    row = document_models.DocumentField(
        house_id=house.id,
        key="employee_name",
        label="House Employee Name",
        label_bn="House Employee Name BN",
        source="employee.employee_name",
        field_type="text",
        data_type="text",
        is_active=True,
        is_built_in=True,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    loaded = await document_registry.load_registry(db, house.id)
    return loaded, row


@pytest.fixture
async def employee(db, house):
    row = Employee(
        house_id=house.id,
        dms_code="DMS-REG-1",
        itop_number="IT-REG-1",
        employee_name="Md Karim",
        fathers_name="Md Rahim",
        nid="1234567890123",
        employee_type="rso",
        status="Active",
        employee_id="EMP-REG-1",
        joining_date="2021-01-15",
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


@pytest.fixture
def employee_storage(tmp_path, monkeypatch):
    root = tmp_path / "employee_documents"
    monkeypatch.setattr(employee_documents, "PRIVATE_STORAGE_ROOT", str(root))
    monkeypatch.setattr(document_render, "PRIVATE_ROOT", str(tmp_path))
    return root


@pytest.fixture
async def saved_version(db, house):
    await document_seed.seed_documents_module(db)
    doc_type = (
        await db.execute(
            select(document_models.DocumentType).where(
                document_models.DocumentType.code == "NOC"
            )
        )
    ).scalar_one()
    user = SimpleNamespace(id=1, houses=[SimpleNamespace(id=house.id)])
    _, version = await svc.create_template(
        db,
        document_type_id=doc_type.id,
        house_id=house.id,
        name="Immutable Registry Template",
        template_mode="VISUAL",
        description=None,
        is_default=False,
        content_json={
            "schema_version": 1,
            "page": {"orientation": "portrait"},
            "blocks": [{"type": "paragraph", "text": "Hello {{ employee_name }}"}],
        },
        variables_schema={"fields": [{"key": "employee_name", "required": True}]},
        version_notes=None,
        publish=True,
        user=user,
    )
    await db.commit()
    await db.refresh(version)
    return version


def test_registry_rejects_unknown_key_and_source_override(registry):
    with pytest.raises(document_ast.AstError, match="Unknown variable key"):
        document_ast.validate_variables_schema(
            {"fields": [{"key": "not_registered"}]}, registry=registry
        )

    with pytest.raises(document_ast.AstError, match="Variable source cannot be changed"):
        document_ast.validate_variables_schema(
            {
                "fields": [
                    {"key": "employee_name", "source": "employee.fathers_name"}
                ]
            },
            registry=registry,
        )

    accepted = document_ast.validate_variables_schema(
        {"fields": [{"key": "employee_name"}]}, registry=registry
    )
    assert accepted["fields"][0]["source"] == "employee.employee_name"


def test_house_field_overrides_static_label(registry_with_house_row):
    merged, house_row = registry_with_house_row
    assert merged["employee_name"]["label"] == house_row.label
    assert merged["employee_name"]["label_bn"] == house_row.label_bn
    assert merged["employee_name"]["type"] == "text"
    assert merged["employee_name"]["is_built_in"] is True


async def test_registry_omits_inactive_rows_and_other_houses(db, house, registry):
    # Create a second tenant explicitly to prove the lookup never crosses houses.
    from app.models.house import House

    other_house = House(code="REG-2", name="Other Registry House", email="other@example.com")
    db.add(other_house)
    await db.flush()

    for house_id, label, is_active in (
        (other_house.id, "Foreign label", True),
        (house.id, "Disabled label", False),
    ):
        db.add(
            document_models.DocumentField(
                house_id=house_id,
                key="custom_field",
                label=label,
                field_type="text",
                data_type="text",
                is_active=is_active,
            )
        )
    await db.commit()

    merged = await document_registry.load_registry(db, house.id)
    assert "custom_field" not in merged
    other_merged = await document_registry.load_registry(db, other_house.id)
    assert other_merged["custom_field"]["label"] == "Foreign label"


async def test_registry_image_source_resolves_employee_document(
    db, house, employee, registry, employee_storage
):
    rel_path = f"{house.id}/{employee.id}/passport.jpg"
    target = employee_storage / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (8, 8), "red").save(target, "JPEG")
    db.add(
        EmployeeDocument(
            employee_id=employee.id,
            house_id=house.id,
            doc_type="passport",
            file_name="passport.jpg",
            storage_path=rel_path,
            file_size=target.stat().st_size,
            mime_type="image/jpeg",
            uploaded_by=1,
        )
    )
    db.add(
        document_models.DocumentField(
            house_id=house.id,
            key="passport_scan",
            label="Passport Scan",
            label_bn="Passport Scan BN",
            source="employee.document:passport",
            field_type="image",
            data_type="image",
            is_active=True,
        )
    )
    await db.commit()
    merged = await document_registry.load_registry(db, house.id)

    ast = document_ast.validate_ast(
        {
            "schema_version": 2,
            "page": {"orientation": "portrait"},
            "blocks": [
                {
                    "type": "image",
                    "source_kind": "dynamic",
                    "source": "passport_scan",
                }
            ],
        },
        registry=merged,
    )
    images, missing = await document_images.resolve_image_sources(
        db,
        house_id=house.id,
        template_id=1,
        employee=employee,
        ast=ast,
        registry=merged,
    )
    assert images["passport_scan"].startswith("data:image/jpeg;base64,")
    assert missing == []

    unknown_ast = document_ast.validate_ast(
        {
            "schema_version": 2,
            "page": {"orientation": "portrait"},
            "blocks": [
                {"type": "image", "source_kind": "dynamic", "source": "employee_nid"}
            ],
        }
    )
    unknown_images, unknown_missing = await document_images.resolve_image_sources(
        db,
        house_id=house.id,
        template_id=1,
        employee=employee,
        ast=unknown_ast,
        registry={},
    )
    assert unknown_images == {}
    assert unknown_missing == ["employee_nid"]


async def test_saved_version_schema_is_immutable_under_registry_override(
    db, house, saved_version, registry
):
    original_schema = deepcopy(saved_version.variables_schema)

    def _render(schema):
        context, _ = document_render.resolve_context(
            schema["fields"],
            {"employee_name": "Rahim"},
            employee=None,
            house=house,
        )
        return document_render.render_html(
            saved_version.content_json, context, embed_fonts=False
        )

    before = _render(original_schema)

    db.add(
        document_models.DocumentField(
            house_id=house.id,
            key="employee_name",
            label="Changed House Label",
            label_bn="Changed House Label BN",
            source="employee.employee_name",
            field_type="text",
            data_type="text",
            is_active=True,
        )
    )
    await db.commit()
    db.expire(saved_version, ["variables_schema", "content_json"])
    await db.refresh(saved_version)
    merged = await document_registry.load_registry(db, house.id)

    assert merged["employee_name"]["label"] == "Changed House Label"
    assert saved_version.variables_schema == original_schema
    assert _render(saved_version.variables_schema) == before


# --------------------------------------------------------------------------- #
# Frozen schema as the render allow-list (authoring -> generation / preview)
# --------------------------------------------------------------------------- #


@pytest.fixture
async def api(db):
    app = FastAPI()
    app.include_router(documents_router)
    state = {"user": None}

    async def _get_db():
        yield db

    async def _current_user():
        return state["user"]

    app.dependency_overrides[deps.get_db] = _get_db
    app.dependency_overrides[deps.get_current_user] = _current_user
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        yield client, state


@pytest.fixture
def client(api):
    """Brief-compatible alias for the shared in-process API fixture."""
    return api


FIELD_VIEW = "documents.fields.view"
FIELD_MANAGE = "documents.fields.manage"
REGISTRY_API_PERMISSIONS = (
    "documents.view",
    "documents.create",
    "documents.edit",
    "documents.generate",
    "documents.regenerate",
    "documents.download",
    "documents.templates.view",
    "documents.templates.manage",
    FIELD_VIEW,
    FIELD_MANAGE,
)
PERMISSION_DENIAL = "You do not have permission to perform this action."


def _registry_user(house, *, permissions=REGISTRY_API_PERMISSIONS, user_id=1, role="Distributor"):
    return SimpleNamespace(
        id=user_id,
        name=f"Registry User {user_id}",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                name=role,
                permissions=[SimpleNamespace(name=permission) for permission in permissions],
            )
        ],
    )


@pytest.fixture
def non_super_admin(client, house):
    http_client, state = client
    state["user"] = _registry_user(house, user_id=42)
    return http_client, state, house


def _field_payload(key="custom_note", **overrides):
    payload = {
        "key": key,
        "label": "Custom Note",
        "label_bn": "Custom Note BN",
        "type": "text",
        "source": None,
        "data_type": "text",
        "options": [],
        "default_value": None,
        "is_readonly": False,
        "is_required": False,
        "is_active": True,
        "scope": "house",
    }
    payload.update(overrides)
    return payload


async def _custom_field_rows(db):
    rows = [
        document_models.DocumentField(
            key="custom_note",
            label="Custom Note",
            field_type="text",
            data_type="text",
            is_active=True,
        ),
        document_models.DocumentField(
            key="passport_scan",
            label="Passport Scan",
            source="employee.document:passport",
            field_type="image",
            data_type="image",
            is_active=True,
        ),
    ]
    db.add_all(rows)
    await db.flush()
    return rows


async def _noc_type(db):
    await document_seed.seed_documents_module(db)
    return (
        await db.execute(
            select(document_models.DocumentType).where(
                document_models.DocumentType.code == "NOC"
            )
        )
    ).scalar_one()


def _custom_ast():
    return {
        "schema_version": 2,
        "page": {"orientation": "portrait"},
        "blocks": [
            {"type": "paragraph", "text": "Note: {{ custom_note }}"},
            {"type": "image", "source_kind": "dynamic", "source": "passport_scan"},
        ],
    }


def _custom_schema():
    return {
        "fields": [
            {"key": "custom_note", "type": "text", "required": False},
            {
                "key": "passport_scan",
                "type": "image",
                "source": "employee.document:passport",
                "required": False,
            },
        ]
    }


async def test_deactivated_global_builtin_is_absent_from_registry(db, house, registry):
    builtin = (
        await db.execute(
            select(document_models.DocumentField).where(
                document_models.DocumentField.house_id.is_(None),
                document_models.DocumentField.key == "fathers_name",
            )
        )
    ).scalar_one()
    builtin.is_active = False
    await db.commit()

    merged = await document_registry.load_registry(db, house.id)
    assert "fathers_name" in registry
    assert "fathers_name" not in merged


async def test_custom_registry_text_and_image_keys_render_in_generation(
    db, house, employee, employee_storage, api, tmp_path, monkeypatch
):
    client, state = api
    state["user"] = _registry_user(house)
    headers = {"X-House-ID": str(house.id)}
    noc = await _noc_type(db)
    await _custom_field_rows(db)

    rel_path = f"{house.id}/{employee.id}/passport.jpg"
    target = employee_storage / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (8, 8), "red").save(target, "JPEG")
    db.add(
        EmployeeDocument(
            employee_id=employee.id,
            house_id=house.id,
            doc_type="passport",
            file_name="passport.jpg",
            storage_path=rel_path,
            file_size=target.stat().st_size,
            mime_type="image/jpeg",
            uploaded_by=1,
        )
    )
    await db.commit()

    created = await client.post(
        "/api/v1/documents/templates",
        headers=headers,
        json={
            "document_type_id": noc.id,
            "name": "Custom Registry Template",
            "content_json": _custom_ast(),
            "variables_schema": _custom_schema(),
        },
    )
    assert created.status_code == 201, created.text
    template_id = created.json()["data"]["id"]

    draft = await client.post(
        "/api/v1/documents",
        headers=headers,
        json={
            "template_id": template_id,
            "employee_id": employee.id,
            "document_data": {"custom_note": "Approved"},
        },
    )
    assert draft.status_code == 201, draft.text
    document_id = draft.json()["data"]["id"]

    rendered: dict = {}

    async def _render(html):
        rendered["html"] = html
        return b"%PDF-1.4 custom registry"

    async def _allocate(*args, **kwargs):
        return "NOC-REG-000001"

    monkeypatch.setattr(document_pdf, "render_pdf", _render)
    monkeypatch.setattr(document_pdf, "PRIVATE_ROOT", str(tmp_path))
    monkeypatch.setattr(document_numbering, "allocate_document_number", _allocate)

    generated = await client.post(
        f"/api/v1/documents/{document_id}/generate", headers=headers
    )
    assert generated.status_code == 200, generated.text
    assert "Approved" in rendered["html"]
    assert "data:image/jpeg;base64," in rendered["html"]


async def test_saved_preview_uses_frozen_schema_after_field_deactivation(db, house, api):
    client, state = api
    state["user"] = _registry_user(house)
    headers = {"X-House-ID": str(house.id)}
    noc = await _noc_type(db)
    rows = await _custom_field_rows(db)
    passport_row = rows[1]
    await db.commit()

    created = await client.post(
        "/api/v1/documents/templates",
        headers=headers,
        json={
            "document_type_id": noc.id,
            "name": "Deactivated Field Preview",
            "content_json": _custom_ast(),
            "variables_schema": _custom_schema(),
        },
    )
    assert created.status_code == 201, created.text
    template_id = created.json()["data"]["id"]

    passport_row.is_active = False
    await db.commit()
    merged = await document_registry.load_registry(db, house.id)
    assert "passport_scan" not in merged

    preview = await client.post(
        "/api/v1/documents/render/preview",
        headers=headers,
        json={"template_id": template_id},
    )
    assert preview.status_code == 200, preview.text


# --------------------------------------------------------------------------- #
# Registry HTTP API: listing, authorization and audit
# --------------------------------------------------------------------------- #


async def test_registry_api_lists_builtins_and_house_rows(client, db, house):
    http_client, state = client
    state["user"] = _registry_user(house)
    headers = {"X-House-ID": str(house.id)}

    await document_seed.seed_field_registry(db)
    db.add(
        document_models.DocumentField(
            house_id=house.id,
            key="custom_note",
            label="House Note",
            label_bn="House Note BN",
            field_type="text",
            data_type="text",
            is_active=True,
        )
    )
    other_house = await make_house(db, code="REG-OTHER", name="Other Registry House")
    db.add(
        document_models.DocumentField(
            house_id=other_house.id,
            key="foreign_note",
            label="Foreign Note",
            field_type="text",
            data_type="text",
            is_active=True,
        )
    )
    await db.commit()

    response = await http_client.get(
        "/api/v1/documents/fields", headers=headers, params={"page": 1, "per_page": 100}
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["success"] is True
    assert body["pagination"]["page"] == 1
    assert body["pagination"]["per_page"] == 100
    rows = {row["key"]: row for row in body["data"]}

    builtin = rows["employee_name"]
    assert builtin["is_built_in"] is True
    assert builtin["label_bn"]
    assert builtin["type"] == "text"
    custom = rows["custom_note"]
    assert custom["house_id"] == house.id
    assert custom["label_bn"] == "House Note BN"
    assert custom["type"] == "text"
    assert "foreign_note" not in rows

    # A body-supplied house_id must never override the validated header.
    created = await http_client.post(
        "/api/v1/documents/fields",
        headers=headers,
        json=_field_payload(key="body_house", house_id=other_house.id),
    )
    assert created.status_code == 201, created.text
    assert created.json()["data"]["house_id"] == house.id

    invalid_key = await http_client.post(
        "/api/v1/documents/fields", headers=headers, json=_field_payload(key="bad-key")
    )
    assert invalid_key.status_code == 422
    assert invalid_key.json()["detail"]["fields"]["key"]
    invalid_type = await http_client.post(
        "/api/v1/documents/fields", headers=headers, json=_field_payload(type="carousel")
    )
    assert invalid_type.status_code == 422
    assert invalid_type.json()["detail"]["fields"]["type"]
    invalid_source = await http_client.post(
        "/api/v1/documents/fields",
        headers=headers,
        json=_field_payload(key="unsafe_source", source="system.env"),
    )
    assert invalid_source.status_code == 422
    assert invalid_source.json()["detail"]["fields"]["source"]
    image = await http_client.post(
        "/api/v1/documents/fields",
        headers=headers,
        json=_field_payload(
            key="passport_scan",
            type="image",
            data_type="image",
            source="employee.document:passport",
        ),
    )
    assert image.status_code == 201, image.text
    assert image.json()["data"]["type"] == "image"


async def test_registry_api_caps_image_source_doc_type_at_40(client, db, house):
    """A 41-character doc type cannot enter the 40-character DB column."""
    http_client, state = client
    state["user"] = _registry_user(house)
    headers = {"X-House-ID": str(house.id)}
    source_40 = f"{document_registry.IMAGE_SOURCE_PREFIX}{'a' * 40}"
    source_41 = f"{document_registry.IMAGE_SOURCE_PREFIX}{'a' * 41}"

    accepted = await http_client.post(
        "/api/v1/documents/fields",
        headers=headers,
        json=_field_payload(
            key="passport_40", type="image", data_type="image", source=source_40
        ),
    )
    assert accepted.status_code == 201, accepted.text
    assert accepted.json()["data"]["source"] == source_40

    rejected = await http_client.post(
        "/api/v1/documents/fields",
        headers=headers,
        json=_field_payload(
            key="passport_41", type="image", data_type="image", source=source_41
        ),
    )
    assert rejected.status_code == 422
    assert rejected.json()["detail"]["fields"]["source"]


async def test_registry_api_blocks_builtin_key_edit_and_global_write(
    client, non_super_admin, db
):
    http_client, state, house = non_super_admin
    headers = {"X-House-ID": str(house.id)}

    await document_seed.seed_field_registry(db)
    builtin = (
        await db.execute(
            select(document_models.DocumentField).where(
                document_models.DocumentField.house_id.is_(None),
                document_models.DocumentField.key == "employee_name",
            )
        )
    ).scalar_one()
    own = document_models.DocumentField(
        house_id=house.id,
        key="custom_note",
        label="House Note",
        field_type="text",
        data_type="text",
        is_active=True,
    )
    db.add(own)
    await db.commit()

    builtin_edit = await http_client.patch(
        f"/api/v1/documents/fields/{builtin.id}", headers=headers, json={"label": "Stolen"}
    )
    assert builtin_edit.status_code == 403
    assert builtin_edit.json()["detail"]["code"] == "FIELD_FORBIDDEN"

    global_write = await http_client.post(
        "/api/v1/documents/fields",
        headers=headers,
        json=_field_payload(key="global_note", scope="global"),
    )
    assert global_write.status_code == 403
    assert global_write.json()["detail"]["code"] == "FIELD_FORBIDDEN"

    builtin_key_override = await http_client.post(
        "/api/v1/documents/fields",
        headers=headers,
        json=_field_payload(key="employee_name"),
    )
    assert builtin_key_override.status_code == 403
    assert builtin_key_override.json()["detail"]["code"] == "FIELD_FORBIDDEN"

    await db.refresh(builtin)
    assert builtin.label == "Employee Name"

    viewer_permissions = tuple(p for p in REGISTRY_API_PERMISSIONS if p != FIELD_MANAGE)
    state["user"] = _registry_user(house, permissions=viewer_permissions, user_id=43)
    denied = await http_client.patch(
        f"/api/v1/documents/fields/{own.id}", headers=headers, json={"label": "Stolen"}
    )
    assert denied.status_code == 403
    assert denied.json()["detail"] == PERMISSION_DENIAL
    listed = await http_client.get("/api/v1/documents/fields", headers=headers)
    assert listed.status_code == 200


async def test_registry_api_audits_mutations(client, db, house):
    http_client, state = client
    state["user"] = _registry_user(house, user_id=99)
    headers = {"X-House-ID": str(house.id)}

    created = await http_client.post(
        "/api/v1/documents/fields", headers=headers, json=_field_payload(key="audited_field")
    )
    assert created.status_code == 201, created.text
    field_id = created.json()["data"]["id"]

    patched = await http_client.patch(
        f"/api/v1/documents/fields/{field_id}",
        headers=headers,
        json={"label": "Audited Label"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["data"]["label"] == "Audited Label"

    noc = await _noc_type(db)
    template = document_models.DocumentTemplate(
        document_type_id=noc.id,
        house_id=house.id,
        name="Published Field Guard",
        template_mode="VISUAL",
    )
    db.add(template)
    await db.flush()
    db.add(
        document_models.DocumentTemplateVersion(
            template_id=template.id,
            version_number=1,
            content_json=_custom_ast(),
            variables_schema={"fields": [{"key": "audited_field"}]},
            is_published=True,
        )
    )
    await db.commit()

    blocked = await http_client.delete(
        f"/api/v1/documents/fields/{field_id}", headers=headers
    )
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "FIELD_IN_USE"

    version = (
        await db.execute(
            select(document_models.DocumentTemplateVersion).where(
                document_models.DocumentTemplateVersion.template_id == template.id
            )
        )
    ).scalar_one()
    version.is_published = False
    await db.commit()

    deleted = await http_client.delete(
        f"/api/v1/documents/fields/{field_id}", headers=headers
    )
    assert deleted.status_code == 200, deleted.text

    logs = (
        await db.execute(
            select(ActivityLog)
            .where(
                ActivityLog.module == "document_template",
                ActivityLog.action.in_(["create", "edit", "delete"]),
                ActivityLog.record_id == field_id,
            )
            .order_by(ActivityLog.id)
        )
    ).scalars().all()
    assert [log.action for log in logs] == ["create", "edit", "delete"]
    assert all(log.user_id == 99 for log in logs)
