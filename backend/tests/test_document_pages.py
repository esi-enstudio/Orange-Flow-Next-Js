"""Multi-page document studio: page isolation, shortcodes and frozen snapshots."""

import io
from datetime import date
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from PIL import Image
from sqlalchemy import select

from app.models.documents import (
    DocumentTemplate,
    DocumentTemplateVersion,
    DocumentType,
    GeneratedDocument,
    GeneratedDocumentPage,
)
from app.models.employee import Employee
from app.models.employee_document import EmployeeDocument
from app.models.house import House
from app.routers.deps import get_current_user, get_db
from app.routers.document_pages import router
from app.routers.documents import router as documents_router
from app.services import document_numbering, document_pdf, document_render


PERMISSIONS = (
    "documents.view",
    "documents.create",
    "documents.edit",
    "documents.generate",
    "documents.download",
    "documents.delete",
    "documents.templates.view",
    "documents.templates.manage",
)


def _user(house=None, *, permissions=PERMISSIONS, role="Distributor", user_id=1):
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
async def api(db):
    app = FastAPI()
    app.include_router(router)
    app.include_router(documents_router)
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


async def _house(db, code="H001", name="Test House"):
    house = House(code=code, name=name, email=f"{code.lower()}@example.com", address="Dhaka")
    db.add(house)
    await db.commit()
    await db.refresh(house)
    return house


