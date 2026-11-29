"""Multi-page document studio API (page templates + generated page documents).

All routes live under ``/api/v1/documents/studio`` so the existing documents
plan-module mapping keeps covering them. Template permissions reuse the
document template permissions; generated page documents reuse the document
create/edit/generate/download permissions and add ``documents.delete``.
"""

from __future__ import annotations

import hashlib
import logging
import re
from datetime import date
from typing import Optional

from fastapi import (
    APIRouter,
    Depends,
    File,
    HTTPException,
    Query,
    Request,
    UploadFile,
    status,
)
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.documents import (
    DocumentTemplate,
    DocumentTemplateAsset,
    DocumentTemplatePage,
    DocumentTemplateVersion,
    DocumentType,
    DocumentVersion,
    GeneratedDocument,
    GeneratedDocumentPage,
)
from app.models.employee import Employee
from app.models.house import House
from app.models.user import User
from app.routers import documents as documents_api
from app.routers.deps import (
    get_db,
    get_house_context,
    has_any_permission,
    has_permission,
    require_house_context,
)
from app.schemas.document_pages import (
    PagedDocumentCreateIn,
    PagedDocumentUpdateIn,
    PagedPreviewIn,
    PagedTemplateCreateIn,
    PagedTemplatePagesIn,
)
from app.services import document_assets, document_numbering, document_pdf
from app.services import document_pages as page_svc
from app.services import document_service as svc
from app.services import template_assets
from app.utils.access_control import is_super_admin_user
from app.utils.timezone import now_naive

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/documents/studio", tags=["document-studio"])

VIEW = documents_api.VIEW
MANAGE = documents_api.MANAGE
DRAFT_CREATE = documents_api.DRAFT_CREATE
DRAFT_EDIT = documents_api.DRAFT_EDIT
DOC_VIEW = "documents.view"
DOC_DELETE = "documents.delete"

PAGED = "paged"


def _page_error(code: str, message: str, *, status_code: int = 422, extra: Optional[dict] = None):
    detail = {"code": code, "message": message}
    if extra:
        detail.update(extra)
    raise HTTPException(status_code=status_code, detail=detail)


def _parse_date(value: Optional[str]) -> date:
    if not value:
        return now_naive().date()
    try:
        return date.fromisoformat(value)
    except ValueError:
        _page_error("INVALID_DOCUMENT_DATE", "Enter a valid document date")


def _latest_version(db: AsyncSession, template_id: int, *, published_only: bool = False):
    query = select(DocumentTemplateVersion).where(
        DocumentTemplateVersion.template_id == template_id
    )
    if published_only:
        query = query.where(DocumentTemplateVersion.is_published.is_(True))
    query = query.order_by(DocumentTemplateVersion.version_number.desc()).limit(1)
    return query


async def _get_latest_version(
    db: AsyncSession, template_id: int, *, published_only: bool = False
) -> Optional[DocumentTemplateVersion]:
    return (
        await db.execute(_latest_version(db, template_id, published_only=published_only))
    ).scalar_one_or_none()


def _is_paged(version: Optional[DocumentTemplateVersion]) -> bool:
    return bool(version and (version.content_json or {}).get("layout") == PAGED)


def _version_pages(version: DocumentTemplateVersion) -> list[dict]:
    pages = (version.content_json or {}).get("pages")
    return list(pages) if isinstance(pages, list) else []


async def _template_pages(db: AsyncSession, template_id: int) -> list[DocumentTemplatePage]:
    rows = (
        await db.execute(
            select(DocumentTemplatePage)
            .where(
                DocumentTemplatePage.template_id == template_id,
                DocumentTemplatePage.is_deleted.is_(False),
            )
            .order_by(DocumentTemplatePage.page_order)
        )
    ).scalars().all()
    return list(rows)


async def _template_assets(db: AsyncSession, template_id: int, house_context: Optional[int]):
    query = select(DocumentTemplateAsset).where(
        DocumentTemplateAsset.template_id == template_id,
        DocumentTemplateAsset.is_deleted.is_(False),
        or_(
            DocumentTemplateAsset.house_id.is_(None),
            DocumentTemplateAsset.house_id == house_context,
        ),
    )
    return list(
        (await db.execute(query.order_by(DocumentTemplateAsset.id))).scalars().all()
    )


