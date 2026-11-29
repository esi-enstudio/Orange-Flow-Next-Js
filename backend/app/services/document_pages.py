"""Multi-page document templates: validation, resolution and HTML rendering.

A template is an ordered set of independent pages. Each page stores its own
orientation, margin preset, page type and config, and is rendered separately so
no state is shared between pages.

Security
--------
* Designed-letter HTML is allow-listed with the same sanitiser the house
  letterhead uses; scripts/styles are removed and every shortcode value is
  HTML-escaped before substitution.
* Template images resolve only through the private template-asset table scoped
  to the template and house. Generated-document page images are copied from the
  template asset, never from a client-supplied path.
* Margins and orientations are enum-like strings validated against the
  constants module; nothing from the request reaches CSS directly.
"""

from __future__ import annotations

import html as html_lib
import re
from datetime import date, datetime
from typing import Iterable, Optional

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.constants import document_pages as constants
from app.models.documents import DocumentTemplateAsset
from app.models.employee import Employee
from app.models.employee_document import EmployeeDocument
from app.models.house import House
from app.services import document_ast, document_render, template_assets
from app.services.house_letterhead import sanitize_body_html

SHORTCODE_RE = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}")


class PageValidationError(ValueError):
    """A page payload is invalid. The message is user-facing."""


def _text(value, limit: int) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise PageValidationError("Text values must be strings")
    return value.replace("\x00", "")[:limit]


def _positive_int(value) -> Optional[int]:
    if value in (None, ""):
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise PageValidationError("Image asset ids must be positive integers")
    return value


def normalize_page(
    raw,
    *,
    index: int,
    asset_ids: Iterable[int] = (),
) -> dict:
    """Validate one page payload and return its normalised config."""
    if not isinstance(raw, dict):
        raise PageValidationError(f"Page {index} must be an object")
    page_type = raw.get("page_type")
    if page_type not in constants.PAGE_TYPES:
        raise PageValidationError(f"Page {index} has an unknown page type")
    orientation = raw.get("orientation") or constants.DEFAULT_ORIENTATION
    if orientation not in constants.ORIENTATIONS:
        raise PageValidationError(f"Page {index} has an invalid orientation")
    margin_type = raw.get("margin_type") or constants.DEFAULT_MARGIN_TYPE
    if margin_type not in constants.MARGIN_PRESETS:
        raise PageValidationError(f"Page {index} has an invalid margin preset")

    raw_config = raw.get("config")
    if raw_config is None:
        raw_config = {}
    if not isinstance(raw_config, dict):
        raise PageValidationError(f"Page {index} config must be an object")

    if page_type == "static_image":
        asset_id = _positive_int(raw_config.get("asset_id"))
        if asset_id is not None and asset_id not in set(asset_ids):
            raise PageValidationError(f"Page {index} references an unknown template image")
        fit = raw_config.get("fit") or constants.DEFAULT_FIT
        if fit not in constants.FIT_MODES:
            raise PageValidationError(f"Page {index} has an invalid image fit mode")
        config = {
            "asset_id": asset_id,
            "fit": fit,
            "caption": _text(raw_config.get("caption"), constants.MAX_CAPTION_LENGTH),
        }
    elif page_type == "employee_document":
        doc_type = raw_config.get("doc_type") or "nid"
        from app.models.employee_document import EMPLOYEE_DOCUMENT_TYPES

        if doc_type not in EMPLOYEE_DOCUMENT_TYPES:
            raise PageValidationError(f"Page {index} has an unknown employee document category")
        config = {
            "doc_type": doc_type,
            "label": _text(raw_config.get("label"), constants.MAX_LABEL_LENGTH),
        }
    else:
        content = raw_config.get("html")
        if content is not None and not isinstance(content, str):
            raise PageValidationError(f"Page {index} content must be HTML text")
        content = (content or "").replace("\x00", "")
        if len(content) > constants.MAX_DESIGNED_HTML:
            raise PageValidationError(f"Page {index} content is too long")
        config = {"html": sanitize_body_html(content)}

    return {
        "page_order": index,
        "orientation": orientation,
        "margin_type": margin_type,
        "page_type": page_type,
        "config": config,
    }


def normalize_pages(payload, *, asset_ids: Iterable[int] = ()) -> list[dict]:
    if not isinstance(payload, list):
        raise PageValidationError("Pages must be a list")
    if not payload:
        raise PageValidationError("A template needs at least one page")
    if len(payload) > constants.MAX_PAGES:
        raise PageValidationError(f"A template may have at most {constants.MAX_PAGES} pages")
    allowed_assets = set(asset_ids)
    return [
        normalize_page(raw, index=index, asset_ids=allowed_assets)
        for index, raw in enumerate(payload, start=1)
    ]


