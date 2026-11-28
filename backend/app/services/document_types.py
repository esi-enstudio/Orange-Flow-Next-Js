"""Scoped document type management: global defaults and house overrides.

A row with ``house_id IS NULL`` is a global default. A row with a house id is
an *override* of exactly one active global row (``base_type_id``) and reuses
that row's code. Overrides copy every editable field at creation and are then
edited independently. House-scoped lookups never read another house's rows.

The partial unique indexes created by ``_migrate_document_type_scope()`` guard
code/name uniqueness on PostgreSQL; the checks here enforce the same rules on
every dialect, including the SQLite test database.
"""

import re
from typing import Any, NoReturn

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.documents import DocumentTemplate, DocumentType
from app.utils.timezone import now_naive

_CODE_PATTERN = re.compile(r"^[A-Z0-9_]+$")
_EDITABLE_FIELDS = {"name", "name_bn", "number_prefix", "description", "is_active"}
_IMMUTABLE_FIELDS = {"code", "house_id", "base_type_id"}


class DocumentTypeError(Exception):
    """A service-level validation / conflict error with an API-ready shape."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        fields: dict | None = None,
    ):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.fields = fields


def _fail(
    status_code: int,
    code: str,
    message: str,
    fields: dict | None = None,
) -> NoReturn:
    raise DocumentTypeError(status_code, code, message, fields)


def _text(
    value: Any,
    field: str,
    *,
    max_length: int,
    required: bool = True,
    upper: bool = False,
) -> str | None:
    if value is None:
        if required:
            _fail(422, "VALIDATION_ERROR", f"{field} is required", {field: "Required"})
        return None
    if not isinstance(value, str):
        _fail(422, "VALIDATION_ERROR", f"{field} must be a string", {field: "Invalid value"})
    result = value.strip()
    if upper:
        result = result.upper()
    if required and not result:
        _fail(422, "VALIDATION_ERROR", f"{field} is required", {field: "Required"})
    if len(result) > max_length:
        _fail(
            422,
            "VALIDATION_ERROR",
            f"{field} is too long",
            {field: f"Must be at most {max_length} characters"},
        )
    return result


def _code(value: Any) -> str:
    code = _text(value, "code", max_length=50, upper=True)
    if not _CODE_PATTERN.fullmatch(code):
        _fail(
            422,
            "VALIDATION_ERROR",
            "Invalid document type code",
            {"code": "Use letters, digits and underscores only"},
        )
    return code


def _entry_values(payload: dict, *, with_code: bool = False) -> dict:
    """Normalize and validate the editable fields of a document type."""
    values: dict[str, Any] = {}
    if with_code:
        values["code"] = _code(payload.get("code"))
    values["name"] = _text(payload.get("name"), "name", max_length=150)
    values["name_bn"] = _text(
        payload.get("name_bn"), "name_bn", max_length=150, required=False
    )
    values["number_prefix"] = _text(
        payload.get("number_prefix"), "number_prefix", max_length=20, upper=True
    )
    description = payload.get("description")
    if description is not None and not isinstance(description, str):
        _fail(
            422,
            "VALIDATION_ERROR",
            "description must be a string",
            {"description": "Invalid value"},
        )
    values["description"] = description.strip() if description is not None else None
    is_active = payload.get("is_active", True)
    if not isinstance(is_active, bool):
        _fail(
            422,
            "VALIDATION_ERROR",
            "is_active must be a boolean",
            {"is_active": "Invalid value"},
        )
    values["is_active"] = is_active
    return values


def _not_found() -> NoReturn:
    _fail(404, "TYPE_NOT_FOUND", "Document type not found")


def _assert_accessible(row: DocumentType, house_id: int | None) -> None:
    """Authorize a mutation on `row` for the caller's scope.

    ``house_id=None`` is the super-admin/global context and is the only context
    allowed to mutate or delete global rows. A house context may only mutate
    its own overrides, even though global rows are readable by every house.
    Routers (Task 2) must therefore pass ``house_id=None`` for super-admin
    global writes.
    """
    if row.house_id is None:
        if house_id is not None:
            _fail(
                403,
                "TYPE_FORBIDDEN",
                "Global document types can only be changed by a super admin",
            )
        return
    if row.house_id != house_id:
        _fail(403, "TYPE_FORBIDDEN", "This document type belongs to another house")


def _scope_filter(house_id: int | None):
    return (
        DocumentType.house_id.is_(None)
        if house_id is None
        else DocumentType.house_id == house_id
    )


def _visible_scope_filter(house_id: int | None):
    """Rows readable by a caller: globals plus that house's own overrides."""
    return (
        DocumentType.house_id.is_(None)
        if house_id is None
        else or_(
            DocumentType.house_id.is_(None),
            DocumentType.house_id == house_id,
        )
    )