def _serialize_asset(asset: DocumentTemplateAsset) -> dict:
    return {
        "id": asset.id,
        "template_id": asset.template_id,
        "file_name": asset.file_name,
        "content_type": asset.content_type,
        "size_bytes": asset.size_bytes,
        "created_at": asset.created_at.isoformat() if asset.created_at else None,
    }


def _serialize_paged_template(
    template: DocumentTemplate,
    version: Optional[DocumentTemplateVersion],
    pages: list[DocumentTemplatePage],
) -> dict:
    data = svc.serialize_template(
        template,
        {
            "version_number": version.version_number,
            "is_published": version.is_published,
            "published_version": version.version_number if version.is_published else None,
        }
        if version
        else None,
    )
    data.update(
        {
            "layout": PAGED,
            "pages_count": len(pages),
            "pages": [page_svc.serialize_page(page) for page in pages],
        }
    )
    return data


def _serialize_generated_page(page: GeneratedDocumentPage) -> dict:
    content = dict(page.content_json or {})
    config = dict(content.get("config") or {})
    # The rendered fragment already embeds the image; do not ship the data URI twice.
    config.pop("image_uri", None)
    return {
        "id": page.id,
        "page_order": page.page_order,
        "orientation": page.orientation,
        "margin_type": page.margin_type,
        "page_type": page.page_type,
        "html": content.get("html") or "",
        "config": config,
        "warnings": content.get("warnings") or [],
    }


async def _generated_pages(
    db: AsyncSession, document_id: int
) -> list[GeneratedDocumentPage]:
    rows = (
        await db.execute(
            select(GeneratedDocumentPage)
            .where(GeneratedDocumentPage.generated_document_id == document_id)
            .order_by(GeneratedDocumentPage.page_order)
        )
    ).scalars().all()
    return list(rows)


async def _document_detail(db: AsyncSession, document: GeneratedDocument, house_id: int) -> dict:
    document_type = await db.get(DocumentType, document.document_type_id)
    template = await db.get(DocumentTemplate, document.template_id)
    employee = await documents_api._employee_for_house(db, document.employee_id, house_id)
    pages = await _generated_pages(db, document.id)
    versions = (
        await db.execute(
            select(DocumentVersion)
            .where(DocumentVersion.document_id == document.id)
            .order_by(DocumentVersion.version_number.desc())
        )
    ).scalars().all()
    return {
        **documents_api._serialize_document(document),
        "document_type_name": document_type.name if document_type else None,
        "document_type_name_bn": document_type.name_bn if document_type else None,
        "template_name": template.name if template else None,
        "employee_name": employee.employee_name if employee else None,
        "layout": PAGED,
        "pages": [_serialize_generated_page(page) for page in pages],
        "warnings": [
            warning
            for page in pages
            for warning in (page.content_json or {}).get("warnings", [])
        ],
        "versions": [
            documents_api._serialize_document_version(version) for version in versions
        ],
    }


# --------------------------------------------------------------------------- #
# Shortcodes
# --------------------------------------------------------------------------- #

@router.get("/shortcodes")
async def list_shortcodes(
    current_user: User = Depends(has_any_permission([VIEW, DRAFT_CREATE, DOC_VIEW])),
):
    return {"success": True, "data": page_svc.shortcode_list()}


# --------------------------------------------------------------------------- #
# Page templates
# --------------------------------------------------------------------------- #

@router.get("/templates")
async def list_paged_templates(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None, max_length=200),
    document_type_id: Optional[int] = Query(None, ge=1),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([VIEW, DRAFT_CREATE])),
):
    if house_context is None:
        scope_filter = DocumentTemplate.house_id.is_(None)
    else:
        scope_filter = or_(
            DocumentTemplate.house_id.is_(None),
            DocumentTemplate.house_id == house_context,
        )
    query = select(DocumentTemplate).where(
        DocumentTemplate.is_deleted.is_(False),
        DocumentTemplate.is_active.is_(True),
        scope_filter,
    )
    if document_type_id:
        query = query.where(DocumentTemplate.document_type_id == document_type_id)
    if search:
        query = query.where(DocumentTemplate.name.ilike(f"%{search.strip()}%"))
    rows = (
        await db.execute(
            query.order_by(DocumentTemplate.house_id.nullsfirst(), DocumentTemplate.name)
        )
    ).scalars().all()

    versions: dict[int, DocumentTemplateVersion] = {}
    if rows:
        version_rows = (
            await db.execute(
                select(DocumentTemplateVersion)
                .where(DocumentTemplateVersion.template_id.in_([row.id for row in rows]))
                .order_by(
                    DocumentTemplateVersion.template_id,
                    DocumentTemplateVersion.version_number.desc(),
                )
            )
        ).scalars().all()
        for version in version_rows:
            versions.setdefault(version.template_id, version)

    data = []
    for template in rows:
        version = versions.get(template.id)
        if not _is_paged(version):
            continue
        pages = await _template_pages(db, template.id)
        data.append(_serialize_paged_template(template, version, pages))

    total = len(data)
    start = (page - 1) * per_page
    return {
        "success": True,
        "data": data[start : start + per_page],
        "pagination": documents_api._pagination(page, per_page, total),
    }


