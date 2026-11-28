"""Additive table/list AST blocks: normalization, limits, escaping and v2 stability."""

import pytest

from app.services import document_ast, document_render
from app.services.document_ast import AstError


def _ast(*blocks, schema_version=2):
    return {
        "schema_version": schema_version,
        "page": {"orientation": "portrait"},
        "blocks": list(blocks),
    }


def _body(html):
    return html.split("<body>", 1)[1].split("</body>", 1)[0]


def test_table_block_normalises_and_clamps():
    result = document_ast.validate_ast(
        _ast(
            {
                "id": "tbl1",
                "type": "table",
                "rows": [["{{ employee_name }}", "B2"], ["C1", "D2"]],
                "header_row": True,
                "widths_mm": [30, 140],
                "align": "center",
            }
        )
    )
    assert result["blocks"][0] == {
        "id": "tbl1",
        "type": "table",
        "rows": [["{{ employee_name }}", "B2"], ["C1", "D2"]],
        "header_row": True,
        "widths_mm": [30.0, 140.0],
        "align": "center",
    }
    assert document_ast.collect_variables(result) == {"employee_name"}

    clamped = document_ast.validate_ast(
        _ast(
            {
                "type": "table",
                "rows": [["x" * 2100, "y"]],
                "widths_mm": [999],
                "align": "sideways",
            }
        )
    )["blocks"][0]
    assert len(clamped["rows"][0][0]) == 2000
    assert clamped["widths_mm"] == [190.0, 170.0]
    assert clamped["align"] == "left"


def test_table_widths_are_padded_to_column_count():
    block = document_ast.validate_ast(
        _ast(
            {
                "type": "table",
                "rows": [["A", "B", "C"]],
                "widths_mm": [30],
            }
        )
    )["blocks"][0]
    assert block["widths_mm"] == [30.0, 170.0, 170.0]


def test_list_block_normalises_and_rejects_over_limit():
    result = document_ast.validate_ast(
        _ast(
            {
                "id": "lst1",
                "type": "list",
                "items": ["First", "{{ employee_name }}", "Third"],
                "ordered": True,
                "align": "right",
            }
        )
    )
    assert result["blocks"][0] == {
        "id": "lst1",
        "type": "list",
        "items": ["First", "{{ employee_name }}", "Third"],
        "ordered": True,
        "align": "right",
    }
    assert document_ast.collect_variables(result) == {"employee_name"}

    with pytest.raises(AstError, match="at most 100 items"):
        document_ast.validate_ast(
            _ast({"type": "list", "items": [f"item {index}" for index in range(101)]})
        )


@pytest.mark.parametrize(
    ("block", "message"),
    [
        (
            {"type": "table", "rows": [["x"]] * 51},
            "at most 50 rows",
        ),
        (
            {"type": "table", "rows": [[f"c{index}" for index in range(21)]]},
            "at most 20 columns",
        ),
    ],
)
def test_table_rejects_oversized_collections(block, message):
    with pytest.raises(AstError, match=message):
        document_ast.validate_ast(_ast(block))


def test_table_and_list_render_escaped_html():
    ast = document_ast.validate_ast(
        _ast(
            {
                "type": "table",
                "rows": [["<script>alert(1)</script>", "{{ employee_name }}"]],
                "widths_mm": [40, 120],
                "align": "center",
            },
            {
                "type": "list",
                "items": ["<script>alert(2)</script>", "{{ employee_name }}"],
                "ordered": True,
            },
            {"type": "list", "items": ["bullet"], "ordered": False},
        )
    )
    body = _body(
        document_render.render_html(
            ast, {"employee_name": "<b>Rahim</b>"}, embed_fonts=False
        )
    )
    assert "<script>" not in body
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in body
    assert "&lt;script&gt;alert(2)&lt;/script&gt;" in body
    assert "&lt;b&gt;Rahim&lt;/b&gt;" in body
    assert "<table" in body
    assert "40.0mm" in body
    assert "<ol" in body
    assert "<ul" in body


def test_old_v2_ast_without_new_blocks_still_validates():
    result = document_ast.validate_ast(
        _ast(
            {
                "id": "p1",
                "type": "paragraph",
                "text": "Hello {{ employee_name }}",
                "align": "left",
            },
            {"type": "spacer", "height": 8},
            {"type": "divider"},
            {"type": "page_break"},
            {"type": "image", "source_kind": "manual", "asset_id": None},
        )
    )
    assert result["blocks"] == [
        {
            "id": "p1",
            "type": "paragraph",
            "text": "Hello {{ employee_name }}",
            "align": "left",
            "size": 12.0,
            "bold": False,
            "line_height": 1.7,
        },
        {"id": result["blocks"][1]["id"], "type": "spacer", "height": 8.0},
        {"id": result["blocks"][2]["id"], "type": "divider", "size": 1.0},
        {"id": result["blocks"][3]["id"], "type": "page_break"},
        {
            "id": result["blocks"][4]["id"],
            "type": "image",
            "source_kind": "manual",
            "source": None,
            "asset_id": None,
            "align": "center",
            "max_width_mm": 170,
            "max_height_mm": 240,
            "required": True,
            "fallback_text": "",
        },
    ]
    body = _body(
        document_render.render_html(
            result, {"employee_name": "Rahim"}, embed_fonts=False
        )
    )
    assert body == (
        '<p class="doc-p" style="text-align:left;font-size:12.0pt;line-height:1.7;">'
        "Hello Rahim</p>"
        '<div style="height:8.0mm"></div>'
        '<hr class="doc-divider" style="border-top:1.0px solid #000">'
        '<div class="page-break"></div>'
    )
