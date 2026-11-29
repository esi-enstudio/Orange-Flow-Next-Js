"""Request models for the multi-page document studio API."""

from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field


PageType = Literal["static_image", "employee_document", "designed_letter"]
Orientation = Literal["portrait", "landscape"]
MarginType = Literal["none", "narrow", "normal"]


class PageIn(BaseModel):
    page_type: PageType
    orientation: Orientation = "portrait"
    margin_type: MarginType = "normal"
    config: Dict[str, Any] = Field(default_factory=dict)


class PagedTemplateCreateIn(BaseModel):
    document_type_id: int
    scope: Literal["house", "global"] = "house"
    name: str = Field(min_length=1, max_length=200)
    description: Optional[str] = Field(default=None, max_length=2000)
    is_default: bool = False
    pages: List[PageIn] = Field(min_length=1, max_length=50)


class PagedTemplatePagesIn(BaseModel):
    pages: List[PageIn] = Field(min_length=1, max_length=50)


class PagedPreviewIn(BaseModel):
    pages: Optional[List[PageIn]] = None
    employee_id: Optional[int] = Field(default=None, ge=1)
    document_date: Optional[str] = Field(default=None, max_length=10)
    html_overrides: Dict[str, str] = Field(default_factory=dict)
    image_overrides: Dict[str, str] = Field(default_factory=dict)


class PagedDocumentCreateIn(BaseModel):
    template_id: int = Field(ge=1)
    employee_id: int = Field(ge=1)
    title: Optional[str] = Field(default=None, max_length=255)
    document_date: Optional[str] = Field(default=None, max_length=10)
    html_overrides: Dict[str, str] = Field(default_factory=dict)


class PagedDocumentUpdateIn(BaseModel):
    employee_id: Optional[int] = Field(default=None, ge=1)
    title: Optional[str] = Field(default=None, min_length=1, max_length=255)
    document_date: Optional[str] = Field(default=None, max_length=10)
    html_overrides: Optional[Dict[str, str]] = None