@router.post("/templates", status_code=status.HTTP_201_CREATED)
async def create_paged_template(
    payload: PagedTemplateCreateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    house_id = None if payload.scope == "global" else house_context
    if payload.scope == "house" and house_id is None:
        _page_error(
            "HOUSE_REQUIRED",
            "Select a house first (X-House-ID header)",
            status_code=400,
        )

    document_type = await documents_api._type_for_write(
        db, payload.document_type_id, None if payload.scope == "global" else house_context
    )
    if document_type.is_deleted or not document_type.is_active:
        _page_error("TYPE_NOT_FOUND", "Document type not found", status_code=404)

    try:
        normalized = page_svc.normalize_pages(
            [page.model_dump() for page in payload.pages]
        )
    except page_svc.PageValidationError as exc:
        _page_error("INVALID_PAGE", str(exc), extra={"fields": {"pages": str(exc)}})

    template, version = await svc.create_template(
        db,
        document_type_id=document_type.id,
        house_id=house_id,
        name=payload.name,
        template_mode="VISUAL",
        letterhead_mode="none",
        description=payload.description,
        is_default=payload.is_default,
        content_json={"schema_version": 1, "blocks": []},
        variables_schema={"fields": []},
        version_notes="Multi-page template",
        publish=True,
        user=current_user,
    )
    version.content_json = {
        "schema_version": 1,
        "layout": PAGED,
        "audience": "all",
        "blocks": [],
        "pages": normalized,
    }
    for page in normalized:
        db.add(
            DocumentTemplatePage(
                template_id=template.id,
                page_order=page["page_order"],
                orientation=page["orientation"],
                margin_type=page["margin_type"],
                page_type=page["page_type"],
                config_json=page["config"],
                created_by=current_user.id,
                updated_by=current_user.id,
            )
        )
    await db.flush()
    await documents_api._audit(
        db,
        request,
        current_user,
        "create",
        template,
        new_values={
            "name": template.name,
            "scope": payload.scope,
            "layout": PAGED,
            "pages": len(normalized),
        },
    )
    await db.commit()
    await db.refresh(template)
    await db.refresh(version)
    pages = await _template_pages(db, template.id)
    return {"success": True, "data": _serialize_paged_template(template, version, pages)}


@router.get("/templates/{template_id}")
async def get_paged_template(
    template_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([VIEW, DRAFT_CREATE])),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    version = await _get_latest_version(db, template.id)
    if not _is_paged(version):
        _page_error("TEMPLATE_NOT_PAGED", "This template is not a multi-page template", status_code=404)
    pages = await _template_pages(db, template.id)
    assets = await _template_assets(db, template.id, house_context)
    data = _serialize_paged_template(template, version, pages)
    data["assets"] = [_serialize_asset(asset) for asset in assets]
    data["versions"] = [
        {
            "version_number": row.version_number,
            "is_published": row.is_published,
            "created_at": row.created_at.isoformat() if row.created_at else None,
        }
        for row in (
            await db.execute(
                select(DocumentTemplateVersion)
                .where(DocumentTemplateVersion.template_id == template.id)
                .order_by(DocumentTemplateVersion.version_number.desc())
            )
        ).scalars().all()
    ]
    return {"success": True, "data": data}


@router.put("/templates/{template_id}/pages")
async def save_paged_template_pages(
    template_id: int,
    payload: PagedTemplatePagesIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    svc.assert_template_writable(template, house_context, current_user)

    assets = await _template_assets(db, template.id, house_context)
    asset_ids = {asset.id for asset in assets}
    try:
        normalized = page_svc.normalize_pages(
            [page.model_dump() for page in payload.pages], asset_ids=asset_ids
        )
    except page_svc.PageValidationError as exc:
        _page_error("INVALID_PAGE", str(exc), extra={"fields": {"pages": str(exc)}})

    now = now_naive()
    old_pages = await _template_pages(db, template.id)
    for row in old_pages:
        row.is_deleted = True
        row.deleted_at = now
        row.deleted_by = current_user.id
    # Flush the soft deletes before inserting the replacement rows so the
    # partial unique index on (template_id, page_order) never sees both sets.
    await db.flush()

    for page in normalized:
        db.add(
            DocumentTemplatePage(
                template_id=template.id,
                page_order=page["page_order"],
                orientation=page["orientation"],
                margin_type=page["margin_type"],
                page_type=page["page_type"],
                config_json=page["config"],
                created_by=current_user.id,
                updated_by=current_user.id,
            )
        )

    await db.execute(
        select(DocumentTemplate.id)
        .where(DocumentTemplate.id == template.id)
        .with_for_update()
    )
    last_number = (
        await db.execute(
            select(func.max(DocumentTemplateVersion.version_number)).where(
                DocumentTemplateVersion.template_id == template.id
            )
        )
    ).scalar() or 0
    version = DocumentTemplateVersion(
        template_id=template.id,
        version_number=last_number + 1,
        content_json={
            "schema_version": 1,
            "layout": PAGED,
            "audience": "all",
            "blocks": [],
            "pages": normalized,
        },
        variables_schema={"fields": []},
        version_notes="Multi-page template saved",
        is_published=True,
        published_at=now,
        created_by=current_user.id,
    )
    db.add(version)
    template.updated_by = current_user.id
    await db.flush()
    await documents_api._audit(
        db,
        request,
        current_user,
        "edit",
        template,
        new_values={"version": version.version_number, "layout": PAGED, "pages": len(normalized)},
    )
    await db.commit()
    await db.refresh(version)
    pages = await _template_pages(db, template.id)
    return {"success": True, "data": _serialize_paged_template(template, version, pages)}


@router.post("/templates/{template_id}/preview")
async def preview_paged_template(
    template_id: int,
    payload: PagedPreviewIn,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([VIEW, DRAFT_CREATE])),
):
    house_id = documents_api._require_explicit_house(house_context)
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_id)
    version = await _get_latest_version(db, template.id)
    if not _is_paged(version):
        _page_error("TEMPLATE_NOT_PAGED", "This template is not a multi-page template", status_code=404)

    if payload.pages is not None:
        try:
            pages = page_svc.normalize_pages(
                [page.model_dump() for page in payload.pages]
            )
        except page_svc.PageValidationError as exc:
            _page_error("INVALID_PAGE", str(exc), extra={"fields": {"pages": str(exc)}})
    else:
        pages = [
            {
                "id": row.id,
                "page_order": row.page_order,
                "orientation": row.orientation,
                "margin_type": row.margin_type,
                "page_type": row.page_type,
                "config": row.config_json or {},
            }
            for row in await _template_pages(db, template.id)
        ]
    if not pages:
        _page_error("PAGES_REQUIRED", "Add at least one page before previewing")

    employee = await documents_api._employee_for_house(
        db, payload.employee_id, house_id
    )
    house = await db.get(House, house_id)
    document_date = _parse_date(payload.document_date)
    rendered = await page_svc.render_pages(
        db,
        template_id=template.id,
        pages=pages,
        employee=employee,
        house=house,
        document_date=document_date,
        html_overrides=payload.html_overrides,
        image_overrides=payload.image_overrides,
    )
    combined = page_svc.combine_rendered_pages(rendered, embed_fonts=False)
    return {
        "success": True,
        "data": {
            "layout": PAGED,
            "page_count": len(rendered),
            "pages": [
                {
                    **{
                        key: value
                        for key, value in page.items()
                        if key not in ("config",)
                    },
                    "config": {
                        key: value
                        for key, value in (page.get("config") or {}).items()
                        if key != "image_uri"
                    },
                }
                for page in rendered
            ],
            "warnings": [warning for page in rendered for warning in page["warnings"]],
            "document_html": combined,
        },
    }


