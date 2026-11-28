"""Image blocks in rendered document HTML: embedding, fallback, v1 stability."""

import pytest

from app.services import document_ast, document_render


def _ast(*blocks, schema_version=2):
    return document_ast.validate_ast(
        {
            "schema_version": schema_version,
            "page": {"orientation": "portrait"},
            "blocks": list(blocks),
        }
    )


def _body(html):
    return html.split("<body>", 1)[1].split("</body>", 1)[0]


def test_embeds_resolved_image_with_block_dimensions():
    ast = _ast(
        {
            "type": "image",
            "source_kind": "dynamic",
            "source": "employee_nid",
            "align": "right",
            "max_width_mm": 150,
            "max_height_mm": 200,
        }
    )
    html = document_render.render_html(
        ast,
        {},
        images={"employee_nid": "data:image/jpeg;base64,QUJD"},
        embed_fonts=False,
    )
    body = _body(html)
    assert '<figure class="doc-image"' in body
    assert '<img src="data:image/jpeg;base64,QUJD"' in body
    assert "text-align:right" in body
    assert "max-width:150mm" in body
    assert "max-height:200mm" in body
    assert "break-inside:avoid" in html


def test_image_block_escapes_fallback():
    ast = _ast(
        {
            "type": "image",
            "source_kind": "dynamic",
            "source": "resignation_letter",
            "fallback_text": "<script>alert(1)</script>",
        }
    )
    html = document_render.render_html(ast, {}, embed_fonts=False)
    body = _body(html)
    assert "<script>" not in body
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in body


def test_unresolved_image_without_fallback_renders_nothing():
    ast = _ast({"type": "image", "source_kind": "dynamic", "source": "employee_nid"})
    assert _body(document_render.render_html(ast, {}, embed_fonts=False)) == ""


def test_v1_body_is_byte_identical():
    ast = _ast([{"type": "paragraph", "text": "Hello"}][0], schema_version=1)
    html = document_render.render_html(ast, {}, embed_fonts=False)
    assert _body(html) == (
        '<p class="doc-p" style="text-align:left;font-size:12.0pt;'
        'line-height:1.7;">Hello</p>'
    )


def test_registry_image_source_renders_only_with_merged_registry():
    registry = {
        "passport_scan": {
            "label": "Passport Scan",
            "label_bn": "",
            "source": "employee.document:passport",
            "type": "image",
            "data_type": "image",
            "options": [],
            "default_value": "",
            "is_readonly": False,
            "is_required": False,
            "is_built_in": False,
        }
    }
    ast = document_ast.validate_ast(
        {
            "schema_version": 2,
            "page": {"orientation": "portrait"},
            "blocks": [
                {
                    "type": "image",
                    "source_kind": "dynamic",
                    "source": "passport_scan",
                }
            ],
        },
        registry=registry,
    )
    html = document_render.render_html(
        ast,
        {},
        images={"passport_scan": "data:image/jpeg;base64,QUJD"},
        embed_fonts=False,
        registry=registry,
    )
    assert '<img src="data:image/jpeg;base64,QUJD"' in _body(html)

    with pytest.raises(document_ast.AstError, match="Unknown image source"):
        document_render.render_html(ast, {}, embed_fonts=False)


def test_custom_text_key_uses_schema_allow_list():
    registry = {"custom_note": {"label": "Custom Note", "type": "text"}}
    ast = document_ast.validate_ast(
        {
            "schema_version": 2,
            "page": {"orientation": "portrait"},
            "blocks": [{"type": "paragraph", "text": "Note: {{ custom_note }}"}],
        },
        registry=registry,
    )
    context = {"custom_note": "Approved"}

    with pytest.raises(document_ast.AstError, match="Unknown template variables"):
        document_render.render_html(ast, context, embed_fonts=False)

    html = document_render.render_html(
        ast, context, embed_fonts=False, allowed_variables={"custom_note"}
    )
    assert "Note: Approved" in _body(html)

