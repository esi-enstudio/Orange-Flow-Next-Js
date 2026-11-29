"""Document Automation API: templates, branding assets, signatories and PDFs.

Authorization
-------------
* Template reads/writes require the corresponding ``documents.templates.*``
  permission. Letterhead and signatory routes use their dedicated manage
  permissions.
* Global assets are readable by authorized users but writable only by a super
  admin. House assets are scoped by the authorized ``X-House-ID`` context.
* House scope is never accepted from an asset request body.
"""

import logging
import hashlib
import re
import uuid
from datetime import date, datetime, time, timedelta
from typing import Literal, NoReturn, Optional

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.documents import (
    DocumentField,
    DocumentLetterhead,
    DocumentSignatory,
    DocumentTemplate,
    DocumentTemplateAsset,
    DocumentTemplateVersion,
    DocumentType,
    DocumentVersion,
    GeneratedDocument,
    GeneratedDocumentPage,
)
from app.models.activity_log import ActivityLog
from app.models.employee import Employee
from app.models.house import House
from app.models.user import User
from app.routers.deps import (
    get_db,
    get_house_context,
    has_any_permission,
    has_permission,
    require_house_context,
)
from app.schemas.documents import (
    BulkTemplateDeleteIn,
    DocumentLetterheadCreateIn,
    DocumentLetterheadUpdateIn,
    DocumentSignatoryCreateIn,
    DocumentSignatoryUpdateIn,
    GeneratedDocumentCreateIn,
    GeneratedDocumentUpdateIn,
    GenerationValidateIn,
    PreviewAstIn,
    TemplateAssetOut,
    TemplateCreateIn,
    TemplateDuplicateIn,
    TemplatePreviewIn,
    TemplateUpdateIn,
    TemplateVersionIn,
)
from app.services import document_assets
from app.services import document_ast, document_images, document_registry, document_render
from app.services import document_inputs, document_numbering, document_pdf
from app.services import document_service as svc
from app.services import document_types as type_svc
from app.services import employee_documents as employee_document_svc
from app.services import house_letterhead
from app.services import template_assets
from app.utils.activity_logger import log_activity
from app.utils.access_control import is_super_admin_user
from app.utils.timezone import now_naive

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/documents", tags=["documents"])

VIEW = "documents.templates.view"
MANAGE = "documents.templates.manage"
TYPE_VIEW = "documents.types.view"
TYPE_MANAGE = "documents.types.manage"
FIELD_VIEW = "documents.fields.view"
FIELD_MANAGE = "documents.fields.manage"
DRAFT_CREATE = "documents.create"
DRAFT_EDIT = "documents.edit"
MODULE = "document_template"

# Static keys cannot be redefined by a tenant. The two built-in image sources
# live in the registry service rather than `document_ast.VARIABLES`.
BUILTIN_FIELD_KEYS = frozenset(document_ast.VARIABLES) | frozenset(
    document_registry.BUILTIN_IMAGE_FIELDS
)
# Only namespaces the renderer can actually resolve are accepted as sources.
FIELD_SOURCE_RE = re.compile(
    r"(?:employee|house|document|signatory)\.[A-Za-z_][A-Za-z0-9_]*"
)
FIELD_IMAGE_SOURCE_RE = re.compile(
    re.escape(document_registry.IMAGE_SOURCE_PREFIX) + r"[A-Za-z0-9_-]{1,40}"
)
FIELD_DATA_TYPES = frozenset({"text", "image"})


class _TemplateCreatePayload(TemplateCreateIn):
    """Create payload carrying the template-level letterhead mode."""

    letterhead_mode: str = "house"


class _TemplateUpdatePayload(TemplateUpdateIn):
    """Update payload carrying an optional letterhead-mode change."""

    letterhead_mode: Optional[str] = None


class _PreviewAstPayload(PreviewAstIn):
    """Unsaved preview payload with an optional letterhead-mode fallback.

    A registered template always supplies the mode. The explicit value is only
    used when no template can be identified, and is validated in both cases.
    """

    template_id: Optional[int] = None
    letterhead_mode: Optional[str] = None


def _pagination(page: int, per_page: int, total: int) -> dict:
    total_pages = (total + per_page - 1) // per_page if per_page else 0
    return {
        "page": page,
        "per_page": per_page,
        "total": total,
        "total_pages": total_pages,
        "has_next": page < total_pages,
        "has_prev": page > 1,
    }


async def _audit(
    db: AsyncSession,
    request: Request,
    user: User,
    action: str,
    template,
    *,
    old_values: Optional[dict] = None,
    new_values: Optional[dict] = None,
) -> None:
    await log_activity(
        db,
        user_id=user.id,
        user_name=getattr(user, "name", None),
        module=MODULE,
        action=action,
        record_id=template.id,
        record_identifier=template.name,
        old_values=old_values,
        new_values=new_values,
        request=request,
        status_code=200,
        commit=False,
    )


async def _audit_asset(
    db: AsyncSession,
    request: Request,
    user: User,
    action: str,
    resource: str,
    record,
    *,
    old_values: Optional[dict] = None,
    new_values: Optional[dict] = None,
) -> None:
    await log_activity(
        db,
        user_id=user.id,
        user_name=getattr(user, "name", None),
        module="documents",
        action=action,
        record_id=record.id,
        record_identifier=f"{resource}: {record.name}",
        old_values=old_values,
        new_values=new_values,
        request=request,
        status_code=200,
        commit=False,
    )


async def _audit_document(
    db: AsyncSession,
    request: Request,
    user: User,
    action: str,
    document: GeneratedDocument,
    *,
    old_values: Optional[dict] = None,
    new_values: Optional[dict] = None,
) -> None:
    await log_activity(
        db,
        user_id=user.id,
        user_name=getattr(user, "name", None),
        module="documents",
        action=action,
        record_id=document.id,
        record_identifier=document.document_number,
        old_values=old_values,
        new_values=new_values,
        request=request,
        status_code=200,
        commit=False,
    )


def _require_explicit_house(house_context: Optional[int]) -> int:
    """This page has no global scope, so an absent X-House-ID is an error."""
    if house_context is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "HOUSE_CONTEXT_REQUIRED",
                "message": "Please select a house first",
            },
        )
    return house_context


async def _resolve_letterhead_for_house(
    db: AsyncSession,
    house_id: int,
    letterhead_id: Optional[int],
    *,
    house: Optional[House] = None,
):
    """Legacy letterhead is only a fallback when the house has no image.

    Once a house image exists it is the single source of truth for rendering,
    so stale/ambiguous letterhead records must not block document generation.
    """
    if house is None:
        house = await db.get(House, house_id)
    if house is not None and house_letterhead.image_fs_path(house):
        return None
    return await svc.resolve_letterhead(db, house_id, letterhead_id=letterhead_id)


def _house_render_path(house: House) -> Optional[str]:
    """Relative path a document renderer can resolve inside `private_uploads`."""
    relative = getattr(house, "letterhead_image_path", None)
    if not relative:
        return None
    relative = relative.replace("\\", "/").lstrip("/")
    if relative.startswith("letterheads/"):
        return relative
    return f"letterheads/{relative}"


async def _resolve_branding_for_mode(
    db: AsyncSession,
    *,
    house_id: int,
    letterhead_id: Optional[int],
    house: Optional[House],
    mode: str,
    include_letterhead: bool = True,
) -> tuple[Optional[DocumentLetterhead], Optional[str]]:
    """Resolve letterhead + house image consistently for generation and preview.

    Keeping this in one place prevents the editor preview from disagreeing with
    the generated PDF. The ``house`` branch deliberately keeps the original
    house-image-first helper unchanged.
    """
    if not include_letterhead:
        return None, None
    mode = svc._validated_letterhead_mode(mode or "house")
    if mode == "none":
        return None, None
    if mode == "global":
        return (
            await svc.resolve_letterhead(db, house_id, letterhead_id=letterhead_id),
            None,
        )
    return (
        await _resolve_letterhead_for_house(db, house_id, letterhead_id, house=house),
        _house_render_path(house),
    )


def _serialize_document(document: GeneratedDocument) -> dict:
    return {
        "id": document.id,
        "document_number": document.document_number,
        "document_type_id": document.document_type_id,
        "template_id": document.template_id,
        "template_version_id": document.template_version_id,
        "letterhead_id": document.letterhead_id,
        "signatory_id": document.signatory_id,
        "house_id": document.house_id,
        "employee_id": document.employee_id,
        "document_title": document.document_title,
        "document_data": document.document_data or {},
        "status": document.status,
        "current_version": document.current_version,
        "created_at": document.created_at.isoformat() if document.created_at else None,
        "updated_at": document.updated_at.isoformat() if document.updated_at else None,
    }


def _serialize_document_version(version: DocumentVersion) -> dict:
    return {
        "id": version.id,
        "document_id": version.document_id,
        "version_number": version.version_number,
        "template_version_id": version.template_version_id,
        "file_checksum": version.file_checksum,
        "file_size": version.file_size,
        "generated_at": version.generated_at.isoformat() if version.generated_at else None,
        "generated_by": version.generated_by,
        "download_url": (
            f"/api/v1/documents/{version.document_id}/versions/"
            f"{version.version_number}/download"
        ),
    }


async def _document_for_house(
    db: AsyncSession,
    document_id: int,
    house_id: int,
    *,
    lock: bool = False,
) -> GeneratedDocument:
    query = select(GeneratedDocument).where(
        GeneratedDocument.id == document_id,
        GeneratedDocument.house_id == house_id,
        GeneratedDocument.is_deleted.is_(False),
    )
    if lock:
        query = query.with_for_update()
    document = (await db.execute(query)).scalar_one_or_none()
    if document is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "DOCUMENT_NOT_FOUND", "message": "Document not found"},
        )
    return document


def _record_filters(
    *,
    house_id: int,
    status_filter: Optional[str],
    document_type_id: Optional[int],
    from_date: Optional[date],
    to_date: Optional[date],
    search: Optional[str],
    employee_name: Optional[str] = None,
) -> list:
    filters = [
        GeneratedDocument.house_id == house_id,
        GeneratedDocument.is_deleted.is_(False),
    ]
    if status_filter:
        filters.append(GeneratedDocument.status == status_filter)
    if document_type_id is not None:
        filters.append(GeneratedDocument.document_type_id == document_type_id)
    if from_date:
        filters.append(
            GeneratedDocument.created_at >= datetime.combine(from_date, time.min)
        )
    if to_date:
        filters.append(
            GeneratedDocument.created_at
            < datetime.combine(to_date + timedelta(days=1), time.min)
        )
    if employee_name and employee_name.strip():
        filters.append(Employee.employee_name.ilike(f"%{employee_name.strip()}%"))
    if search and search.strip():
        term = f"%{search.strip()}%"
        filters.append(
            or_(
                GeneratedDocument.document_number.ilike(term),
                GeneratedDocument.document_title.ilike(term),
                Employee.employee_name.ilike(term),
                DocumentType.name.ilike(term),
                DocumentType.name_bn.ilike(term),
            )
        )
    return filters


def _serialize_record_row(row) -> dict:
    document, type_name, type_name_bn, employee_name = row
    return {
        **_serialize_document(document),
        "document_type_name": type_name,
        "document_type_name_bn": type_name_bn,
        "employee_name": employee_name,
    }


@router.get("/records")
async def list_generated_document_records(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None, max_length=100),
    status_filter: Optional[Literal["DRAFT", "GENERATED", "VOID"]] = Query(
        None, alias="status"
    ),
    document_type_id: Optional[int] = Query(None, ge=1),
    from_date: Optional[date] = Query(None),
    to_date: Optional[date] = Query(None),
    employee_name: Optional[str] = Query(None, max_length=100),
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    filters = _record_filters(
        house_id=house_context,
        status_filter=status_filter,
        document_type_id=document_type_id,
        from_date=from_date,
        to_date=to_date,
        search=search,
        employee_name=employee_name,
    )
    total = (
        await db.execute(
            select(func.count(GeneratedDocument.id))
            .join(DocumentType, DocumentType.id == GeneratedDocument.document_type_id)
            .outerjoin(Employee, Employee.id == GeneratedDocument.employee_id)
            .where(*filters)
        )
    ).scalar_one()
    rows = (
        await db.execute(
            select(
                GeneratedDocument,
                DocumentType.name,
                DocumentType.name_bn,
                Employee.employee_name,
            )
            .join(DocumentType, DocumentType.id == GeneratedDocument.document_type_id)
            .outerjoin(Employee, Employee.id == GeneratedDocument.employee_id)
            .where(*filters)
            .order_by(GeneratedDocument.created_at.desc(), GeneratedDocument.id.desc())
            .offset((page - 1) * per_page)
            .limit(per_page)
        )
    ).all()
    total_pages = (total + per_page - 1) // per_page
    return {
        "success": True,
        "data": [_serialize_record_row(row) for row in rows],
        "pagination": {
            "page": page,
            "per_page": per_page,
            "total": total,
            "total_pages": total_pages,
            "has_next": page < total_pages,
            "has_prev": page > 1,
        },
    }