def serialize_page(page) -> dict:
    return {
        "id": page.id,
        "template_id": page.template_id,
        "page_order": page.page_order,
        "orientation": page.orientation,
        "margin_type": page.margin_type,
        "page_type": page.page_type,
        "config": page.config_json or {},
    }


# --------------------------------------------------------------------------- #
# Shortcodes
# --------------------------------------------------------------------------- #

_DESIGNATIONS = {
    "rso": "RSO (Retail Sales Officer)",
    "bp": "BP (Brand Promotor)",
    "bsp": "BSP (Business Service Partner)",
    "rbsp": "RBSP (Retail Business Service Partner)",
    "supervisor": "Supervisor",
    "manager": "Manager",
}


def shortcode_list() -> list[dict]:
    """Backend-owned shortcode catalogue consumed by the editor sidebar."""
    rows: list[dict] = []
    for key, spec in document_ast.VARIABLES.items():
        if spec.get("type") == "image":
            continue
        if key in document_ast.SIGNATURE_ONLY_KEYS:
            continue
        if not spec.get("source"):
            continue
        rows.append(
            {
                "key": key,
                "label": spec.get("label") or key,
                "label_bn": spec.get("label_bn") or "",
                "source": spec["source"],
                "type": spec.get("type") or "text",
            }
        )
    rows.append(
        {
            "key": "date",
            "label": "Date",
            "label_bn": "তারিখ",
            "source": "document.document_date",
            "type": "date",
        }
    )
    return rows


def _display_date(value) -> str:
    if isinstance(value, datetime):
        value = value.date()
    if isinstance(value, date):
        return value.strftime("%d %b %Y")
    if not value:
        return ""
    try:
        parsed = datetime.fromisoformat(str(value)[:10]).date()
    except ValueError:
        return str(value)
    return parsed.strftime("%d %b %Y")


def _employee_value(employee: Optional[Employee], attr: str) -> str:
    if employee is None:
        return ""
    if attr == "designation":
        employee_type = str(getattr(employee, "employee_type", "") or "").strip().lower()
        return _DESIGNATIONS.get(employee_type, employee_type.upper())
    if attr == "employee_name":
        return str(
            getattr(employee, "employee_name", None)
            or getattr(employee, "employee_name_bn", None)
            or getattr(employee, "dms_code", None)
            or ""
        )
    value = getattr(employee, attr, None)
    return "" if value is None else str(value)


def _house_value(house: Optional[House], attr: str) -> str:
    if house is None:
        return ""
    value = getattr(house, attr, None)
    if value in (None, ""):
        value = getattr(house, f"{attr}_bn", None)
    return "" if value is None else str(value)


def shortcode_values(
    employee: Optional[Employee],
    house: Optional[House],
    document_date,
    *,
    document_number: str = "",
) -> dict[str, str]:
    values: dict[str, str] = {}
    for key, spec in document_ast.VARIABLES.items():
        source = spec.get("source") or ""
        if key in document_ast.SIGNATURE_ONLY_KEYS:
            continue
        if source.startswith("employee."):
            values[key] = _employee_value(employee, source.split(".", 1)[1])
        elif source.startswith("house."):
            values[key] = _house_value(house, source.split(".", 1)[1])
        elif source == "document.document_date":
            values[key] = _display_date(document_date)
        elif source == "document.document_number":
            values[key] = document_number or ""
        elif source == "document.document_title":
            values[key] = ""
    values["date"] = values.get("document_date") or _display_date(document_date)
    return values


def substitute_shortcodes(html_text: str, values: dict[str, str]) -> str:
    escaped = {key: html_lib.escape(str(value)) for key, value in values.items()}

    def _replace(match: re.Match) -> str:
        key = match.group(1)
        return escaped.get(key, "")

    return SHORTCODE_RE.sub(_replace, html_text or "")


# --------------------------------------------------------------------------- #
# HTML rendering
# --------------------------------------------------------------------------- #

def _margin_mm(margin_type: str) -> int:
    return int(constants.MARGIN_PRESETS.get(margin_type, constants.MARGIN_PRESETS["normal"])["mm"])