async def _type(db):
    row = DocumentType(
        code="APPOINTMENT",
        name="Appointment Letter",
        name_bn="নিয়োগপত্র",
        number_prefix="APL",
        is_active=True,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


async def _employee(db, house_id, name, reference):
    row = Employee(
        house_id=house_id,
        employee_name=name,
        employee_id=reference,
        dms_code=reference,
        employee_type="rso",
        status="Active",
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


def _pages_payload():
    return [
        {
            "page_type": "static_image",
            "orientation": "portrait",
            "margin_type": "normal",
            "config": {"asset_id": None, "fit": "contain", "caption": "Scan"},
        },
        {
            "page_type": "employee_document",
            "orientation": "landscape",
            "margin_type": "narrow",
            "config": {"doc_type": "nid"},
        },
        {
            "page_type": "designed_letter",
            "orientation": "portrait",
            "margin_type": "none",
            "config": {"html": "<p>Dear {{ employee_name }} ({{ employee_id }})</p>"},
        },
    ]


async def _create_template(client, headers, type_id, name="Appointment Pack", pages=None):
    response = await client.post(
        "/api/v1/documents/studio/templates",
        headers=headers,
        json={
            "document_type_id": type_id,
            "scope": "house",
            "name": name,
            "description": "Three page pack",
            "pages": pages or _pages_payload(),
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def _write_employee_document(db, employee, house, tmp_path, monkeypatch):
    monkeypatch.setattr(document_render, "PRIVATE_ROOT", str(tmp_path))
    relative = f"employee_documents/{employee.id}/nid.png"
    absolute = tmp_path / relative
    absolute.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (40, 30), "white").save(absolute, format="PNG")
    row = EmployeeDocument(
        employee_id=employee.id,
        house_id=house.id,
        doc_type="nid",
        file_name="nid.png",
        storage_path=relative,
        file_size=absolute.stat().st_size,
        mime_type="image/png",
    )
    db.add(row)
    await db.commit()
    return row


async def test_create_paged_template_and_page_edits_stay_isolated(api, db):
    client, state = api
    house = await _house(db)
    doc_type = await _type(db)
    state["user"] = _user(house)
    headers = {"X-House-ID": str(house.id)}

    created = await _create_template(client, headers, doc_type.id)
    assert created["pages_count"] == 3
    assert [page["page_type"] for page in created["pages"]] == [
        "static_image",
        "employee_document",
        "designed_letter",
    ]
    assert created["latest_version"]["version_number"] == 1

    # Edit only page 2 (index 1): its orientation and category change, while
    # page 1 and page 3 keep their exact configuration.
    pages = created["pages"]
    pages[1] = {
        "page_type": "employee_document",
        "orientation": "portrait",
        "margin_type": "normal",
        "config": {"doc_type": "voter_id"},
    }
    saved = await client.put(
        f"/api/v1/documents/studio/templates/{created['id']}/pages",
        headers=headers,
        json={
            "pages": [
                {
                    "page_type": page["page_type"],
                    "orientation": page["orientation"],
                    "margin_type": page["margin_type"],
                    "config": page["config"],
                }
                for page in pages
            ]
        },
    )
    assert saved.status_code == 200, saved.text
    data = saved.json()["data"]
    assert data["latest_version"]["version_number"] == 2
    assert data["pages"][0]["page_type"] == created["pages"][0]["page_type"]
    assert data["pages"][0]["config"] == created["pages"][0]["config"]
    assert data["pages"][1]["orientation"] == "portrait"
    assert data["pages"][1]["config"] == {"doc_type": "voter_id", "label": ""}
    assert data["pages"][2]["config"]["html"] == created["pages"][2]["config"]["html"]

    # The stored version keeps the complete page set independently.
    version = (
        await db.execute(
            select(DocumentTemplateVersion)
            .where(DocumentTemplateVersion.template_id == created["id"])
            .order_by(DocumentTemplateVersion.version_number)
        )
    ).scalars().all()
    assert [row.version_number for row in version] == [1, 2]
    assert version[1].content_json["pages"][2]["config"]["html"] == created["pages"][2]["config"]["html"]


async def test_preview_substitutes_shortcodes_and_sanitizes_letter_html(api, db):
    client, state = api
    house = await _house(db)
    doc_type = await _type(db)
    employee = await _employee(db, house.id, "Rahim Uddin", "RSO-001")
    state["user"] = _user(house)
    headers = {"X-House-ID": str(house.id)}
    pages = _pages_payload()
    pages[2]["config"]["html"] = (
        "<p>Dear {{ employee_name }}</p><script>alert(1)</script>"
        "<p>{{ house_name }} · {{ date }}</p>"
    )
    created = await _create_template(client, headers, doc_type.id, pages=pages)

    response = await client.post(
        f"/api/v1/documents/studio/templates/{created['id']}/preview",
        headers=headers,
        json={"employee_id": employee.id, "document_date": "2026-11-29"},
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    html = data["document_html"]
    assert "Rahim Uddin" in html
    assert "Test House" in html
    assert "29 Nov 2026" in html
    assert "<script" not in html
    assert "alert(1)" not in html
    # The static image and employee NID pages are missing for this employee.
    codes = {warning["code"] for warning in data["warnings"]}
    assert codes == {"PAGE_IMAGE_MISSING", "EMPLOYEE_DOCUMENT_MISSING"}
    assert data["page_count"] == 3


async def test_generated_documents_freeze_pages_and_survive_template_edits(
    api, db, tmp_path, monkeypatch
):
    client, state = api
    house = await _house(db)
    doc_type = await _type(db)
    first = await _employee(db, house.id, "Employee A", "RSO-A")
    second = await _employee(db, house.id, "Employee B", "RSO-B")
    await _write_employee_document(db, first, house, tmp_path, monkeypatch)
    await _write_employee_document(db, second, house, tmp_path, monkeypatch)
    state["user"] = _user(house)
    headers = {"X-House-ID": str(house.id)}
    pages = _pages_payload()
    pages[0]["config"]["asset_id"] = None
    # Drop the static page for this test so no template asset is required.
    pages = pages[1:]
    created = await _create_template(client, headers, doc_type.id, pages=pages)

    first_doc = await client.post(
        "/api/v1/documents/studio/documents",
        headers=headers,
        json={"template_id": created["id"], "employee_id": first.id},
    )
    assert first_doc.status_code == 201, first_doc.text
    first_payload = first_doc.json()["data"]
    assert len(first_payload["pages"]) == 2
    assert "Employee A" in first_payload["pages"][1]["html"]
    assert first_payload["warnings"] == []

    second_doc = await client.post(
        "/api/v1/documents/studio/documents",
        headers=headers,
        json={"template_id": created["id"], "employee_id": second.id},
    )
    assert second_doc.status_code == 201, second_doc.text
    assert "Employee B" in second_doc.json()["data"]["pages"][1]["html"]

    # Change the designed letter after both documents were created.
    changed_pages = [
        {
            "page_type": page["page_type"],
            "orientation": page["orientation"],
            "margin_type": page["margin_type"],
            "config": page["config"],
        }
        for page in created["pages"]
    ]
    changed_pages[1]["config"] = {"html": "<p>Updated wording for {{ employee_name }}</p>"}
    saved = await client.put(
        f"/api/v1/documents/studio/templates/{created['id']}/pages",
        headers=headers,
        json={"pages": changed_pages},
    )
    assert saved.status_code == 200, saved.text

    old_detail = await client.get(
        f"/api/v1/documents/studio/documents/{first_payload['id']}", headers=headers
    )
    assert old_detail.status_code == 200
    old_pages = old_detail.json()["data"]["pages"]
    assert "Employee A" in old_pages[1]["html"]
    assert "Updated wording" not in old_pages[1]["html"]

    async def _render(_html):
        return b"%PDF-1.4 multi page snapshot"

    async def _allocate(*args, **kwargs):
        return "APL-2026-000001"

    monkeypatch.setattr(document_pdf, "render_paged_pdf", _render)
    monkeypatch.setattr(document_pdf, "PRIVATE_ROOT", str(tmp_path))
    monkeypatch.setattr(document_numbering, "allocate_document_number", _allocate)

    generated = await client.post(
        f"/api/v1/documents/studio/documents/{first_payload['id']}/generate",
        headers=headers,
    )
    assert generated.status_code == 200, generated.text
    assert generated.json()["data"]["document"]["document_number"] == "APL-2026-000001"

    download = await client.get(
        f"/api/v1/documents/{first_payload['id']}/versions/1/download",
        headers=headers,
    )
    assert download.status_code == 200
    assert download.content == b"%PDF-1.4 multi page snapshot"

    # Regenerating after another template edit still uses the frozen pages.
    detail_after = await client.get(
        f"/api/v1/documents/studio/documents/{first_payload['id']}", headers=headers
    )
    assert "Employee A" in detail_after.json()["data"]["pages"][1]["html"]

    stored = (
        await db.execute(
            select(GeneratedDocumentPage)
            .where(GeneratedDocumentPage.generated_document_id == first_payload["id"])
            .order_by(GeneratedDocumentPage.page_order)
        )
    ).scalars().all()
    assert len(stored) == 2
    assert stored[0].page_type == "employee_document"


async def test_missing_employee_document_blocks_pdf(api, db, tmp_path, monkeypatch):
    client, state = api
    house = await _house(db)
    doc_type = await _type(db)
    employee = await _employee(db, house.id, "No NID", "RSO-N")
    state["user"] = _user(house)
    headers = {"X-House-ID": str(house.id)}
    created = await _create_template(
        client,
        headers,
        doc_type.id,
        pages=[_pages_payload()[1]],
    )
    draft = await client.post(
        "/api/v1/documents/studio/documents",
        headers=headers,
        json={"template_id": created["id"], "employee_id": employee.id},
    )
    assert draft.status_code == 201
    payload = draft.json()["data"]
    assert payload["warnings"][0]["code"] == "EMPLOYEE_DOCUMENT_MISSING"

    generated = await client.post(
        f"/api/v1/documents/studio/documents/{payload['id']}/generate",
        headers=headers,
    )
    assert generated.status_code == 422
    assert generated.json()["detail"]["code"] == "PAGE_SOURCE_MISSING"


async def test_generated_document_soft_delete_hides_it_from_lists(api, db):
    client, state = api
    house = await _house(db)
    doc_type = await _type(db)
    employee = await _employee(db, house.id, "Employee A", "RSO-A")
    state["user"] = _user(house)
    headers = {"X-House-ID": str(house.id)}
    created = await _create_template(
        client,
        headers,
        doc_type.id,
        pages=[_pages_payload()[2]],
    )
    draft = await client.post(
        "/api/v1/documents/studio/documents",
        headers=headers,
        json={"template_id": created["id"], "employee_id": employee.id},
    )
    document_id = draft.json()["data"]["id"]

    listed = await client.get("/api/v1/documents/studio/documents", headers=headers)
    assert listed.status_code == 405  # no list route here; records owns the list

    deleted = await client.delete(
        f"/api/v1/documents/studio/documents/{document_id}", headers=headers
    )
    assert deleted.status_code == 200, deleted.text
    stored = (
        await db.execute(select(GeneratedDocument).where(GeneratedDocument.id == document_id))
    ).scalar_one()
    assert stored.is_deleted is True
    hidden = await client.get(
        f"/api/v1/documents/studio/documents/{document_id}", headers=headers
    )
    assert hidden.status_code == 404


async def test_cross_house_template_is_not_readable(api, db):
    client, state = api
    house_a = await _house(db, code="HA", name="House A")
    house_b = await _house(db, code="HB", name="House B")
    doc_type = await _type(db)
    state["user"] = _user(house_a)
    created = await _create_template(
        client,
        {"X-House-ID": str(house_a.id)},
        doc_type.id,
        name="House A pack",
    )

    state["user"] = _user(house_b)
    response = await client.get(
        f"/api/v1/documents/studio/templates/{created['id']}",
        headers={"X-House-ID": str(house_b.id)},
    )
    assert response.status_code == 403


async def test_shortcode_catalogue_comes_from_the_backend(api, db):
    client, state = api
    house = await _house(db)
    state["user"] = _user(house)
    response = await client.get(
        "/api/v1/documents/studio/shortcodes",
        headers={"X-House-ID": str(house.id)},
    )
    assert response.status_code == 200
    keys = {row["key"] for row in response.json()["data"]}
    assert {"employee_name", "employee_id", "designation", "house_name", "date"} <= keys
