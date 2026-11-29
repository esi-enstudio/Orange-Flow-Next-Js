"""Employee attachments: profile photo plus scanned documents (NID, certificates, ...).

Storage layout
--------------
Profile photo (public, served through the /uploads mount so it renders in the
employee table without an authenticated round-trip)::

    uploads/employee_photos/{employee_id}/{uuid}.webp

Documents (private, never mounted - streamed through the authenticated
`/api/employees/{id}/documents/{doc_id}/file` endpoint)::

    private_uploads/employee_documents/{house_id}/{employee_id}/{uuid}{ext}
    private_uploads/employee_documents/_staging/{staged_id}{ext}

Why a staging step?
-------------------
"Register New Employee" creates the employee and its attachments in a single
request, so a file cannot be linked to a primary key that does not exist yet.
Files are therefore uploaded first (`stage_upload`) and later *claimed* by the
create/update payload (`claim_attachments`), which moves them out of staging and
writes the employee_documents rows. Abandoned staging files are purged by
`cleanup_stale_staging_files` on every server start.
"""

import io
import logging
import os
import re
import shutil
import uuid
import warnings
from datetime import datetime, timedelta
from typing import Iterable, Optional

from fastapi import UploadFile
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.employee import Employee
from app.models.employee_document import EMPLOYEE_DOCUMENT_TYPES, EmployeeDocument
from app.models.user import User
from app.utils.access_control import is_admin_user
from app.utils.timezone import now_naive

logger = logging.getLogger(__name__)

PRIVATE_STORAGE_ROOT = "private_uploads/employee_documents"
PUBLIC_PHOTO_ROOT = "uploads/employee_photos"
STAGING_DIR = os.path.join(PRIVATE_STORAGE_ROOT, "_staging")

PHOTO_MAX_BYTES = 2 * 1024 * 1024        # 2 MB
DOCUMENT_MAX_BYTES = 2 * 1024 * 1024     # 2 MB
STAGING_MAX_AGE_HOURS = 24

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
DOCUMENT_EXTENSIONS = IMAGE_EXTENSIONS | {".pdf", ".doc", ".docx", ".xls", ".xlsx"}

MIME_BY_EXTENSION = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

# Only control characters are stripped: Bengali/other Unicode letters and their
# combining marks (matras) are NOT part of \w in Python's re, so a whitelist
# would mangle them. Values are display-only - paths are always uuid-based and
# Content-Disposition is RFC 5987-quoted by Starlette.
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_STAGED_ID_RE = re.compile(r"^[0-9a-f]{32}$")


# --------------------------------------------------------------------------- #
# storage helpers
# --------------------------------------------------------------------------- #

def ensure_storage_dirs() -> None:
    """Create the storage roots. Safe to call on every start."""
    os.makedirs(STAGING_DIR, exist_ok=True)
    os.makedirs(PUBLIC_PHOTO_ROOT, exist_ok=True)


def user_has_permission(user: User, permission: str) -> bool:
    """Permission check for code paths that are not a FastAPI dependency."""
    if is_admin_user(user):
        return True
    return any(p.name == permission for role in user.roles for p in role.permissions)


def _attr(obj, key: str, default=None):
    """Read a field from a pydantic attachment model or a plain dict."""
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def is_valid_document_type(doc_type: Optional[str]) -> bool:
    return bool(doc_type) and doc_type in EMPLOYEE_DOCUMENT_TYPES


def safe_display_name(original: Optional[str]) -> str:
    """Keep the original name for display/download, stripped of any path parts."""
    # Backslashes are normalised first: on Linux os.path.basename() would keep a
    # Windows-style path ("C:\\docs\\nid.pdf") intact.
    name = os.path.basename((original or "").strip().replace("\\", "/"))
    name = _CONTROL_CHARS_RE.sub("", name).replace("/", "_").strip()
    name = name.lstrip(".").strip()
    return name[:255] or "document"


def safe_title(title: Optional[str]) -> Optional[str]:
    if not title:
        return None
    cleaned = _CONTROL_CHARS_RE.sub("", title).strip()
    return cleaned[:200] or None


def _extension(filename: Optional[str]) -> str:
    return os.path.splitext((filename or "").strip())[1].lower()


