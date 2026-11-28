"""Template letterhead mode: generated documents honour none/global/house."""

import io
import re
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from PIL import Image
from sqlalchemy import select, text
from sqlalchemy.dialects.sqlite import dialect as sqlite_dialect
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import StaticPool
from sqlalchemy.schema import CreateTable

from app.models.base import Base
from app.models.documents import DocumentLetterhead, DocumentTemplate, DocumentType, DocumentVersion
from app.routers.deps import get_current_user, get_db
from app.routers.documents import router
from app.services import (
    db_service,
    document_numbering,
    document_pdf,
    document_render,
    document_seed,
    house_letterhead,
)
from conftest import make_house

PERMISSIONS = (
    "documents.view",
    "documents.create",
    "documents.edit",
    "documents.generate",
    "documents.templates.view",
    "documents.templates.manage",
    "documents.letterheads.manage",
)


def _user(house):
    return SimpleNamespace(
        id=1,
        name="Tester",
        status="Active",
        houses=[house],
        roles=[
            SimpleNamespace(
                name="Distributor",
                permissions=[SimpleNamespace(name=name) for name in PERMISSIONS],
            )
        ],
    )


def _ast():
    return {
        "schema_version": 1,
        "page": {"orientation": "portrait"},
        "blocks": [{"type": "paragraph", "text": "Hello"}],
    }


def _image_bytes() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (1200, 300), "white").save(buffer, format="JPEG")
    return buffer.getvalue()


@pytest.fixture
async def api(db):
    app = FastAPI()
    app.include_router(router)
    state = {"user": None}

    async def _get_db():
        yield db

    async def _current_user():
        return state["user"]

    app.dependency_overrides[get_db] = _get_db
    app.dependency_overrides[get_current_user] = _current_user
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield client, state