async def _code_taken(
    db: AsyncSession,
    *,
    code: str,
    house_id: int | None,
    exclude_id: int | None = None,
) -> bool:
    query = select(DocumentType.id).where(
        DocumentType.code == code,
        _scope_filter(house_id),
        DocumentType.is_deleted.is_(False),
    )
    if exclude_id is not None:
        query = query.where(DocumentType.id != exclude_id)
    return (await db.execute(query.limit(1))).first() is not None


async def _name_taken(
    db: AsyncSession,
    *,
    name: str,
    house_id: int | None,
    exclude_id: int | None = None,
) -> bool:
    query = select(DocumentType.id).where(
        func.lower(DocumentType.name) == name.lower(),
        _scope_filter(house_id),
        DocumentType.is_deleted.is_(False),
    )
    if exclude_id is not None:
        query = query.where(DocumentType.id != exclude_id)
    return (await db.execute(query.limit(1))).first() is not None


async def _override_taken(
    db: AsyncSession,
    *,
    house_id: int,
    base_type_id: int,
    exclude_id: int | None = None,
) -> bool:
    query = select(DocumentType.id).where(
        DocumentType.house_id == house_id,
        DocumentType.base_type_id == base_type_id,
        DocumentType.is_deleted.is_(False),
    )
    if exclude_id is not None:
        query = query.where(DocumentType.id != exclude_id)
    return (await db.execute(query.limit(1))).first() is not None


async def _assert_fields_free(
    db: AsyncSession,
    values: dict,
    *,
    house_id: int | None,
    exclude_id: int | None = None,
) -> None:
    if await _code_taken(
        db, code=values["code"], house_id=house_id, exclude_id=exclude_id
    ):
        _fail(409, "TYPE_CODE_TAKEN", "Document type code already exists in this scope", {"code": "Already used"})
    if await _name_taken(
        db, name=values["name"], house_id=house_id, exclude_id=exclude_id
    ):
        _fail(409, "TYPE_NAME_TAKEN", "Document type name already exists in this scope", {"name": "Already used"})


async def list_document_types(
    db: AsyncSession,
    *,
    house_id: int | None,
    page: int,
    per_page: int,
    search: str | None,
) -> tuple[list[DocumentType], int]:
    """Global types with the active house's overrides layered on top by code.

    Each logical type appears once; house rows (identified by ``house_id`` and
    ``base_type_id`` in the returned models) replace their global baseline.
    Pagination applies after the overlay; never reads another house's rows.
    """
    if not isinstance(page, int) or page < 1:
        _fail(422, "VALIDATION_ERROR", "page must be a positive integer", {"page": "Invalid page"})
    if not isinstance(per_page, int) or not 1 <= per_page <= 100:
        _fail(
            422,
            "VALIDATION_ERROR",
            "per_page must be between 1 and 100",
            {"per_page": "Invalid page size"},
        )

    query = select(DocumentType).where(DocumentType.is_deleted.is_(False))
    if house_id is None:
        query = query.where(DocumentType.house_id.is_(None))
    else:
        query = query.where(
            or_(
                DocumentType.house_id.is_(None),
                DocumentType.house_id == house_id,
            )
        )
    rows = (await db.execute(query)).unique().scalars().all()

    if house_id is None:
        effective = list(rows)
    else:
        # Globals first; a house override replaces its global row at the same
        # code. dict preserves insertion order, so output stays deterministic.
        by_code: dict[str, DocumentType] = {}
        for row in sorted(rows, key=lambda item: (item.house_id is not None, item.id)):
            by_code[row.code] = row
        effective = list(by_code.values())

    if search and search.strip():
        needle = search.strip().casefold()
        effective = [
            row
            for row in effective
            if needle in row.code.casefold()
            or needle in row.name.casefold()
            or needle in (row.name_bn or "").casefold()
        ]

    effective.sort(key=lambda row: (row.code, row.id))
    total = len(effective)
    offset = (page - 1) * per_page
    return effective[offset : offset + per_page], total