@router.get("/records/summary")
async def generated_document_summary(
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    rows = (
        await db.execute(
            select(GeneratedDocument.status, func.count(GeneratedDocument.id))
            .where(
                GeneratedDocument.house_id == house_context,
                GeneratedDocument.is_deleted.is_(False),
            )
            .group_by(GeneratedDocument.status)
        )
    ).all()
    counts = {status: count for status, count in rows}
    return {
        "success": True,
        "data": {
            "total": sum(counts.values()),
            "draft": counts.get("DRAFT", 0),
            "generated": counts.get("GENERATED", 0),
            "void": counts.get("VOID", 0),
        },
    }


@router.get("/records/{document_id}/audit")
async def generated_document_audit(
    document_id: int,
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.audit.view")),
):
    document = await _document_for_house(db, document_id, house_context)
    filters = (
        ActivityLog.module == "documents",
        ActivityLog.record_id == document.id,
    )
    total = (
        await db.execute(
            select(func.count(ActivityLog.id)).where(*filters)
        )
    ).scalar_one()
    logs = (
        await db.execute(
            select(ActivityLog)
            .where(*filters)
            .order_by(ActivityLog.created_at.desc(), ActivityLog.id.desc())
            .offset((page - 1) * per_page)
            .limit(per_page)
        )
    ).scalars().all()
    total_pages = (total + per_page - 1) // per_page
    return {
        "success": True,
        "data": [
            {
                "id": log.id,
                "action": log.action,
                "user_name": log.user_name,
                "record_identifier": log.record_identifier,
                "created_at": log.created_at.isoformat() if log.created_at else None,
                "old_values": log.old_values,
                "new_values": log.new_values,
            }
            for log in logs
        ],
        "pagination": {
            "page": page,
            "per_page": per_page,
            "total": total,
            "total_pages": total_pages,
            "has_next": page < total_pages,
            "has_prev": page > 1,
        },
    }


async def _employee_for_house(
    db: AsyncSession,
    employee_id: Optional[int],
    house_id: int,
) -> Optional[Employee]:
    if employee_id is None:
        return None
    employee = (
        await db.execute(
            select(Employee).where(
                Employee.id == employee_id,
                Employee.house_id == house_id,
            )
        )
    ).scalar_one_or_none()
    if employee is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "EMPLOYEE_NOT_FOUND", "message": "Employee not found in the selected house"},
        )
    return employee


async def _template_and_version(
    db: AsyncSession,
    template_id: int,
    house_id: int,
    *,
    expected_type_id: Optional[int] = None,
) -> tuple[DocumentTemplate, DocumentTemplateVersion]:
    template = await svc.get_template(db, template_id)
    if template.house_id is not None and template.house_id != house_id:
        raise HTTPException(
            status_code=403,
            detail={"code": "TEMPLATE_FORBIDDEN", "message": "This template belongs to another house"},
        )
    if not template.is_active:
        raise HTTPException(
            status_code=422,
            detail={"code": "TEMPLATE_INACTIVE", "message": "This template is inactive"},
        )
    if expected_type_id is not None and template.document_type_id != expected_type_id:
        raise HTTPException(
            status_code=422,
            detail={"code": "TEMPLATE_TYPE_MISMATCH", "message": "The template does not match the document type"},
        )
    version = await svc.latest_version(db, template.id, published_only=True)
    if version is None:
        raise HTTPException(
            status_code=422,
            detail={"code": "TEMPLATE_NOT_PUBLISHED", "message": "Publish a template version before creating a document"},
        )
    return template, version


def _clean_document_data(fields: list, values: dict) -> dict:
    by_key = {field["key"]: field for field in fields}
    unknown = set(values) - by_key.keys()
    readonly = {key for key in values if by_key.get(key, {}).get("readonly")}
    if unknown or readonly:
        invalid = sorted(unknown | readonly)
        raise HTTPException(
            status_code=422,
            detail={
                "code": "INVALID_DOCUMENT_DATA",
                "message": "Document data contains unknown or read-only fields",
                "fields": {key: "This field cannot be supplied" for key in invalid},
            },
        )
    cleaned = {}
    errors = {}
    for key, raw_value in values.items():
        value = raw_value.strip()
        if len(value) > 10_000:
            errors[key] = "Value must be 10,000 characters or fewer"
            continue
        field = by_key[key]
        if value and field.get("type") == "date":
            try:
                date.fromisoformat(value)
            except ValueError:
                errors[key] = "Enter a valid date"
                continue
        if value and field.get("type") == "select" and value not in field.get("options", []):
            errors[key] = "Choose one of the available options"
            continue
        cleaned[key] = value
    if errors:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "INVALID_DOCUMENT_DATA",
                "message": "One or more document fields are invalid",
                "fields": errors,
            },
        )
    return cleaned


def _validate_required_fields(fields: list, context: dict) -> None:
    missing = [
        field["key"]
        for field in fields
        if field.get("required")
        # Image fields are satisfied by an uploaded file or an employee scan,
        # never by plain text in document_data.
        and not document_registry.is_image_field(field)
        and not str(context.get(field["key"], "")).strip()
    ]
    if missing:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "DOCUMENT_FIELDS_REQUIRED",
                "message": "Complete all required document fields before generating",
                "fields": {key: "This field is required" for key in missing},
            },
        )


def _assert_resignation_generation(
    *,
    ast: dict,
    employee: Optional[Employee],
    house: House,
) -> None:
    """House/employee gates shared by every template-based resignation print."""
    audience = ast.get("audience", "all")
    employee_type = str(getattr(employee, "employee_type", "") or "").strip().lower()
    if audience in ("rso", "bp") and employee_type != audience:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "AUDIENCE_MISMATCH",
                "message": f"This template is for {audience.upper()} employees only",
            },
        )
    if employee is None or str(getattr(employee, "status", "")) != "Resigned":
        raise HTTPException(
            status_code=422,
            detail={"code": "EMPLOYEE_NOT_RESIGNED", "message": "The employee has not resigned yet"},
        )
    if not house_letterhead.configured(house):
        raise HTTPException(
            status_code=422,
            detail={"code": "LETTERHEAD_NOT_CONFIGURED", "message": "This house has no letterhead configured"},
        )


async def _render_document_version(
    db: AsyncSession,
    document: GeneratedDocument,
    house: House,
    employee: Optional[Employee],
    user: User,
    request: Request,
    *,
    allocate_number: bool,
) -> DocumentVersion:
    document_type = await db.get(DocumentType, document.document_type_id)
    if document_type is None or document_type.is_deleted or not document_type.is_active:
        raise HTTPException(
            status_code=422,
            detail={"code": "DOCUMENT_TYPE_UNAVAILABLE", "message": "This document type is no longer available"},
        )
    template_version = await db.get(DocumentTemplateVersion, document.template_version_id)
    if template_version is None:
        raise HTTPException(
            status_code=422,
            detail={"code": "TEMPLATE_VERSION_MISSING", "message": "The saved template version is unavailable"},
        )
    template = await db.get(DocumentTemplate, document.template_id)
    if template is None:
        raise HTTPException(status_code=422, detail={"code": "TEMPLATE_MISSING", "message": "The saved template is unavailable"})

    # Generation uses only the saved version's frozen schema. No live registry
    # lookup: a later field edit or deactivation cannot change an old version.
    frozen_registry = document_registry.registry_from_schema(
        template_version.variables_schema
    )
    frozen_keys = document_registry.allowed_keys_from_schema(
        template_version.variables_schema
    )
    ast = svc._validated_ast(template_version.content_json, registry=frozen_registry)
    is_resignation = document_type.code == "RESIGNATION"
    required_keys = document_ast.collect_required_image_keys(ast)
    images: dict = {}
    missing_images: list[str] = []
    if required_keys:
        # Resolve before allocating a number: a missing scan must not consume
        # a document number or leave a half-generated version behind.
        images, missing_images = await document_images.resolve_image_sources(
            db,
            house_id=document.house_id,
            template_id=template.id,
            employee=employee,
            ast=ast,
            registry=frozen_registry,
            document_id=document.id,
        )
    unresolved = sorted(required_keys & set(missing_images))
    if unresolved:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "IMAGE_SOURCE_MISSING",
                "message": "Upload or select every required image before generating",
                "sources": unresolved,
            },
        )
    if is_resignation:
        _assert_resignation_generation(ast=ast, employee=employee, house=house)

    version_number = document.current_version + 1
    if allocate_number:
        document.document_number = await document_numbering.allocate_document_number(
            db,
            house_id=document.house_id,
            document_type_id=document.document_type_id,
            year=now_naive().year,
            prefix=document_type.number_prefix,
        )

    # The template mode decides which branding source generation may use.
    # Previously generated documents keep their own HTML/PDF snapshot, so a
    # later mode change never rewrites what was already produced.
    letterhead, house_render_path = await _resolve_branding_for_mode(
        db,
        house_id=document.house_id,
        letterhead_id=document.letterhead_id,
        house=house,
        mode=template.letterhead_mode or "house",
    )
    signatory = await svc.resolve_signatory(
        db, house_id=document.house_id, signatory_id=document.signatory_id
    )
    fields = (template_version.variables_schema or {}).get("fields", [])
    document_data = dict(document.document_data or {})
    document_data["document_date"] = document_data.get("document_date") or now_naive().date().isoformat()
    document_data["document_title"] = document.document_title
    context, _missing = document_render.resolve_context(
        fields,
        document_data,
        employee=employee,
        house=house,
        document={
            "document_number": document.document_number,
            "document_date": document_data["document_date"],
            "document_title": document.document_title,
        },
        signatory=signatory,
        resignation=is_resignation,
    )
    _validate_required_fields(fields, context)
    html_document = document_render.render_html(
        ast,
        context,
        letterhead=letterhead,
        signatory=signatory,
        title=document.document_title,
        house_letterhead_path=house_render_path,
        images=images,
        registry=frozen_registry,
        allowed_variables=frozen_keys,
    )
    stored_path = None
    document_id = document.id
    try:
        pdf_bytes = await document_pdf.render_pdf(html_document)
        stored_path = document_pdf.store_pdf(document_id=document_id, content=pdf_bytes)
    except Exception as exc:
        await db.rollback()
        if stored_path:
            document_pdf.remove_pdf(stored_path)
        logger.exception("Document PDF generation failed for document %s", document_id)
        raise HTTPException(
            status_code=500,
            detail={
                "code": "PDF_GENERATION_FAILED",
                "message": "The PDF could not be generated. No document number was consumed.",
            },
        ) from exc

    document.document_data = document_data
    document.status = "GENERATED"
    document.current_version = version_number
    document.updated_by = user.id
    version = DocumentVersion(
        document_id=document.id,
        version_number=version_number,
        pdf_path=stored_path,
        html_snapshot=html_document,
        document_data_snapshot=document_data,
        template_version_id=template_version.id,
        letterhead_snapshot=svc.snapshot_letterhead(letterhead),
        signatory_snapshot=svc.snapshot_signatory(signatory),
        file_checksum=hashlib.sha256(pdf_bytes).hexdigest(),
        file_size=len(pdf_bytes),
        generated_by=user.id,
    )
    db.add(version)
    try:
        await db.flush()
        await _audit_document(
            db, request, user, "generate" if allocate_number else "regenerate", document,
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
    try:
        await db.commit()
    except Exception:
        # A failed/ambiguous commit leaves the immutable file in place rather
        # than risking a committed row that points to a deleted PDF.
        await db.rollback()
        raise
    await db.refresh(document)
    await db.refresh(version)
    return version


def _asset_query(model, house_context: Optional[int]):
    query = select(model).where(model.is_deleted.is_(False))
    if house_context is None:
        return query.where(model.house_id.is_(None))
    return query.where(or_(model.house_id.is_(None), model.house_id == house_context))


def _write_scope(scope: str, house_context: Optional[int], user: User) -> Optional[int]:
    if scope == "global":
        if not is_super_admin_user(user):
            raise HTTPException(
                status_code=403,
                detail={"code": "GLOBAL_DOCUMENT_ASSET_FORBIDDEN", "message": "Only a super admin can manage global assets"},
            )
        return None
    if house_context is None:
        raise HTTPException(
            status_code=400,
            detail={"code": "HOUSE_CONTEXT_REQUIRED", "message": "Select a house before managing house assets"},
        )
    return house_context


async def _get_asset_for_scope(db: AsyncSession, model, asset_id: int, house_context: Optional[int]):
    asset = await db.get(model, asset_id)
    if asset is None or asset.is_deleted:
        raise HTTPException(status_code=404, detail={"code": "DOCUMENT_ASSET_NOT_FOUND", "message": "Document asset not found"})
    if asset.house_id is not None and asset.house_id != house_context:
        raise HTTPException(status_code=404, detail={"code": "DOCUMENT_ASSET_NOT_FOUND", "message": "Document asset not found"})
    return asset


async def _set_scope_default(
    db: AsyncSession,
    model,
    house_id: Optional[int],
    *,
    exclude_id: Optional[int] = None,
) -> None:
    scope = model.house_id.is_(None) if house_id is None else model.house_id == house_id
    query = select(model).where(
        scope,
        model.is_deleted.is_(False),
        model.is_active.is_(True),
        model.is_default.is_(True),
    )
    if exclude_id is not None:
        query = query.where(model.id != exclude_id)
    rows = (await db.execute(query.with_for_update())).scalars().all()
    for row in rows:
        row.is_default = False


def _validate_asset_values(payload: dict) -> None:
    email = payload.get("email")
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_EMAIL", "message": "Enter a valid email address"},
        )
    phones = payload.get("phone_numbers")
    if phones is not None and any(len(phone) > 30 for phone in phones):
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_PHONE", "message": "Phone numbers must be 30 characters or fewer"},
        )