def _looks_like(contents: bytes, ext: str) -> bool:
    """Magic-byte check so a renamed executable can never pass as a document."""
    if not contents:
        return False
    head = contents[:16]
    if ext in (".jpg", ".jpeg"):
        return head.startswith(b"\xff\xd8\xff")
    if ext == ".png":
        return head.startswith(b"\x89PNG\r\n\x1a\n")
    if ext == ".webp":
        return len(head) >= 12 and head[0:4] == b"RIFF" and head[8:12] == b"WEBP"
    if ext == ".pdf":
        return head.startswith(b"%PDF")
    if ext in (".docx", ".xlsx"):
        return head.startswith(b"PK\x03\x04")
    if ext == ".doc":
        return head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")
    if ext == ".xls":
        # Legacy .xls is an OLE2 container; some exporters still write the newer
        # zip format under the old extension.
        return head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") or head.startswith(b"PK\x03\x04")
    return False


def _staged_path(staged_id: Optional[str]) -> Optional[str]:
    """Resolve a staged id to its file, rejecting anything path-like."""
    if not staged_id or not _STAGED_ID_RE.match(staged_id):
        return None
    for ext in DOCUMENT_EXTENSIONS:
        candidate = os.path.join(STAGING_DIR, f"{staged_id}{ext}")
        if os.path.isfile(candidate):
            return candidate
    return None


def _compressed_image(contents: bytes, max_bytes: int) -> bytes:
    """Re-encode an image as optimized WebP without changing its dimensions.

    Quality is stepped down until the result fits, so scans keep their full
    resolution and only lose redundant detail.
    """
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(contents)) as image:
                if image.format not in {"JPEG", "PNG", "WEBP"} or getattr(image, "n_frames", 1) != 1:
                    raise ValueError("Only JPG, PNG or WEBP images are allowed.")
                image.load()
                frame = ImageOps.exif_transpose(image)
                if frame.mode not in ("RGB", "L"):
                    frame = frame.convert("RGB")
                for quality in (75, 65, 55, 45, 35):
                    buffer = io.BytesIO()
                    frame.save(buffer, format="WEBP", quality=quality, method=6)
                    data = buffer.getvalue()
                    if len(data) <= max_bytes:
                        return data
    except (
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
        UnidentifiedImageError,
        OSError,
    ) as exc:
        raise ValueError("The image could not be read. Please choose another file.") from exc
    raise ValueError(f"The image could not be compressed below {max_bytes // (1024 * 1024)} MB.")


def _unique_photo_path(employee_id: int) -> str:
    folder = os.path.join(PUBLIC_PHOTO_ROOT, str(employee_id))
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, f"{uuid.uuid4().hex}.webp")


def _unique_document_path(house_id: int, employee_id: int, ext: str) -> str:
    folder = os.path.join(PRIVATE_STORAGE_ROOT, str(house_id), str(employee_id))
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, f"{uuid.uuid4().hex}{ext}")


def _delete_file(path: Optional[str]) -> None:
    """Best-effort removal of a stored file. Never raises."""
    if not path:
        return
    try:
        if os.path.isfile(path):
            os.remove(path)
    except OSError as exc:
        logger.warning("Could not delete file %s: %s", path, exc)


def _public_path_to_fs(public_path: Optional[str]) -> Optional[str]:
    """'/uploads/employee_photos/4/x.jpg' -> 'uploads/employee_photos/4/x.jpg'."""
    if not public_path or not public_path.startswith("/uploads/"):
        return None
    return os.path.join("uploads", public_path[len("/uploads/"):])


# --------------------------------------------------------------------------- #
# staging + claiming
# --------------------------------------------------------------------------- #

