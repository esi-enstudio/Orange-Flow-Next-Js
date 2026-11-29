"""Generation inputs live in the private employee-document store.

These tests guard the document-bound upload/download contract, tenant
isolation, the dual-owner invariant, and the boot-time schema migration.
"""

import io
import os
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, UploadFile
from httpx import ASGITransport, AsyncClient
from PIL import Image
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import StaticPool

from app.models.activity_log import ActivityLog
from app.models.documents import (
    DocumentField,
    DocumentTemplate,
    DocumentTemplateVersion,
    DocumentType,
    DocumentVersion,
    GeneratedDocument,
)
from app.models.employee import Employee
from app.models.employee_document import EmployeeDocument
from app.routers import deps
from app.routers.documents import router as documents_router
from app.services import db_service, document_numbering, document_pdf, document_render
from app.services import employee_documents as ed
from app.utils.timezone import now_naive
from conftest import make_house

CREATE = "documents.create"
EDIT = "documents.edit"
VIEW = "documents.view"
GENERATE = "documents.generate"
TEMPLATE_VIEW = "documents.templates.view"
ALL_PERMISSIONS = (VIEW, CREATE, EDIT, GENERATE)
INPUT_NOT_FOUND = "INPUT_NOT_FOUND"
INPUT_KEY_INVALID = "INPUT_KEY_INVALID"
EMPLOYEE_REQUIRED = "INPUT_EMPLOYEE_REQUIRED"
HOUSE_CONTEXT_REQUIRED = "HOUSE_CONTEXT_REQUIRED"


def _png_bytes() -> bytes:
    buffer = io.BytesIO()
    Image.effect_noise((32, 32), 80).convert("RGB").save(buffer, format="PNG")
    return buffer.getvalue()


def _solid_png(color: str) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (32, 32), color).save(buffer, format="PNG")
    return buffer.getvalue()


def _user(house, other_house, *, permissions=ALL_PERMISSIONS):
    return SimpleNamespace(
        id=1,
        name="Generation User",
        status="Active",
        houses=[house, other_house],
        roles=[
            SimpleNamespace(
                name="Distributor",
                permissions=[SimpleNamespace(name=permission) for permission in permissions],
            )
        ],
    )


@pytest.fixture
async def house(db):
    return await make_house(db, code="GEN-H1", name="Generation House")


@pytest.fixture
async def other_house(db):
    return await make_house(db, code="GEN-H2", name="Other House")