# --------------------------------------------------------------------------- #
# Generated page documents
# --------------------------------------------------------------------------- #

async def _paged_template_and_version(
    db: AsyncSession, template_id: int, house_id: int
) -> tuple[DocumentTemplate, DocumentTemplateVersion]:
    template, version = await documents_api._template_and_version(
        db, template_id, house_id
    )
    if not _is_paged(version):
        _page_error("TEMPLATE_NOT_PAGED", "This template is not a multi-page template", status_code=422)
    return template, version


async def _replace_generated_pages(
    db: AsyncSession,
    document: GeneratedDocument,
    rendered: list[dict],
) -> None:
    await db.execute(
        GeneratedDocumentPage.__table__.delete().where(
            GeneratedDocumentPage.generated_document_id == document.id
        )
    )
    for page in rendered:
        config_clean = {
            key: value
            for key, value in (page.get("config") or {}).items()
            if key != "image_uri"
        }
        db.add(
            GeneratedDocumentPage(
                generated_document_id=document.id,
                source_page_id=page.get("source_page_id"),
                page_order=page["page_order"],
                orientation=page["orientation"],
                margin_type=page["margin_type"],
                page_type=page["page_type"],
                content_json={
                    "config": config_clean,
                    "html": page["html"],
                    "warnings": page["warnings"],
                },
            )
        )
    await db.flush()