async def stage_upload(file: UploadFile, kind: str) -> dict:
    """Validate an uploaded file and park it in the staging directory.

    Returns the staged descriptor the client sends back with the create/update
    payload. Raises ValueError with a user-presentable message on rejection.
    """
    if kind not in ("photo", "document"):
        raise ValueError("kind must be 'photo' or 'document'")
    ensure_storage_dirs()

    original_name = safe_display_name(file.filename)
    ext = _extension(original_name)
    max_bytes = PHOTO_MAX_BYTES if kind == "photo" else DOCUMENT_MAX_BYTES
    allowed = IMAGE_EXTENSIONS if kind == "photo" else DOCUMENT_EXTENSIONS

    if ext not in allowed:
        raise ValueError(
            "Profile photos must be JPG, JPEG, PNG or WEBP."
            if kind == "photo"
            else "Allowed document types: PDF, JPG, PNG, WEBP, DOC, DOCX, XLS, XLSX."
        )

    contents = await file.read(max_bytes + 1)
    if len(contents) > max_bytes:
        raise ValueError(f"File is too large. Maximum size is {max_bytes // (1024 * 1024)} MB.")
    if not contents:
        raise ValueError("The uploaded file is empty.")
    if not _looks_like(contents, ext):
        raise ValueError("The file content does not match its extension.")

    staged_id = uuid.uuid4().hex
    staged_ext = ext
    data = contents

    # Images are re-encoded to WebP (dimensions untouched) so the stored file is
    # a fraction of the upload; PDFs/Office files are stored as uploaded.
    if kind == "photo" or ext in IMAGE_EXTENSIONS:
        try:
            data = _compressed_image(contents, max_bytes)
        except ValueError as exc:
            logger.warning("Rejected employee %s %s: %s", kind, original_name, exc)
            raise
        staged_ext = ".webp"
        if ext != ".webp":
            original_name = f"{os.path.splitext(original_name)[0]}.webp"
    stored_bytes = len(data)

    staged_path = os.path.join(STAGING_DIR, f"{staged_id}{staged_ext}")
    with open(staged_path, "wb") as fh:
        fh.write(data)

    mime_type = MIME_BY_EXTENSION.get(staged_ext, "application/octet-stream")
    logger.info("Staged employee %s '%s' (%s bytes)", kind, original_name, stored_bytes)
    return {
        "staged_id": staged_id,
        "kind": kind,
        "original_name": original_name,
        "size": stored_bytes,
        "mime_type": mime_type,
        "is_image": staged_ext in IMAGE_EXTENSIONS,
    }


async def claim_attachments(
    db: AsyncSession,
    employee: Employee,
    attachments: Iterable,
    current_user: User,
) -> dict:
    """Move staged files into permanent storage and link them to the employee.

    Handles the profile photo (replacing + deleting the previous file) and
    normal documents. Missing/already-claimed staged ids are skipped with a
    warning so a retried request can never fail on a consumed upload.
    """
    claimed: list[dict] = []
    photo_replaced = False

    for attachment in attachments:
        staged_id = _attr(attachment, "staged_id")
        kind = (_attr(attachment, "kind") or "document").lower()
        src = _staged_path(staged_id)
        if not src:
            logger.warning("Staged upload %s for employee %s was not found; skipped", staged_id, employee.id)
            continue

        if kind == "photo":
            photo_fs = _unique_photo_path(employee.id)
            shutil.move(src, photo_fs)
            _delete_file(_public_path_to_fs(employee.photo_url))
            employee.photo_url = f"/uploads/employee_photos/{employee.id}/{os.path.basename(photo_fs)}"
            photo_replaced = True
            claimed.append({"kind": "photo", "url": employee.photo_url})
            continue

        doc_type = _attr(attachment, "doc_type")
        if not is_valid_document_type(doc_type):
            doc_type = "other"
        ext = _extension(src)
        dest = _unique_document_path(employee.house_id, employee.id, ext)
        shutil.move(src, dest)
        stored_name = safe_display_name(_attr(attachment, "original_name") or os.path.basename(src))
        doc = EmployeeDocument(
            employee_id=employee.id,
            house_id=employee.house_id,
            doc_type=doc_type,
            title=safe_title(_attr(attachment, "title")) or safe_title(os.path.splitext(stored_name)[0]),
            file_name=stored_name,
            storage_path=os.path.relpath(dest, PRIVATE_STORAGE_ROOT).replace("\\", "/"),
            file_size=os.path.getsize(dest),
            mime_type=MIME_BY_EXTENSION.get(ext, "application/octet-stream"),
            uploaded_by=current_user.id,
        )
        db.add(doc)
        await db.flush()
        claimed.append({"kind": "document", "id": doc.id, "doc_type": doc.doc_type})

    return {"claimed": claimed, "photo_replaced": photo_replaced}


