"""House-scoped document field registry.

The static ``document_ast.VARIABLES`` map stays the baseline for callers that do
not have a database (unit tests, seeds, pure render helpers). API callers load a
merged registry here: global rows override the static definitions, and an active
house row overrides the global one with the same ``key``. Rows that are
inactive or soft-deleted remove the key instead of falling back to a stale
static definition.

No other house's rows are ever selected. A ``house_id`` of ``None`` means
"global scope only", never "all houses".
"""

import re
from typing import Optional

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.documents import DocumentField
from app.services import document_ast

IMAGE_SOURCE_PREFIX = "employee.document:"
_DOC_TYPE_RE = re.compile(r"[A-Za-z0-9_-]{1,40}")

# The two image sources the seeded templates already use. They stay available
# without a database row; the resolver keeps their historical lookup behaviour.
BUILTIN_IMAGE_FIELDS: dict = {
    "resignation_letter": {
        "label": "Resignation Letter",
        "label_bn": "পদত্যাগপত্র",
        "source": f"{IMAGE_SOURCE_PREFIX}resignation_letter",
        "type": "image",
        "data_type": "image",
    },
    "employee_nid": {
        "label": "Employee NID",
        "label_bn": "কর্মীর জাতীয় পরিচয়পত্র",
        "source": f"{IMAGE_SOURCE_PREFIX}nid",
        "type": "image",
        "data_type": "image",
    },
}


def _static_entry(key: str, spec: dict) -> dict:
    """Normalise a static definition to the registry's public value shape."""
    field_type = spec.get("type") or "text"
    return {
        "label": spec.get("label") or key,
        "label_bn": spec.get("label_bn") or "",
        "source": spec.get("source"),
        "type": field_type,
        "data_type": spec.get("data_type") or field_type,
        "options": list(spec.get("options") or []),
        "default_value": spec.get("default") or "",
        "is_readonly": bool(spec.get("readonly", spec.get("is_readonly", False))),
        "is_required": bool(spec.get("required", spec.get("is_required", False))),
        "is_built_in": True,
    }


def _row_entry(row: DocumentField) -> dict:
    return {
        "label": row.label,
        "label_bn": row.label_bn or "",
        "source": row.source,
        "type": row.field_type or "text",
        "data_type": row.data_type or "text",
        "options": list(row.options_json or []),
        "default_value": row.default_value or "",
        "is_readonly": bool(row.is_readonly),
        "is_required": bool(row.is_required),
        "is_built_in": bool(row.is_built_in),
    }


def _static_registry() -> dict[str, dict]:
    """Baseline definitions available without a database lookup."""
    registry: dict[str, dict] = {
        key: _static_entry(key, spec) for key, spec in document_ast.VARIABLES.items()
    }
    registry.update(
        {
            key: _static_entry(key, spec)
            for key, spec in BUILTIN_IMAGE_FIELDS.items()
        }
    )
    return registry


async def load_registry(db: AsyncSession, house_id: Optional[int]) -> dict[str, dict]:
    """Merge static fields with the active global and house-scoped rows.

    Inactive rows suppress a key (including a static built-in); an active house
    row wins over the global/static definition. Soft-deleted rows are ignored.
    """
    registry = _static_registry()

    scope_filter = (
        DocumentField.house_id.is_(None)
        if house_id is None
        else or_(
            DocumentField.house_id.is_(None),
            DocumentField.house_id == house_id,
        )
    )
    rows = (
        await db.execute(
            select(DocumentField).where(
                scope_filter,
                DocumentField.is_deleted.is_(False),
            )
        )
    ).unique().scalars().all()

    globals_rows = [row for row in rows if row.house_id is None]
    house_rows = [row for row in rows if house_id is not None and row.house_id == house_id]
    for row in globals_rows + house_rows:
        if row.is_active:
            registry[row.key] = _row_entry(row)
        else:
            registry.pop(row.key, None)
    return registry


def registry_from_schema(variables_schema) -> dict[str, dict]:
    """Build a frozen, registry-shaped map from a saved/draft variables schema.

    No database lookup is performed: the static definitions stay the baseline
    and the stored fields overlay them by key. Generation and saved-version
    preview use this so a version always renders with the definitions it was
    authored with, even if a registry row is later edited or deactivated.
    """
    registry = _static_registry()
    if not isinstance(variables_schema, dict):
        return registry
    fields = variables_schema.get("fields")
    if not isinstance(fields, list):
        return registry

    for field in fields:
        if not isinstance(field, dict):
            continue
        key = field.get("key")
        if not isinstance(key, str) or not key:
            continue
        field_type = field.get("type") or "text"
        data_type = field.get("data_type") or (
            "image" if field_type == "image" else "text"
        )
        # A built-in image source stays an image source even if an old schema
        # declares the same key as a plain text field.
        if key in BUILTIN_IMAGE_FIELDS and data_type != "image":
            continue
        registry[key] = {
            "label": field.get("label") or key,
            "label_bn": field.get("label_bn") or "",
            "source": field.get("source"),
            "type": field_type,
            "data_type": data_type,
            "options": list(field.get("options") or []),
            "default_value": field.get("default") or field.get("default_value") or "",
            "is_readonly": bool(field.get("readonly", field.get("is_readonly", False))),
            "is_required": bool(field.get("required", field.get("is_required", False))),
            "is_built_in": bool(field.get("is_built_in", False)),
        }
    return registry


def allowed_keys_from_schema(variables_schema) -> frozenset[str]:
    """Placeholder keys a frozen/draft schema permits at render time.

    Static ``VARIABLES`` remain allowed so versions saved before custom keys
    existed keep rendering byte-for-byte as before.
    """
    keys = set(document_ast.VARIABLES)
    if isinstance(variables_schema, dict):
        fields = variables_schema.get("fields")
        if isinstance(fields, list):
            for field in fields:
                if isinstance(field, dict) and isinstance(field.get("key"), str):
                    keys.add(field["key"])
    return frozenset(keys)


def user_upload_spec(key: str) -> dict:
    """Registry-shaped spec for an upload key declared in the saved schema."""
    return document_ast.user_upload_spec(key)


def is_image_field(spec: Optional[dict]) -> bool:
    """Only registry entries explicitly marked as images may resolve images."""
    if not isinstance(spec, dict):
        return False
    return spec.get("data_type") == "image" or spec.get("type") == "image"


def document_type_for_source(source) -> Optional[str]:
    """Parse ``employee.document:<doc_type>``; reject anything else."""
    if not isinstance(source, str) or not source.startswith(IMAGE_SOURCE_PREFIX):
        return None
    doc_type = source[len(IMAGE_SOURCE_PREFIX) :]
    return doc_type if _DOC_TYPE_RE.fullmatch(doc_type) else None