@router.post("/documents", status_code=status.HTTP_201_CREATED)
async def create_paged_document(
    payload: PagedDocumentCreateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission(DRAFT_CREATE)),
):
    template, version = await _paged_template_and_version(
        db, payload.template_id, house_context
    )
    employee = await documents_api._employee_for_house(
        db, payload.employee_id, house_context
    )
    if employee is None:
        _page_error(
            "PAGE_EMPLOYEE_REQUIRED",
            "Select an employee before creating a document",
            extra={"fields": {"employee_id": "An employee is required"}},
        )
    house = await db.get(House, house_context)
    if house is None:
        _page_error("HOUSE_NOT_FOUND", "House not found", status_code=404)
    document_date = _parse_date(payload.document_date)
    rendered = await page_svc.render_pages(
        db,
        template_id=template.id,
        pages=_version_pages(version),
        employee=employee,
        house=house,
        document_date=document_date,
        html_overrides=payload.html_overrides,
    )
    title = (payload.title or template.name).strip()
    if not title:
        _page_error("DOCUMENT_TITLE_REQUIRED", "Document title is required")

    document = GeneratedDocument(
        document_number=f"DRAFT-{__import__('uuid').uuid4().hex}",
        document_type_id=template.document_type_id,
        template_id=template.id,
        template_version_id=version.id,
        letterhead_id=None,
        signatory_id=None,
        house_id=house_context,
        employee_id=employee.id,
        document_title=title,
        document_data={
            "layout": PAGED,
            "page_count": len(rendered),
            "document_date": document_date.isoformat(),
            "html_overrides": payload.html_overrides,
            "image_overrides": {},
        },
        status="DRAFT",
        current_version=0,
        created_by=current_user.id,
        updated_by=current_user.id,
    )
    db.add(document)
    await db.flush()
    await _replace_generated_pages(db, document, rendered)
    await documents_api._audit_document(
        db,
        request,
        current_user,
        "create",
        document,
        new_values={
            "document_title": title,
            "template_id": template.id,
            "employee_id": employee.id,
            "pages": len(rendered),
        },
    )
    await db.commit()
    await db.refresh(document)
    return {"success": True, "data": await _document_detail(db, document, house_context)}


@router.get("/documents/{document_id}")
async def get_paged_document(
    document_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission(DOC_VIEW)),
):
    document = await documents_api._document_for_house(db, document_id, house_context)
    return {"success": True, "data": await _document_detail(db, document, house_context)}