# --------------------------------------------------------------------------- #
# Types & variables
# --------------------------------------------------------------------------- #

def _raise_type_error(exc) -> NoReturn:
    """Map a service error onto the document module's HTTP error shape."""
    raise HTTPException(
        status_code=exc.status_code,
        detail={
            "code": exc.code,
            "message": exc.message,
            "fields": exc.fields or {},
        },
    )


def _type_values(row: DocumentType) -> dict:
    """Audit snapshot; the public payload stays byte-compatible with `serialize_type`."""
    return {
        **svc.serialize_type(row),
        "house_id": row.house_id,
        "base_type_id": row.base_type_id,
    }


async def _audit_type(
    db: AsyncSession,
    request: Request,
    user: User,
    action: str,
    row: DocumentType,
    *,
    old_values: Optional[dict] = None,
    new_values: Optional[dict] = None,
) -> None:
    await log_activity(
        db,
        user_id=user.id,
        user_name=getattr(user, "name", None),
        module="documents",
        action=action,
        record_id=row.id,
        record_identifier=row.code,
        old_values=old_values,
        new_values=new_values,
        request=request,
        status_code=200,
        commit=False,
    )


async def _visible_types(
    db: AsyncSession,
    *,
    house_context: Optional[int],
    page: int,
    per_page: int,
    search: Optional[str],
    include_inactive: bool,
) -> tuple[list[DocumentType], int]:
    """Effective list with correct totals when inactive rows are hidden."""
    if include_inactive:
        return await type_svc.list_document_types(
            db, house_id=house_context, page=page, per_page=per_page, search=search
        )

    # The service paginates after the global/override overlay. Collect the
    # small catalog first so filtering inactive rows keeps `total` accurate.
    rows: list[DocumentType] = []
    page_number = 1
    while True:
        batch, total = await type_svc.list_document_types(
            db, house_id=house_context, page=page_number, per_page=100, search=search
        )
        rows.extend(batch)
        if len(rows) >= total or not batch:
            break
        page_number += 1
    rows = [row for row in rows if row.is_active]
    total = len(rows)
    offset = (page - 1) * per_page
    return rows[offset : offset + per_page], total


async def _type_for_write(
    db: AsyncSession, type_id: int, house_context: Optional[int]
) -> DocumentType:
    """Load only a global row or the caller's house row; never a foreign one."""
    query = select(DocumentType).where(
        DocumentType.id == type_id,
        DocumentType.is_deleted.is_(False),
    )
    if house_context is None:
        query = query.where(DocumentType.house_id.is_(None))
    else:
        query = query.where(
            or_(
                DocumentType.house_id.is_(None),
                DocumentType.house_id == house_context,
            )
        )
    row = (await db.execute(query.limit(1))).scalar_one_or_none()
    if row is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "TYPE_NOT_FOUND",
                "message": "Document type not found",
                "fields": {},
            },
        )
    return row


def _type_write_scope(
    row: DocumentType, house_context: Optional[int], user: User
) -> Optional[int]:
    """Global writes need the super-admin (no-house) context."""
    if row.house_id is None:
        if not is_super_admin_user(user):
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "TYPE_FORBIDDEN",
                    "message": "Global document types can only be changed by a super admin",
                    "fields": {},
                },
            )
        return None
    if house_context is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "HOUSE_CONTEXT_REQUIRED",
                "message": "Select a house first (X-House-ID header)",
                "fields": {},
            },
        )
    return house_context


@router.get("/types")
async def list_document_types(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None),
    include_inactive: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(
        has_any_permission([TYPE_VIEW, TYPE_MANAGE, VIEW, "documents.create"])
    ),
):
    try:
        rows, total = await _visible_types(
            db,
            house_context=house_context,
            page=page,
            per_page=per_page,
            search=search,
            include_inactive=include_inactive,
        )
    except type_svc.DocumentTypeError as exc:
        _raise_type_error(exc)
    return {
        "success": True,
        "data": [svc.serialize_type(row) for row in rows],
        "page": page,
        "per_page": per_page,
        "total": total,
    }


@router.post("/types", status_code=status.HTTP_201_CREATED)
async def create_document_type(
    request: Request,
    payload: dict,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(TYPE_MANAGE)),
):
    scope = payload.get("scope")
    values = {
        "name": payload.get("name"),
        "name_bn": payload.get("name_bn"),
        "number_prefix": payload.get("number_prefix"),
        "description": payload.get("description"),
        "is_active": payload.get("is_active", True),
        "user": current_user,
    }
    try:
        if scope == "global":
            if not is_super_admin_user(current_user):
                raise HTTPException(
                    status_code=403,
                    detail={
                        "code": "TYPE_FORBIDDEN",
                        "message": "Global document types can only be changed by a super admin",
                        "fields": {},
                    },
                )
            row = await type_svc.create_document_type(
                db, house_id=None, code=payload.get("code"), **values
            )
        elif scope == "house":
            if house_context is None:
                raise HTTPException(
                    status_code=400,
                    detail={
                        "code": "HOUSE_CONTEXT_REQUIRED",
                        "message": "Select a house first (X-House-ID header)",
                        "fields": {},
                    },
                )
            base_type_id = payload.get("base_type_id")
            if not isinstance(base_type_id, int) or isinstance(base_type_id, bool):
                raise HTTPException(
                    status_code=422,
                    detail={
                        "code": "VALIDATION_ERROR",
                        "message": "base_type_id is required",
                        "fields": {"base_type_id": "Invalid base document type"},
                    },
                )
            row = await type_svc.create_type_override(
                db, house_id=house_context, base_type_id=base_type_id, **values
            )
        else:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "VALIDATION_ERROR",
                    "message": "scope must be global or house",
                    "fields": {"scope": "Invalid scope"},
                },
            )
    except type_svc.DocumentTypeError as exc:
        _raise_type_error(exc)

    await _audit_type(db, request, current_user, "create", row, new_values=_type_values(row))
    await db.commit()
    await db.refresh(row)
    return {"success": True, "data": svc.serialize_type(row)}


@router.patch("/types/{type_id}")
async def update_document_type(
    type_id: int,
    request: Request,
    payload: dict,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(TYPE_MANAGE)),
):
    row = await _type_for_write(db, type_id, house_context)
    write_scope = _type_write_scope(row, house_context, current_user)
    before = _type_values(row)
    try:
        updated = await type_svc.update_document_type(
            db, row, house_id=write_scope, user=current_user, changes=payload
        )
    except type_svc.DocumentTypeError as exc:
        _raise_type_error(exc)

    await _audit_type(
        db, request, current_user, "edit", updated,
        old_values=before, new_values=_type_values(updated),
    )
    await db.commit()
    await db.refresh(updated)
    return {"success": True, "data": svc.serialize_type(updated)}


@router.delete("/types/{type_id}")
async def delete_document_type(
    type_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(TYPE_MANAGE)),
):
    row = await _type_for_write(db, type_id, house_context)
    write_scope = _type_write_scope(row, house_context, current_user)
    before = _type_values(row)
    try:
        await type_svc.delete_document_type(
            db, row, house_id=write_scope, user=current_user
        )
    except type_svc.DocumentTypeError as exc:
        _raise_type_error(exc)

    await _audit_type(db, request, current_user, "delete", row, old_values=before)
    await db.commit()
    return {"success": True, "data": {"id": type_id}}


