"""Generation inputs stored in the shared private employee-document table.

A generation input is just a private file bound to a draft document and a
registry field key. Reusing ``employee_documents`` keeps one storage root, one
MIME/size validator and one authenticated streaming helper. The table has two
possible owners (employee and/or generated document); the service rejects a row
that has neither, on every database dialect.
"""

import re
from typing import Optional

from fastapi import UploadFile
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.documents import GeneratedDocument
from app.models.employee import Employee
from app.models.employee_document import EmployeeDocument
from app.models.user import User
from app.services import employee_documents as ed
from app.utils.timezone import now_naive

INPUT_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}$")


class GenerationInputError(ValueError):
    """A validation failure with a stable API error code."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class GenerationInputNotFoundError(LookupError):
    """No active input matches the document, key and house scope."""


def validate_owner(
    *, employee_id: Optional[int], generated_document_id: Optional[int]
) -> None:
    """Reject an orphan private file before any row or file is written."""
    if employee_id is None and generated_document_id is None:
        raise GenerationInputError(
            "DOCUMENT_OWNER_REQUIRED", "A document owner is required"
        )


def _validate_input_key(input_key: str) -> str:
    key = (input_key or "").strip()
    if not INPUT_KEY_RE.match(key):
        raise GenerationInputError(
            "INPUT_KEY_INVALID",
            "Input key must be 1-100 letters, digits, underscores or hyphens",
        )
    return key


async def store_generation_input(
    db: AsyncSession,
    *,
    document: GeneratedDocument,
    employee: Employee,
    input_key: str,
    doc_type: str,
    upload: UploadFile,
    user: User,
) -> EmployeeDocument:
    """Validate, store and register one generation input file.

    The caller must resolve the draft, employee and document type from the
    draft's frozen schema and the active house. Validation happens before
    ``store_image_document`` so an invalid request never leaves a file behind.
    """
    if employee is None or employee.id is None:
        raise GenerationInputError(
            "INPUT_EMPLOYEE_REQUIRED", "Select an employee before uploading an input"
        )
    if document.house_id != employee.house_id:
        raise GenerationInputError(
            "INPUT_HOUSE_MISMATCH", "The employee does not belong to the document's house"
        )
    key = _validate_input_key(input_key)
    if not isinstance(doc_type, str) or not doc_type:
        raise GenerationInputError(
            "INPUT_KEY_INVALID", "The input key has no document type in the saved schema"
        )
    validate_owner(employee_id=employee.id, generated_document_id=document.id)

    # Reuses the existing 2 MB / magic-byte / WebP compression path and the
    # private storage root. The shared attachment validator only knows its
    # legacy doc-type enum, so it validates through "other" and the registry's
    # derived doc type is stored on the generation input afterwards.
    row = await ed.store_image_document(db, employee, upload, "other", user)
    row.doc_type = doc_type
    row.generated_document_id = document.id
    row.input_key = key
    await db.flush()
    return row


async def get_generation_input(
    db: AsyncSession, *, document_id: int, input_key: str, house_id: int
) -> EmployeeDocument:
    """Newest active input for a key, scoped to the document's house."""
    key = _validate_input_key(input_key)
    result = await db.execute(
        select(EmployeeDocument)
        .where(
            EmployeeDocument.generated_document_id == document_id,
            EmployeeDocument.input_key == key,
            EmployeeDocument.house_id == house_id,
            EmployeeDocument.is_deleted.is_(False),
        )
        .order_by(EmployeeDocument.created_at.desc(), EmployeeDocument.id.desc())
        .limit(1)
    )
    row = result.unique().scalar_one_or_none()
    if row is None:
        raise GenerationInputNotFoundError(input_key)
    return row


async def delete_generation_input(
    db: AsyncSession,
    *,
    document_id: int,
    input_key: str,
    house_id: int,
    user: User,
) -> tuple[EmployeeDocument, list[int]]:
    """Soft-delete every active input for a key without touching stored files.

    Replaced uploads stay active until removal, so all rows for the document,
    key and house are invalidated together. The newest row is returned for the
    API response; the caller logs every invalidated id for audit.
    """
    key = _validate_input_key(input_key)
    result = await db.execute(
        select(EmployeeDocument)
        .where(
            EmployeeDocument.generated_document_id == document_id,
            EmployeeDocument.input_key == key,
            EmployeeDocument.house_id == house_id,
            EmployeeDocument.is_deleted.is_(False),
        )
        .order_by(EmployeeDocument.created_at.desc(), EmployeeDocument.id.desc())
    )
    rows = result.unique().scalars().all()
    if not rows:
        raise GenerationInputNotFoundError(input_key)

    deleted_at = now_naive()
    for row in rows:
        row.is_deleted = True
        row.deleted_at = deleted_at
        row.deleted_by = user.id
        row.updated_at = deleted_at
    await db.flush()
    return rows[0], [row.id for row in rows]