@pytest.fixture
async def employee(db, house):
    row = Employee(
        house_id=house.id,
        dms_code="DMS-GEN-1",
        itop_number="IT-GEN-1",
        employee_name="Md Karim",
        fathers_name="Md Rahim",
        employee_type="rso",
        status="Active",
        employee_id="EMP-GEN-1",
        joining_date="2021-01-15",
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


@pytest.fixture
async def document_type(db):
    row = DocumentType(code="GEN", name="Generation", number_prefix="GEN")
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


async def _draft(
    db,
    house,
    document_type,
    *,
    employee_id,
    number,
    template_id=1,
    template_version_id=1,
):
    row = GeneratedDocument(
        document_number=number,
        document_type_id=document_type.id,
        template_id=template_id,
        template_version_id=template_version_id,
        house_id=house.id,
        employee_id=employee_id,
        document_title="Generation draft",
        document_data={},
        status="DRAFT",
        current_version=0,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


@pytest.fixture
async def upload_version(db, document_type):
    """Frozen schema used by the upload tests, including both built-in images."""
    template, version = await _published_template(
        db,
        document_type_id=document_type.id,
        house_id=None,
        name="Upload schema",
        with_image=False,
    )
    version.variables_schema = _upload_schema()
    version.content_json = _generation_ast(with_image=True)
    await db.commit()
    await db.refresh(version)
    return version


@pytest.fixture
async def draft(db, house, employee, document_type, upload_version):
    return await _draft(
        db,
        house,
        document_type,
        employee_id=employee.id,
        number="GEN-DRAFT-1",
        template_id=upload_version.template_id,
        template_version_id=upload_version.id,
    )


@pytest.fixture
async def draft_without_employee(db, house, document_type, upload_version):
    return await _draft(
        db,
        house,
        document_type,
        employee_id=None,
        number="GEN-DRAFT-2",
        template_id=upload_version.template_id,
        template_version_id=upload_version.id,
    )


@pytest.fixture
async def foreign_house_draft(db, other_house, document_type, upload_version):
    return await _draft(
        db,
        other_house,
        document_type,
        employee_id=None,
        number="GEN-DRAFT-3",
        template_id=upload_version.template_id,
        template_version_id=upload_version.id,
    )


@pytest.fixture
def private_root(tmp_path, monkeypatch):
    root = tmp_path / "documents"
    monkeypatch.setattr(ed, "PRIVATE_STORAGE_ROOT", str(root))
    monkeypatch.setattr(ed, "STAGING_DIR", str(tmp_path / "staging"))
    monkeypatch.setattr(ed, "PUBLIC_PHOTO_ROOT", str(tmp_path / "photos"))
    return root


@pytest.fixture
def png_upload():
    return UploadFile(filename="nid.png", file=io.BytesIO(_png_bytes()))


@pytest.fixture
def pdf_capture(tmp_path, monkeypatch):
    """Capture generated HTML without writing a real PDF outside the test root."""
    state = {"html": []}
    monkeypatch.setattr(document_pdf, "PRIVATE_ROOT", str(tmp_path / "pdfs"))

    async def _render(html):
        state["html"].append(html)
        return b"%PDF-1.4 document input test"

    async def _allocate(*args, **kwargs):
        return "GEN-2026-000001"

    monkeypatch.setattr(document_pdf, "render_pdf", _render)
    monkeypatch.setattr(document_numbering, "allocate_document_number", _allocate)
    return state


@pytest.fixture
async def client(db, house, other_house):
    app = FastAPI()
    app.include_router(documents_router)
    state = {"user": _user(house, other_house)}

    async def _get_db():
        yield db

    async def _current_user():
        return state["user"]

    app.dependency_overrides[deps.get_db] = _get_db
    app.dependency_overrides[deps.get_current_user] = _current_user
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        yield http, state


async def _rows(db):
    return (await db.execute(select(EmployeeDocument))).scalars().all()


async def test_upload_input_requires_employee_and_house_match(
    client, db, house, foreign_house_draft, draft_without_employee, png_upload, private_root
):
    """A foreign draft leaks nothing; an employee-less draft writes no row or file."""
    http, _state = client

    foreign = await http.post(
        "/api/v1/documents/upload-input",
        headers={"X-House-ID": str(house.id)},
        data={"document_id": str(foreign_house_draft.id), "input_key": "employee_nid"},
        files={"upload": ("nid.png", _png_bytes(), "image/png")},
    )
    assert foreign.status_code == 404
    assert foreign.json()["detail"]["code"] == "DOCUMENT_NOT_FOUND"
    assert await _rows(db) == []

    no_employee = await http.post(
        "/api/v1/documents/upload-input",
        headers={"X-House-ID": str(house.id)},
        data={"document_id": str(draft_without_employee.id), "input_key": "employee_nid"},
        files={"upload": ("nid.png", _png_bytes(), "image/png")},
    )
    assert no_employee.status_code == 422
    assert no_employee.json()["detail"]["code"] == EMPLOYEE_REQUIRED
    assert await _rows(db) == []
    assert not private_root.exists()

    # Both routes require an explicit X-House-ID; neither may fall back to the
    # user's first house for a private generation input.
    no_header_upload = await http.post(
        "/api/v1/documents/upload-input",
        data={"document_id": str(draft_without_employee.id), "input_key": "employee_nid"},
        files={"upload": ("nid.png", _png_bytes(), "image/png")},
    )
    assert no_header_upload.status_code == 400
    assert no_header_upload.json()["detail"]["code"] == HOUSE_CONTEXT_REQUIRED

    no_header_download = await http.get(
        f"/api/v1/documents/{foreign_house_draft.id}/inputs/employee_nid/file"
    )
    assert no_header_download.status_code == 400
    assert no_header_download.json()["detail"]["code"] == HOUSE_CONTEXT_REQUIRED
    assert await _rows(db) == []
    assert not private_root.exists()


async def test_upload_input_stores_private_file_and_metadata(
    client, db, house, other_house, draft, employee, png_upload, private_root
):
    """Upload writes a private dual-owner row; the document-bound URL streams it."""
    http, state = client
    headers = {"X-House-ID": str(house.id)}
    uploaded = await http.post(
        "/api/v1/documents/upload-input",
        headers=headers,
        data={"document_id": str(draft.id), "input_key": "employee_nid"},
        files={"upload": ("nid.png", _png_bytes(), "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    payload = uploaded.json()["data"]

    rows = await _rows(db)
    assert len(rows) == 1
    row = rows[0]
    assert row.employee_id == employee.id
    assert row.generated_document_id == draft.id
    assert row.input_key == "employee_nid"
    assert row.doc_type == "nid"
    assert row.house_id == house.id
    assert row.file_name.startswith("nid")
    assert row.mime_type == "image/webp"
    assert row.file_size > 0
    assert payload["id"] == row.id
    assert payload["download_url"] == (
        f"/api/v1/documents/{draft.id}/inputs/employee_nid/file"
    )

    stored = private_root / row.storage_path
    assert stored.is_file()
    assert row.file_size == os.path.getsize(stored)
    assert "private_uploads" not in payload

    downloaded = await http.get(payload["download_url"], headers=headers)
    assert downloaded.status_code == 200
    assert downloaded.content == stored.read_bytes()
    assert downloaded.headers["content-type"].startswith("image/webp")

    other_house_response = await http.get(
        payload["download_url"], headers={"X-House-ID": str(other_house.id)}
    )
    assert other_house_response.status_code == 404
    assert other_house_response.json()["detail"]["code"] == "DOCUMENT_NOT_FOUND"

    missing = await http.get(
        f"/api/v1/documents/{draft.id}/inputs/not_uploaded/file", headers=headers
    )
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == INPUT_NOT_FOUND

    state["user"] = _user(house, other_house, permissions=(VIEW,))
    denied = await http.post(
        "/api/v1/documents/upload-input",
        headers=headers,
        data={"document_id": str(draft.id), "input_key": "employee_nid"},
        files={"upload": ("nid.png", _png_bytes(), "image/png")},
    )
    assert denied.status_code == 403
    denied_download = await http.get(payload["download_url"], headers=headers)
    assert denied_download.status_code == 403
    assert len(await _rows(db)) == 1

    audits = (
        await db.execute(select(ActivityLog).order_by(ActivityLog.id))
    ).scalars().all()
    assert [(log.module, log.action, log.record_id) for log in audits] == [
        ("documents", "create", row.id),
        ("documents", "view", row.id),
    ]


async def test_custom_image_input_is_bound_from_frozen_schema_and_embedded(
    client, db, house, other_house, document_type, employee, pdf_capture, private_root
):
    """A registry image key drives upload doc_type, validation and generation."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}
    template, version = await _published_template(
        db,
        document_type_id=document_type.id,
        house_id=None,
        name="Custom image schema",
        with_image=False,
    )
    version.variables_schema = _custom_image_schema()
    version.content_json = _custom_image_ast()
    await db.commit()
    custom_draft = await _draft(
        db,
        house,
        document_type,
        employee_id=employee.id,
        number="GEN-CUSTOM-1",
        template_id=template.id,
        template_version_id=version.id,
    )
    custom_draft.document_data = {"custom_note": "ready"}
    await db.commit()

    uploaded = await http.post(
        "/api/v1/documents/upload-input",
        headers=headers,
        data={"document_id": str(custom_draft.id), "input_key": "passport_photo"},
        files={"upload": ("passport.png", _png_bytes(), "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    row = (await _rows(db))[0]
    assert row.input_key == "passport_photo"
    assert row.doc_type == "passport_photo", "doc_type must come from the frozen schema"

    validation_payload = {
        "template_id": template.id,
        "employee_id": employee.id,
        "document_id": custom_draft.id,
        "document_data": {"custom_note": "ready"},
    }
    validated = await http.post(VALIDATE, headers=headers, json=validation_payload)
    assert validated.status_code == 200, validated.text

    generated = await http.post(
        f"/api/v1/documents/{custom_draft.id}/generate", headers=headers
    )
    assert generated.status_code == 200, generated.text
    assert pdf_capture["html"], "generation must render HTML"
    assert "data:image/" in pdf_capture["html"][-1]
    snapshot = (
        await db.execute(
            select(DocumentVersion).where(DocumentVersion.document_id == custom_draft.id)
        )
    ).scalar_one()
    assert "data:image/" in snapshot.html_snapshot

    deleted = await http.delete(
        f"/api/v1/documents/{custom_draft.id}/inputs/passport_photo", headers=headers
    )
    assert deleted.status_code == 200, deleted.text
    after = await http.post(VALIDATE, headers=headers, json=validation_payload)
    assert after.status_code == 422, after.text
    assert after.json()["detail"]["code"] == "IMAGE_SOURCE_MISSING"
    assert after.json()["detail"]["sources"] == ["passport_photo"]


async def test_generation_prefers_document_scoped_input_over_legacy_doc_type(
    client, db, house, document_type, employee, pdf_capture, private_root
):
    """Two drafts sharing a doc type must not cross-use each other's uploads."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}
    template, version = await _published_template(
        db,
        document_type_id=document_type.id,
        house_id=None,
        name="Two draft image schema",
        with_image=False,
    )
    version.variables_schema = _custom_image_schema()
    version.content_json = _custom_image_ast()
    await db.commit()
    older_draft = await _draft(
        db,
        house,
        document_type,
        employee_id=employee.id,
        number="GEN-CUSTOM-1",
        template_id=template.id,
        template_version_id=version.id,
    )
    newer_draft = await _draft(
        db,
        house,
        document_type,
        employee_id=employee.id,
        number="GEN-CUSTOM-2",
        template_id=template.id,
        template_version_id=version.id,
    )
    for document in (older_draft, newer_draft):
        document.document_data = {"custom_note": "ready"}
    await db.commit()

    for document, color in ((older_draft, "red"), (newer_draft, "blue")):
        uploaded = await http.post(
            "/api/v1/documents/upload-input",
            headers=headers,
            data={"document_id": str(document.id), "input_key": "passport_photo"},
            files={"upload": ("passport.png", _solid_png(color), "image/png")},
        )
        assert uploaded.status_code == 201, uploaded.text

    rows = {
        row.generated_document_id: row
        for row in (await _rows(db))
        if row.input_key == "passport_photo"
    }
    assert set(rows) == {older_draft.id, newer_draft.id}
    expected_older = document_render._image_data_uri(
        (private_root / rows[older_draft.id].storage_path).read_bytes()
    )
    expected_newer = document_render._image_data_uri(
        (private_root / rows[newer_draft.id].storage_path).read_bytes()
    )
    assert expected_older != expected_newer

    generated = await http.post(
        f"/api/v1/documents/{older_draft.id}/generate", headers=headers
    )
    assert generated.status_code == 200, generated.text
    rendered_html = pdf_capture["html"][-1]
    assert expected_older in rendered_html
    assert expected_newer not in rendered_html

    snapshot = (
        await db.execute(
            select(DocumentVersion).where(DocumentVersion.document_id == older_draft.id)
        )
    ).scalar_one()
    assert expected_older in snapshot.html_snapshot
    assert expected_newer not in snapshot.html_snapshot


async def test_upload_input_rejects_frozen_schema_doc_type_longer_than_40(
    client, db, house, employee, draft, upload_version, private_root
):
    """An overlong frozen source cannot store a doc_type the DB cannot hold."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}
    upload_version.variables_schema = {
        "fields": [
            {
                "key": "custom_note",
                "label": "Frozen note",
                "type": "text",
                "required": True,
                "readonly": False,
            },
            {
                "key": "passport_photo",
                "label": "Passport Photo",
                "type": "image",
                "data_type": "image",
                "source": f"employee.document:{'a' * 41}",
                "required": False,
                "readonly": False,
            },
        ]
    }
    await db.commit()

    rejected = await http.post(
        "/api/v1/documents/upload-input",
        headers=headers,
        data={"document_id": str(draft.id), "input_key": "passport_photo"},
        files={"upload": ("passport.png", _png_bytes(), "image/png")},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["detail"]["code"] == INPUT_KEY_INVALID
    assert await _rows(db) == []
    assert not private_root.exists()


async def test_upload_input_rejects_unknown_and_non_image_keys(
    client, db, house, employee, draft, private_root
):
    """Only image fields in the draft's frozen schema may accept uploads."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}

    for key in ("unknown_field", "custom_note"):
        rejected = await http.post(
            "/api/v1/documents/upload-input",
            headers=headers,
            data={"document_id": str(draft.id), "input_key": key},
            files={"upload": ("scan.png", _png_bytes(), "image/png")},
        )
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["detail"]["code"] == INPUT_KEY_INVALID

    assert await _rows(db) == []
    assert not private_root.exists()


async def test_upload_input_accepts_builtin_image_keys_from_frozen_schema(
    client, db, house, employee, draft, private_root
):
    """The two seeded image sources keep their historical doc types."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}
    expected = {"employee_nid": "nid", "resignation_letter": "resignation_letter"}

    for key, doc_type in expected.items():
        uploaded = await http.post(
            "/api/v1/documents/upload-input",
            headers=headers,
            data={"document_id": str(draft.id), "input_key": key},
            files={"upload": ("scan.png", _png_bytes(), "image/png")},
        )
        assert uploaded.status_code == 201, uploaded.text

    stored = {row.input_key: row.doc_type for row in await _rows(db)}
    assert stored == expected


async def test_replace_then_remove_invalidates_all_active_inputs(
    client, db, house, employee, draft, upload_version, pdf_capture, private_root
):
    """Remove must invalidate every replaced row, not just the newest one."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}
    for _ in range(2):
        uploaded = await http.post(
            "/api/v1/documents/upload-input",
            headers=headers,
            data={"document_id": str(draft.id), "input_key": "employee_nid"},
            files={"upload": ("nid.png", _png_bytes(), "image/png")},
        )
        assert uploaded.status_code == 201, uploaded.text

    rows = await _rows(db)
    assert len(rows) == 2
    assert all(not row.is_deleted for row in rows)
    draft.document_data = {"custom_note": "ready"}
    await db.commit()
    validation_payload = {
        "template_id": upload_version.template_id,
        "employee_id": employee.id,
        "document_id": draft.id,
        "document_data": {"custom_note": "ready"},
    }
    before = await http.post(VALIDATE, headers=headers, json=validation_payload)
    assert before.status_code == 200, before.text

    deleted = await http.delete(
        f"/api/v1/documents/{draft.id}/inputs/employee_nid", headers=headers
    )
    assert deleted.status_code == 200, deleted.text
    await db.refresh(rows[0])
    await db.refresh(rows[1])
    assert all(row.is_deleted for row in rows)
    delete_log = next(
        log
        for log in (await db.execute(select(ActivityLog))).scalars().all()
        if log.action == "delete"
    )
    assert delete_log.new_values["invalidated_count"] == 2
    assert set(delete_log.new_values["invalidated_ids"]) == {row.id for row in rows}

    after = await http.post(VALIDATE, headers=headers, json=validation_payload)
    assert after.status_code == 422, after.text
    assert after.json()["detail"]["code"] == "IMAGE_SOURCE_MISSING"
    generated = await http.post(f"/api/v1/documents/{draft.id}/generate", headers=headers)
    assert generated.status_code == 422, generated.text
    assert generated.json()["detail"]["code"] == "IMAGE_SOURCE_MISSING"
    assert pdf_capture["html"] == []


async def test_owner_invariant_is_enforced(db, house, generated_document):
    """An ownerless row is invalid; document-only and dual-owner rows are valid."""
    columns = EmployeeDocument.__table__.columns
    assert "generated_document_id" in columns
    assert "input_key" in columns
    assert columns["employee_id"].nullable is True
    assert "ck_employee_document_owner" in {
        constraint.name for constraint in EmployeeDocument.__table__.constraints
    }

    from app.services import document_inputs

    house_id = house.id
    generated_document_id = generated_document.id
    ownerless = EmployeeDocument(
        house_id=house_id,
        employee_id=None,
        generated_document_id=None,
        doc_type="other",
        file_name="orphan.webp",
        storage_path="orphan.webp",
        file_size=1,
    )
    db.add(ownerless)
    with pytest.raises(IntegrityError):
        await db.flush()
    await db.rollback()

    with pytest.raises(ValueError, match="owner is required"):
        document_inputs.validate_owner(employee_id=None, generated_document_id=None)

    document_inputs.validate_owner(
        employee_id=1, generated_document_id=generated_document_id
    )
    document_inputs.validate_owner(
        employee_id=None, generated_document_id=generated_document_id
    )
    row = EmployeeDocument(
        house_id=house_id,
        generated_document_id=generated_document_id,
        input_key="employee_nid",
        doc_type="other",
        file_name="nid.webp",
        storage_path="generated-only.webp",
        file_size=1,
    )
    db.add(row)
    await db.flush()
    assert row.id is not None


@pytest.fixture
async def generated_document(db, house, document_type, employee, upload_version):
    return await _draft(
        db,
        house,
        document_type,
        employee_id=employee.id,
        number="GEN-OWNER-1",
        template_id=upload_version.template_id,
        template_version_id=upload_version.id,
    )


async def test_generation_input_migration_replays_on_legacy_sqlite(monkeypatch):
    """A pre-change table is upgraded once and stays clean on a second boot."""
    legacy_engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    try:
        async with legacy_engine.begin() as conn:
            await conn.run_sync(db_service.Base.metadata.create_all)
            await conn.exec_driver_sql("DROP TABLE employee_documents")
            await conn.exec_driver_sql(
                "CREATE TABLE employee_documents ("
                "id INTEGER NOT NULL, employee_id INTEGER NOT NULL, "
                "house_id INTEGER NOT NULL, doc_type VARCHAR(40) NOT NULL, "
                "title VARCHAR(200), file_name VARCHAR(255) NOT NULL, "
                "storage_path VARCHAR(500) NOT NULL, file_size INTEGER NOT NULL, "
                "mime_type VARCHAR(120), uploaded_by INTEGER, created_at DATETIME, "
                "updated_at DATETIME, is_deleted BOOLEAN NOT NULL, deleted_at DATETIME, "
                "deleted_by INTEGER, PRIMARY KEY (id))"
            )
            await conn.exec_driver_sql(
                "CREATE INDEX ix_employee_documents_employee_active "
                "ON employee_documents (employee_id, is_deleted)"
            )
            await conn.exec_driver_sql(
                "INSERT INTO employee_documents "
                "(id, employee_id, house_id, doc_type, file_name, storage_path, file_size, is_deleted) "
                "VALUES (1, 5, 9, 'nid', 'old.png', '9/5/old.png', 12, 0)"
            )

        monkeypatch.setattr(db_service, "engine", legacy_engine)
        monkeypatch.setattr(db_service, "STARTUP_FATAL_ERRORS", [])
        await db_service._migrate_employee_document_generation_inputs()
        await db_service._migrate_employee_document_generation_inputs()
        assert db_service.STARTUP_FATAL_ERRORS == []

        async with legacy_engine.begin() as conn:
            columns = {
                row[1]: (row[2], bool(row[3]))
                for row in (
                    await conn.execute(text("PRAGMA table_info(employee_documents)"))
                ).all()
            }
            assert columns["employee_id"][1] is False
            assert "generated_document_id" in columns
            assert "input_key" in columns
            indexes = {
                row[1]
                for row in (
                    await conn.execute(
                        text("PRAGMA index_list(employee_documents)")
                    )
                ).all()
            }
            assert "ix_employee_documents_generated_input" in indexes
            assert "ix_employee_documents_employee_active" in indexes
            assert (
                await conn.execute(
                    text("SELECT file_name FROM employee_documents WHERE id = 1")
                )
            ).scalar_one() == "old.png"
    finally:
        await legacy_engine.dispose()


# --------------------------------------------------------------------------- #
# Generation options and dry-run validation (Task 12)
# --------------------------------------------------------------------------- #

GEN_OPTIONS = "/api/v1/documents/generation-options"
VALIDATE = "/api/v1/documents/validate"


def _generation_schema(label="Frozen note"):
    return {
        "fields": [
            {
                "key": "custom_note",
                "label": label,
                "type": "text",
                "required": True,
                "readonly": False,
            }
        ]
    }


def _upload_schema():
    return {
        "fields": [
            {
                "key": "custom_note",
                "label": "Frozen note",
                "type": "text",
                "required": True,
                "readonly": False,
            },
            {
                "key": "employee_nid",
                "label": "Employee NID",
                "type": "image",
                "data_type": "image",
                "source": "employee.document:nid",
                "required": False,
                "readonly": False,
            },
            {
                "key": "resignation_letter",
                "label": "Resignation Letter",
                "type": "image",
                "data_type": "image",
                "source": "employee.document:resignation_letter",
                "required": False,
                "readonly": False,
            },
        ]
    }


def _custom_image_schema():
    return {
        "fields": [
            {
                "key": "custom_note",
                "label": "Frozen note",
                "type": "text",
                "required": True,
                "readonly": False,
            },
            {
                "key": "passport_photo",
                "label": "Passport Photo",
                "type": "image",
                "data_type": "image",
                "source": "employee.document:passport_photo",
                "required": False,
                "readonly": False,
            },
        ]
    }


def _custom_image_ast():
    return {
        "schema_version": 2,
        "page": {"orientation": "portrait"},
        "blocks": [
            {
                "type": "image",
                "source_kind": "dynamic",
                "source": "passport_photo",
                "required": True,
            },
            {"type": "paragraph", "text": "Note: {{ custom_note }}"},
        ],
    }


def _generation_ast(*, with_image):
    blocks = [{"type": "paragraph", "text": "Note: {{ custom_note }}"}]
    if with_image:
        blocks.insert(
            0,
            {
                "type": "image",
                "source_kind": "dynamic",
                "source": "employee_nid",
                "required": True,
            },
        )
    return {
        "schema_version": 2,
        "page": {"orientation": "portrait"},
        "blocks": blocks,
    }


async def _published_template(
    db,
    *,
    document_type_id,
    house_id,
    name,
    with_image,
    published=True,
    is_default=True,
    field_label="Frozen note",
):
    template = DocumentTemplate(
        document_type_id=document_type_id,
        house_id=house_id,
        name=name,
        template_mode="PREDEFINED",
        letterhead_mode="house",
        is_default=is_default,
        is_active=True,
    )
    db.add(template)
    await db.flush()
    version = DocumentTemplateVersion(
        template_id=template.id,
        version_number=1,
        content_json=_generation_ast(with_image=with_image),
        variables_schema=_generation_schema(label=field_label),
        is_published=published,
        published_at=now_naive() if published else None,
    )
    db.add(version)
    await db.commit()
    await db.refresh(template)
    await db.refresh(version)
    return template, version


@pytest.fixture
async def house_type(db, house, document_type):
    row = DocumentType(
        code="GEN",
        house_id=house.id,
        base_type_id=document_type.id,
        name="Generation House",
        name_bn=None,
        number_prefix="GENH",
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


@pytest.fixture
async def generation_templates(db, house, other_house, document_type, house_type):
    global_template, _ = await _published_template(
        db,
        document_type_id=document_type.id,
        house_id=None,
        name="Global GEN",
        with_image=False,
    )
    house_template, _ = await _published_template(
        db,
        document_type_id=house_type.id,
        house_id=house.id,
        name="House GEN",
        with_image=True,
    )
    text_template, _ = await _published_template(
        db,
        document_type_id=house_type.id,
        house_id=house.id,
        name="House GEN text only",
        with_image=False,
        is_default=False,
    )
    distinct_template, _ = await _published_template(
        db,
        document_type_id=house_type.id,
        house_id=house.id,
        name="House GEN distinct fields",
        with_image=False,
        is_default=False,
        field_label="Distinct frozen note",
    )
    unpublished, _ = await _published_template(
        db,
        document_type_id=house_type.id,
        house_id=house.id,
        name="House GEN unpublished",
        with_image=False,
        published=False,
        is_default=False,
    )
    foreign_template, _ = await _published_template(
        db,
        document_type_id=document_type.id,
        house_id=other_house.id,
        name="Foreign secret template",
        with_image=False,
    )
    return SimpleNamespace(
        global_template=global_template,
        house_template=house_template,
        text_template=text_template,
        distinct_template=distinct_template,
        unpublished=unpublished,
        foreign_template=foreign_template,
    )


async def _draft_count(db):
    return (await db.execute(select(func.count(GeneratedDocument.id)))).scalar_one()


async def _audit_count(db):
    return (await db.execute(select(func.count(ActivityLog.id)))).scalar_one()


async def test_generation_options_returns_house_effective_template_and_fields(
    client, db, house, document_type, house_type, generation_templates
):
    """Effective override + global templates, with fields frozen in the version."""
    http, state = client
    headers = {"X-House-ID": str(house.id)}
    # A live deactivation must not alter the published version's fields.
    db.add(
        DocumentField(
            house_id=house.id,
            key="custom_note",
            label="Live label",
            field_type="text",
            data_type="text",
            is_active=False,
        )
    )
    await db.commit()

    response = await http.get(
        GEN_OPTIONS,
        headers=headers,
        params={"document_type_id": document_type.id},
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["document_type"]["id"] == house_type.id
    assert data["document_type"]["code"] == "GEN"
    template_ids = {row["id"] for row in data["templates"]}
    assert generation_templates.house_template.id in template_ids
    assert generation_templates.global_template.id in template_ids
    assert generation_templates.unpublished.id not in template_ids
    assert data["selected_template_id"] == generation_templates.house_template.id
    note = next(field for field in data["fields"] if field["key"] == "custom_note")
    assert note["label"] == "Frozen note"
    assert note["required"] is True
    assert data["required_image_keys"] == ["employee_nid"]
    # Read-only endpoints must not write anything.
    assert await _draft_count(db) == 0
    assert await _audit_count(db) == 0

    no_header = await http.get(GEN_OPTIONS, params={"document_type_id": document_type.id})
    assert no_header.status_code == 400
    assert no_header.json()["detail"]["code"] == HOUSE_CONTEXT_REQUIRED

    state["user"] = _user(house, house, permissions=(VIEW,))
    denied = await http.get(
        GEN_OPTIONS, headers=headers, params={"document_type_id": document_type.id}
    )
    assert denied.status_code == 403

    state["user"] = _user(house, house, permissions=(TEMPLATE_VIEW,))
    template_viewer = await http.get(
        GEN_OPTIONS, headers=headers, params={"document_type_id": document_type.id}
    )
    assert template_viewer.status_code == 200, template_viewer.text


async def test_validate_reports_missing_required_image_before_any_draft_write(
    client, db, house, employee, house_type, generation_templates
):
    """Dry-run validation rejects a missing scan without creating a draft."""
    http, state = client
    headers = {"X-House-ID": str(house.id)}
    payload = {
        "template_id": generation_templates.house_template.id,
        "employee_id": employee.id,
        "document_data": {"custom_note": "ready"},
    }
    text_payload = {
        "template_id": generation_templates.text_template.id,
        "employee_id": employee.id,
        "document_data": {"custom_note": "ready"},
    }

    missing = await http.post(VALIDATE, headers=headers, json=payload)
    assert missing.status_code == 422, missing.text
    detail = missing.json()["detail"]
    assert detail["code"] == "IMAGE_SOURCE_MISSING"
    assert detail["sources"] == ["employee_nid"]
    assert await _draft_count(db) == 0
    assert await _rows(db) == []
    assert await _audit_count(db) == 0

    no_header = await http.post(VALIDATE, json=payload)
    assert no_header.status_code == 400
    assert no_header.json()["detail"]["code"] == HOUSE_CONTEXT_REQUIRED

    valid = await http.post(VALIDATE, headers=headers, json=text_payload)
    assert valid.status_code == 200, valid.text
    assert valid.json() == {"success": True, "data": {"valid": True}}
    assert await _draft_count(db) == 0
    assert await _audit_count(db) == 0

    original_user = state["user"]
    state["user"] = _user(house, house, permissions=(VIEW,))
    denied = await http.post(VALIDATE, headers=headers, json=text_payload)
    assert denied.status_code == 403
    state["user"] = _user(house, house, permissions=(TEMPLATE_VIEW,))
    template_viewer = await http.post(VALIDATE, headers=headers, json=text_payload)
    assert template_viewer.status_code == 200, template_viewer.text
    assert template_viewer.json() == {"success": True, "data": {"valid": True}}
    state["user"] = original_user

    incomplete = await http.post(
        VALIDATE,
        headers=headers,
        json={
            "template_id": generation_templates.text_template.id,
            "employee_id": employee.id,
            "document_data": {"custom_note": ""},
        },
    )
    assert incomplete.status_code == 422, incomplete.text
    assert incomplete.json()["detail"]["code"] == "DOCUMENT_FIELDS_REQUIRED"
    assert await _draft_count(db) == 0
    assert await _audit_count(db) == 0

    unpublished = await http.post(
        VALIDATE,
        headers=headers,
        json={
            "template_id": generation_templates.unpublished.id,
            "employee_id": employee.id,
            "document_data": {"custom_note": "ready"},
        },
    )
    assert unpublished.status_code == 422, unpublished.text
    assert unpublished.json()["detail"]["code"] == "TEMPLATE_NOT_PUBLISHED"
    assert await _draft_count(db) == 0

    foreign = await http.post(
        VALIDATE,
        headers={"X-House-ID": str(house_type.house_id)},
        json={
            "template_id": generation_templates.foreign_template.id,
            "employee_id": employee.id,
            "document_data": {"custom_note": "ready"},
        },
    )
    assert foreign.status_code == 403
    assert foreign.json()["detail"]["code"] == "TEMPLATE_FORBIDDEN"


async def test_generation_options_foreign_template_is_excluded(
    client, db, house, other_house, document_type, generation_templates
):
    """A template from another house is not returned in any options payload."""
    http, _state = client
    response = await http.get(
        GEN_OPTIONS,
        headers={"X-House-ID": str(house.id)},
        params={"document_type_id": document_type.id},
    )
    assert response.status_code == 200, response.text
    body = response.text
    template_ids = {row["id"] for row in response.json()["data"]["templates"]}
    assert generation_templates.foreign_template.id not in template_ids
    assert "Foreign secret template" not in body

    foreign_view = await http.get(
        GEN_OPTIONS,
        headers={"X-House-ID": str(other_house.id)},
        params={"document_type_id": document_type.id},
    )
    assert foreign_view.status_code == 200, foreign_view.text
    foreign_ids = {row["id"] for row in foreign_view.json()["data"]["templates"]}
    assert generation_templates.foreign_template.id in foreign_ids
    assert generation_templates.house_template.id not in foreign_ids


async def test_generation_options_honours_explicit_template_selection(
    client, db, house, document_type, generation_templates
):
    """An explicit template returns its own frozen fields instead of the default's."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}

    default = await http.get(
        GEN_OPTIONS, headers=headers, params={"document_type_id": document_type.id}
    )
    assert default.status_code == 200, default.text
    default_data = default.json()["data"]
    assert default_data["selected_template_id"] == generation_templates.house_template.id
    assert default_data["required_image_keys"] == ["employee_nid"]
    assert next(
        field for field in default_data["fields"] if field["key"] == "custom_note"
    )["label"] == "Frozen note"

    chosen = await http.get(
        GEN_OPTIONS,
        headers=headers,
        params={
            "document_type_id": document_type.id,
            "template_id": generation_templates.distinct_template.id,
        },
    )
    assert chosen.status_code == 200, chosen.text
    data = chosen.json()["data"]
    assert data["selected_template_id"] == generation_templates.distinct_template.id
    assert next(
        field for field in data["fields"] if field["key"] == "custom_note"
    )["label"] == "Distinct frozen note"
    assert data["required_image_keys"] == []
    # The dropdown still lists every eligible candidate, not just the choice.
    template_ids = {row["id"] for row in data["templates"]}
    assert generation_templates.house_template.id in template_ids
    assert generation_templates.distinct_template.id in template_ids
    assert generation_templates.unpublished.id not in template_ids

    for template, reason in (
        (generation_templates.foreign_template, "foreign house"),
        (generation_templates.unpublished, "unpublished"),
    ):
        rejected = await http.get(
            GEN_OPTIONS,
            headers=headers,
            params={
                "document_type_id": document_type.id,
                "template_id": template.id,
            },
        )
        assert rejected.status_code == 403, reason
        assert rejected.json()["detail"]["code"] == "TEMPLATE_FORBIDDEN"

    assert await _draft_count(db) == 0
    assert await _audit_count(db) == 0


INPUT_URL = "/api/v1/documents/{document_id}/inputs/{input_key}"


async def test_delete_generation_input_invalidates_row_and_audit(
    client,
    db,
    house,
    employee,
    draft,
    generation_templates,
    private_root,
):
    """Remove soft-deletes the row, so validation can no longer embed its file."""
    http, _state = client
    headers = {"X-House-ID": str(house.id)}
    uploaded = await http.post(
        "/api/v1/documents/upload-input",
        headers=headers,
        data={"document_id": str(draft.id), "input_key": "employee_nid"},
        files={"upload": ("nid.png", _png_bytes(), "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    download_url = uploaded.json()["data"]["download_url"]
    row = (await _rows(db))[0]
    stored = private_root / row.storage_path
    assert stored.is_file()

    validation_payload = {
        "template_id": generation_templates.house_template.id,
        "employee_id": employee.id,
        "document_id": draft.id,
        "document_data": {"custom_note": "ready"},
    }
    before = await http.post(VALIDATE, headers=headers, json=validation_payload)
    assert before.status_code == 200, before.text

    url = INPUT_URL.format(document_id=draft.id, input_key="employee_nid")
    deleted = await http.delete(url, headers=headers)
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["data"]["is_deleted"] is True
    assert deleted.json()["data"]["input_key"] == "employee_nid"

    await db.refresh(row)
    assert row.is_deleted is True
    assert row.deleted_at is not None
    assert row.deleted_by == 1
    assert stored.is_file(), "files stay on disk for audit"

    missing = await http.get(download_url, headers=headers)
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == INPUT_NOT_FOUND

    after = await http.post(VALIDATE, headers=headers, json=validation_payload)
    assert after.status_code == 422, after.text
    assert after.json()["detail"]["code"] == "IMAGE_SOURCE_MISSING"

    repeat = await http.delete(url, headers=headers)
    assert repeat.status_code == 404
    assert repeat.json()["detail"]["code"] == INPUT_NOT_FOUND

    audits = (
        await db.execute(select(ActivityLog).order_by(ActivityLog.id))
    ).scalars().all()
    assert ("documents", "create", row.id) in [
        (log.module, log.action, log.record_id) for log in audits
    ]
    assert ("documents", "delete", row.id) in [
        (log.module, log.action, log.record_id) for log in audits
    ]
    delete_log = next(log for log in audits if log.action == "delete")
    assert delete_log.new_values["is_deleted"] is True


async def test_delete_generation_input_is_tenant_and_permission_scoped(
    client, db, house, other_house, draft, private_root
):
    """Foreign, header-less and view-only deletes never touch a private input."""
    http, state = client
    headers = {"X-House-ID": str(house.id)}
    uploaded = await http.post(
        "/api/v1/documents/upload-input",
        headers=headers,
        data={"document_id": str(draft.id), "input_key": "employee_nid"},
        files={"upload": ("nid.png", _png_bytes(), "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    url = INPUT_URL.format(document_id=draft.id, input_key="employee_nid")

    foreign = await http.delete(url, headers={"X-House-ID": str(other_house.id)})
    assert foreign.status_code == 404
    assert foreign.json()["detail"]["code"] == "DOCUMENT_NOT_FOUND"

    no_header = await http.delete(url)
    assert no_header.status_code == 400
    assert no_header.json()["detail"]["code"] == HOUSE_CONTEXT_REQUIRED

    state["user"] = _user(house, other_house, permissions=(VIEW,))
    denied = await http.delete(url, headers=headers)
    assert denied.status_code == 403

    row = (await _rows(db))[0]
    assert row.is_deleted is False
    assert row.deleted_at is None
    assert row.deleted_by is None
    audits = (
        await db.execute(select(ActivityLog).order_by(ActivityLog.id))
    ).scalars().all()
    assert [(log.module, log.action) for log in audits] == [("documents", "create")]