@pytest.mark.parametrize(
    "mode, expect_house_image",
    [("none", False), ("global", False), ("house", True)],
)
async def test_letterhead_mode_controls_generation(
    api, db, tmp_path, monkeypatch, mode, expect_house_image
):
    client, state = api
    house = await make_house(db)
    await document_seed.seed_documents_module(db)
    noc = (
        await db.execute(
            select(document_seed.DocumentType).where(document_seed.DocumentType.code == "NOC")
        )
    ).scalar_one()
    state["user"] = _user(house)
    headers = {"X-House-ID": str(house.id)}

    # A configured house image and a legacy letterhead record are both present:
    # the template mode alone must decide which one reaches the PDF.
    monkeypatch.setattr(house_letterhead, "LETTERHEAD_ROOT", str(tmp_path / "letterheads"))
    monkeypatch.setattr(document_render, "PRIVATE_ROOT", str(tmp_path))
    monkeypatch.setattr(document_pdf, "PRIVATE_ROOT", str(tmp_path))
    folder = tmp_path / "letterheads" / str(house.id)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "page.jpg").write_bytes(_image_bytes())
    house.letterhead_image_path = f"{house.id}/page.jpg"
    db.add(
        DocumentLetterhead(
            name="Legacy",
            organization_name="Legacy Org",
            is_default=True,
            is_active=True,
            phone_numbers=[],
            style_config={},
        )
    )
    await db.commit()
    await db.refresh(house)

    created = await client.post(
        "/api/v1/documents/templates",
        headers=headers,
        json={
            "document_type_id": noc.id,
            "name": f"Letterhead mode {mode}",
            "content_json": _ast(),
            "variables_schema": {"fields": []},
            "letterhead_mode": mode,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["data"]["letterhead_mode"] == mode
    template_id = created.json()["data"]["id"]

    draft = await client.post(
        "/api/v1/documents",
        headers=headers,
        json={"template_id": template_id, "document_data": {}},
    )
    assert draft.status_code == 201, draft.text
    document_id = draft.json()["data"]["id"]

    async def allocate(*args, **kwargs):
        return "NOC-2026-000001"

    async def render(_html):
        return b"%PDF-1.4 letterhead mode"

    monkeypatch.setattr(document_numbering, "allocate_document_number", allocate)
    monkeypatch.setattr(document_pdf, "render_pdf", render)

    generated = await client.post(
        f"/api/v1/documents/{document_id}/generate", headers=headers
    )
    assert generated.status_code == 200, generated.text
    version = (
        await db.execute(
            select(DocumentVersion).where(DocumentVersion.document_id == document_id)
        )
    ).scalar_one()
    html = version.html_snapshot
    assert ('class="house-letterhead"' in html) is expect_house_image
    assert ("Legacy Org" in html) is (mode == "global")


async def test_letterhead_mode_migration_default_is_house(db, monkeypatch):
    document_type = DocumentType(code="MODE", name="Mode", number_prefix="MODE")
    db.add(document_type)
    await db.flush()
    template = DocumentTemplate(document_type_id=document_type.id, name="Legacy")
    db.add(template)
    await db.flush()
    assert template.letterhead_mode == "house"

    # Simulate a deployment whose document_templates table predates the column.
    legacy_engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    try:
        async with legacy_engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
            await conn.exec_driver_sql("DROP TABLE document_templates")
            ddl = str(
                CreateTable(Base.metadata.tables["document_templates"]).compile(
                    dialect=sqlite_dialect()
                )
            )
            ddl, count = re.subn(
                r"\s*letterhead_mode\s+VARCHAR\(16\)\s+NOT\s+NULL,?", "", ddl, count=1
            )
            assert count == 1
            await conn.exec_driver_sql(ddl)
            await conn.exec_driver_sql(
                "INSERT INTO document_templates "
                "(id, document_type_id, name, template_mode, is_default, is_active, is_deleted) "
                "VALUES (1, 1, 'Old', 'PREDEFINED', 0, 1, 0)"
            )

        monkeypatch.setattr(db_service, "engine", legacy_engine)
        monkeypatch.setattr(db_service, "STARTUP_FATAL_ERRORS", [])
        await db_service._migrate_template_letterhead_mode()
        await db_service._migrate_template_letterhead_mode()
        assert db_service.STARTUP_FATAL_ERRORS == []

        async with legacy_engine.begin() as conn:
            mode = (
                await conn.execute(
                    text("SELECT letterhead_mode FROM document_templates WHERE id = 1")
                )
            ).scalar_one()
        assert mode == "house"
    finally:
        await legacy_engine.dispose()


async def _seed_branding_context(api, db, tmp_path, monkeypatch, mode):
    """Create a house image + legacy letterhead and a template in ``mode``."""
    client, state = api
    house = await make_house(db)
    await document_seed.seed_documents_module(db)
    document_type = (
        await db.execute(
            select(document_seed.DocumentType).where(document_seed.DocumentType.code == "NOC")
        )
    ).scalar_one()
    state["user"] = _user(house)
    headers = {"X-House-ID": str(house.id)}

    monkeypatch.setattr(house_letterhead, "LETTERHEAD_ROOT", str(tmp_path / "letterheads"))
    monkeypatch.setattr(document_render, "PRIVATE_ROOT", str(tmp_path))
    monkeypatch.setattr(document_pdf, "PRIVATE_ROOT", str(tmp_path))
    folder = tmp_path / "letterheads" / str(house.id)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "page.jpg").write_bytes(_image_bytes())
    house.letterhead_image_path = f"{house.id}/page.jpg"
    db.add(
        DocumentLetterhead(
            name="Legacy",
            organization_name="Legacy Org",
            is_default=True,
            is_active=True,
            phone_numbers=[],
            style_config={},
        )
    )
    await db.commit()
    await db.refresh(house)

    created = await client.post(
        "/api/v1/documents/templates",
        headers=headers,
        json={
            "document_type_id": document_type.id,
            "name": f"Regression {mode}",
            "content_json": _ast(),
            "variables_schema": {"fields": []},
            "letterhead_mode": mode,
        },
    )
    assert created.status_code == 201, created.text
    return client, headers, house, created.json()["data"]["id"], document_type


async def _generate_version(client, db, monkeypatch, headers, template_id, document_type):
    """Create and generate a document, returning the persisted version."""
    draft = await client.post(
        "/api/v1/documents",
        headers=headers,
        json={"template_id": template_id, "document_data": {}},
    )
    assert draft.status_code == 201, draft.text
    document_id = draft.json()["data"]["id"]

    async def allocate(*args, **kwargs):
        return f"{document_type.number_prefix}-2026-000001"

    async def render(_html):
        return b"%PDF-1.4 regression"

    monkeypatch.setattr(document_numbering, "allocate_document_number", allocate)
    monkeypatch.setattr(document_pdf, "render_pdf", render)

    generated = await client.post(
        f"/api/v1/documents/{document_id}/generate", headers=headers
    )
    assert generated.status_code == 200, generated.text
    return (
        await db.execute(
            select(DocumentVersion).where(DocumentVersion.document_id == document_id)
        )
    ).scalar_one()


def _assert_branding(html, mode):
    assert ('class="house-letterhead"' in html) is (mode == "house")
    assert ("Legacy Org" in html) is (mode == "global")


async def test_saved_version_snapshot_is_immutable_after_mode_change(
    api, db, tmp_path, monkeypatch
):
    client, headers, _house, template_id, document_type = await _seed_branding_context(
        api, db, tmp_path, monkeypatch, "none"
    )
    version = await _generate_version(
        client, db, monkeypatch, headers, template_id, document_type
    )
    html_before = version.html_snapshot
    letterhead_before = version.letterhead_snapshot
    assert 'class="house-letterhead"' not in html_before

    patched = await client.patch(
        f"/api/v1/documents/templates/{template_id}",
        headers=headers,
        json={"letterhead_mode": "house"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["data"]["letterhead_mode"] == "house"

    await db.refresh(version)
    assert version.html_snapshot == html_before
    assert version.letterhead_snapshot == letterhead_before
    assert 'class="house-letterhead"' not in version.html_snapshot


async def test_patch_letterhead_mode_validation(api, db, tmp_path, monkeypatch):
    client, headers, _house, template_id, _document_type = await _seed_branding_context(
        api, db, tmp_path, monkeypatch, "house"
    )

    patched = await client.patch(
        f"/api/v1/documents/templates/{template_id}",
        headers=headers,
        json={"letterhead_mode": "global"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["data"]["letterhead_mode"] == "global"

    invalid = await client.patch(
        f"/api/v1/documents/templates/{template_id}",
        headers=headers,
        json={"letterhead_mode": "BOGUS"},
    )
    assert invalid.status_code == 422
    detail = invalid.json()["detail"]
    assert detail["code"] == "INVALID_LETTERHEAD_MODE"
    assert "letterhead_mode" in detail["fields"]


@pytest.mark.parametrize("mode", ["none", "global", "house"])
async def test_preview_uses_template_letterhead_mode(
    api, db, tmp_path, monkeypatch, mode
):
    client, headers, _house, template_id, _document_type = await _seed_branding_context(
        api, db, tmp_path, monkeypatch, mode
    )

    saved = await client.post(
        "/api/v1/documents/render/preview",
        headers=headers,
        json={"template_id": template_id, "include_letterhead": True},
    )
    assert saved.status_code == 200, saved.text
    _assert_branding(saved.json()["data"]["html"], mode)

    unsaved = await client.post(
        "/api/v1/documents/render/preview-ast",
        headers=headers,
        json={
            "template_id": template_id,
            "content_json": _ast(),
            "variables_schema": {"fields": []},
            "include_letterhead": True,
        },
    )
    assert unsaved.status_code == 200, unsaved.text
    _assert_branding(unsaved.json()["data"]["html"], mode)


async def test_preview_ast_validates_explicit_letterhead_mode(
    api, db, tmp_path, monkeypatch
):
    client, headers, _house, template_id, _document_type = await _seed_branding_context(
        api, db, tmp_path, monkeypatch, "house"
    )
    response = await client.post(
        "/api/v1/documents/render/preview-ast",
        headers=headers,
        json={
            "template_id": template_id,
            "content_json": _ast(),
            "variables_schema": {"fields": []},
            "letterhead_mode": "BOGUS",
        },
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "INVALID_LETTERHEAD_MODE"


async def test_preview_ast_uses_explicit_mode_without_template(
    api, db, tmp_path, monkeypatch
):
    client, headers, _house, _template_id, _document_type = await _seed_branding_context(
        api, db, tmp_path, monkeypatch, "house"
    )
    base = {"content_json": _ast(), "variables_schema": {"fields": []}}

    explicit = await client.post(
        "/api/v1/documents/render/preview-ast",
        headers=headers,
        json={**base, "letterhead_mode": "global"},
    )
    assert explicit.status_code == 200, explicit.text
    _assert_branding(explicit.json()["data"]["html"], "global")

    default = await client.post(
        "/api/v1/documents/render/preview-ast", headers=headers, json=base
    )
    assert default.status_code == 200, default.text
    _assert_branding(default.json()["data"]["html"], "house")