async def get_effective_type(
    db: AsyncSession,
    house_id: int | None,
    *,
    type_id: int | None = None,
    code: str | None = None,
) -> DocumentType:
    """Resolve an active type: the house override first, then the global row.

    Reads are scoped at query time so another house's row is never loaded, not
    even before an allowed 404 response is produced.
    """
    if (type_id is None) == (code is None):
        _fail(
            422,
            "INVALID_LOOKUP",
            "Provide exactly one of type_id or code",
        )

    if type_id is not None:
        # A PK load would fetch a foreign house row before returning 404.
        row = (
            await db.execute(
                select(DocumentType).where(
                    DocumentType.id == type_id,
                    _visible_scope_filter(house_id),
                    DocumentType.is_deleted.is_(False),
                    DocumentType.is_active.is_(True),
                ).limit(1)
            )
        ).scalar_one_or_none()
        if row is None:
            _not_found()
        if house_id is not None:
            override = (
                await db.execute(
                    select(DocumentType).where(
                        DocumentType.house_id == house_id,
                        DocumentType.base_type_id == row.id,
                        DocumentType.is_deleted.is_(False),
                        DocumentType.is_active.is_(True),
                    ).limit(1)
                )
            ).scalar_one_or_none()
            if override is not None:
                return override
        return row

    normalized = _code(code)
    if house_id is not None:
        house_row = (
            await db.execute(
                select(DocumentType).where(
                    DocumentType.house_id == house_id,
                    DocumentType.code == normalized,
                    DocumentType.is_deleted.is_(False),
                    DocumentType.is_active.is_(True),
                ).limit(1)
            )
        ).scalar_one_or_none()
        if house_row is not None:
            return house_row

    global_row = (
        await db.execute(
            select(DocumentType).where(
                DocumentType.house_id.is_(None),
                DocumentType.code == normalized,
                DocumentType.is_deleted.is_(False),
                DocumentType.is_active.is_(True),
            ).limit(1)
        )
    ).scalar_one_or_none()
    if global_row is None:
        _not_found()
    return global_row


async def create_document_type(
    db: AsyncSession,
    *,
    house_id: int | None,
    code: str,
    name: str,
    name_bn: str | None,
    number_prefix: str,
    description: str | None,
    is_active: bool,
    user,
) -> DocumentType:
    """Create a global default. House rows must go through `create_type_override`."""
    if house_id is not None:
        _fail(
            422,
            "INVALID_SCOPE",
            "Use create_type_override to add a document type for a house",
            {"house_id": "Must be null for a global document type"},
        )

    values = _entry_values(
        {
            "code": code,
            "name": name,
            "name_bn": name_bn,
            "number_prefix": number_prefix,
            "description": description,
            "is_active": is_active,
        },
        with_code=True,
    )
    await _assert_fields_free(db, values, house_id=None)

    row = DocumentType(
        house_id=None,
        base_type_id=None,
        **values,
    )
    db.add(row)
    await db.flush()
    return row


async def create_type_override(
    db: AsyncSession,
    *,
    house_id: int,
    base_type_id: int,
    name: str,
    name_bn: str | None,
    number_prefix: str,
    description: str | None,
    is_active: bool,
    user,
) -> DocumentType:
    """Create one house override of an active global type."""
    if house_id is None:
        _fail(422, "INVALID_OVERRIDE", "An override requires a house")

    # Scope the base lookup too: a foreign house's row must never be loaded.
    base = (
        await db.execute(
            select(DocumentType).where(
                DocumentType.id == base_type_id,
                DocumentType.house_id.is_(None),
                DocumentType.is_deleted.is_(False),
                DocumentType.is_active.is_(True),
            ).limit(1)
        )
    ).scalar_one_or_none()
    if base is None or base.base_type_id is not None:
        _fail(
            422,
            "INVALID_OVERRIDE",
            "base_type_id must point to an active global document type",
            {"base_type_id": "Invalid base document type"},
        )

    if await _override_taken(db, house_id=house_id, base_type_id=base.id):
        _fail(
            422,
            "INVALID_OVERRIDE",
            "This house already overrides that document type",
            {"base_type_id": "Already overridden in this house"},
        )

    values = _entry_values(
        {
            "name": name,
            "name_bn": name_bn,
            "number_prefix": number_prefix,
            "description": description,
            "is_active": is_active,
        }
    )
    values["code"] = base.code
    await _assert_fields_free(db, values, house_id=house_id)

    row = DocumentType(house_id=house_id, base_type_id=base.id, **values)
    db.add(row)
    await db.flush()
    return row


