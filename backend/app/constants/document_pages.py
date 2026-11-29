"""Page layout constants for the multi-page document studio.

The values here are the single source of truth for page orientation, margin
presets and page types. Both the API validator and the HTML/PDF renderer read
them, so a preview can never disagree with the generated file.
"""

from typing import Dict

PAGE_TYPES = ("static_image", "employee_document", "designed_letter")
ORIENTATIONS = ("portrait", "landscape")
DEFAULT_ORIENTATION = "portrait"
DEFAULT_MARGIN_TYPE = "normal"

# Margin presets in millimetres. A page uses the same padding on all four sides
# so a change is predictable in both preview and print.
MARGIN_PRESETS: Dict[str, dict] = {
    "none": {
        "label": "No Margin",
        "label_bn": "মার্জিন নেই",
        "mm": 0,
    },
    "narrow": {
        "label": "Narrow Margin",
        "label_bn": "সরু মার্জিন",
        "mm": 10,
    },
    "normal": {
        "label": "Normal Margin",
        "label_bn": "সাধারণ মার্জিন",
        "mm": 20,
    },
}

# A4 dimensions in millimetres for each orientation.
PAGE_DIMENSIONS_MM = {
    "portrait": (210, 297),
    "landscape": (297, 210),
}

PAGE_TYPE_LABELS = {
    "static_image": {"label": "Static Image", "label_bn": "স্ট্যাটিক ছবি"},
    "employee_document": {"label": "Employee Document", "label_bn": "এমপ্লয়ি ডকুমেন্ট"},
    "designed_letter": {"label": "Designed Letter", "label_bn": "ডিজাইন করা চিঠি"},
}

MAX_PAGES = 50
MAX_DESIGNED_HTML = 200_000
MAX_CAPTION_LENGTH = 200
MAX_LABEL_LENGTH = 150
FIT_MODES = ("contain", "cover")
DEFAULT_FIT = "contain"

# A designed letter may use these HTML elements after sanitisation.
LETTER_ALLOWED_TAGS = frozenset(
    {
        "a", "b", "blockquote", "br", "div", "em", "h1", "h2", "h3", "h4",
        "hr", "i", "li", "ol", "p", "s", "span", "strong", "sub", "sup",
        "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul",
    }
)