def _font_css(embed_fonts: bool) -> str:
    base = (
        "html,body{margin:0;padding:0;background:#e5e7eb;}"
        "@page{margin:0;}"
        "@page pg-portrait{size:210mm 297mm;margin:0;}"
        "@page pg-landscape{size:297mm 210mm;margin:0;}"
        ".doc{display:flex;flex-direction:column;align-items:center;gap:8mm;padding:8mm;}"
        ".page{position:relative;overflow:hidden;background:#fff;box-sizing:border-box;"
        "color:#000;font-family:'Noto Sans Bengali','Noto Sans',sans-serif;"
        "box-shadow:0 1px 4px rgba(15,23,42,.18);page-break-after:always;"
        "break-after:page;}"
        ".page:last-child{page-break-after:auto;break-after:auto;}"
        ".page.portrait{width:210mm;height:297mm;page:pg-portrait;}"
        ".page.landscape{width:297mm;height:210mm;page:pg-landscape;}"
        ".page-inner{position:relative;width:100%;height:100%;box-sizing:border-box;"
        "overflow:hidden;}"
        ".page-inner img.page-image{display:block;width:100%;height:100%;}"
        ".page-inner img.fit-contain{object-fit:contain;}"
        ".page-inner img.fit-cover{object-fit:cover;}"
        ".caption{position:absolute;left:0;right:0;bottom:0;background:rgba(255,255,255,.9);"
        "font-size:9pt;padding:4mm;text-align:center;}"
        ".letter{font-size:12pt;line-height:1.7;overflow-wrap:break-word;}"
        ".letter p{margin:0 0 8px;}.letter h1,.letter h2,.letter h3{margin:0 0 8px;}"
        ".letter ul,.letter ol{margin:0 0 8px;padding-left:1.4em;}"
        ".letter table{border-collapse:collapse;width:100%;}"
        ".letter td,.letter th{border:1px solid #444;padding:3px 5px;}"
        ".letter img{max-width:100%;height:auto;}"
        ".missing{padding:12mm;border:2px dashed #f59e0b;border-radius:4mm;"
        "color:#92400e;font-family:'Noto Sans Bengali','Noto Sans',sans-serif;"
        "font-size:11pt;line-height:1.6;text-align:center;margin:8mm;}"
        "@media print{body{background:#fff;}.doc{padding:0;gap:0;display:block;}"
        ".page{box-shadow:none;margin:0;}}"
    )
    if embed_fonts:
        from app.services.resignation_pdf import _font_face

        base += _font_face()
    return base


def build_page_html(
    *,
    page_type: str,
    orientation: str,
    margin_type: str,
    config: dict,
) -> str:
    """Render one page fragment from its resolved config."""
    margin = _margin_mm(margin_type)
    orientation_class = orientation if orientation in constants.ORIENTATIONS else "portrait"
    inner_style = f"padding:{margin}mm;"

    if page_type == "static_image":
        image = config.get("image_uri")
        fit = config.get("fit") if config.get("fit") in constants.FIT_MODES else "contain"
        if image:
            body = f'<img class="page-image fit-{fit}" src="{image}" alt="">'
        else:
            body = _missing_block(config.get("missing_message") or "Image not available")
        if config.get("caption"):
            body += f'<div class="caption">{html_lib.escape(config["caption"])}</div>'
    elif page_type == "employee_document":
        image = config.get("image_uri")
        if image:
            body = f'<img class="page-image fit-contain" src="{image}" alt="">'
        else:
            body = _missing_block(
                config.get("missing_message") or "Employee document not uploaded"
            )
    elif page_type == "designed_letter":
        body = f'<div class="letter">{config.get("html") or ""}</div>'
    else:
        body = _missing_block("Unknown page type")

    return (
        f'<section class="page {orientation_class}" data-page-type="{page_type}" '
        f'data-margin="{margin_type}">'
        f'<div class="page-inner" style="{inner_style}">{body}</div></section>'
    )


def _missing_block(message: str) -> str:
    return f'<div class="missing">{html_lib.escape(message)}</div>'


def build_document_html(page_fragments: list[str], *, embed_fonts: bool = False) -> str:
    return (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<style>{_font_css(embed_fonts)}</style></head><body>"
        f'<main class="doc">{"".join(page_fragments)}</main>'
        "</body></html>"
    )


# --------------------------------------------------------------------------- #
# Resolution
# --------------------------------------------------------------------------- #

async def _template_asset_image(
    db: AsyncSession,
    *,
    template_id: int,
    house_id: Optional[int],
    asset_id: Optional[int],
) -> Optional[DocumentTemplateAsset]:
    if not asset_id:
        return None
    return await template_assets.load_for_render(
        db, template_id=template_id, asset_id=asset_id, house_id=house_id
    )