@router.get("/variables")
async def list_variables(
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    """Variable registry, so an editor can offer the available placeholders."""
    registry = await document_registry.load_registry(db, house_context)
    data = [
        {
            "key": key,
            "label": spec["label"],
            "label_bn": spec["label_bn"],
            "type": spec["type"],
            "source": spec["source"],
            "readonly": spec["is_readonly"],
            "data_type": spec["data_type"],
            "is_required": spec["is_required"],
            "is_built_in": spec["is_built_in"],
        }
        for key, spec in sorted(registry.items())
    ]
    return {"success": True, "data": data}


# --------------------------------------------------------------------------- #
# Document field registry
# --------------------------------------------------------------------------- #

def _raise_field_error(
    status_code: int, code: str, message: str, fields: Optional[dict] = None
) -> NoReturn:
    raise HTTPException(
        status_code=status_code,
        detail={"code": code, "message": message, "fields": fields or {}},
    )


def _clean_field_values(payload: dict, *, partial: bool = False) -> dict:
    """Normalise an API field body into `DocumentField` column values.

    The public key for the widget is `type`; the ORM column stays `field_type`.
    Server-owned values (`house_id`, `is_built_in`, soft-delete columns) are
    deliberately ignored rather than copied from the request.
    """
    if not isinstance(payload, dict):
        _raise_field_error(422, "VALIDATION_ERROR", "A JSON object is required")
    values: dict = {}
    errors: dict = {}

    if not partial or "key" in payload:
        key = payload.get("key")
        if (
            not isinstance(key, str)
            or not key
            or key != key.strip()
            or len(key) > 100
            or not document_ast.PLACEHOLDER_RE.fullmatch("{{ " + key + " }}")
        ):
            errors["key"] = "Use letters, digits and underscores; do not start with a digit"
        else:
            values["key"] = key

    if not partial or "label" in payload:
        label = payload.get("label")
        if not isinstance(label, str) or not label.strip() or len(label) > 200:
            errors["label"] = "Enter a label of 1 to 200 characters"
        else:
            values["label"] = label.strip()

    if not partial or "label_bn" in payload:
        label_bn = payload.get("label_bn")
        if label_bn is not None and (
            not isinstance(label_bn, str) or len(label_bn) > 200
        ):
            errors["label_bn"] = "The Bangla label must be 200 characters or fewer"
        else:
            values["label_bn"] = (label_bn or "").strip() or None

    field_type = None
    if not partial or "type" in payload:
        field_type = payload.get("type")
        if field_type not in document_ast.FIELD_TYPES:
            errors["type"] = "Choose one of the supported field types"
        else:
            values["field_type"] = field_type

    if not partial or "data_type" in payload or field_type is not None:
        data_type = payload.get("data_type")
        if data_type is None:
            values["data_type"] = "image" if field_type == "image" else "text"
        elif data_type not in FIELD_DATA_TYPES:
            errors["data_type"] = "Choose text or image"
        else:
            values["data_type"] = "image" if field_type == "image" else data_type

    if not partial or "source" in payload:
        source = payload.get("source")
        if source in (None, ""):
            values["source"] = None
        elif (
            not isinstance(source, str)
            or len(source) > 200
            or not (
                FIELD_SOURCE_RE.fullmatch(source)
                or FIELD_IMAGE_SOURCE_RE.fullmatch(source)
            )
        ):
            errors["source"] = (
                "Use employee.field, house.field, document.field, "
                "signatory.field or employee.document:<name>"
            )
        else:
            values["source"] = source.strip()

    if not partial or "options" in payload:
        options = payload.get("options") or []
        if (
            not isinstance(options, list)
            or len(options) > 100
            or any(not isinstance(option, str) or len(option) > 200 for option in options)
        ):
            errors["options"] = "Provide up to 100 text options"
        else:
            values["options_json"] = list(options)

    if not partial or "default_value" in payload:
        default_value = payload.get("default_value")
        if default_value is not None and (
            not isinstance(default_value, str) or len(default_value) > 500
        ):
            errors["default_value"] = "The default value must be 500 characters or fewer"
        else:
            values["default_value"] = default_value or None

    for name, default in (
        ("is_readonly", False),
        ("is_required", False),
        ("is_active", True),
    ):
        if not partial or name in payload:
            value = payload.get(name, default)
            if not isinstance(value, bool):
                errors[name] = "Must be true or false"
            else:
                values[name] = value

    if errors:
        _raise_field_error(
            422, "VALIDATION_ERROR", "One or more fields are invalid", errors
        )
    return values


def _field_values(row: DocumentField) -> dict:
    """Audit snapshot using the public `type` key, never the ORM column name."""
    return {
        "id": row.id,
        "house_id": row.house_id,
        "key": row.key,
        "label": row.label,
        "label_bn": row.label_bn,
        "type": row.field_type,
        "source": row.source,
        "data_type": row.data_type,
        "options": list(row.options_json or []),
        "default_value": row.default_value,
        "is_readonly": bool(row.is_readonly),
        "is_required": bool(row.is_required),
        "is_active": bool(row.is_active),
        "is_built_in": bool(row.is_built_in),
    }


def _serialize_field_entry(key: str, spec: dict, row: Optional[DocumentField]) -> dict:
    return {
        "id": row.id if row is not None else None,
        "house_id": row.house_id if row is not None else None,
        "key": key,
        "label": spec["label"],
        "label_bn": spec["label_bn"],
        "type": spec["type"],
        "source": spec["source"],
        "data_type": spec["data_type"],
        "options": list(spec["options"]),
        "default_value": spec["default_value"],
        "is_readonly": bool(spec["is_readonly"]),
        "is_required": bool(spec["is_required"]),
        "is_active": bool(row.is_active) if row is not None else True,
        "is_built_in": bool(spec["is_built_in"]),
    }


async def _field_rows_by_key(
    db: AsyncSession, house_context: Optional[int]
) -> dict[str, DocumentField]:
    query = select(DocumentField).where(DocumentField.is_deleted.is_(False))
    if house_context is None:
        query = query.where(DocumentField.house_id.is_(None))
    else:
        query = query.where(
            or_(
                DocumentField.house_id.is_(None),
                DocumentField.house_id == house_context,
            )
        )
    rows = (await db.execute(query)).unique().scalars().all()
    by_key = {row.key: row for row in rows if row.house_id is None}
    if house_context is not None:
        by_key.update(
            {row.key: row for row in rows if row.house_id == house_context}
        )
    return by_key


def _require_field_write_scope(
    scope: str, house_context: Optional[int], user: User
) -> Optional[int]:
    if scope == "global":
        if not is_super_admin_user(user):
            _raise_field_error(
                403,
                "FIELD_FORBIDDEN",
                "Global document fields can only be changed by a super admin",
            )
        return None
    if house_context is None:
        _raise_field_error(
            400, "HOUSE_CONTEXT_REQUIRED", "Select a house first (X-House-ID header)"
        )
    return house_context


def _assert_builtin_field_allowed(
    key: str, row: Optional[DocumentField], user: User
) -> None:
    if key in BUILTIN_FIELD_KEYS or (row is not None and row.is_built_in):
        if not is_super_admin_user(user):
            _raise_field_error(
                403,
                "FIELD_FORBIDDEN",
                "Built-in document fields can only be changed by a super admin",
            )


async def _field_for_write(
    db: AsyncSession, field_id: int, house_context: Optional[int]
) -> DocumentField:
    row = await db.get(DocumentField, field_id)
    if row is None or row.is_deleted:
        _raise_field_error(404, "FIELD_NOT_FOUND", "Document field not found")
    if row.house_id is not None and row.house_id != house_context:
        _raise_field_error(404, "FIELD_NOT_FOUND", "Document field not found in this house")
    return row


async def _assert_field_key_available(
    db: AsyncSession, key: str, house_id: Optional[int], *, exclude_id: Optional[int] = None
) -> None:
    query = select(DocumentField.id).where(
        DocumentField.key == key,
        DocumentField.is_deleted.is_(False),
    )
    if house_id is None:
        query = query.where(DocumentField.house_id.is_(None))
    else:
        query = query.where(DocumentField.house_id == house_id)
    if exclude_id is not None:
        query = query.where(DocumentField.id != exclude_id)
    if (await db.execute(query.limit(1))).scalar_one_or_none() is not None:
        _raise_field_error(
            409, "FIELD_KEY_TAKEN", "A field with this key already exists in the scope"
        )


async def _assert_field_not_in_published_schema(
    db: AsyncSession, key: str, house_id: Optional[int]
) -> None:
    """A published version keeps its field key; it cannot be soft-deleted."""
    query = (
        select(DocumentTemplateVersion.variables_schema)
        .join(DocumentTemplate, DocumentTemplate.id == DocumentTemplateVersion.template_id)
        .where(DocumentTemplateVersion.is_published.is_(True))
    )
    if house_id is not None:
        query = query.where(
            or_(
                DocumentTemplate.house_id.is_(None),
                DocumentTemplate.house_id == house_id,
            )
        )
    schemas = (await db.execute(query)).scalars().all()
    for schema in schemas:
        fields = schema.get("fields") if isinstance(schema, dict) else None
        if not isinstance(fields, list):
            continue
        if any(isinstance(field, dict) and field.get("key") == key for field in fields):
            _raise_field_error(
                409,
                "FIELD_IN_USE",
                "A published template version still uses this field",
            )


async def _audit_field(
    db: AsyncSession,
    request: Request,
    user: User,
    action: str,
    row: DocumentField,
    *,
    old_values: Optional[dict] = None,
    new_values: Optional[dict] = None,
) -> None:
    await log_activity(
        db,
        user_id=user.id,
        user_name=getattr(user, "name", None),
        module=MODULE,
        action=action,
        record_id=row.id,
        record_identifier=row.key,
        old_values=old_values,
        new_values=new_values,
        request=request,
        status_code=200,
        commit=False,
    )


@router.get("/fields")
async def list_document_fields(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None, max_length=100),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([FIELD_VIEW, FIELD_MANAGE])),
):
    registry = await document_registry.load_registry(db, house_context)
    row_by_key = await _field_rows_by_key(db, house_context)
    entries = [
        _serialize_field_entry(key, spec, row_by_key.get(key))
        for key, spec in registry.items()
    ]
    if search and search.strip():
        term = search.strip().casefold()
        entries = [
            entry
            for entry in entries
            if term in entry["key"].casefold()
            or term in entry["label"].casefold()
            or term in (entry["label_bn"] or "").casefold()
        ]
    entries.sort(key=lambda entry: (entry["house_id"] is not None, entry["key"]))
    total = len(entries)
    offset = (page - 1) * per_page
    return {
        "success": True,
        "data": entries[offset : offset + per_page],
        "page": page,
        "per_page": per_page,
        "total": total,
        "pagination": _pagination(page, per_page, total),
    }


@router.post("/fields", status_code=status.HTTP_201_CREATED)
async def create_document_field(
    request: Request,
    payload: dict,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(FIELD_MANAGE)),
):
    values = _clean_field_values(payload)
    scope = payload.get("scope", "house")
    if scope not in ("global", "house"):
        _raise_field_error(
            422, "VALIDATION_ERROR", "scope must be global or house", {"scope": "Invalid scope"}
        )
    house_id = _require_field_write_scope(scope, house_context, current_user)
    _assert_builtin_field_allowed(values["key"], None, current_user)
    await _assert_field_key_available(db, values["key"], house_id)

    row = DocumentField(
        house_id=house_id,
        is_built_in=False,
        created_by=current_user.id,
        updated_by=current_user.id,
        **values,
    )
    db.add(row)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        _raise_field_error(
            409, "FIELD_KEY_TAKEN", "A field with this key already exists in the scope"
        )
    await _audit_field(db, request, current_user, "create", row, new_values=_field_values(row))
    await db.commit()
    await db.refresh(row)
    return {"success": True, "data": _field_values(row)}


@router.patch("/fields/{field_id}")
async def update_document_field(
    field_id: int,
    request: Request,
    payload: dict,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(FIELD_MANAGE)),
):
    row = await _field_for_write(db, field_id, house_context)
    _require_field_write_scope(
        "global" if row.house_id is None else "house", house_context, current_user
    )
    values = _clean_field_values(payload, partial=True)
    # Image fields stay image-backed even when a partial edit only touches the
    # data type; changing that needs an explicit `type` change.
    if "field_type" not in values and row.field_type == "image":
        values["data_type"] = "image"
    next_key = values.get("key", row.key)
    _assert_builtin_field_allowed(next_key, row, current_user)
    if next_key != row.key:
        await _assert_field_key_available(
            db, next_key, row.house_id, exclude_id=row.id
        )
    before = _field_values(row)
    for name, value in values.items():
        setattr(row, name, value)
    row.updated_by = current_user.id
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        _raise_field_error(
            409, "FIELD_KEY_TAKEN", "A field with this key already exists in the scope"
        )
    await _audit_field(
        db, request, current_user, "edit", row,
        old_values=before, new_values=_field_values(row),
    )
    await db.commit()
    await db.refresh(row)
    return {"success": True, "data": _field_values(row)}


@router.delete("/fields/{field_id}")
async def delete_document_field(
    field_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(FIELD_MANAGE)),
):
    row = await _field_for_write(db, field_id, house_context)
    _require_field_write_scope(
        "global" if row.house_id is None else "house", house_context, current_user
    )
    _assert_builtin_field_allowed(row.key, row, current_user)
    await _assert_field_not_in_published_schema(db, row.key, row.house_id)
    before = _field_values(row)
    row.is_deleted = True
    row.deleted_at = now_naive()
    row.deleted_by = current_user.id
    await _audit_field(db, request, current_user, "delete", row, old_values=before)
    await db.commit()
    return {"success": True, "data": {"id": row.id, "deleted": True}}


# --------------------------------------------------------------------------- #
# House letterhead image (the only letterhead asset used by templates)
# --------------------------------------------------------------------------- #

async def _document_letterhead_house(
    db: AsyncSession, house_context: Optional[int]
) -> House:
    house_id = _require_explicit_house(house_context)
    house = await db.get(House, house_id)
    if house is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "HOUSE_NOT_FOUND", "message": "House not found"},
        )
    return house


def _house_image_state(house: House) -> dict:
    return {
        "house_id": house.id,
        "has_image": house_letterhead.image_fs_path(house) is not None,
    }


async def _audit_house_image(
    db: AsyncSession,
    request: Request,
    user: User,
    house: House,
    action: str,
    *,
    old_values: Optional[dict] = None,
    new_values: Optional[dict] = None,
) -> None:
    await log_activity(
        db,
        user_id=user.id,
        user_name=getattr(user, "name", None),
        module="documents",
        action=action,
        record_id=house.id,
        record_identifier=f"house-letterhead: {house.code}",
        old_values=old_values,
        new_values=new_values,
        request=request,
        status_code=200,
        commit=False,
    )