async def store_image_document(
    db: AsyncSession,
    employee: Employee,
    file: UploadFile,
    doc_type: str,
    current_user: User,
    max_bytes: int = DOCUMENT_MAX_BYTES,
) -> EmployeeDocument:
    """Store one image attachment immediately (no staging step).

    Used by the resignation flow, where the employee already exists. The image
    is re-encoded to WebP at its original resolution.
    Raises ValueError with a user-presentable message on rejection.
    """
    if not is_valid_document_type(doc_type):
        raise ValueError("Invalid document type.")
    original_name = safe_display_name(file.filename)
    ext = _extension(original_name)
    if ext not in IMAGE_EXTENSIONS:
        raise ValueError("Only JPG, PNG or WEBP images are allowed.")
    contents = await file.read(max_bytes + 1)
    if not contents:
        raise ValueError("The uploaded file is empty.")
    if len(contents) > max_bytes:
        raise ValueError(f"File is too large. Maximum size is {max_bytes // (1024 * 1024)} MB.")
    if not _looks_like(contents, ext):
        raise ValueError("The file content does not match its extension.")
    data = _compressed_image(contents, max_bytes)
    if ext != ".webp":
        original_name = f"{os.path.splitext(original_name)[0]}.webp"

    dest = _unique_document_path(employee.house_id, employee.id, ".webp")
    with open(dest, "wb") as fh:
        fh.write(data)

    doc = EmployeeDocument(
        employee_id=employee.id,
        house_id=employee.house_id,
        doc_type=doc_type,
        title=safe_title(os.path.splitext(original_name)[0]),
        file_name=original_name,
        storage_path=os.path.relpath(dest, PRIVATE_STORAGE_ROOT).replace("\\", "/"),
        file_size=os.path.getsize(dest),
        mime_type=MIME_BY_EXTENSION[".webp"],
        uploaded_by=current_user.id,
    )
    db.add(doc)
    await db.flush()
    return doc


NID_TYPES = ("nid", "voter_id", "nid_front")
NID_NAME_HINTS = ("nid", "voter", "national id", "জাতীয়")


async def latest_document(
    db: AsyncSession,
    employee_id: int,
    doc_types: Iterable[str],
    *,
    house_id: Optional[int] = None,
) -> Optional[EmployeeDocument]:
    """Newest active document of one of the given types, optionally house-scoped."""
    query = select(EmployeeDocument).where(
        EmployeeDocument.employee_id == employee_id,
        EmployeeDocument.doc_type.in_(tuple(doc_types)),
        EmployeeDocument.is_deleted.is_(False),
        # Generation inputs are document-private uploads, not the employee's
        # own scan; without this they can be mistaken for an NID scan.
        EmployeeDocument.generated_document_id.is_(None),
    )
    if house_id is not None:
        query = query.where(EmployeeDocument.house_id == house_id)
    result = await db.execute(
        query.order_by(EmployeeDocument.created_at.desc(), EmployeeDocument.id.desc()).limit(1)
    )
    return result.unique().scalar_one_or_none()


async def latest_nid_documents(
    db: AsyncSession,
    employee_ids: list[int],
    *,
    house_id: Optional[int] = None,
) -> dict[int, EmployeeDocument]:
    """Newest NID scan per employee, with the resignation page's selection heuristic."""
    if not employee_ids:
        return {}
    query = select(EmployeeDocument).where(
        EmployeeDocument.employee_id.in_(employee_ids),
        EmployeeDocument.is_deleted.is_(False),
        EmployeeDocument.mime_type.like("image/%"),
        EmployeeDocument.generated_document_id.is_(None),
    )
    if house_id is not None:
        query = query.where(EmployeeDocument.house_id == house_id)
    result = await db.execute(
        query.order_by(EmployeeDocument.created_at.desc(), EmployeeDocument.id.desc())
    )
    typed: dict[int, EmployeeDocument] = {}
    untyped: dict[int, list[EmployeeDocument]] = {}
    for doc in result.unique().scalars().all():
        if doc.doc_type in NID_TYPES:
            typed.setdefault(doc.employee_id, doc)
        elif doc.doc_type == "other":
            untyped.setdefault(doc.employee_id, []).append(doc)
    for emp_id, docs in untyped.items():
        if emp_id in typed:
            continue
        hinted = next(
            (
                doc
                for doc in docs
                if any(h in f"{doc.title or ''} {doc.file_name}".lower() for h in NID_NAME_HINTS)
            ),
            None,
        )
        if hinted or len(docs) == 1:
            typed[emp_id] = hinted or docs[0]
    return typed