async def _employee_document(
    db: AsyncSession,
    *,
    employee: Optional[Employee],
    doc_type: str,
) -> Optional[EmployeeDocument]:
    if employee is None:
        return None
    row = (
        await db.execute(
            select(EmployeeDocument)
            .where(
                EmployeeDocument.employee_id == employee.id,
                EmployeeDocument.doc_type == doc_type,
                EmployeeDocument.is_deleted.is_(False),
            )
            .order_by(EmployeeDocument.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    return row


def _image_data_uri(path: Optional[str]) -> Optional[str]:
    if not path:
        return None
    if path.startswith("data:"):
        return path
    return document_render._image_data_uri_from_path(path)


def _shortcode_values_for(
    employee: Optional[Employee],
    house: Optional[House],
    document_date,
) -> dict[str, str]:
    return shortcode_values(employee, house, document_date)


async def render_pages(
    db: AsyncSession,
    *,
    template_id: int,
    pages: list[dict],
    employee: Optional[Employee],
    house: Optional[House],
    document_date,
    document_number: str = "",
    html_overrides: Optional[dict[int, str]] = None,
    image_overrides: Optional[dict[int, str]] = None,
) -> list[dict]:
    """Resolve every page into a frozen snapshot with its HTML fragment.

    ``pages`` is either the live template page set or the frozen page list from
    a template version. No page reads another page's state.
    """
    overrides = {
        int(key): value
        for key, value in (html_overrides or {}).items()
        if str(key).strip().isdigit()
    }
    image_paths = {
        int(key): value
        for key, value in (image_overrides or {}).items()
        if str(key).strip().isdigit()
    }
    values = _shortcode_values_for(employee, house, document_date)
    if document_number:
        values["document_number"] = document_number
        values["document_title"] = ""

    rendered: list[dict] = []
    for index, page in enumerate(pages, start=1):
        page_type = page.get("page_type")
        config = dict(page.get("config") or {})
        snapshot_config: dict = {}
        warnings: list[dict] = []

        if page_type == "static_image":
            asset = await _template_asset_image(
                db,
                template_id=template_id,
                house_id=house.id if house else None,
                asset_id=config.get("asset_id"),
            )
            override_path = image_paths.get(index)
            image_path = override_path or (asset.storage_path if asset else None)
            image_uri = _image_data_uri(image_path)
            snapshot_config = {
                "asset_id": config.get("asset_id"),
                "file_name": asset.file_name if asset else None,
                "image_path": image_path,
                "fit": config.get("fit") or constants.DEFAULT_FIT,
                "caption": config.get("caption") or "",
                "image_uri": image_uri,
            }
            if image_uri is None:
                snapshot_config["missing_message"] = (
                    "Template image is not uploaded yet"
                    if not override_path
                    else "Uploaded image is unavailable"
                )
                warnings.append(
                    {"page_order": index, "code": "PAGE_IMAGE_MISSING", "message": snapshot_config["missing_message"]}
                )
        elif page_type == "employee_document":
            doc_type = config.get("doc_type") or "nid"
            row = await _employee_document(db, employee=employee, doc_type=doc_type)
            image_uri = _image_data_uri(row.storage_path if row else None)
            snapshot_config = {
                "doc_type": doc_type,
                "label": config.get("label") or "",
                "document_id": row.id if row else None,
                "file_name": row.file_name if row else None,
                "image_path": row.storage_path if row else None,
                "image_uri": image_uri,
            }
            if image_uri is None:
                snapshot_config["missing_message"] = (
                    f"{doc_type.replace('_', ' ').title()} is not uploaded for this employee"
                )
                warnings.append(
                    {
                        "page_order": index,
                        "code": "EMPLOYEE_DOCUMENT_MISSING",
                        "message": snapshot_config["missing_message"],
                    }
                )
        else:
            content = overrides.get(index, config.get("html") or "")
            content = sanitize_body_html(content)
            snapshot_config = {
                "html": substitute_shortcodes(content, values),
            }

        fragment = build_page_html(
            page_type=page_type,
            orientation=page.get("orientation") or constants.DEFAULT_ORIENTATION,
            margin_type=page.get("margin_type") or constants.DEFAULT_MARGIN_TYPE,
            config=snapshot_config,
        )
        rendered.append(
            {
                "source_page_id": page.get("id"),
                "page_order": index,
                "orientation": page.get("orientation") or constants.DEFAULT_ORIENTATION,
                "margin_type": page.get("margin_type") or constants.DEFAULT_MARGIN_TYPE,
                "page_type": page_type,
                "config": snapshot_config,
                "html": fragment,
                "warnings": warnings,
            }
        )
    return rendered


def combine_rendered_pages(rendered: list[dict], *, embed_fonts: bool = False) -> str:
    return build_document_html([page["html"] for page in rendered], embed_fonts=embed_fonts)