@router.get("/letterheads/house-image")
async def get_document_house_letterhead_image(
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    house = await _document_letterhead_house(db, house_context)
    return {"success": True, "data": _house_image_state(house)}


@router.get("/letterheads/house-image/file")
async def stream_document_house_letterhead_image(
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    house = await _document_letterhead_house(db, house_context)
    path = house_letterhead.image_fs_path(house)
    if not path:
        raise HTTPException(
            status_code=404,
            detail={"code": "IMAGE_NOT_FOUND", "message": "This house has no letterhead image"},
        )
    return FileResponse(
        path,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.post("/letterheads/house-image")
async def upload_document_house_letterhead_image(
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    house = await _document_letterhead_house(db, house_context)
    previous = house.letterhead_image_path
    try:
        await house_letterhead.store_image(house, file)
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_IMAGE", "message": str(exc)},
        ) from exc
    await _audit_house_image(
        db, request, current_user, house, "edit",
        old_values={"letterhead_image": previous},
        new_values={"letterhead_image": house.letterhead_image_path},
    )
    await db.commit()
    await db.refresh(house)
    return {"success": True, "data": _house_image_state(house)}


@router.delete("/letterheads/house-image")
async def delete_document_house_letterhead_image(
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    house = await _document_letterhead_house(db, house_context)
    previous = house.letterhead_image_path
    if not previous:
        raise HTTPException(
            status_code=404,
            detail={"code": "IMAGE_NOT_FOUND", "message": "This house has no letterhead image"},
        )
    house_letterhead.delete_image(house)
    await _audit_house_image(
        db, request, current_user, house, "delete",
        old_values={"letterhead_image": previous},
    )
    await db.commit()
    await db.refresh(house)
    return {"success": True, "data": _house_image_state(house)}


# --------------------------------------------------------------------------- #
# Templates
# --------------------------------------------------------------------------- #

@router.get("/letterheads")
async def list_document_letterheads(
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    rows = (
        await db.execute(
            _asset_query(DocumentLetterhead, house_context).order_by(
                DocumentLetterhead.house_id.is_not(None),
                DocumentLetterhead.name,
            )
        )
    ).scalars().all()
    return {"success": True, "data": [svc.serialize_letterhead(row) for row in rows]}


@router.post("/letterheads", status_code=status.HTTP_201_CREATED)
async def create_document_letterhead(
    payload: DocumentLetterheadCreateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    values = payload.model_dump(exclude={"scope"})
    _validate_asset_values(values)
    if values["is_default"] and not values["is_active"]:
        raise HTTPException(status_code=422, detail={"code": "INACTIVE_DEFAULT", "message": "A default letterhead must be active"})
    house_id = _write_scope(payload.scope, house_context, current_user)
    if values["is_default"]:
        await _set_scope_default(db, DocumentLetterhead, house_id)
    letterhead = DocumentLetterhead(
        house_id=house_id,
        created_by=current_user.id,
        updated_by=current_user.id,
        **values,
    )
    db.add(letterhead)
    await db.flush()
    await _audit_asset(
        db, request, current_user, "create", "letterhead", letterhead,
        new_values=values,
    )
    await db.commit()
    await db.refresh(letterhead)
    return {"success": True, "data": svc.serialize_letterhead(letterhead)}


@router.get("/letterheads/{letterhead_id}")
async def get_document_letterhead(
    letterhead_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    letterhead = await _get_asset_for_scope(db, DocumentLetterhead, letterhead_id, house_context)
    return {"success": True, "data": svc.serialize_letterhead(letterhead)}


@router.patch("/letterheads/{letterhead_id}")
async def update_document_letterhead(
    letterhead_id: int,
    payload: DocumentLetterheadUpdateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    letterhead = await _get_asset_for_scope(db, DocumentLetterhead, letterhead_id, house_context)
    _write_scope("global" if letterhead.house_id is None else "house", house_context, current_user)
    values = payload.model_dump(exclude_unset=True)
    _validate_asset_values(values)
    if values.get("is_default") is True and values.get("is_active", letterhead.is_active) is False:
        raise HTTPException(status_code=422, detail={"code": "INACTIVE_DEFAULT", "message": "A default letterhead must be active"})
    if values.get("is_active") is False and letterhead.is_default:
        values["is_default"] = False
    if values.get("is_default") is True:
        await _set_scope_default(db, DocumentLetterhead, letterhead.house_id, exclude_id=letterhead.id)
    old_values = {key: getattr(letterhead, key) for key in values}
    for key, value in values.items():
        setattr(letterhead, key, value)
    letterhead.updated_by = current_user.id
    await _audit_asset(
        db, request, current_user, "edit", "letterhead", letterhead,
        old_values=old_values, new_values=values,
    )
    await db.commit()
    await db.refresh(letterhead)
    return {"success": True, "data": svc.serialize_letterhead(letterhead)}


@router.delete("/letterheads/{letterhead_id}")
async def delete_document_letterhead(
    letterhead_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    letterhead = await _get_asset_for_scope(db, DocumentLetterhead, letterhead_id, house_context)
    _write_scope("global" if letterhead.house_id is None else "house", house_context, current_user)
    previous = svc.snapshot_letterhead(letterhead)
    letterhead.is_deleted = True
    letterhead.deleted_at = now_naive()
    letterhead.deleted_by = current_user.id
    letterhead.is_default = False
    await _audit_asset(
        db, request, current_user, "delete", "letterhead", letterhead,
        old_values=previous,
    )
    await db.commit()
    return {"success": True, "data": {"id": letterhead.id, "deleted": True}}


@router.post("/letterheads/{letterhead_id}/logo")
async def upload_document_letterhead_logo(
    letterhead_id: int,
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    letterhead = await _get_asset_for_scope(db, DocumentLetterhead, letterhead_id, house_context)
    _write_scope("global" if letterhead.house_id is None else "house", house_context, current_user)
    try:
        path = await document_assets.store_image(
            file, house_id=letterhead.house_id, resource="letterheads", record_id=letterhead.id
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail={"code": "INVALID_IMAGE", "message": str(exc)}) from exc
    previous = letterhead.logo_path
    letterhead.logo_path = path
    letterhead.updated_by = current_user.id
    try:
        await _audit_asset(
            db, request, current_user, "edit", "letterhead", letterhead,
            old_values={"logo_path": previous}, new_values={"logo_path": path},
        )
        await db.commit()
    except Exception:
        await db.rollback()
        document_assets.remove_image(path)
        raise
    await db.refresh(letterhead)
    return {"success": True, "data": svc.serialize_letterhead(letterhead)}


@router.get("/letterheads/{letterhead_id}/logo")
async def stream_document_letterhead_logo(
    letterhead_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.letterheads.manage")),
):
    letterhead = await _get_asset_for_scope(db, DocumentLetterhead, letterhead_id, house_context)
    path = document_assets.image_fs_path(letterhead.logo_path)
    if not path:
        raise HTTPException(status_code=404, detail={"code": "IMAGE_NOT_FOUND", "message": "Letterhead logo not found"})
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/signatories")
async def list_document_signatories(
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.signatories.manage")),
):
    rows = (
        await db.execute(
            _asset_query(DocumentSignatory, house_context).order_by(
                DocumentSignatory.house_id.is_not(None),
                DocumentSignatory.name,
            )
        )
    ).scalars().all()
    return {"success": True, "data": [svc.serialize_signatory(row) for row in rows]}


@router.post("/signatories", status_code=status.HTTP_201_CREATED)
async def create_document_signatory(
    payload: DocumentSignatoryCreateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.signatories.manage")),
):
    values = payload.model_dump(exclude={"scope"})
    if values["is_default"] and not values["is_active"]:
        raise HTTPException(status_code=422, detail={"code": "INACTIVE_DEFAULT", "message": "A default signatory must be active"})
    house_id = _write_scope(payload.scope, house_context, current_user)
    if values["is_default"]:
        await _set_scope_default(db, DocumentSignatory, house_id)
    signatory = DocumentSignatory(
        house_id=house_id,
        created_by=current_user.id,
        updated_by=current_user.id,
        **values,
    )
    db.add(signatory)
    await db.flush()
    await _audit_asset(
        db, request, current_user, "create", "signatory", signatory,
        new_values=values,
    )
    await db.commit()
    await db.refresh(signatory)
    return {"success": True, "data": svc.serialize_signatory(signatory)}


@router.get("/signatories/{signatory_id}")
async def get_document_signatory(
    signatory_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.signatories.manage")),
):
    signatory = await _get_asset_for_scope(db, DocumentSignatory, signatory_id, house_context)
    return {"success": True, "data": svc.serialize_signatory(signatory)}


@router.patch("/signatories/{signatory_id}")
async def update_document_signatory(
    signatory_id: int,
    payload: DocumentSignatoryUpdateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.signatories.manage")),
):
    signatory = await _get_asset_for_scope(db, DocumentSignatory, signatory_id, house_context)
    _write_scope("global" if signatory.house_id is None else "house", house_context, current_user)
    values = payload.model_dump(exclude_unset=True)
    if values.get("is_default") is True and values.get("is_active", signatory.is_active) is False:
        raise HTTPException(status_code=422, detail={"code": "INACTIVE_DEFAULT", "message": "A default signatory must be active"})
    if values.get("is_active") is False and signatory.is_default:
        values["is_default"] = False
    if values.get("is_default") is True:
        await _set_scope_default(db, DocumentSignatory, signatory.house_id, exclude_id=signatory.id)
    old_values = {key: getattr(signatory, key) for key in values}
    for key, value in values.items():
        setattr(signatory, key, value)
    signatory.updated_by = current_user.id
    await _audit_asset(
        db, request, current_user, "edit", "signatory", signatory,
        old_values=old_values, new_values=values,
    )
    await db.commit()
    await db.refresh(signatory)
    return {"success": True, "data": svc.serialize_signatory(signatory)}


@router.delete("/signatories/{signatory_id}")
async def delete_document_signatory(
    signatory_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.signatories.manage")),
):
    signatory = await _get_asset_for_scope(db, DocumentSignatory, signatory_id, house_context)
    _write_scope("global" if signatory.house_id is None else "house", house_context, current_user)
    previous = svc.snapshot_signatory(signatory)
    signatory.is_deleted = True
    signatory.deleted_at = now_naive()
    signatory.deleted_by = current_user.id
    signatory.is_default = False
    await _audit_asset(
        db, request, current_user, "delete", "signatory", signatory,
        old_values=previous,
    )
    await db.commit()
    return {"success": True, "data": {"id": signatory.id, "deleted": True}}


@router.post("/signatories/{signatory_id}/signature")
async def upload_document_signatory_signature(
    signatory_id: int,
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.signatories.manage")),
):
    signatory = await _get_asset_for_scope(db, DocumentSignatory, signatory_id, house_context)
    _write_scope("global" if signatory.house_id is None else "house", house_context, current_user)
    try:
        path = await document_assets.store_image(
            file, house_id=signatory.house_id, resource="signatories", record_id=signatory.id
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail={"code": "INVALID_IMAGE", "message": str(exc)}) from exc
    previous = signatory.signature_path
    signatory.signature_path = path
    signatory.updated_by = current_user.id
    try:
        await _audit_asset(
            db, request, current_user, "edit", "signatory", signatory,
            old_values={"signature_path": previous}, new_values={"signature_path": path},
        )
        await db.commit()
    except Exception:
        await db.rollback()
        document_assets.remove_image(path)
        raise
    await db.refresh(signatory)
    return {"success": True, "data": svc.serialize_signatory(signatory)}


@router.get("/signatories/{signatory_id}/signature")
async def stream_document_signatory_signature(
    signatory_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.signatories.manage")),
):
    signatory = await _get_asset_for_scope(db, DocumentSignatory, signatory_id, house_context)
    path = document_assets.image_fs_path(signatory.signature_path)
    if not path:
        raise HTTPException(status_code=404, detail={"code": "IMAGE_NOT_FOUND", "message": "Signatory signature not found"})
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})

@router.get("/templates")
async def list_templates(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    search: Optional[str] = Query(None, max_length=200),
    document_type_id: Optional[int] = Query(None),
    scope: Optional[Literal["global", "house"]] = Query(None),
    mode: Optional[Literal["PREDEFINED", "VISUAL"]] = Query(None),
    include_inactive: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([VIEW, "documents.create"])),
):
    data, total = await svc.list_templates(
        db,
        house_id=house_context,
        document_type_id=document_type_id,
        scope=scope,
        mode=mode,
        search=search,
        include_inactive=include_inactive,
        page=page,
        per_page=per_page,
    )
    return {
        "success": True,
        "data": data,
        "pagination": _pagination(page, per_page, total),
    }


@router.post("/templates", status_code=status.HTTP_201_CREATED)
async def create_template(
    payload: _TemplateCreatePayload,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    house_id = None if payload.scope == "global" else house_context
    if payload.scope == "house" and house_id is None:
        raise HTTPException(
            status_code=400,
            detail={"code": "HOUSE_REQUIRED", "message": "Select a house first (X-House-ID header)"},
        )

    registry = await document_registry.load_registry(db, house_id)
    template, version = await svc.create_template(
        db,
        document_type_id=payload.document_type_id,
        house_id=house_id,
        name=payload.name,
        template_mode=payload.template_mode,
        letterhead_mode=payload.letterhead_mode,
        description=payload.description,
        is_default=payload.is_default,
        content_json=payload.content_json,
        variables_schema=payload.variables_schema,
        version_notes=payload.version_notes,
        publish=payload.publish,
        user=current_user,
        registry=registry,
    )
    await _audit(
        db, request, current_user, "create", template,
        new_values={
            "name": template.name,
            "scope": payload.scope,
            "letterhead_mode": template.letterhead_mode,
            "version": version.version_number,
        },
    )
    await db.commit()
    await db.refresh(template)
    await db.refresh(version)
    data = svc.serialize_template(
        template,
        {"version_number": version.version_number, "is_published": version.is_published},
    )
    data["version"] = svc.serialize_version(version, include_content=True)
    return {"success": True, "data": data}


@router.post("/templates/bulk-delete")
async def bulk_delete_templates(
    payload: BulkTemplateDeleteIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    deleted_ids: list[int] = []
    skipped = 0
    for template_id in dict.fromkeys(payload.template_ids):
        template = await db.get(DocumentTemplate, template_id)
        if template is None or template.is_deleted:
            skipped += 1
            continue
        old_values = {"name": template.name, "house_id": template.house_id}
        try:
            svc.assert_template_writable(template, house_context, current_user)
        except HTTPException:
            skipped += 1
            continue
        await svc.delete_template(db, template, house_id=house_context, user=current_user)
        await _audit(
            db, request, current_user, "delete", template,
            old_values=old_values,
        )
        deleted_ids.append(template_id)
    await db.commit()
    return {"success": True, "data": {"deleted": len(deleted_ids), "skipped": skipped}}


@router.post("/templates/select-all")
async def select_all_deletable_templates(
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    query = select(DocumentTemplate.id).where(
        DocumentTemplate.is_deleted.is_(False),
        DocumentTemplate.is_active.is_(True),
    )
    if house_context is None:
        query = query.where(DocumentTemplate.house_id.is_(None))
    else:
        query = query.where(
            or_(
                DocumentTemplate.house_id.is_(None),
                DocumentTemplate.house_id == house_context,
            )
        )
        if not is_super_admin_user(current_user):
            query = query.where(DocumentTemplate.house_id.is_not(None))
    ids = [
        int(row)
        for row in (await db.execute(query.order_by(DocumentTemplate.id))).scalars().all()
    ]
    return {"success": True, "data": {"ids": ids, "total": len(ids)}}


@router.get("/templates/{template_id}")
async def get_template(
    template_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    latest = await svc.latest_version(db, template.id)
    data = svc.serialize_template(
        template,
        svc.serialize_version(latest) if latest else None,
    )
    if latest is not None:
        data["content_json"] = latest.content_json
    return {"success": True, "data": data}


def _serialize_template_asset(asset: DocumentTemplateAsset) -> dict:
    return TemplateAssetOut(
        id=asset.id,
        template_id=asset.template_id,
        file_name=asset.file_name,
        content_type=asset.content_type,
        size_bytes=asset.size_bytes,
        created_at=asset.created_at.isoformat() if asset.created_at else None,
    ).model_dump()


@router.post("/templates/{template_id}/assets", status_code=status.HTTP_201_CREATED)
async def upload_template_asset(
    template_id: int,
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    svc.assert_template_writable(template, house_context, current_user)
    try:
        asset = await template_assets.store(
            db,
            template=template,
            house_id=template.house_id,
            file=file,
            user=current_user,
        )
    except template_assets.InvalidAssetImage as exc:
        raise HTTPException(
            status_code=422, detail={"code": "INVALID_IMAGE", "message": str(exc)}
        ) from exc
    await _audit(
        db, request, current_user, "create", template,
        new_values={"asset_id": asset.id, "file_name": asset.file_name},
    )
    try:
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    await db.refresh(asset)
    return {"success": True, "data": _serialize_template_asset(asset)}


@router.get("/templates/{template_id}/assets")
async def list_template_assets(
    template_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    query = select(DocumentTemplateAsset).where(
        DocumentTemplateAsset.template_id == template_id,
        DocumentTemplateAsset.is_deleted.is_(False),
        or_(
            DocumentTemplateAsset.house_id.is_(None),
            DocumentTemplateAsset.house_id == house_context,
        ),
    )
    rows = (await db.execute(query.order_by(DocumentTemplateAsset.id))).unique().scalars().all()
    return {"success": True, "data": [_serialize_template_asset(row) for row in rows]}


@router.get("/templates/{template_id}/assets/{asset_id}/file")
async def stream_template_asset(
    template_id: int,
    asset_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    asset = await template_assets.load_for_render(
        db, template_id=template_id, asset_id=asset_id, house_id=house_context
    )
    if asset is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "TEMPLATE_ASSET_NOT_FOUND", "message": "Template asset not found"},
        )
    path = template_assets.fs_path(asset.storage_path)
    if not path:
        raise HTTPException(
            status_code=404,
            detail={"code": "TEMPLATE_ASSET_NOT_FOUND", "message": "Template asset not found"},
        )
    return FileResponse(
        path,
        media_type=asset.content_type,
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.delete("/templates/{template_id}/assets/{asset_id}")
async def delete_template_asset(
    template_id: int,
    asset_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    svc.assert_template_writable(template, house_context, current_user)
    asset = await template_assets.load_for_render(
        db, template_id=template_id, asset_id=asset_id, house_id=house_context
    )
    if asset is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "TEMPLATE_ASSET_NOT_FOUND", "message": "Template asset not found"},
        )
    asset.is_deleted = True
    asset.deleted_by = current_user.id
    await _audit(
        db, request, current_user, "delete", template,
        old_values={"asset_id": asset.id, "file_name": asset.file_name},
    )
    await db.commit()
    return {"success": True, "data": {"id": asset.id, "deleted": True}}


@router.patch("/templates/{template_id}")
async def update_template(
    template_id: int,
    payload: _TemplateUpdatePayload,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    template = await svc.get_template(db, template_id)
    before = {
        "name": template.name,
        "description": template.description,
        "is_default": template.is_default,
        "is_active": template.is_active,
        "letterhead_mode": template.letterhead_mode,
    }
    await svc.update_template(
        db, template, house_id=house_context, user=current_user,
        **payload.model_dump(exclude_unset=True),
    )
    await _audit(db, request, current_user, "edit", template, old_values=before)
    await db.commit()
    return {"success": True, "data": svc.serialize_template(template)}


@router.delete("/templates/{template_id}")
async def delete_template(
    template_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    template = await svc.get_template(db, template_id)
    await svc.delete_template(db, template, house_id=house_context, user=current_user)
    await _audit(
        db, request, current_user, "delete", template,
        old_values={"name": template.name, "house_id": template.house_id},
    )
    await db.commit()
    return {"success": True, "data": {"id": template_id}}


@router.post("/templates/{template_id}/duplicate", status_code=status.HTTP_201_CREATED)
async def duplicate_template(
    template_id: int,
    payload: TemplateDuplicateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    source = await svc.get_template(db, template_id)
    house_id = None if payload.scope == "global" else house_context
    if payload.scope == "house" and house_id is None:
        raise HTTPException(
            status_code=400,
            detail={"code": "HOUSE_REQUIRED", "message": "Select a house first (X-House-ID header)"},
        )
    template, version = await svc.duplicate_template(
        db, source, house_id=house_id, user=current_user, name=payload.name
    )
    await _audit(
        db, request, current_user, "create", template,
        new_values={"name": template.name, "copied_from": source.id},
    )
    await db.commit()
    return {
        "success": True,
        "data": svc.serialize_template(
            template,
            {"version_number": version.version_number, "is_published": version.is_published},
        ),
    }


@router.get("/templates/{template_id}/schema")
async def template_schema(
    template_id: int,
    version_number: Optional[int] = Query(None, ge=1),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([VIEW, "documents.create"])),
):
    """Variable definition a generation form must collect for this template."""
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    if version_number is not None:
        version = await svc.get_version(db, template.id, version_number)
    else:
        version = await svc.latest_version(db, template.id, published_only=True)
        version = version or await svc.latest_version(db, template.id)
    if version is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "VERSION_NOT_FOUND", "message": "This template has no version"},
        )
    return {
        "success": True,
        "data": {
            "template_id": template.id,
            "version_number": version.version_number,
            "variables_schema": version.variables_schema or {"fields": []},
        },
    }


# --------------------------------------------------------------------------- #
# Versions
# --------------------------------------------------------------------------- #

@router.get("/templates/{template_id}/versions")
async def list_versions(
    template_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    versions = await svc.list_versions(db, template.id)
    return {"success": True, "data": versions}


@router.post("/templates/{template_id}/versions", status_code=status.HTTP_201_CREATED)
async def create_version(
    template_id: int,
    payload: TemplateVersionIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    template = await svc.get_template(db, template_id)
    registry = await document_registry.load_registry(db, house_context)
    version = await svc.add_version(
        db,
        template,
        house_id=house_context,
        user=current_user,
        content_json=payload.content_json,
        variables_schema=payload.variables_schema,
        version_notes=payload.version_notes,
        publish=payload.publish,
        registry=registry,
    )
    await _audit(
        db, request, current_user, "edit", template,
        new_values={"version": version.version_number, "published": version.is_published},
    )
    await db.commit()
    await db.refresh(version)
    return {"success": True, "data": svc.serialize_version(version, include_content=True)}


@router.get("/templates/{template_id}/versions/{version_number}")
async def get_version(
    template_id: int,
    version_number: int,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    template = await svc.get_template(db, template_id)
    svc.assert_template_readable(template, house_context)
    version = await svc.get_version(db, template.id, version_number)
    return {"success": True, "data": svc.serialize_version(version, include_content=True)}


@router.post("/templates/{template_id}/versions/{version_number}/publish")
async def publish_version(
    template_id: int,
    version_number: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(MANAGE)),
):
    template = await svc.get_template(db, template_id)
    version = await svc.get_version(db, template.id, version_number)
    await svc.publish_version(db, template, version, house_id=house_context, user=current_user)
    await _audit(
        db, request, current_user, "publish", template,
        new_values={"version": version.version_number},
    )
    await db.commit()
    return {"success": True, "data": svc.serialize_version(version)}


# --------------------------------------------------------------------------- #
# Preview
# --------------------------------------------------------------------------- #

@router.post("/render/preview")
async def render_preview(
    payload: TemplatePreviewIn,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([VIEW, "documents.create"])),
):
    """Render a template as HTML for the in-app preview (no PDF, no fonts)."""
    template = await svc.get_template(db, payload.template_id)
    svc.assert_template_readable(template, house_context)
    preview_type = await db.get(DocumentType, template.document_type_id)
    is_resignation = preview_type is not None and preview_type.code == "RESIGNATION"

    if payload.version_number is not None:
        version = await svc.get_version(db, template.id, payload.version_number)
    else:
        version = await svc.latest_version(db, template.id, published_only=True)
        version = version or await svc.latest_version(db, template.id)
    if version is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "VERSION_NOT_FOUND", "message": "This template has no version"},
        )
    document_id = None
    if payload.document_id is not None:
        draft = await _document_for_house(
            db, payload.document_id, _require_explicit_house(house_context)
        )
        document_id = draft.id

    scope_house_id = house_context or 0
    house = await db.get(House, house_context) if house_context is not None else None
    employee = await _employee_for_house(db, payload.employee_id, scope_house_id)
    letterhead, house_render_path = await _resolve_branding_for_mode(
        db,
        house_id=scope_house_id,
        letterhead_id=payload.letterhead_id,
        house=house,
        mode=template.letterhead_mode or "house",
        include_letterhead=payload.include_letterhead,
    )
    signatory = await svc.resolve_signatory(
        db, house_id=scope_house_id, signatory_id=payload.signatory_id
    )

    fields = (version.variables_schema or {}).get("fields", [])
    # Saved-version preview must match generation: both read only the frozen
    # schema, so a deactivated or edited field cannot invalidate the version.
    frozen_registry = document_registry.registry_from_schema(version.variables_schema)
    frozen_keys = document_registry.allowed_keys_from_schema(version.variables_schema)
    values = dict(document_render.preview_values(fields))
    submitted = {**payload.document_data, **payload.values}
    values.update(_clean_document_data(fields, submitted))
    preview_date = values.get("document_date") or now_naive().date().isoformat()
    context, missing = document_render.resolve_context(
        fields,
        values,
        employee=employee,
        house=house,
        document={
            "document_number": "PREVIEW",
            "document_date": preview_date,
            "document_title": template.name,
        },
        signatory=signatory,
        resignation=is_resignation,
    )
    images: dict = {}
    if document_ast.collect_image_sources(version.content_json):
        images, _ = await document_images.resolve_image_sources(
            db,
            house_id=scope_house_id,
            template_id=template.id,
            employee=employee,
            ast=version.content_json,
            registry=frozen_registry,
            document_id=document_id,
        )
    html_document = document_render.render_html(
        version.content_json,
        context,
        letterhead=letterhead,
        signatory=signatory,
        title=template.name,
        embed_fonts=False,
        house_letterhead_path=house_render_path,
        images=images,
        registry=frozen_registry,
        allowed_variables=frozen_keys,
    )
    return {
        "success": True,
        "data": {
            "template_id": template.id,
            "version_number": version.version_number,
            "html": html_document,
            "missing": missing,
        },
    }


@router.post("/render/preview-ast")
async def render_preview_ast(
    payload: _PreviewAstPayload,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission(VIEW)),
):
    """Render an unsaved AST exactly as generation would, with no DB writes."""
    template = (
        await svc.get_template(db, payload.template_id)
        if payload.template_id is not None
        else None
    )
    if template is not None:
        svc.assert_template_readable(template, house_context)
    if payload.letterhead_mode is not None:
        svc._validated_letterhead_mode(payload.letterhead_mode)
    preview_mode = (
        template.letterhead_mode
        if template is not None
        else payload.letterhead_mode or "house"
    )
    preview_title = template.name if template is not None else "Preview"
    preview_template_id = template.id if template is not None else None
    registry = await document_registry.load_registry(db, house_context)
    ast = svc._validated_ast(payload.content_json, registry=registry)
    preview_type = (
        await db.get(DocumentType, template.document_type_id)
        if template is not None
        else None
    )
    is_resignation = preview_type is not None and preview_type.code == "RESIGNATION"

    scope_house_id = house_context or 0
    house = await db.get(House, house_context) if house_context is not None else None
    employee = await _employee_for_house(db, payload.employee_id, scope_house_id)
    letterhead, house_render_path = await _resolve_branding_for_mode(
        db,
        house_id=scope_house_id,
        letterhead_id=payload.letterhead_id,
        house=house,
        mode=preview_mode or "house",
        include_letterhead=payload.include_letterhead,
    )
    signatory = await svc.resolve_signatory(
        db, house_id=scope_house_id, signatory_id=payload.signatory_id
    )

    fields = (payload.variables_schema or {}).get("fields", [])
    values = dict(document_render.preview_values(fields))
    submitted = {**payload.document_data, **payload.values}
    values.update(_clean_document_data(fields, submitted))
    preview_date = values.get("document_date") or now_naive().date().isoformat()
    context, missing = document_render.resolve_context(
        fields,
        values,
        employee=employee,
        house=house,
        document={
            "document_number": "PREVIEW",
            "document_date": preview_date,
            "document_title": preview_title,
        },
        signatory=signatory,
        resignation=is_resignation,
    )
    images, missing_images = await document_images.resolve_image_sources(
        db,
        house_id=scope_house_id,
        template_id=preview_template_id or 0,
        employee=employee,
        ast=ast,
        registry=registry,
    )
    html_document = document_render.render_html(
        ast,
        context,
        letterhead=letterhead,
        signatory=signatory,
        title=preview_title,
        embed_fonts=False,
        house_letterhead_path=house_render_path,
        images=images,
        registry=registry,
        allowed_variables=document_registry.allowed_keys_from_schema(
            payload.variables_schema
        ),
    )
    return {
        "success": True,
        "data": {
            "template_id": preview_template_id,
            "html": html_document,
            "missing": missing,
            "missing_images": missing_images,
        },
    }


@router.get("/employees/search")
async def search_document_employees(
    q: str = Query(..., min_length=2, max_length=100),
    limit: int = Query(20, ge=1, le=50),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_permission("documents.create")),
):
    if house_context is None:
        raise HTTPException(
            status_code=400,
            detail={"code": "HOUSE_CONTEXT_REQUIRED", "message": "Select a house before searching employees"},
        )
    term = f"%{q.strip()}%"
    rows = (
        await db.execute(
            select(Employee)
            .where(
                Employee.house_id == house_context,
                or_(
                    Employee.employee_name.ilike(term),
                    Employee.dms_code.ilike(term),
                    Employee.employee_id.ilike(term),
                    Employee.itop_number.ilike(term),
                ),
            )
            .order_by(Employee.employee_name, Employee.id)
            .limit(limit)
        )
    ).scalars().all()
    return {
        "success": True,
        "data": [
            {
                "id": employee.id,
                "employee_name": employee.employee_name,
                "dms_code": employee.dms_code,
                "employee_id": employee.employee_id,
                "itop_number": employee.itop_number,
                "employee_type": employee.employee_type,
                "house_id": employee.house_id,
            }
            for employee in rows
        ],
    }


@router.get("/employees/{employee_id}")
async def get_document_employee(
    employee_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.create")),
):
    employee = await _employee_for_house(db, employee_id, house_context)
    if employee is None:
        raise HTTPException(status_code=404, detail={"code": "EMPLOYEE_NOT_FOUND", "message": "Employee not found"})
    return {
        "success": True,
        "data": {
            "id": employee.id,
            "employee_name": employee.employee_name,
            "fathers_name": employee.fathers_name,
            "mothers_name": employee.mothers_name,
            "nid": employee.nid,
            "dob": employee.dob,
            "dms_code": employee.dms_code,
            "employee_id": employee.employee_id,
            "itop_number": employee.itop_number,
            "personal_number": employee.personal_number,
            "pool_number": employee.pool_number,
            "employee_type": employee.employee_type,
            "joining_date": employee.joining_date,
            "resigned_date": employee.resigned_date,
            "present_address": employee.present_address,
            "permanent_address": employee.permanent_address,
        },
    }


async def _generation_fields_from_version(
    version: DocumentTemplateVersion,
) -> tuple[list[dict], dict, dict]:
    """Read the form definition from the saved version, never the live registry."""
    frozen_registry = document_registry.registry_from_schema(version.variables_schema)
    ast = svc._validated_ast(version.content_json, registry=frozen_registry)
    normalized = svc._validated_schema(
        version.variables_schema, ast, registry=frozen_registry
    )
    fields = []
    for field in normalized["fields"]:
        spec = frozen_registry.get(field["key"], {})
        fields.append(
            {
                "key": field["key"],
                "label": field["label"],
                "label_bn": field.get("label_bn", ""),
                "type": field["type"],
                "data_type": spec.get(
                    "data_type", "image" if field["type"] == "image" else "text"
                ),
                "source": field.get("source"),
                "required": bool(field.get("required")),
                "readonly": bool(field.get("readonly")),
                "default": field.get("default", ""),
                "options": list(field.get("options") or []),
            }
        )
    return fields, ast, frozen_registry


@router.get("/generation-options")
async def generation_options(
    document_type_id: int = Query(..., ge=1),
    template_id: Optional[int] = Query(None, ge=1),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([DRAFT_CREATE, VIEW])),
):
    """Templates, form fields and image requirements for the create page.

    The published version is the only source of truth for the field registry:
    a later edit to a live field row cannot change what an author already
    published. Global templates stay available alongside the house's own.
    With ``template_id`` the caller's explicit choice supplies the fields;
    without it the deterministic default candidate is used.
    """
    house_id = _require_explicit_house(house_context)
    try:
        effective_type = await type_svc.get_effective_type(
            db, house_id, type_id=document_type_id
        )
    except type_svc.DocumentTypeError as exc:
        _raise_type_error(exc)

    type_ids = {effective_type.id}
    if effective_type.base_type_id is not None:
        type_ids.add(effective_type.base_type_id)
    rows = (
        await db.execute(
            select(DocumentTemplate).where(
                DocumentTemplate.is_deleted.is_(False),
                DocumentTemplate.is_active.is_(True),
                or_(
                    DocumentTemplate.house_id.is_(None),
                    DocumentTemplate.house_id == house_id,
                ),
                DocumentTemplate.document_type_id.in_(type_ids),
            )
        )
    ).unique().scalars().all()

    candidates: list[tuple[DocumentTemplate, DocumentTemplateVersion]] = []
    for template in rows:
        version = await svc.latest_version(db, template.id, published_only=True)
        if version is not None:
            candidates.append((template, version))
    # House defaults win, then global defaults, then by name. This keeps the
    # selection deterministic without silently preferring an arbitrary row.
    candidates.sort(
        key=lambda item: (
            item[0].house_id is None,
            not item[0].is_default,
            item[0].name,
        )
    )
    templates = [
        svc.serialize_template(
            template,
            {
                "version_number": version.version_number,
                "published_version": version.version_number,
                "is_published": True,
            },
        )
        for template, version in candidates
    ]

    # An explicit template must come from the already-filtered candidate set;
    # a foreign, inactive, deleted or unpublished template gets the same
    # structured denial as every other template write/read on this router.
    selected = selected_version = None
    if template_id is None:
        if candidates:
            selected, selected_version = candidates[0]
    else:
        match = next((item for item in candidates if item[0].id == template_id), None)
        if match is None:
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "TEMPLATE_FORBIDDEN",
                    "message": "This template belongs to another house",
                },
            )
        selected, selected_version = match

    fields: list[dict] = []
    required_image_keys: list[str] = []
    selected_template_id: Optional[int] = None
    if selected is not None and selected_version is not None:
        fields, ast, _registry = await _generation_fields_from_version(selected_version)
        required_image_keys = sorted(document_ast.collect_required_image_keys(ast))
        selected_template_id = selected.id

    return {
        "success": True,
        "data": {
            "document_type": svc.serialize_type(effective_type),
            "templates": templates,
            "selected_template_id": selected_template_id,
            "fields": fields,
            "required_image_keys": required_image_keys,
        },
    }


@router.post("/validate")
async def validate_generation_payload(
    payload: GenerationValidateIn,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([DRAFT_CREATE, VIEW])),
):
    """Dry-run the draft generation checks without writing anything."""
    house_id = _require_explicit_house(house_context)
    template, version = await _template_and_version(
        db, payload.template_id, house_id
    )
    document_id = None
    if payload.document_id is not None:
        draft = await _document_for_house(db, payload.document_id, house_id)
        document_id = draft.id
    try:
        document_type = await type_svc.get_effective_type(
            db, house_id, type_id=template.document_type_id
        )
    except type_svc.DocumentTypeError as exc:
        _raise_type_error(exc)
    employee = await _employee_for_house(db, payload.employee_id, house_id)
    house = await db.get(House, house_id)
    if house is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "HOUSE_NOT_FOUND", "message": "House not found"},
        )

    fields, ast, frozen_registry = await _generation_fields_from_version(version)
    document_data = _clean_document_data(fields, payload.document_data)
    document_data.setdefault("document_date", now_naive().date().isoformat())
    title = (payload.document_title or template.name).strip()
    if not title:
        raise HTTPException(
            status_code=422,
            detail={"code": "DOCUMENT_TITLE_REQUIRED", "message": "Document title is required"},
        )

    required_image_keys = document_ast.collect_required_image_keys(ast)
    if required_image_keys:
        _images, missing_images = await document_images.resolve_image_sources(
            db,
            house_id=house_id,
            template_id=template.id,
            employee=employee,
            ast=ast,
            registry=frozen_registry,
            document_id=document_id,
        )
        unresolved = sorted(required_image_keys & set(missing_images))
        if unresolved:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "IMAGE_SOURCE_MISSING",
                    "message": "Upload or select every required image before generating",
                    "sources": unresolved,
                },
            )

    await _resolve_branding_for_mode(
        db,
        house_id=house_id,
        letterhead_id=payload.letterhead_id,
        house=house,
        mode=template.letterhead_mode,
    )
    signatory = await svc.resolve_signatory(
        db, house_id=house_id, signatory_id=payload.signatory_id
    )
    is_resignation = document_type.code == "RESIGNATION"
    context, _missing = document_render.resolve_context(
        fields,
        {**document_data, "document_title": title},
        employee=employee,
        house=house,
        document={
            "document_title": title,
            "document_date": document_data["document_date"],
        },
        signatory=signatory,
        resignation=is_resignation,
    )
    _validate_required_fields(fields, context)
    if is_resignation:
        _assert_resignation_generation(ast=ast, employee=employee, house=house)
    return {"success": True, "data": {"valid": True}}


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_generated_document_draft(
    payload: GeneratedDocumentCreateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.create")),
):
    template, template_version = await _template_and_version(
        db, payload.template_id, house_context
    )
    employee = await _employee_for_house(db, payload.employee_id, house_context)
    letterhead = await _resolve_letterhead_for_house(
        db, house_context, payload.letterhead_id
    )
    signatory = await svc.resolve_signatory(
        db, house_id=house_context, signatory_id=payload.signatory_id
    )
    fields = (template_version.variables_schema or {}).get("fields", [])
    document_data = _clean_document_data(fields, payload.document_data)
    document_data.setdefault("document_date", now_naive().date().isoformat())
    title = (payload.document_title or template.name).strip()
    if not title:
        raise HTTPException(
            status_code=422,
            detail={"code": "DOCUMENT_TITLE_REQUIRED", "message": "Document title is required"},
        )
    document_type = await db.get(DocumentType, template.document_type_id)
    if document_type is None or document_type.is_deleted or not document_type.is_active:
        raise HTTPException(
            status_code=422,
            detail={"code": "DOCUMENT_TYPE_UNAVAILABLE", "message": "This document type is unavailable"},
        )

    document = GeneratedDocument(
        document_number=f"DRAFT-{uuid.uuid4().hex}",
        document_type_id=template.document_type_id,
        template_id=template.id,
        template_version_id=template_version.id,
        letterhead_id=letterhead.id if letterhead else None,
        signatory_id=signatory.id if signatory else None,
        house_id=house_context,
        employee_id=employee.id if employee else None,
        document_title=title,
        document_data=document_data,
        status="DRAFT",
        current_version=0,
        created_by=current_user.id,
        updated_by=current_user.id,
    )
    db.add(document)
    await db.flush()
    await _audit_document(
        db, request, current_user, "create", document,
        new_values={
            "document_title": title,
            "template_id": template.id,
            "employee_id": document.employee_id,
        },
    )
    await db.commit()
    await db.refresh(document)
    return {"success": True, "data": _serialize_document(document)}


@router.post("/upload-input", status_code=status.HTTP_201_CREATED)
async def upload_generation_input(
    request: Request,
    document_id: int = Form(...),
    input_key: str = Form(...),
    upload: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([DRAFT_CREATE, DRAFT_EDIT])),
):
    """Attach a private image to a draft, scoped to the active house."""
    house_context = _require_explicit_house(house_context)
    document = await _document_for_house(db, document_id, house_context)
    version = await db.get(DocumentTemplateVersion, document.template_version_id)
    if version is None:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "TEMPLATE_VERSION_MISSING",
                "message": "The saved template version is unavailable",
            },
        )
    key = (input_key or "").strip()
    frozen_registry = document_registry.registry_from_schema(version.variables_schema)
    spec = frozen_registry.get(key)
    doc_type = (
        document_registry.document_type_for_source(spec.get("source"))
        if document_registry.is_image_field(spec)
        else None
    )
    if doc_type is None and document_ast.is_user_upload_key(key):
        # Upload pages have no employee.document source; their key must still
        # be declared as an image field in this frozen template version.
        declared_uploads = {
            field.get("key")
            for field in (version.variables_schema or {}).get("fields", [])
            if isinstance(field, dict)
            and document_ast.is_user_upload_key(field.get("key"))
            and (field.get("type") == "image" or field.get("data_type") == "image")
        }
        if key in declared_uploads:
            doc_type = "other"
    if doc_type is None:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "INPUT_KEY_INVALID",
                "message": "The input key is not an image field in the saved template",
            },
        )
    employee = await _employee_for_house(db, document.employee_id, house_context)
    if employee is None:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "INPUT_EMPLOYEE_REQUIRED",
                "message": "Select an employee before uploading an input",
                "fields": {"employee_id": "An employee is required for this upload"},
            },
        )
    try:
        row = await document_inputs.store_generation_input(
            db,
            document=document,
            employee=employee,
            input_key=key,
            doc_type=doc_type,
            upload=upload,
            user=current_user,
        )
    except document_inputs.GenerationInputError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": exc.code, "message": exc.message},
        ) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "INPUT_FILE_INVALID", "message": str(exc)},
        ) from exc

    await log_activity(
        db,
        user_id=current_user.id,
        user_name=getattr(current_user, "name", None),
        module="documents",
        action="create",
        record_id=row.id,
        record_identifier=f"{document.document_number}:{row.input_key}",
        new_values={
            "generated_document_id": document.id,
            "employee_id": employee.id,
            "input_key": row.input_key,
            "doc_type": doc_type,
            "file_name": row.file_name,
        },
        request=request,
        status_code=status.HTTP_201_CREATED,
        commit=False,
    )
    await db.commit()
    await db.refresh(row)
    return {
        "success": True,
        "data": {
            "id": row.id,
            "document_id": document.id,
            "employee_id": row.employee_id,
            "input_key": row.input_key,
            "file_name": row.file_name,
            "file_size": row.file_size or 0,
            "mime_type": row.mime_type,
            "download_url": (
                f"/api/v1/documents/{document.id}/inputs/{row.input_key}/file"
            ),
        },
    }