async def update_document_type(
    db: AsyncSession,
    row: DocumentType,
    *,
    house_id: int | None,
    user,
    changes: dict,
) -> DocumentType:
    """Update editable fields only; code and scope can never be changed.

    Global rows require ``house_id=None`` (super-admin context); a house
    context can only update its own overrides.
    """
    _assert_accessible(row, house_id)
    if not isinstance(changes, dict):
        _fail(422, "VALIDATION_ERROR", "changes must be an object")

    for field in _IMMUTABLE_FIELDS:
        if field in changes and changes[field] != getattr(row, field):
            if field == "code":
                _fail(
                    422,
                    "CODE_IMMUTABLE",
                    "Document type code cannot be changed",
                    {"code": "Immutable"},
                )
            _fail(
                422,
                "SCOPE_IMMUTABLE",
                f"{field} cannot be changed",
                {field: "Immutable"},
            )

    unknown = set(changes) - _EDITABLE_FIELDS - _IMMUTABLE_FIELDS
    if unknown:
        _fail(
            422,
            "VALIDATION_ERROR",
            "Unknown document type field",
            {field: "Unknown field" for field in sorted(unknown)},
        )

    updates: dict[str, Any] = {}
    if "name" in changes:
        updates["name"] = _text(changes["name"], "name", max_length=150)
    if "name_bn" in changes:
        updates["name_bn"] = _text(
            changes["name_bn"], "name_bn", max_length=150, required=False
        )
    if "number_prefix" in changes:
        updates["number_prefix"] = _text(
            changes["number_prefix"], "number_prefix", max_length=20, upper=True
        )
    if "description" in changes:
        description = changes["description"]
        if description is not None and not isinstance(description, str):
            _fail(
                422,
                "VALIDATION_ERROR",
                "description must be a string",
                {"description": "Invalid value"},
            )
        updates["description"] = description.strip() if description is not None else None
    if "is_active" in changes:
        if not isinstance(changes["is_active"], bool):
            _fail(
                422,
                "VALIDATION_ERROR",
                "is_active must be a boolean",
                {"is_active": "Invalid value"},
            )
        updates["is_active"] = changes["is_active"]

    if "name" in updates and await _name_taken(
        db,
        name=updates["name"],
        house_id=row.house_id,
        exclude_id=row.id,
    ):
        _fail(
            409,
            "TYPE_NAME_TAKEN",
            "Document type name already exists in this scope",
            {"name": "Already used"},
        )

    for field, value in updates.items():
        setattr(row, field, value)
    await db.flush()
    return row


async def delete_document_type(
    db: AsyncSession,
    row: DocumentType,
    *,
    house_id: int | None,
    user,
) -> None:
    """Soft-delete a type; globals with live overrides or templates are kept.

    Global rows require ``house_id=None`` (super-admin context); a house
    context can only soft-delete its own overrides.
    """
    _assert_accessible(row, house_id)

    if row.house_id is None:
        has_override = (
            await db.execute(
                select(DocumentType.id).where(
                    DocumentType.base_type_id == row.id,
                    DocumentType.is_deleted.is_(False),
                ).limit(1)
            )
        ).first()
        if has_override:
            _fail(
                409,
                "TYPE_HAS_OVERRIDES",
                "Delete/soft-delete the house overrides before deleting this global type",
            )

    has_template = (
        await db.execute(
            select(DocumentTemplate.id).where(
                DocumentTemplate.document_type_id == row.id,
                DocumentTemplate.is_deleted.is_(False),
            ).limit(1)
        )
    ).first()
    if has_template:
        _fail(
            409,
            "TYPE_IN_USE",
            "A template still references this document type",
        )

    row.is_deleted = True
    row.deleted_at = now_naive()
    row.deleted_by = getattr(user, "id", None)
    await db.flush()