@router.patch("/documents/{document_id}")
async def update_paged_document(
    document_id: int,
    payload: PagedDocumentUpdateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission(DRAFT_EDIT)),
):
    document = await documents_api._document_for_house(
        db, document_id, house_context, lock=True
    )
    if document.status != "DRAFT":
        _page_error("DOCUMENT_NOT_DRAFT", "Only draft documents can be edited", status_code=409)
    version = await db.get(DocumentTemplateVersion, document.template_version_id)
    if version is None or not _is_paged(version):
        _page_error("TEMPLATE_VERSION_MISSING", "The saved template version is unavailable")
    template = await db.get(DocumentTemplate, document.template_id)
    if template is None:
        _page_error("TEMPLATE_MISSING", "The saved template is unavailable")

    employee_id = payload.employee_id or document.employee_id
    employee = await documents_api._employee_for_house(db, employee_id, house_context)
    if employee is None:
        _page_error(
            "PAGE_EMPLOYEE_REQUIRED",
            "Select an employee before saving the document",
            extra={"fields": {"employee_id": "An employee is required"}},
        )
    house = await db.get(House, house_context)
    if house is None:
        _page_error("HOUSE_NOT_FOUND", "House not found", status_code=404)

    data = dict(document.document_data or {})
    stored_overrides = dict(data.get("html_overrides") or {})
    if payload.html_overrides is not None:
        stored_overrides.update(payload.html_overrides)
    image_overrides = dict(data.get("image_overrides") or {})
    document_date = _parse_date(payload.document_date or data.get("document_date"))

    rendered = await page_svc.render_pages(
        db,
        template_id=template.id,
        pages=_version_pages(version),
        employee=employee,
        house=house,
        document_date=document_date,
        html_overrides=stored_overrides,
        image_overrides=image_overrides,
    )
    document.employee_id = employee.id
    document.document_data = {
        **data,
        "layout": PAGED,
        "page_count": len(rendered),
        "document_date": document_date.isoformat(),
        "html_overrides": stored_overrides,
        "image_overrides": image_overrides,
    }
    if payload.title:
        document.document_title = payload.title.strip()
    document.updated_by = current_user.id
    await _replace_generated_pages(db, document, rendered)
    await documents_api._audit_document(
        db,
        request,
        current_user,
        "edit",
        document,
        new_values={
            "document_title": document.document_title,
            "employee_id": employee.id,
            "pages": len(rendered),
        },
    )
    await db.commit()
    await db.refresh(document)
    return {"success": True, "data": await _document_detail(db, document, house_context)}


@router.post("/documents/{document_id}/pages/{page_order}/image")
async def upload_paged_document_image(
    document_id: int,
    page_order: int,
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission(DRAFT_EDIT)),
):
    document = await documents_api._document_for_house(
        db, document_id, house_context, lock=True
    )
    if document.status != "DRAFT":
        _page_error("DOCUMENT_NOT_DRAFT", "Only draft documents can be changed", status_code=409)
    version = await db.get(DocumentTemplateVersion, document.template_version_id)
    if version is None or not _is_paged(version):
        _page_error("TEMPLATE_VERSION_MISSING", "The saved template version is unavailable")
    pages = _version_pages(version)
    source = next(
        (page for page in pages if int(page.get("page_order", 0)) == page_order),
        None,
    )
    if source is None or source.get("page_type") != "static_image":
        _page_error("PAGE_NOT_STATIC_IMAGE", "Only a static image page accepts an image upload")
    employee = await documents_api._employee_for_house(
        db, document.employee_id, house_context
    )
    if employee is None:
        _page_error("PAGE_EMPLOYEE_REQUIRED", "Select an employee before uploading an image")
    house = await db.get(House, house_context)
    try:
        relative_path = await document_assets.store_image(
            file,
            house_id=house_context,
            resource="page_overrides",
            record_id=document.id,
        )
    except ValueError as exc:
        _page_error("INVALID_IMAGE", str(exc))

    data = dict(document.document_data or {})
    image_overrides = dict(data.get("image_overrides") or {})
    image_overrides[str(page_order)] = relative_path
    document_date = _parse_date(data.get("document_date"))
    rendered = await page_svc.render_pages(
        db,
        template_id=document.template_id,
        pages=pages,
        employee=employee,
        house=house,
        document_date=document_date,
        html_overrides=dict(data.get("html_overrides") or {}),
        image_overrides=image_overrides,
    )
    document.document_data = {**data, "image_overrides": image_overrides}
    document.updated_by = current_user.id
    await _replace_generated_pages(db, document, rendered)
    await documents_api._audit_document(
        db,
        request,
        current_user,
        "edit",
        document,
        new_values={"page_order": page_order, "image_path": relative_path},
    )
    await db.commit()
    await db.refresh(document)
    page = next(
        (
            item
            for item in await _generated_pages(db, document.id)
            if item.page_order == page_order
        ),
        None,
    )
    return {
        "success": True,
        "data": {
            "page": _serialize_generated_page(page) if page else None,
            "warnings": [warning for item in rendered for warning in item["warnings"]],
        },
    }