@router.delete("/{document_id}/inputs/{input_key}")
async def delete_generation_input_file(
    document_id: int,
    input_key: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([DRAFT_CREATE, DRAFT_EDIT])),
):
    """Soft-delete a generation input after checking the document's house."""
    house_context = _require_explicit_house(house_context)
    await _document_for_house(db, document_id, house_context)
    try:
        row, invalidated_ids = await document_inputs.delete_generation_input(
            db,
            document_id=document_id,
            input_key=input_key,
            house_id=house_context,
            user=current_user,
        )
    except document_inputs.GenerationInputNotFoundError as exc:
        raise HTTPException(
            status_code=404,
            detail={"code": "INPUT_NOT_FOUND", "message": "Generation input not found"},
        ) from exc
    except document_inputs.GenerationInputError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": exc.code, "message": exc.message},
        ) from exc

    await log_activity(
        db,
        user_id=current_user.id,
        user_name=getattr(current_user, "name", None),
        module="documents",
        action="delete",
        record_id=row.id,
        record_identifier=f"{document_id}:{row.input_key}",
        old_values={
            "generated_document_id": document_id,
            "input_key": row.input_key,
            "file_name": row.file_name,
            "is_deleted": False,
        },
        new_values={
            "is_deleted": True,
            "deleted_by": current_user.id,
            "invalidated_count": len(invalidated_ids),
            "invalidated_ids": invalidated_ids,
        },
        request=request,
        status_code=200,
        commit=False,
    )
    await db.commit()
    return {
        "success": True,
        "data": {
            "id": row.id,
            "document_id": document_id,
            "input_key": row.input_key,
            "file_name": row.file_name,
            "is_deleted": True,
        },
    }