# --------------------------------------------------------------------------- #
# reading / deleting
# --------------------------------------------------------------------------- #

def serialize_document(doc: EmployeeDocument, uploader_name: Optional[str] = None) -> dict:
    """API shape for a single document. Never exposes storage paths."""
    return {
        "id": doc.id,
        "employee_id": doc.employee_id,
        "doc_type": doc.doc_type,
        "title": doc.title,
        "file_name": doc.file_name,
        "file_size": doc.file_size or 0,
        "mime_type": doc.mime_type,
        "is_image": _extension(doc.file_name) in IMAGE_EXTENSIONS,
        "uploaded_by": doc.uploaded_by,
        "uploaded_by_name": uploader_name,
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
        "file_url": f"/api/employees/{doc.employee_id}/documents/{doc.id}/file",
    }


async def list_documents(db: AsyncSession, employee_id: int) -> list[dict]:
    """Active documents of an employee, newest first, with uploader names."""
    result = await db.execute(
        select(EmployeeDocument, User.name)
        .outerjoin(User, User.id == EmployeeDocument.uploaded_by)
        .where(
            EmployeeDocument.employee_id == employee_id,
            EmployeeDocument.is_deleted.is_(False),
        )
        .order_by(EmployeeDocument.created_at.desc(), EmployeeDocument.id.desc())
    )
    return [serialize_document(doc, uploader_name) for doc, uploader_name in result.all()]


async def get_document(db: AsyncSession, employee_id: int, doc_id: int) -> Optional[EmployeeDocument]:
    result = await db.execute(
        select(EmployeeDocument).where(
            EmployeeDocument.id == doc_id,
            EmployeeDocument.employee_id == employee_id,
            EmployeeDocument.is_deleted.is_(False),
        )
    )
    return result.unique().scalar_one_or_none()


def document_file_path(doc: EmployeeDocument) -> Optional[str]:
    """Absolute path of a stored document, guaranteed to stay inside the root."""
    if not doc.storage_path:
        return None
    root = os.path.realpath(PRIVATE_STORAGE_ROOT)
    candidate = os.path.realpath(os.path.join(PRIVATE_STORAGE_ROOT, doc.storage_path))
    if candidate != root and not candidate.startswith(root + os.sep):
        logger.error("Rejected out-of-root document path: %s", doc.storage_path)
        return None
    return candidate if os.path.isfile(candidate) else None


async def soft_delete_documents(
    db: AsyncSession,
    employee: Employee,
    doc_ids: Iterable,
    current_user: User,
) -> list[dict]:
    """Soft delete documents of an employee. Files stay on disk for audit."""
    ids = {int(i) for i in doc_ids if str(i).strip().isdigit()}
    if not ids:
        return []
    result = await db.execute(
        select(EmployeeDocument).where(
            EmployeeDocument.employee_id == employee.id,
            EmployeeDocument.id.in_(ids),
            EmployeeDocument.is_deleted.is_(False),
        )
    )
    deleted = []
    for doc in result.unique().scalars().all():
        doc.is_deleted = True
        doc.deleted_at = now_naive()
        doc.deleted_by = current_user.id
        deleted.append({"id": doc.id, "file_name": doc.file_name, "doc_type": doc.doc_type})
    return deleted


async def clear_employee_photo(employee: Employee) -> Optional[str]:
    """Remove the profile photo (file + column). Returns the previous URL."""
    previous = employee.photo_url
    if not previous:
        return None
    _delete_file(_public_path_to_fs(previous))
    employee.photo_url = None
    return previous


def cleanup_stale_staging_files(max_age_hours: int = STAGING_MAX_AGE_HOURS) -> int:
    """Purge staged uploads that were never claimed (abandoned modal sessions)."""
    if not os.path.isdir(STAGING_DIR):
        return 0
    cutoff = datetime.now() - timedelta(hours=max_age_hours)
    removed = 0
    for name in os.listdir(STAGING_DIR):
        path = os.path.join(STAGING_DIR, name)
        if not os.path.isfile(path):
            continue
        try:
            if datetime.fromtimestamp(os.path.getmtime(path)) < cutoff:
                os.remove(path)
                removed += 1
        except OSError as exc:
            logger.warning("Could not purge stale staged file %s: %s", path, exc)
    if removed:
        logger.info("Purged %s stale staged employee upload(s)", removed)
    return removed