@router.post("/documents/{document_id}/generate")
async def generate_paged_document(
    document_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.generate")),
):
    document = await documents_api._document_for_house(
        db, document_id, house_context, lock=True
    )
    if document.status != "DRAFT":
        _page_error("DOCUMENT_NOT_DRAFT", "Only a draft can be generated", status_code=409)
    pages = await _generated_pages(db, document.id)
    if not pages:
        _page_error("PAGES_REQUIRED", "This document has no pages")
    blocking = [
        warning
        for page in pages
        for warning in (page.content_json or {}).get("warnings", [])
        if str(warning.get("code", "")).endswith("_MISSING")
    ]
    if blocking:
        _page_error(
            "PAGE_SOURCE_MISSING",
            "Upload every missing page image before generating",
            extra={"pages": blocking},
        )

    document_type = await db.get(DocumentType, document.document_type_id)
    if document_type is None or document_type.is_deleted or not document_type.is_active:
        _page_error("DOCUMENT_TYPE_UNAVAILABLE", "This document type is no longer available")

    fragments = [(page.content_json or {}).get("html") or "" for page in pages]
    document_html = page_svc.build_document_html(fragments, embed_fonts=True)
    version_number = document.current_version + 1
    document.document_number = await document_numbering.allocate_document_number(
        db,
        house_id=document.house_id,
        document_type_id=document.document_type_id,
        year=now_naive().year,
        prefix=document_type.number_prefix,
    )
    stored_path = None
    try:
        pdf_bytes = await document_pdf.render_paged_pdf(document_html)
        stored_path = document_pdf.store_pdf(document_id=document.id, content=pdf_bytes)
    except Exception as exc:
        await db.rollback()
        if stored_path:
            document_pdf.remove_pdf(stored_path)
        logger.exception("Paged document PDF generation failed for %s", document_id)
        _page_error(
            "PDF_GENERATION_FAILED",
            "The PDF could not be generated. No document number was consumed.",
            status_code=500,
        )

    document.status = "GENERATED"
    document.current_version = version_number
    document.updated_by = current_user.id
    version = DocumentVersion(
        document_id=document.id,
        version_number=version_number,
        pdf_path=stored_path,
        html_snapshot=document_html,
        document_data_snapshot={
            "document_data": document.document_data or {},
            "pages": [
                {
                    "page_order": page.page_order,
                    "orientation": page.orientation,
                    "margin_type": page.margin_type,
                    "page_type": page.page_type,
                    "content": page.content_json,
                }
                for page in pages
            ],
        },
        template_version_id=document.template_version_id,
        letterhead_snapshot=None,
        signatory_snapshot=None,
        file_checksum=hashlib.sha256(pdf_bytes).hexdigest(),
        file_size=len(pdf_bytes),
        generated_by=current_user.id,
    )
    db.add(version)
    try:
        await db.flush()
        await documents_api._audit_document(
            db,
            request,
            current_user,
            "generate",
            document,
            new_values={
                "document_number": document.document_number,
                "version": version_number,
                "sha256": version.file_checksum,
            },
        )
    except Exception:
        await db.rollback()
        document_pdf.remove_pdf(stored_path)
        raise
    await db.commit()
    await db.refresh(document)
    await db.refresh(version)
    return {
        "success": True,
        "data": {
            "document": documents_api._serialize_document(document),
            "version": documents_api._serialize_document_version(version),
        },
    }


@router.delete("/documents/{document_id}")
async def delete_paged_document(
    document_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission(DOC_DELETE)),
):
    document = await documents_api._document_for_house(
        db, document_id, house_context, lock=True
    )
    document.is_deleted = True
    document.deleted_at = now_naive()
    document.deleted_by = current_user.id
    if document.status == "DRAFT":
        document.status = "VOID"
    document.updated_by = current_user.id
    await documents_api._audit_document(
        db,
        request,
        current_user,
        "delete",
        document,
        old_values={"status": document.status, "document_number": document.document_number},
    )
    await db.commit()
    return {"success": True, "data": {"id": document_id, "deleted": True}}