@router.get("/{document_id}/inputs/{input_key}/file")
async def download_generation_input_file(
    document_id: int,
    input_key: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: Optional[int] = Depends(get_house_context),
    current_user: User = Depends(has_any_permission([DRAFT_CREATE, DRAFT_EDIT])),
):
    """Stream a private generation input after checking the document's house."""
    house_context = _require_explicit_house(house_context)
    await _document_for_house(db, document_id, house_context)
    try:
        row = await document_inputs.get_generation_input(
            db, document_id=document_id, input_key=input_key, house_id=house_context
        )
    except document_inputs.GenerationInputNotFoundError as exc:
        raise HTTPException(
            status_code=404,
            detail={"code": "INPUT_NOT_FOUND", "message": "Generation input not found"},
        ) from exc
    path = employee_document_svc.document_file_path(row)
    if not path:
        raise HTTPException(
            status_code=404,
            detail={"code": "INPUT_FILE_NOT_FOUND", "message": "The stored input is unavailable"},
        )

    await log_activity(
        db,
        user_id=current_user.id,
        user_name=getattr(current_user, "name", None),
        module="documents",
        action="view",
        record_id=row.id,
        record_identifier=f"{document_id}:{row.input_key}",
        request=request,
        status_code=200,
        commit=False,
    )
    await db.commit()
    return FileResponse(
        path,
        media_type=row.mime_type or "application/octet-stream",
        filename=row.file_name,
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.patch("/{document_id}")
async def update_generated_document_draft(
    document_id: int,
    payload: GeneratedDocumentUpdateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.edit")),
):
    document = await _document_for_house(db, document_id, house_context, lock=True)
    if document.status != "DRAFT":
        raise HTTPException(
            status_code=409,
            detail={"code": "DOCUMENT_NOT_DRAFT", "message": "Only draft documents can be edited"},
        )
    values = payload.model_dump(exclude_unset=True)
    template_id = values.pop("template_id", document.template_id)
    template, template_version = await _template_and_version(
        db,
        template_id,
        house_context,
        expected_type_id=document.document_type_id if template_id == document.template_id else None,
    )
    if template.document_type_id != document.document_type_id:
        document.document_type_id = template.document_type_id
    fields = (template_version.variables_schema or {}).get("fields", [])
    employee_id = values.pop("employee_id", document.employee_id)
    employee = await _employee_for_house(db, employee_id, house_context)
    letterhead_id = values.pop("letterhead_id", document.letterhead_id)
    signatory_id = values.pop("signatory_id", document.signatory_id)
    letterhead = await _resolve_letterhead_for_house(
        db, house_context, letterhead_id
    )
    signatory = await svc.resolve_signatory(
        db, house_id=house_context, signatory_id=signatory_id
    )
    submitted_data = values.pop("document_data", None)
    if submitted_data is not None:
        allowed_keys = {field["key"] for field in fields}
        retained = {
            key: value
            for key, value in (document.document_data or {}).items()
            if key in allowed_keys
        }
        merged_data = {**retained, **submitted_data}
        document.document_data = _clean_document_data(fields, merged_data)
    document.document_data = dict(document.document_data or {})
    if "document_date" in {field["key"] for field in fields}:
        document.document_data.setdefault("document_date", now_naive().date().isoformat())
    document.template_id = template.id
    document.template_version_id = template_version.id
    document.employee_id = employee.id if employee else None
    document.letterhead_id = letterhead.id if letterhead else None
    document.signatory_id = signatory.id if signatory else None
    if "document_title" in values:
        title = values["document_title"].strip()
        if not title:
            raise HTTPException(
                status_code=422,
                detail={"code": "DOCUMENT_TITLE_REQUIRED", "message": "Document title is required"},
            )
        document.document_title = title
    document.updated_by = current_user.id
    await _audit_document(
        db, request, current_user, "edit", document,
        new_values={
            "document_title": document.document_title,
            "template_id": template.id,
            "employee_id": document.employee_id,
            "document_data": document.document_data,
        },
    )
    await db.commit()
    await db.refresh(document)
    return {"success": True, "data": _serialize_document(document)}


@router.post("/records/{document_id}/generate")
@router.post("/{document_id}/generate")
async def generate_document(
    document_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.generate")),
):
    document = await _document_for_house(db, document_id, house_context, lock=True)
    if document.status != "DRAFT":
        raise HTTPException(
            status_code=409,
            detail={"code": "DOCUMENT_NOT_DRAFT", "message": "Only a draft can be generated"},
        )
    house = await db.get(House, house_context)
    if house is None:
        raise HTTPException(status_code=404, detail={"code": "HOUSE_NOT_FOUND", "message": "House not found"})
    employee = await _employee_for_house(db, document.employee_id, house_context)
    try:
        version = await _render_document_version(
            db, document, house, employee, current_user, request, allocate_number=True
        )
    except Exception:
        await db.rollback()
        raise
    return {
        "success": True,
        "data": {
            "document": _serialize_document(document),
            "version": _serialize_document_version(version),
        },
    }


@router.post("/records/{document_id}/regenerate")
@router.post("/{document_id}/regenerate")
async def regenerate_document(
    document_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.regenerate")),
):
    document = await _document_for_house(db, document_id, house_context, lock=True)
    if document.status != "GENERATED":
        raise HTTPException(
            status_code=409,
            detail={"code": "DOCUMENT_NOT_GENERATED", "message": "Only a generated document can be regenerated"},
        )
    house = await db.get(House, house_context)
    if house is None:
        raise HTTPException(status_code=404, detail={"code": "HOUSE_NOT_FOUND", "message": "House not found"})
    employee = await _employee_for_house(db, document.employee_id, house_context)
    try:
        version = await _render_document_version(
            db, document, house, employee, current_user, request, allocate_number=False
        )
    except Exception:
        await db.rollback()
        raise
    return {
        "success": True,
        "data": {
            "document": _serialize_document(document),
            "version": _serialize_document_version(version),
        },
    }


@router.post("/records/{document_id}/void")
@router.post("/{document_id}/void")
async def void_document(
    document_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.void")),
):
    document = await _document_for_house(db, document_id, house_context, lock=True)
    if document.status == "VOID":
        raise HTTPException(
            status_code=409,
            detail={"code": "DOCUMENT_ALREADY_VOID", "message": "This document is already void"},
        )
    previous_status = document.status
    document.status = "VOID"
    document.updated_by = current_user.id
    await _audit_document(
        db, request, current_user, "void", document,
        old_values={"status": previous_status},
        new_values={"status": "VOID"},
    )
    await db.commit()
    await db.refresh(document)
    return {"success": True, "data": _serialize_document(document)}


@router.get("/records/{document_id}")
@router.get("/{document_id}")
async def get_generated_document(
    document_id: int,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.view")),
):
    document = await _document_for_house(db, document_id, house_context)
    versions = (
        await db.execute(
            select(DocumentVersion)
            .where(DocumentVersion.document_id == document.id)
            .order_by(DocumentVersion.version_number.desc())
        )
    ).scalars().all()
    document_type = await db.get(DocumentType, document.document_type_id)
    template = await db.get(DocumentTemplate, document.template_id)
    employee = await _employee_for_house(db, document.employee_id, house_context)
    page_rows = (
        await db.execute(
            select(GeneratedDocumentPage)
            .where(GeneratedDocumentPage.generated_document_id == document.id)
            .order_by(GeneratedDocumentPage.page_order)
        )
    ).scalars().all()
    document_version = (
        await db.get(DocumentTemplateVersion, document.template_version_id)
        if document.template_version_id
        else None
    )
    layout = (document_version.content_json or {}).get("layout") if document_version else None
    return {
        "success": True,
        "data": {
            **_serialize_document(document),
            "document_type_name": document_type.name if document_type else None,
            "document_type_name_bn": document_type.name_bn if document_type else None,
            "template_name": template.name if template else None,
            "employee_name": employee.employee_name if employee else None,
            "layout": layout,
            "pages": [
                {
                    "id": page.id,
                    "page_order": page.page_order,
                    "orientation": page.orientation,
                    "margin_type": page.margin_type,
                    "page_type": page.page_type,
                    "html": (page.content_json or {}).get("html") or "",
                    "warnings": (page.content_json or {}).get("warnings") or [],
                }
                for page in page_rows
            ],
            "versions": [_serialize_document_version(version) for version in versions],
        },
    }


@router.get("/records/{document_id}/versions/{version_number}/download")
@router.get("/{document_id}/versions/{version_number}/download")
async def download_document_version(
    document_id: int,
    version_number: int,
    db: AsyncSession = Depends(get_db),
    house_context: int = Depends(require_house_context),
    current_user: User = Depends(has_permission("documents.download")),
):
    document = await _document_for_house(db, document_id, house_context)
    version = (
        await db.execute(
            select(DocumentVersion).where(
                DocumentVersion.document_id == document.id,
                DocumentVersion.version_number == version_number,
            )
        )
    ).scalar_one_or_none()
    if version is None:
        raise HTTPException(status_code=404, detail={"code": "VERSION_NOT_FOUND", "message": "Document version not found"})
    path = document_pdf.pdf_fs_path(version.pdf_path)
    if not path:
        raise HTTPException(status_code=404, detail={"code": "PDF_NOT_FOUND", "message": "The stored PDF is unavailable"})
    return FileResponse(
        path,
        media_type="application/pdf",
        filename=f"{document.document_number}-v{version.version_number}.pdf",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )
