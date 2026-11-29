"use client";

export type BlockType =
  | "heading"
  | "paragraph"
  | "spacer"
  | "divider"
  | "signature"
  | "page_break"
  | "image"
  | "table"
  | "list";
export type Orientation = "portrait" | "landscape";
export type Audience = "all" | "rso" | "bp";
export type SourceKind = "manual" | "dynamic";
export type DynamicSource = string;

export type AstBlock = Record<string, unknown> & {
  id: string;
  type: BlockType;
  text?: string;
  align?: string;
  size?: number;
  bold?: boolean;
  line_height?: number;
  height?: number;
  show_image?: boolean;
  fallback?: Record<string, unknown>;
  source_kind?: SourceKind;
  source?: DynamicSource | null;
  asset_id?: number | null;
  max_width_mm?: number;
  max_height_mm?: number;
  required?: boolean;
  fallback_text?: string;
  rows?: string[][];
  header_row?: boolean;
  widths_mm?: number[];
  items?: string[];
  ordered?: boolean;
};

export interface DocumentAst {
  schema_version: number;
  audience?: Audience;
  page: {
    format: "A4";
    orientation: Orientation;
    margins: { top: number; right: number; bottom: number; left: number };
    font_size: number;
    line_height: number;
  };
  blocks: AstBlock[];
}

export interface VariableField {
  key: string;
  label: string;
  label_bn: string;
  type: string;
  data_type?: "text" | "image";
  required: boolean;
  source: string | null;
  readonly: boolean;
  default: string;
  options: string[];
}

export interface VariableOption {
  key: string;
  label: string;
  label_bn: string;
  type: string;
  source: string | null;
  readonly: boolean;
  data_type?: "text" | "image";
}

export interface TemplateInfo {
  id: number;
  name: string;
  scope: "global" | "house";
  is_default: boolean;
  latest_version: { version_number: number } | null;
  content_json: DocumentAst;
}

export interface TemplateVersion {
  id: number;
  version_number: number;
  is_published: boolean;
  published_at: string | null;
  created_at: string | null;
  version_notes: string | null;
}

export interface TemplateAsset {
  id: number;
  template_id: number;
  file_name: string;
  content_type: string;
  size_bytes: number;
  created_at: string | null;
}

export const AST_V2 = 2;
export const MAX_BLOCKS = 300;
export const MAX_TABLE_ROWS = 50;
export const MAX_TABLE_COLS = 20;
export const MAX_LIST_ITEMS = 100;
export const MAX_CELL_TEXT = 2000;
export const MIN_COL_WIDTH_MM = 10;
export const MAX_COL_WIDTH_MM = 190;
export const DEFAULT_COL_WIDTH_MM = 85;
export const MIN_FONT_SIZE = 6;
export const MAX_FONT_SIZE = 40;
export const MIN_LINE_HEIGHT = 1;
export const MAX_LINE_HEIGHT = 3;
export const V2_BLOCK_TYPES: BlockType[] = ["image", "table", "list"];
export const DYNAMIC_SOURCES: DynamicSource[] = ["resignation_letter", "employee_nid"];
export const USER_UPLOAD_PREFIX = "user_upload_";
export const USER_UPLOAD_RE = /^user_upload_([1-9][0-9]{0,2})$/;
export const USER_UPLOAD_ACTION = "__create_user_upload__";

/** Mirrors the backend allow-list for per-page generation-time images. */
export function isUserUploadKey(key: string): boolean {
  return USER_UPLOAD_RE.test(key);
}

/**
 * Allocate the smallest unused upload key. Both AST sources and declared
 * fields count as used, so a stale field can never cause a duplicate key.
 */
export function nextUserUploadKey(ast: DocumentAst, fields: VariableField[]): string {
  const used = new Set<string>();
  ast.blocks.forEach((block) => {
    const source = typeof block.source === "string" ? block.source : "";
    if (isUserUploadKey(source)) used.add(source);
  });
  fields.forEach((field) => {
    if (isUserUploadKey(field.key)) used.add(field.key);
  });
  for (let index = 1; index <= 999; index += 1) {
    const key = `${USER_UPLOAD_PREFIX}${index}`;
    if (!used.has(key)) return key;
  }
  return "";
}

export function clampNumber(value: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export const EMPTY_AST: DocumentAst = {
  schema_version: AST_V2,
  audience: "all",
  page: {
    format: "A4",
    orientation: "portrait",
    margins: { top: 18, right: 18, bottom: 18, left: 18 },
    font_size: 12,
    line_height: 1.7,
  },
  blocks: [],
};

export const inputClass =
  "min-h-11 w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:ring-2 focus:ring-primary-500/30 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:text-gray-100";

export function makeBlockId(): string {
  return `block-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function makeBlock(type: BlockType): AstBlock {
  const id = makeBlockId();
  if (type === "heading") return { id, type, text: "", align: "center", size: 14, bold: true, line_height: 1.7 };
  if (type === "paragraph") return { id, type, text: "", align: "left", size: 12, bold: false, line_height: 1.7 };
  if (type === "spacer") return { id, type, height: 8 };
  if (type === "divider") return { id, type, size: 1 };
  if (type === "signature") {
    return {
      id, type, align: "left", size: 12, show_image: true,
      fallback: { name: "", designation: "", organization: "", phone: "" },
    };
  }
  if (type === "image") {
    return {
      id, type, source_kind: "manual", source: null, asset_id: null,
      align: "center", max_width_mm: 170, max_height_mm: 240,
      required: true, fallback_text: "",
    };
  }
  if (type === "table") {
    return {
      id, type,
      rows: [["", ""], ["", ""]],
      header_row: true,
      widths_mm: [DEFAULT_COL_WIDTH_MM, DEFAULT_COL_WIDTH_MM],
      align: "left",
    };
  }
  if (type === "list") {
    return { id, type, items: [""], ordered: false, align: "left" };
  }
  return { id, type: "page_break" };
}

/**
 * Split the flat AST into visual pages. A `page_break` belongs to the page it
 * ends, so concatenating the returned groups reproduces the original block
 * list exactly — including break ids.
 */
export function splitPages(blocks: AstBlock[]): AstBlock[][] {
  if (blocks.length === 0) return [];
  const pages: AstBlock[][] = [[]];
  for (const block of blocks) {
    pages[pages.length - 1].push(block);
    if (block.type === "page_break") pages.push([]);
  }
  return pages;
}

/** Inverse of `splitPages`. */
export function joinPages(pages: AstBlock[][]): AstBlock[] {
  return pages.flat();
}
