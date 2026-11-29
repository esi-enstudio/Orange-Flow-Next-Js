"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Lock, Pencil, Plus, Save, Trash2 } from "lucide-react";
import EntitySelector, { type SelectorItem } from "@/app/zoom-in/_components/EntitySelector";
import { useLanguage } from "@/i18n/useLanguage";
import { formatDocumentDate } from "@/lib/documents";
import ImageSourceControls from "./ImageSourceControls";
import PageList from "./PageList";
import {
  AST_V2,
  DEFAULT_COL_WIDTH_MM,
  MAX_BLOCKS,
  MAX_CELL_TEXT,
  MAX_COL_WIDTH_MM,
  MAX_LIST_ITEMS,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  MIN_COL_WIDTH_MM,
  MIN_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_LINE_HEIGHT,
  MAX_LINE_HEIGHT,
  V2_BLOCK_TYPES,
  clampNumber,
  inputClass,
  isUserUploadKey,
  makeBlock,
  splitPages,
  type AstBlock,
  type BlockType,
  type DocumentAst,
  type TemplateAsset,
  type TemplateInfo,
  type TemplateVersion,
  type VariableField,
  type VariableOption,
} from "./editorTypes";

export type LetterheadMode = "none" | "global" | "house";

export interface EditorTemplate extends TemplateInfo {
  description?: string | null;
  is_active?: boolean;
  letterhead_mode?: LetterheadMode;
}

export interface DocumentFieldEntry {
  id: number | null;
  house_id: number | null;
  key: string;
  label: string;
  label_bn: string | null;
  type: string;
  source: string | null;
  data_type: string;
  options: string[];
  default_value: string | null;
  is_readonly: boolean;
  is_required: boolean;
  is_active: boolean;
  is_built_in: boolean;
}

export interface RegistryPayload {
  key: string;
  label: string;
  label_bn: string | null;
  type: string;
  data_type: "text" | "image";
  source: string | null;
  options: string[];
  default_value: string | null;
  is_required: boolean;
  is_readonly: boolean;
  is_active: boolean;
}

export interface TemplateMetadataPatch {
  name: string;
  description: string;
  is_active: boolean;
  is_default: boolean;
  letterhead_mode: LetterheadMode;
}

export type FieldErrors = Record<string, string>;

interface OptionsPanelProps {
  template: EditorTemplate;
  ast: DocumentAst;
  fields: VariableField[];
  variables: VariableOption[];
  assets: TemplateAsset[];
  selectedPage: number;
  onSelectPage: (index: number) => void;
  selectedBlockId: string | null;
  onSelectBlock: (id: string | null) => void;
  onAstChange: (updater: (current: DocumentAst) => DocumentAst) => void;
  onFieldsChange: (updater: (current: VariableField[]) => VariableField[]) => void;
  versionNotes: string;
  onVersionNotesChange: (value: string) => void;
  onSave: (publish: boolean) => void;
  onUploadAsset: (file: File) => Promise<boolean>;
  onDeleteAsset: (assetId: number) => Promise<void>;
  uploadError: string;
  editable: boolean;
  saving: boolean;
  canManageTemplates: boolean;
  isSuperAdmin: boolean;
  previewValues: Record<string, string>;
  onPreviewValueChange: (key: string, value: string) => void;
  versions: TemplateVersion[];
  versionsLoading: boolean;
  versionsError: string;
  selectedVersion: number | null;
  onSelectVersion: (version: number) => void;
  registry: DocumentFieldEntry[];
  registryLoading: boolean;
  registryError: string;
  canViewFields: boolean;
  canManageFields: boolean;
  houseFieldWriteReady: boolean;
  registryErrors: FieldErrors;
  onClearRegistryErrors: () => void;
  onRegistrySave: (payload: RegistryPayload, fieldId: number | null) => Promise<boolean>;
  onRegistryDelete: (entry: DocumentFieldEntry) => Promise<boolean>;
  templateErrors: FieldErrors;
  onUpdateTemplate: (patch: TemplateMetadataPatch) => Promise<boolean>;
}

const alignmentOptions = ["left", "center", "right", "justify"] as const;
const addOptions: BlockType[] = [
  "heading", "paragraph", "table", "list", "spacer", "divider", "signature", "page_break",
];
const fieldTypes = ["text", "textarea", "date", "number", "select", "image", "checkbox"] as const;
const letterheadModes: LetterheadMode[] = ["house", "global", "none"];

interface FieldDraft {
  key: string;
  label: string;
  label_bn: string;
  type: string;
  source: string;
  optionsText: string;
  default_value: string;
  is_required: boolean;
  is_readonly: boolean;
  is_active: boolean;
}

function emptyFieldDraft(): FieldDraft {
  return {
    key: "",
    label: "",
    label_bn: "",
    type: "text",
    source: "",
    optionsText: "",
    default_value: "",
    is_required: false,
    is_readonly: false,
    is_active: true,
  };
}

function parseOptions(value: string): string[] {
  return value.split("\n").map((item) => item.trim()).filter(Boolean);
}

function tableRowsOf(block: AstBlock): string[][] {
  return Array.isArray(block.rows) ? block.rows : [];
}

function tableColumnCount(rows: string[][]): number {
  return rows.reduce((count, row) => Math.max(count, row.length), 0);
}

function normalizeTableRows(rows: string[][]): string[][] {
  const columns = Math.min(MAX_TABLE_COLS, tableColumnCount(rows));
  return rows.slice(0, MAX_TABLE_ROWS).map((row) => {
    const cells = row.slice(0, columns);
    return [...cells, ...Array.from({ length: columns - cells.length }, () => "")];
  });
}

function tableWidthsOf(block: AstBlock, columns: number): number[] {
  const stored = Array.isArray(block.widths_mm) ? block.widths_mm : [];
  return Array.from({ length: columns }, (_, index) => clampNumber(
    Number(stored[index] ?? DEFAULT_COL_WIDTH_MM),
    DEFAULT_COL_WIDTH_MM,
    MIN_COL_WIDTH_MM,
    MAX_COL_WIDTH_MM,
  ));
}

function listItemsOf(block: AstBlock): string[] {
  return Array.isArray(block.items) ? block.items : [];
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900 sm:p-4">
      <h3 className="mb-2 text-sm font-bold text-gray-900 dark:text-gray-100">{title}</h3>
      {children}
    </section>
  );
}

function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="mt-1 text-[11px] text-red-600 dark:text-red-400">
      {message}
    </p>
  );
}

export default function OptionsPanel({
  template, ast, fields, variables, assets,
  selectedPage, onSelectPage, selectedBlockId, onSelectBlock,
  onAstChange, onFieldsChange, versionNotes, onVersionNotesChange, onSave,
  onUploadAsset, onDeleteAsset, uploadError, editable, saving,
  canManageTemplates, isSuperAdmin, previewValues, onPreviewValueChange,
  versions, versionsLoading, versionsError, selectedVersion, onSelectVersion,
  registry, registryLoading, registryError, canViewFields, canManageFields,
  houseFieldWriteReady, registryErrors, onClearRegistryErrors,
  onRegistrySave, onRegistryDelete, templateErrors, onUpdateTemplate,
}: OptionsPanelProps) {
  const { t, language } = useLanguage();
  const [selectedVariableKey, setSelectedVariableKey] = useState("");
  const [metadata, setMetadata] = useState<TemplateMetadataPatch>(() => ({
    name: template.name,
    description: template.description ?? "",
    is_active: template.is_active ?? true,
    is_default: template.is_default,
    letterhead_mode: template.letterhead_mode ?? "house",
  }));
  const [metadataErrors, setMetadataErrors] = useState<FieldErrors>({});
  const [metadataBusy, setMetadataBusy] = useState(false);
  const [fieldFormOpen, setFieldFormOpen] = useState(false);
  const [editingFieldId, setEditingFieldId] = useState<number | null>(null);
  const [fieldDraft, setFieldDraft] = useState<FieldDraft>(emptyFieldDraft);
  const [fieldLocalErrors, setFieldLocalErrors] = useState<FieldErrors>({});
  const [fieldBusy, setFieldBusy] = useState(false);
  const [saveAttempted, setSaveAttempted] = useState(false);
  const disabled = !editable || saving;
  const pages = splitPages(ast.blocks);
  const pageBlocks = (pages[selectedPage] ?? []).filter((block) => block.type !== "page_break");
  const selectedBlock = ast.blocks.find((block) => block.id === selectedBlockId) ?? null;
  const uploadFields = useMemo(
    () => fields.filter((field) => isUserUploadKey(field.key)),
    [fields],
  );
  const uploadKeys = useMemo(() => uploadFields.map((field) => field.key), [uploadFields]);
  const imageVariables = useMemo<VariableOption[]>(() => [
    ...variables,
    ...uploadFields.map((field) => ({
      key: field.key,
      label: field.label || `${t("document_template_editor.source_user_upload")} · ${field.key}`,
      label_bn: field.label_bn || `${t("document_template_editor.source_user_upload")} · ${field.key}`,
      type: "image",
      source: null,
      readonly: false,
      data_type: "image" as const,
    })),
  ], [t, uploadFields, variables]);

  useEffect(() => {
    setMetadata({
      name: template.name,
      description: template.description ?? "",
      is_active: template.is_active ?? true,
      is_default: template.is_default,
      letterhead_mode: template.letterhead_mode ?? "house",
    });
    setMetadataErrors({});
  }, [template.description, template.id, template.is_active, template.is_default, template.letterhead_mode, template.name]);

  useEffect(() => {
    setFieldFormOpen(false);
    setEditingFieldId(null);
    setFieldDraft(emptyFieldDraft());
    setFieldLocalErrors({});
  }, [template.id]);

  const sourceItems = useMemo<SelectorItem[]>(() => {
    const items: SelectorItem[] = [{
      id: "",
      label: t("document_template_editor.field_source_manual"),
      sublabel: t("document_template_editor.field_source_manual_hint"),
    }];
    const seen = new Set<string>([""]);
    variables.forEach((variable) => {
      const source = variable.source ?? "";
      if (!source || seen.has(source)) return;
      seen.add(source);
      items.push({
        id: source,
        label: language === "bn" ? variable.label_bn || variable.label : variable.label,
        sublabel: source,
      });
    });
    if (fieldDraft.source && !seen.has(fieldDraft.source)) {
      items.push({
        id: fieldDraft.source,
        label: fieldDraft.source,
        sublabel: t("document_template_editor.field_source_custom"),
      });
    }
    return items;
  }, [fieldDraft.source, language, t, variables]);

  const combinedFieldErrors: FieldErrors = { ...registryErrors, ...fieldLocalErrors };
  const combinedMetadataErrors: FieldErrors = { ...templateErrors, ...metadataErrors };
  const canEditEntry = (entry: DocumentFieldEntry) =>
    canManageFields && entry.id !== null && !entry.is_built_in
    && (entry.house_id === null ? isSuperAdmin : houseFieldWriteReady);
  const canDeleteEntry = (entry: DocumentFieldEntry) =>
    canEditEntry(entry) && !entry.is_built_in;
  const readOnlyNoticeKey = template.scope === "global" && !isSuperAdmin
    ? "read_only_global"
    : "read_only_permission";

  const patchBlock = (blockId: string, patch: Partial<AstBlock>) => {
    onAstChange((current) => ({
      ...current,
      blocks: current.blocks.map((block) => block.id === blockId ? { ...block, ...patch } : block),
    }));
  };

  const patchPage = (patch: Partial<DocumentAst["page"]>) => {
    onAstChange((current) => ({ ...current, page: { ...current.page, ...patch } }));
  };

  const validateAstForSave = (current: DocumentAst): string => {
    if (current.blocks.length > MAX_BLOCKS) {
      return t("document_template_editor.validation.block_limit");
    }
    for (const block of current.blocks) {
      if (block.type === "table") {
        const rows = tableRowsOf(block);
        if (rows.length > MAX_TABLE_ROWS) {
          return t("document_template_editor.validation.table_rows");
        }
        if (rows.some((row) => row.length > MAX_TABLE_COLS)) {
          return t("document_template_editor.validation.table_columns");
        }
        if (rows.some((row) => row.some((cell) => typeof cell !== "string" || cell.length > MAX_CELL_TEXT))) {
          return t("document_template_editor.validation.cell_length");
        }
      }
      if (block.type === "list") {
        const items = listItemsOf(block);
        if (items.length > MAX_LIST_ITEMS) {
          return t("document_template_editor.validation.list_items");
        }
        if (items.some((item) => typeof item !== "string" || item.length > MAX_CELL_TEXT)) {
          return t("document_template_editor.validation.cell_length");
        }
      }
    }
    return "";
  };

  const saveValidationError = saveAttempted ? validateAstForSave(ast) : "";

  const handleSave = (publish: boolean) => {
    if (disabled) return;
    setSaveAttempted(true);
    if (validateAstForSave(ast)) return;
    onSave(publish);
  };

  const setTableRows = (block: AstBlock, rows: string[][]) => {
    const next = normalizeTableRows(rows);
    const columns = tableColumnCount(next);
    patchBlock(block.id, { rows: next, widths_mm: tableWidthsOf(block, columns) });
  };

  const setTableCell = (block: AstBlock, rowIndex: number, columnIndex: number, value: string) => {
    const rows = tableRowsOf(block).map((row) => [...row]);
    while (rows.length <= rowIndex) rows.push([]);
    while (rows[rowIndex].length <= columnIndex) rows[rowIndex].push("");
    rows[rowIndex][columnIndex] = value.slice(0, MAX_CELL_TEXT);
    setTableRows(block, rows);
  };

  const addTableRow = (block: AstBlock) => {
    const rows = tableRowsOf(block);
    if (rows.length >= MAX_TABLE_ROWS) return;
    const columns = Math.max(1, tableColumnCount(rows));
    setTableRows(block, [...rows, Array.from({ length: columns }, () => "")]);
  };

  const removeTableRow = (block: AstBlock, rowIndex: number) => {
    const rows = tableRowsOf(block);
    if (rows.length <= 1) return;
    setTableRows(block, rows.filter((_, index) => index !== rowIndex));
  };

  const addTableColumn = (block: AstBlock) => {
    const rows = tableRowsOf(block);
    if (tableColumnCount(rows) >= MAX_TABLE_COLS) return;
    const nextRows = normalizeTableRows(rows.map((row) => [...row, ""]));
    patchBlock(block.id, {
      rows: nextRows,
      widths_mm: tableWidthsOf(block, tableColumnCount(nextRows)),
    });
  };

  const removeTableColumn = (block: AstBlock, columnIndex: number) => {
    const rows = tableRowsOf(block);
    if (tableColumnCount(rows) <= 1) return;
    patchBlock(block.id, {
      rows: normalizeTableRows(rows.map((row) => row.filter((_, index) => index !== columnIndex))),
      widths_mm: tableWidthsOf(block, tableColumnCount(rows)).filter((_, index) => index !== columnIndex),
    });
  };

  const setTableWidth = (block: AstBlock, columnIndex: number, value: number) => {
    const columns = tableColumnCount(tableRowsOf(block));
    const widths = tableWidthsOf(block, columns);
    widths[columnIndex] = clampNumber(value, DEFAULT_COL_WIDTH_MM, MIN_COL_WIDTH_MM, MAX_COL_WIDTH_MM);
    patchBlock(block.id, { widths_mm: widths });
  };

  const setListItems = (block: AstBlock, items: string[]) => {
    patchBlock(block.id, {
      items: items.slice(0, MAX_LIST_ITEMS).map((item) => item.slice(0, MAX_CELL_TEXT)),
    });
  };

  const removeListItem = (block: AstBlock, itemIndex: number) => {
    const items = listItemsOf(block);
    if (items.length <= 1) return;
    setListItems(block, items.filter((_, index) => index !== itemIndex));
  };

  const addBlock = (type: BlockType) => {
    if (disabled || pages.length === 0 || ast.blocks.length >= MAX_BLOCKS) return;
    const page = pages[selectedPage] ?? [];
    const breakIndex = page.findIndex((block) => block.type === "page_break");
    const anchor = breakIndex >= 0 ? page[breakIndex] : page[page.length - 1];
    const block = makeBlock(type);
    onAstChange((current) => {
      const next = [...current.blocks];
      const anchorIndex = anchor ? next.findIndex((item) => item.id === anchor.id) : -1;
      const insertAt = breakIndex >= 0
        ? anchorIndex
        : anchorIndex >= 0 ? anchorIndex + 1 : next.length;
      next.splice(insertAt < 0 ? next.length : insertAt, 0, block);
      return {
        ...current,
        schema_version: V2_BLOCK_TYPES.includes(type) ? AST_V2 : current.schema_version,
        blocks: next,
      };
    });
    onSelectBlock(block.id);
  };

  const moveBlock = (index: number, direction: -1 | 1) => {
    if (disabled) return;
    const target = index + direction;
    if (target < 0 || target >= pageBlocks.length) return;
    const source = pageBlocks[index];
    const targetBlock = pageBlocks[target];
    onAstChange((current) => {
      const next = [...current.blocks];
      const from = next.findIndex((block) => block.id === source.id);
      const to = next.findIndex((block) => block.id === targetBlock.id);
      if (from < 0 || to < 0) return current;
      [next[from], next[to]] = [next[to], next[from]];
      return { ...current, blocks: next };
    });
  };

  const removeBlock = (blockId: string) => {
    if (disabled) return;
    onAstChange((current) => ({ ...current, blocks: current.blocks.filter((block) => block.id !== blockId) }));
    onFieldsChange((current) => {
      const used = new Set<string>();
      ast.blocks.forEach((block) => {
        if (block.id === blockId || typeof block.source !== "string") return;
        if (isUserUploadKey(block.source)) used.add(block.source);
      });
      return current.filter((field) => !isUserUploadKey(field.key) || used.has(field.key));
    });
    if (selectedBlockId === blockId) onSelectBlock(null);
  };

  /** Keep variables_schema in step with the upload keys referenced by the AST. */
  const syncUploadField = (nextKey: string | null, block: AstBlock) => {
    onFieldsChange((current) => {
      const used = new Set<string>();
      ast.blocks.forEach((candidate) => {
        if (candidate.id === block.id || typeof candidate.source !== "string") return;
        if (isUserUploadKey(candidate.source)) used.add(candidate.source);
      });
      if (nextKey && isUserUploadKey(nextKey)) used.add(nextKey);
      const kept = current.filter((field) => !isUserUploadKey(field.key) || used.has(field.key));
      const keptKeys = new Set(kept.map((field) => field.key));
      const additions = [...used]
        .filter((key) => !keptKeys.has(key))
        .map((key) => ({
          key,
          label: `${t("document_template_editor.source_user_upload")} · ${key}`,
          label_bn: `${t("document_template_editor.source_user_upload")} · ${key}`,
          type: "image",
          data_type: "image" as const,
          required: true,
          source: null,
          readonly: false,
          default: "",
          options: [],
        }));
      return [...kept, ...additions];
    });
  };

  const insertVariable = (key: string) => {
    if (disabled || !key) return;
    if (!selectedBlock || !["heading", "paragraph", "signature"].includes(selectedBlock.type)) return;
    const option = variables.find((item) => item.key === key);
    const token = `{{ ${key} }}`;
    if (selectedBlock.type === "signature") {
      const fallback = (selectedBlock.fallback && typeof selectedBlock.fallback === "object"
        ? selectedBlock.fallback : {}) as Record<string, unknown>;
      const currentName = typeof fallback.name === "string" ? fallback.name : "";
      patchBlock(selectedBlock.id, {
        fallback: { ...fallback, name: `${currentName}${currentName ? " " : ""}${token}` },
      });
    } else {
      const text = typeof selectedBlock.text === "string" ? selectedBlock.text : "";
      patchBlock(selectedBlock.id, { text: `${text}${text ? " " : ""}${token}` });
    }
    onFieldsChange((current) => current.some((field) => field.key === key)
      ? current
      : [...current, {
          key,
          label: option?.label || key,
          label_bn: option?.label_bn || "",
          type: option?.type || "text",
          required: !option?.readonly,
          source: option?.source || null,
          readonly: option?.readonly || false,
          default: "",
          options: [],
        }]);
  };

  const setMetadataField = <K extends keyof TemplateMetadataPatch>(key: K, value: TemplateMetadataPatch[K]) => {
    setMetadata((current) => ({ ...current, [key]: value }));
    setMetadataErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const submitMetadata = async () => {
    if (disabled || metadataBusy) return;
    const local: FieldErrors = {};
    const name = metadata.name.trim();
    if (!name) local.name = t("document_template_editor.metadata_name_required");
    else if (name.length > 200) local.name = t("document_template_editor.metadata_name_too_long");
    if (metadata.description.length > 2000) {
      local.description = t("document_template_editor.metadata_description_too_long");
    }
    if (!letterheadModes.includes(metadata.letterhead_mode)) {
      local.letterhead_mode = t("document_template_editor.errors.INVALID_LETTERHEAD_MODE");
    }
    setMetadataErrors(local);
    if (Object.keys(local).length > 0) return;
    setMetadataBusy(true);
    try {
      await onUpdateTemplate({ ...metadata, name });
    } finally {
      setMetadataBusy(false);
    }
  };

  const openFieldForm = (entry: DocumentFieldEntry | null) => {
    if (!canManageFields || disabled) return;
    onClearRegistryErrors();
    if (entry === null) {
      setEditingFieldId(null);
      setFieldDraft(emptyFieldDraft());
    } else {
      setEditingFieldId(entry.id);
      setFieldDraft({
        key: entry.key,
        label: entry.label,
        label_bn: entry.label_bn ?? "",
        type: entry.type,
        source: entry.source ?? "",
        optionsText: entry.options.join("\n"),
        default_value: entry.default_value ?? "",
        is_required: entry.is_required,
        is_readonly: entry.is_readonly,
        is_active: entry.is_active,
      });
    }
    setFieldLocalErrors({});
    setFieldFormOpen(true);
  };

  const setFieldDraftValue = <K extends keyof FieldDraft>(key: K, value: FieldDraft[K]) => {
    setFieldDraft((current) => ({ ...current, [key]: value }));
    setFieldLocalErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const submitField = async () => {
    if (!canManageFields || disabled || fieldBusy) return;
    const local: FieldErrors = {};
    const key = fieldDraft.key.trim();
    if (!key) local.key = t("document_template_editor.field_key_required");
    else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.length > 100) {
      local.key = t("document_template_editor.field_key_invalid");
    }
    const label = fieldDraft.label.trim();
    if (!label) local.label = t("document_template_editor.field_label_required");
    else if (label.length > 200) local.label = t("document_template_editor.field_label_too_long");
    if (fieldDraft.label_bn.trim().length > 200) {
      local.label_bn = t("document_template_editor.field_label_bn_too_long");
    }
    if (!(fieldTypes as readonly string[]).includes(fieldDraft.type)) {
      local.type = t("document_template_editor.field_type_invalid");
    }
    if (fieldDraft.source) {
      const source = fieldDraft.source;
      const valid = /^(?:employee|house|document|signatory)\.[A-Za-z_][A-Za-z0-9_]*$/.test(source)
        || /^employee\.document:[A-Za-z0-9_-]{1,50}$/.test(source);
      if (!valid) local.source = t("document_template_editor.field_source_invalid");
    }
    const options = parseOptions(fieldDraft.optionsText);
    if (fieldDraft.type === "select" && options.length === 0) {
      local.options = t("document_template_editor.field_options_required");
    } else if (options.length > 100 || options.some((option) => option.length > 200)) {
      local.options = t("document_template_editor.field_options_invalid");
    }
    if (fieldDraft.default_value.length > 500) {
      local.default_value = t("document_template_editor.field_default_too_long");
    }
    setFieldLocalErrors(local);
    if (Object.keys(local).length > 0) return;

    const payload: RegistryPayload = {
      key,
      label,
      label_bn: fieldDraft.label_bn.trim() || null,
      type: fieldDraft.type,
      data_type: fieldDraft.type === "image" ? "image" : "text",
      source: fieldDraft.source || null,
      options: fieldDraft.type === "select" ? options : [],
      default_value: fieldDraft.default_value || null,
      is_required: fieldDraft.is_required,
      is_readonly: fieldDraft.is_readonly,
      is_active: fieldDraft.is_active,
    };
    setFieldBusy(true);
    try {
      const saved = await onRegistrySave(payload, editingFieldId);
      if (saved) {
        setFieldFormOpen(false);
        setEditingFieldId(null);
        setFieldDraft(emptyFieldDraft());
        setFieldLocalErrors({});
      }
    } finally {
      setFieldBusy(false);
    }
  };

  const deleteField = async (entry: DocumentFieldEntry) => {
    if (!canDeleteEntry(entry) || disabled) return;
    if (!window.confirm(t("document_template_editor.field_delete_confirm", { key: entry.key }))) return;
    await onRegistryDelete(entry);
  };

  return (
    <aside className="min-w-0 space-y-3">
      {!editable && (
        <p role="status" className="rounded-xl bg-amber-50 p-2.5 text-[11px] text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {t(`document_template_editor.${readOnlyNoticeKey}`)}
        </p>
      )}

      <Section title={t("document_template_editor.panel_title")}>
        <div className="space-y-3">
          <label className="block text-xs font-medium text-gray-600 dark:text-gray-400">
            {t("document_template_editor.orientation")}
            <select
              value={ast.page.orientation}
              onChange={(event) => patchPage({ orientation: event.target.value as DocumentAst["page"]["orientation"] })}
              disabled={disabled}
              className={`${inputClass} mt-1 cursor-pointer`}
            >
              <option value="portrait">{t("document_template_editor.portrait")}</option>
              <option value="landscape">{t("document_template_editor.landscape")}</option>
            </select>
          </label>
        </div>
      </Section>

      <PageList
        blocks={ast.blocks}
        selectedPage={selectedPage}
        onSelectPage={onSelectPage}
        onAstChange={onAstChange}
        editable={editable}
        saving={saving}
      />

      <Section title={t("document_template_editor.blocks")}>
        <div className="mb-3 flex flex-wrap gap-1.5">
          {addOptions.map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => addBlock(type)}
              disabled={disabled || pages.length === 0 || ast.blocks.length >= 300}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg border border-gray-200 px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
              {t(`document_template_editor.${type}`)}
            </button>
          ))}
        </div>

        <div className="space-y-2">
          {pages.length === 0 ? (
            <p className="rounded-xl bg-gray-50 p-3 text-xs text-gray-500 dark:bg-slate-950 dark:text-gray-400">
              {t("document_template_editor.no_pages_hint")}
            </p>
          ) : pageBlocks.length === 0 ? (
            <p className="rounded-xl bg-gray-50 p-3 text-xs text-gray-500 dark:bg-slate-950 dark:text-gray-400">
              {t("document_template_editor.page_empty")}
            </p>
          ) : null}
          {pageBlocks.map((block, index) => {
            const fallback = (block.fallback && typeof block.fallback === "object"
              ? block.fallback : {}) as Record<string, unknown>;
            const rows = block.type === "table" ? tableRowsOf(block) : [];
            const columns = tableColumnCount(rows);
            const widths = block.type === "table" ? tableWidthsOf(block, columns) : [];
            const items = block.type === "list" ? listItemsOf(block) : [];
            const isSelected = selectedBlockId === block.id;
            return (
              <article
                key={block.id}
                className={`space-y-2 rounded-xl border p-2.5 ${
                  isSelected ? "border-primary-400 ring-1 ring-primary-400/30" : "border-gray-200 dark:border-slate-700"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <button
                    type="button"
                    onClick={() => onSelectBlock(block.id)}
                    className="min-h-11 min-w-0 flex-1 cursor-pointer text-left text-xs font-semibold text-gray-800 dark:text-gray-200"
                  >
                    {index + 1}. {t(`document_template_editor.${block.type}`)}
                  </button>
                  <button
                    type="button"
                    aria-label={t("common.move_up")}
                    title={t("common.move_up")}
                    disabled={disabled || index === 0}
                    onClick={() => moveBlock(index, -1)}
                    className="min-h-11 min-w-11 cursor-pointer rounded-lg text-gray-600 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-slate-800"
                  >
                    <ArrowUp className="mx-auto h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("common.move_down")}
                    title={t("common.move_down")}
                    disabled={disabled || index === pageBlocks.length - 1}
                    onClick={() => moveBlock(index, 1)}
                    className="min-h-11 min-w-11 cursor-pointer rounded-lg text-gray-600 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-slate-800"
                  >
                    <ArrowDown className="mx-auto h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("common.delete")}
                    title={t("common.delete")}
                    disabled={disabled}
                    onClick={() => removeBlock(block.id)}
                    className="min-h-11 min-w-11 cursor-pointer rounded-lg text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-red-950/30"
                  >
                    <Trash2 className="mx-auto h-4 w-4" aria-hidden="true" />
                  </button>
                </div>

                {!isSelected ? null : (
                  <>
                    {(block.type === "heading" || block.type === "paragraph") && (
                      <>
                        <textarea
                          value={typeof block.text === "string" ? block.text : ""}
                          onChange={(event) => patchBlock(block.id, { text: event.target.value })}
                          disabled={disabled}
                          maxLength={20000}
                          rows={4}
                          className={`${inputClass} min-h-0 resize-y`}
                          aria-label={t("document_template_editor.block_text")}
                        />
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <label className="text-[11px] text-gray-500 dark:text-gray-400">
                            {t("document_template_editor.alignment")}
                            <select
                              value={String(block.align ?? "left")}
                              onChange={(event) => patchBlock(block.id, { align: event.target.value })}
                              disabled={disabled}
                              className={`${inputClass} mt-1 cursor-pointer`}
                            >
                              {alignmentOptions.map((item) => (
                                <option key={item} value={item}>{t(`document_template_editor.${item}`)}</option>
                              ))}
                            </select>
                          </label>
                          <label className="text-[11px] text-gray-500 dark:text-gray-400">
                            {t("document_template_editor.font_size")}
                            <input
                              type="number"
                              min={MIN_FONT_SIZE}
                              max={MAX_FONT_SIZE}
                              value={clampNumber(Number(block.size ?? 12), 12, MIN_FONT_SIZE, MAX_FONT_SIZE)}
                              onChange={(event) => patchBlock(block.id, {
                                size: event.target.value === ""
                                  ? 12
                                  : clampNumber(Number(event.target.value), 12, MIN_FONT_SIZE, MAX_FONT_SIZE),
                              })}
                              disabled={disabled}
                              className={`${inputClass} mt-1`}
                            />
                          </label>
                          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-[11px] text-gray-600 dark:text-gray-400">
                            <input
                              type="checkbox"
                              checked={Boolean(block.bold)}
                              onChange={(event) => patchBlock(block.id, { bold: event.target.checked })}
                              disabled={disabled}
                              className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
                            />
                            {t("document_template_editor.bold")}
                          </label>
                          <label className="text-[11px] text-gray-500 dark:text-gray-400">
                            {t("document_template_editor.line_height")}
                            <input
                              type="number"
                              min={MIN_LINE_HEIGHT}
                              max={MAX_LINE_HEIGHT}
                              step={0.1}
                              value={clampNumber(Number(block.line_height ?? 1.7), 1.7, MIN_LINE_HEIGHT, MAX_LINE_HEIGHT)}
                              onChange={(event) => patchBlock(block.id, {
                                line_height: event.target.value === ""
                                  ? 1.7
                                  : clampNumber(
                                    Number(event.target.value), 1.7, MIN_LINE_HEIGHT, MAX_LINE_HEIGHT,
                                  ),
                              })}
                              disabled={disabled}
                              className={`${inputClass} mt-1`}
                            />
                          </label>
                        </div>
                      </>
                    )}

                    {block.type === "spacer" && (
                      <label className="block text-[11px] text-gray-500 dark:text-gray-400">
                        {t("document_template_editor.spacer_height")}
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={Number(block.height ?? 8)}
                          onChange={(event) => patchBlock(block.id, { height: Number(event.target.value) })}
                          disabled={disabled}
                          className={`${inputClass} mt-1`}
                        />
                      </label>
                    )}

                    {block.type === "divider" && (
                      <label className="block text-[11px] text-gray-500 dark:text-gray-400">
                        {t("document_template_editor.divider_size")}
                        <input
                          type="number"
                          min={0.5}
                          max={4}
                          step={0.5}
                          value={Number(block.size ?? 1)}
                          onChange={(event) => patchBlock(block.id, { size: Number(event.target.value) })}
                          disabled={disabled}
                          className={`${inputClass} mt-1`}
                        />
                      </label>
                    )}

                    {block.type === "signature" && (
                      <>
                        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
                          <input
                            type="checkbox"
                            checked={Boolean(block.show_image)}
                            onChange={(event) => patchBlock(block.id, { show_image: event.target.checked })}
                            disabled={disabled}
                            className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
                          />
                          {t("document_template_editor.show_signature_image")}
                        </label>
                        <div className="grid grid-cols-1 gap-2">
                          {(["name", "designation", "organization", "phone"] as const).map((key) => (
                            <label key={key} className="text-[11px] text-gray-500 dark:text-gray-400">
                              {t(`document_template_editor.fallback_${key}`)}
                              <input
                                value={typeof fallback[key] === "string" ? fallback[key] as string : ""}
                                onChange={(event) => patchBlock(block.id, { fallback: { ...fallback, [key]: event.target.value } })}
                                disabled={disabled}
                                className={`${inputClass} mt-1`}
                              />
                            </label>
                          ))}
                        </div>
                      </>
                    )}

                    {block.type === "image" && (
                      <ImageSourceControls
                        ast={ast}
                        block={block}
                        assets={assets}
                        variables={imageVariables}
                        fields={fields}
                        existingUploadKeys={uploadKeys}
                        onPatch={(patch) => patchBlock(block.id, patch)}
                        onUserUploadSourceChange={(key) => syncUploadField(key, block)}
                        onUploadAsset={onUploadAsset}
                        onDeleteAsset={onDeleteAsset}
                        onDeleteBlock={() => removeBlock(block.id)}
                        editable={editable}
                        saving={saving}
                        uploadError={uploadError}
                      />
                    )}

                    {block.type === "table" && (
                      <div className="space-y-2">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <label className="text-[11px] text-gray-500 dark:text-gray-400">
                            {t("document_template_editor.alignment")}
                            <select
                              value={String(block.align ?? "left")}
                              onChange={(event) => patchBlock(block.id, { align: event.target.value })}
                              disabled={disabled}
                              className={`${inputClass} mt-1 cursor-pointer`}
                            >
                              {alignmentOptions.map((item) => (
                                <option key={item} value={item}>{t(`document_template_editor.${item}`)}</option>
                              ))}
                            </select>
                          </label>
                          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-[11px] text-gray-600 dark:text-gray-400">
                            <input
                              type="checkbox"
                              checked={Boolean(block.header_row)}
                              onChange={(event) => patchBlock(block.id, { header_row: event.target.checked })}
                              disabled={disabled}
                              className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
                            />
                            {t("document_template_editor.table_header_row")}
                          </label>
                        </div>

                        {columns > 0 && (
                          <div className="space-y-1">
                            <p className="text-[11px] font-semibold text-gray-600 dark:text-gray-400">
                              {t("document_template_editor.table_widths")}
                            </p>
                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                              {widths.map((width, columnIndex) => (
                                <label key={columnIndex} className="min-w-0 text-[11px] text-gray-500 dark:text-gray-400">
                                  {t("document_template_editor.table_column_width", { column: columnIndex + 1 })}
                                  <input
                                    type="number"
                                    min={MIN_COL_WIDTH_MM}
                                    max={MAX_COL_WIDTH_MM}
                                    step={1}
                                    value={width}
                                    onChange={(event) => setTableWidth(
                                      block,
                                      columnIndex,
                                      event.target.value === "" ? DEFAULT_COL_WIDTH_MM : Number(event.target.value),
                                    )}
                                    disabled={disabled}
                                    className={`${inputClass} mt-1`}
                                  />
                                </label>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="max-w-full overflow-x-auto">
                          <div className="space-y-1.5">
                            {rows.map((row, rowIndex) => (
                              <div key={rowIndex} className="flex items-center gap-1">
                                {Array.from({ length: columns }, (_, columnIndex) => (
                                  <div key={columnIndex} className="w-32 shrink-0 sm:w-40">
                                    <input
                                      type="text"
                                      value={row[columnIndex] ?? ""}
                                      onChange={(event) => setTableCell(block, rowIndex, columnIndex, event.target.value)}
                                      disabled={disabled}
                                      maxLength={MAX_CELL_TEXT}
                                      aria-label={t("document_template_editor.table_cell", {
                                        row: rowIndex + 1, column: columnIndex + 1,
                                      })}
                                      className={inputClass}
                                    />
                                  </div>
                                ))}
                                <button
                                  type="button"
                                  onClick={() => removeTableRow(block, rowIndex)}
                                  disabled={disabled || rows.length <= 1}
                                  aria-label={t("document_template_editor.table_remove_row", { row: rowIndex + 1 })}
                                  title={t("document_template_editor.table_remove_row", { row: rowIndex + 1 })}
                                  className="min-h-11 min-w-11 shrink-0 cursor-pointer rounded-lg text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-red-950/30"
                                >
                                  <Trash2 className="mx-auto h-4 w-4" aria-hidden="true" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => addTableRow(block)}
                            disabled={disabled || rows.length >= MAX_TABLE_ROWS}
                            className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg border border-gray-200 px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
                          >
                            <Plus className="h-3 w-3" aria-hidden="true" />
                            {t("document_template_editor.table_add_row")}
                          </button>
                          <button
                            type="button"
                            onClick={() => addTableColumn(block)}
                            disabled={disabled || columns >= MAX_TABLE_COLS}
                            className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg border border-gray-200 px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
                          >
                            <Plus className="h-3 w-3" aria-hidden="true" />
                            {t("document_template_editor.table_add_column")}
                          </button>
                          <button
                            type="button"
                            onClick={() => removeTableColumn(block, columns - 1)}
                            disabled={disabled || columns <= 1}
                            className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
                          >
                            {t("document_template_editor.table_remove_column", { column: columns })}
                          </button>
                        </div>
                      </div>
                    )}

                    {block.type === "list" && (
                      <div className="space-y-2">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <label className="text-[11px] text-gray-500 dark:text-gray-400">
                            {t("document_template_editor.alignment")}
                            <select
                              value={String(block.align ?? "left")}
                              onChange={(event) => patchBlock(block.id, { align: event.target.value })}
                              disabled={disabled}
                              className={`${inputClass} mt-1 cursor-pointer`}
                            >
                              {alignmentOptions.map((item) => (
                                <option key={item} value={item}>{t(`document_template_editor.${item}`)}</option>
                              ))}
                            </select>
                          </label>
                          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-[11px] text-gray-600 dark:text-gray-400">
                            <input
                              type="checkbox"
                              checked={Boolean(block.ordered)}
                              onChange={(event) => patchBlock(block.id, { ordered: event.target.checked })}
                              disabled={disabled}
                              className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
                            />
                            {t("document_template_editor.list_ordered")}
                          </label>
                        </div>
                        <div className="space-y-1.5">
                          {items.map((item, itemIndex) => (
                            <div key={itemIndex} className="flex items-center gap-1">
                              <input
                                type="text"
                                value={item}
                                onChange={(event) => setListItems(block, items.map((value, index) =>
                                  index === itemIndex ? event.target.value : value))}
                                disabled={disabled}
                                maxLength={MAX_CELL_TEXT}
                                aria-label={t("document_template_editor.list_item", { item: itemIndex + 1 })}
                                className={`${inputClass} min-w-0 flex-1`}
                              />
                              <button
                                type="button"
                                onClick={() => removeListItem(block, itemIndex)}
                                disabled={disabled || items.length <= 1}
                                aria-label={t("document_template_editor.list_remove_item", { item: itemIndex + 1 })}
                                title={t("document_template_editor.list_remove_item", { item: itemIndex + 1 })}
                                className="min-h-11 min-w-11 shrink-0 cursor-pointer rounded-lg text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-red-950/30"
                              >
                                <Trash2 className="mx-auto h-4 w-4" aria-hidden="true" />
                              </button>
                            </div>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => setListItems(block, [...items, ""])}
                          disabled={disabled || items.length >= MAX_LIST_ITEMS}
                          className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg border border-gray-200 px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
                        >
                          <Plus className="h-3 w-3" aria-hidden="true" />
                          {t("document_template_editor.list_add_item")}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </article>
            );
          })}
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2 border-t border-gray-100 pt-3 dark:border-slate-800 sm:grid-cols-[minmax(0,1fr)_auto]">
          <label className="text-xs font-medium text-gray-600 dark:text-gray-400">
            {t("document_template_editor.available_variables")}
            <select
              value={selectedVariableKey}
              onChange={(event) => setSelectedVariableKey(event.target.value)}
              disabled={disabled || !variables.length}
              className={`${inputClass} mt-1 cursor-pointer disabled:cursor-not-allowed`}
            >
              <option value="">—</option>
              {variables.map((variable) => (
                <option key={variable.key} value={variable.key}>
                  {language === "bn" ? variable.label_bn || variable.label : variable.label} · {variable.key}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => insertVariable(selectedVariableKey)}
            disabled={disabled || !selectedVariableKey}
            className="min-h-11 cursor-pointer rounded-xl border border-gray-200 px-3 text-xs font-semibold text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200"
          >
            {t("document_template_editor.insert_variable")}
          </button>
        </div>

        <div className="mt-3 space-y-2 border-t border-gray-100 pt-3 dark:border-slate-800">
          <h4 className="text-xs font-bold text-gray-800 dark:text-gray-200">
            {t("document_template_editor.variables")}
          </h4>
          {fields.length === 0 ? (
            <p className="text-[11px] text-gray-500 dark:text-gray-400">{t("document_template_editor.no_variables")}</p>
          ) : fields.map((field) => (
            <div key={field.key} className="rounded-xl bg-gray-50 p-2.5 dark:bg-slate-950">
              <p className="truncate font-mono text-[11px] font-semibold text-gray-800 dark:text-gray-200">
                {`{{ ${field.key} }}`}
              </p>
              <div className="mt-1 flex items-center gap-2">
                <input
                  value={field.default || ""}
                  onChange={(event) => onFieldsChange((current) => current.map((item) =>
                    item.key === field.key ? { ...item, default: event.target.value } : item))}
                  disabled={disabled || field.readonly}
                  placeholder={t("document_template_editor.default_value")}
                  className={`${inputClass} min-h-11`}
                />
                <label className="flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-gray-600 dark:text-gray-400">
                  <input
                    type="checkbox"
                    checked={field.required}
                    onChange={(event) => onFieldsChange((current) => current.map((item) =>
                      item.key === field.key ? { ...item, required: event.target.checked } : item))}
                    disabled={disabled || field.readonly}
                    className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
                  />
                  {t("document_template_editor.required")}
                </label>
              </div>
            </div>
          ))}
        </div>
      </Section>

      <Section title={t("document_template_editor.sample_values")}>
        <p className="mb-2 text-[11px] text-gray-500 dark:text-gray-400">
          {t("document_template_editor.sample_values_hint")}
        </p>
        {fields.length === 0 ? (
          <p className="rounded-xl bg-gray-50 p-3 text-xs text-gray-500 dark:bg-slate-950 dark:text-gray-400">
            {t("document_template_editor.no_variables")}
          </p>
        ) : fields.every((field) => field.readonly) ? (
          <p className="rounded-xl bg-gray-50 p-3 text-xs text-gray-500 dark:bg-slate-950 dark:text-gray-400">
            {t("document_template_editor.sample_values_readonly")}
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {fields.filter((field) => !field.readonly).map((field) => {
              const value = previewValues[field.key] ?? "";
              const label = language === "bn" ? field.label_bn || field.label : field.label;
              return (
                <label key={field.key} className="block min-w-0 text-[11px] text-gray-500 dark:text-gray-400">
                  <span className="block truncate" title={label}>{label}</span>
                  {field.type === "textarea" ? (
                    <textarea
                      value={value}
                      onChange={(event) => onPreviewValueChange(field.key, event.target.value)}
                      placeholder={t("document_template_editor.sample_value_placeholder")}
                      maxLength={500}
                      rows={2}
                      disabled={!editable}
                      className={`${inputClass} mt-1 resize-y`}
                    />
                  ) : field.type === "select" ? (
                    <select
                      value={value}
                      onChange={(event) => onPreviewValueChange(field.key, event.target.value)}
                      disabled={!editable}
                      className={`${inputClass} mt-1 cursor-pointer`}
                    >
                      <option value="">—</option>
                      {field.options.map((option, index) => (
                        <option key={`${option}-${index}`} value={option}>{option}</option>
                      ))}
                    </select>
                  ) : field.type === "checkbox" ? (
                    <span className="mt-1 flex min-h-11 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={value === "true"}
                        onChange={(event) => onPreviewValueChange(field.key, event.target.checked ? "true" : "false")}
                        disabled={!editable}
                        className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
                      />
                      {t("common.yes")}
                    </span>
                  ) : (
                    <input
                      type={field.type === "date" ? "date" : field.type === "number" ? "number" : "text"}
                      value={value}
                      onChange={(event) => onPreviewValueChange(field.key, event.target.value)}
                      placeholder={t("document_template_editor.sample_value_placeholder")}
                      maxLength={500}
                      disabled={!editable}
                      className={`${inputClass} mt-1`}
                    />
                  )}
                </label>
              );
            })}
          </div>
        )}
      </Section>

      {canViewFields && (
        <Section title={t("document_template_editor.field_registry")}>
          <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
            <p className="min-w-0 flex-1 text-[11px] text-gray-500 dark:text-gray-400">
              {t("document_template_editor.field_registry_hint")}
            </p>
            {canManageFields && (
              <button
                type="button"
                onClick={() => openFieldForm(null)}
                disabled={disabled || !houseFieldWriteReady || fieldBusy}
                className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg border border-gray-200 px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
              >
                <Plus className="h-3 w-3" aria-hidden="true" />
                {t("document_template_editor.field_add")}
              </button>
            )}
          </div>

          {!canManageFields && (
            <p role="status" className="mb-2 rounded-xl bg-gray-50 p-2.5 text-[11px] text-gray-600 dark:bg-slate-950 dark:text-gray-300">
              {t("document_template_editor.field_registry_read_only")}
            </p>
          )}

          <FieldError message={combinedFieldErrors.form} />

          {fieldFormOpen && canManageFields && (
            <div className="mb-3 space-y-2 rounded-xl border border-gray-200 bg-gray-50/60 p-3 dark:border-slate-700 dark:bg-slate-950/40">
              <h4 className="text-xs font-bold text-gray-800 dark:text-gray-200">
                {editingFieldId === null
                  ? t("document_template_editor.field_add_title")
                  : t("document_template_editor.field_edit_title")}
              </h4>

              <label className="block text-[11px] text-gray-600 dark:text-gray-400">
                {t("document_template_editor.field_key")}
                <input
                  value={fieldDraft.key}
                  onChange={(event) => setFieldDraftValue("key", event.target.value)}
                  disabled={editingFieldId !== null || fieldBusy}
                  maxLength={100}
                  className={`${inputClass} mt-1 font-mono`}
                />
                <span className="block text-[10px] text-gray-500 dark:text-gray-400">
                  {t("document_template_editor.field_key_hint")}
                </span>
                <FieldError message={combinedFieldErrors.key} />
              </label>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="block min-w-0 text-[11px] text-gray-600 dark:text-gray-400">
                  {t("document_template_editor.field_label_en")}
                  <input
                    value={fieldDraft.label}
                    onChange={(event) => setFieldDraftValue("label", event.target.value)}
                    disabled={fieldBusy}
                    maxLength={200}
                    className={`${inputClass} mt-1`}
                  />
                  <FieldError message={combinedFieldErrors.label} />
                </label>
                <label className="block min-w-0 text-[11px] text-gray-600 dark:text-gray-400">
                  {t("document_template_editor.field_label_bn")}
                  <input
                    value={fieldDraft.label_bn}
                    onChange={(event) => setFieldDraftValue("label_bn", event.target.value)}
                    disabled={fieldBusy}
                    maxLength={200}
                    className={`${inputClass} mt-1`}
                  />
                  <FieldError message={combinedFieldErrors.label_bn} />
                </label>
              </div>

              <label className="block text-[11px] text-gray-600 dark:text-gray-400">
                {t("document_template_editor.field_type")}
                <select
                  value={fieldDraft.type}
                  onChange={(event) => setFieldDraftValue("type", event.target.value)}
                  disabled={fieldBusy}
                  className={`${inputClass} mt-1 cursor-pointer`}
                >
                  {fieldTypes.map((type) => (
                    <option key={type} value={type}>
                      {t(`document_template_editor.field_type_${type}`)}
                    </option>
                  ))}
                </select>
                <FieldError message={combinedFieldErrors.type} />
              </label>

              <EntitySelector
                label={t("document_template_editor.field_source")}
                items={sourceItems}
                selectedIds={fieldDraft.source ? [fieldDraft.source] : []}
                onChange={(ids) => setFieldDraftValue("source", typeof ids[0] === "string" ? ids[0] : "")}
                single
                closeOnSelect
                showSelectAll={false}
                portal
                disabled={fieldBusy}
                error={combinedFieldErrors.source}
                placeholder={t("document_template_editor.field_source_placeholder")}
                searchPlaceholder={t("document_template_editor.field_source_search")}
                emptyMessage={t("document_template_editor.field_source_empty")}
                noResultsMessage={t("document_template_editor.field_source_no_results")}
                selectedLabel={t("document_template_editor.field_source_selected")}
                selectAllLabel={t("common.select_all")}
                clearLabel={t("common.clear")}
              />

              {fieldDraft.type === "select" && (
                <label className="block text-[11px] text-gray-600 dark:text-gray-400">
                  {t("document_template_editor.field_options")}
                  <textarea
                    value={fieldDraft.optionsText}
                    onChange={(event) => setFieldDraftValue("optionsText", event.target.value)}
                    disabled={fieldBusy}
                    rows={3}
                    maxLength={20000}
                    className={`${inputClass} mt-1 resize-y`}
                  />
                  <span className="block text-[10px] text-gray-500 dark:text-gray-400">
                    {t("document_template_editor.field_options_hint")}
                  </span>
                  <FieldError message={combinedFieldErrors.options} />
                </label>
              )}

              <label className="block text-[11px] text-gray-600 dark:text-gray-400">
                {t("document_template_editor.default_value")}
                <input
                  value={fieldDraft.default_value}
                  onChange={(event) => setFieldDraftValue("default_value", event.target.value)}
                  disabled={fieldBusy}
                  maxLength={500}
                  className={`${inputClass} mt-1`}
                />
                <FieldError message={combinedFieldErrors.default_value} />
              </label>

              <div className="grid grid-cols-1 gap-1 sm:grid-cols-3">
                {([
                  ["is_required", t("document_template_editor.required")],
                  ["is_readonly", t("document_template_editor.field_readonly")],
                  ["is_active", t("common.active")],
                ] as const).map(([key, label]) => (
                  <label key={key} className="flex min-h-11 cursor-pointer items-center gap-2 text-[11px] text-gray-700 dark:text-gray-300">
                    <input
                      type="checkbox"
                      checked={fieldDraft[key]}
                      onChange={(event) => setFieldDraftValue(key, event.target.checked)}
                      disabled={fieldBusy}
                      className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
                    />
                    {label}
                  </label>
                ))}
              </div>

              <FieldError message={combinedFieldErrors.form} />

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => void submitField()}
                  disabled={disabled || fieldBusy}
                  className="min-h-11 cursor-pointer rounded-xl bg-primary-600 px-3 text-xs font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {fieldBusy ? t("common.processing") : t("document_template_editor.field_save")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFieldFormOpen(false);
                    setFieldLocalErrors({});
                    onClearRegistryErrors();
                  }}
                  disabled={fieldBusy}
                  className="min-h-11 cursor-pointer rounded-xl border border-gray-200 px-3 text-xs font-semibold text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200"
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          )}

          {registryLoading ? (
            <div className="space-y-1.5" aria-busy="true">
              {Array.from({ length: 4 }).map((_, index) => (
                <div key={index} className="animate-pulse rounded-xl border border-gray-100 p-2.5 dark:border-slate-800">
                  <div className="h-2.5 w-24 rounded bg-gray-200 dark:bg-slate-700" />
                  <div className="mt-2 h-3 w-40 rounded bg-gray-100 dark:bg-slate-800" />
                </div>
              ))}
            </div>
          ) : registryError ? (
            <p role="alert" className="rounded-xl bg-red-50 p-3 text-xs text-red-700 dark:bg-red-950/30 dark:text-red-300">
              {registryError}
            </p>
          ) : registry.length === 0 ? (
            <p className="rounded-xl bg-gray-50 p-3 text-xs text-gray-500 dark:bg-slate-950 dark:text-gray-400">
              {t("document_template_editor.field_registry_empty")}
            </p>
          ) : (
            <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
              {registry.map((entry) => (
                <article key={`${entry.house_id ?? "global"}-${entry.key}`} className="rounded-xl border border-gray-200 p-2.5 dark:border-slate-700">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-[11px] font-semibold text-gray-800 dark:text-gray-200">
                        {`{{ ${entry.key} }}`}
                      </p>
                      <p className="truncate text-xs text-gray-700 dark:text-gray-300">
                        {language === "bn" ? entry.label_bn || entry.label : entry.label}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] text-gray-500 dark:text-gray-400">
                        {t(`document_template_editor.field_type_${entry.type}`)}
                        {" · "}
                        {entry.source || t("document_template_editor.field_source_manual")}
                      </p>
                      <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">
                        {entry.is_built_in
                          ? t("document_template_editor.field_built_in")
                          : entry.house_id === null
                            ? t("document_template_editor.field_global_row")
                            : t("document_template_editor.field_house_row")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {canEditEntry(entry) ? (
                        <button
                          type="button"
                          onClick={() => openFieldForm(entry)}
                          disabled={disabled || fieldBusy}
                          title={t("common.edit")}
                          aria-label={t("common.edit")}
                          className="min-h-11 min-w-11 cursor-pointer rounded-lg text-gray-600 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-slate-800"
                        >
                          <Pencil className="mx-auto h-4 w-4" aria-hidden="true" />
                        </button>
                      ) : (
                        <span title={t("document_template_editor.field_locked")} className="inline-flex min-h-11 min-w-11 items-center justify-center text-gray-400">
                          <Lock className="h-4 w-4" aria-hidden="true" />
                        </span>
                      )}
                      {canDeleteEntry(entry) && (
                        <button
                          type="button"
                          onClick={() => void deleteField(entry)}
                          disabled={disabled || fieldBusy}
                          title={t("common.delete")}
                          aria-label={t("common.delete")}
                          className="min-h-11 min-w-11 cursor-pointer rounded-lg text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-red-950/30"
                        >
                          <Trash2 className="mx-auto h-4 w-4" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </Section>
      )}

      <Section title={t("document_template_editor.version_history")}>
        {versionsLoading ? (
          <div className="space-y-1.5" aria-busy="true">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="animate-pulse rounded-xl border border-gray-100 p-2.5 dark:border-slate-800">
                <div className="h-3 w-16 rounded bg-gray-200 dark:bg-slate-700" />
                <div className="mt-2 h-2.5 w-28 rounded bg-gray-100 dark:bg-slate-800" />
              </div>
            ))}
          </div>
        ) : versionsError ? (
          <p role="alert" className="rounded-xl bg-red-50 p-3 text-xs text-red-700 dark:bg-red-950/30 dark:text-red-300">
            {versionsError}
          </p>
        ) : versions.length === 0 ? (
          <p className="rounded-xl bg-gray-50 p-3 text-xs text-gray-500 dark:bg-slate-950 dark:text-gray-400">
            {t("document_template_editor.versions_empty")}
          </p>
        ) : (
          <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
            {versions.map((version) => {
              const isSelected = selectedVersion === version.version_number;
              return (
                <button
                  key={version.id}
                  type="button"
                  onClick={() => onSelectVersion(version.version_number)}
                  disabled={saving}
                  aria-current={isSelected ? "true" : undefined}
                  className={`flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-left disabled:cursor-not-allowed disabled:opacity-50 ${
                    isSelected
                      ? "border-primary-400 bg-primary-50/60 dark:bg-primary-950/20"
                      : "border-gray-200 hover:bg-gray-50 dark:border-slate-700 dark:hover:bg-slate-800"
                  }`}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-xs font-semibold text-gray-800 dark:text-gray-200">
                      {t("document_template_editor.version", { version: version.version_number })}
                    </span>
                    <span className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                      {version.is_published
                        ? t("document_template_editor.published")
                        : t("document_template_editor.unpublished")}
                      {" · "}
                      {formatDocumentDate(version.created_at)}
                    </span>
                  </span>
                  {version.version_notes && (
                    <span className="hidden max-w-[40%] truncate text-[11px] text-gray-400 sm:block" title={version.version_notes}>
                      {version.version_notes}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        {selectedVersion !== null && (
          <p className="mt-2 text-[11px] text-gray-500 dark:text-gray-400">
            {t("document_template_editor.selected_version_hint", { version: selectedVersion })}
          </p>
        )}
      </Section>

      {canManageTemplates && (
        <Section title={t("document_template_editor.metadata")}>
          <p className="mb-2 text-[11px] text-gray-500 dark:text-gray-400">
            {t("document_template_editor.metadata_hint")}
          </p>
          <FieldError message={combinedMetadataErrors.form} />
        <div className="space-y-2">
          <label className="block text-[11px] text-gray-600 dark:text-gray-400">
            {t("document_template_editor.metadata_name")}
            <input
              value={metadata.name}
              onChange={(event) => setMetadataField("name", event.target.value)}
              disabled={disabled || metadataBusy}
              maxLength={200}
              className={`${inputClass} mt-1`}
            />
            <FieldError message={combinedMetadataErrors.name} />
          </label>

          <label className="block text-[11px] text-gray-600 dark:text-gray-400">
            {t("document_template_editor.metadata_description")}
            <textarea
              value={metadata.description}
              onChange={(event) => setMetadataField("description", event.target.value)}
              disabled={disabled || metadataBusy}
              maxLength={2000}
              rows={3}
              className={`${inputClass} mt-1 resize-y`}
            />
            <FieldError message={combinedMetadataErrors.description} />
          </label>

          <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                checked={metadata.is_active}
                onChange={(event) => setMetadataField("is_active", event.target.checked)}
                disabled={disabled || metadataBusy}
                className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
              />
              {t("common.active")}
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                checked={metadata.is_default}
                onChange={(event) => setMetadataField("is_default", event.target.checked)}
                disabled={disabled || metadataBusy}
                className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed"
              />
              {t("document_template_editor.metadata_is_default")}
            </label>
          </div>
          <FieldError message={combinedMetadataErrors.is_active} />
          <FieldError message={combinedMetadataErrors.is_default} />

          <label className="block text-[11px] text-gray-600 dark:text-gray-400">
            {t("document_template_editor.metadata_letterhead_mode")}
            <select
              value={metadata.letterhead_mode}
              onChange={(event) => setMetadataField("letterhead_mode", event.target.value as LetterheadMode)}
              disabled={disabled || metadataBusy}
              className={`${inputClass} mt-1 cursor-pointer`}
            >
              {letterheadModes.map((mode) => (
                <option key={mode} value={mode}>
                  {t(`document_template_editor.metadata_letterhead_${mode}`)}
                </option>
              ))}
            </select>
            <FieldError message={combinedMetadataErrors.letterhead_mode} />
          </label>

          <button
            type="button"
            onClick={() => void submitMetadata()}
            disabled={disabled || metadataBusy}
            className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
          >
            <Save className="h-4 w-4" aria-hidden="true" />
            {metadataBusy ? t("common.processing") : t("document_template_editor.metadata_save")}
          </button>
        </div>
      </Section>
      )}

      <Section title={t("document_template_editor.page_settings")}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(["top", "right", "bottom", "left"] as const).map((side) => (
            <label key={side} className="text-[11px] text-gray-500 dark:text-gray-400">
              {side}
              <input
                type="number"
                min={5}
                max={50}
                value={Number(ast.page.margins[side])}
                onChange={(event) => patchPage({ margins: { ...ast.page.margins, [side]: Number(event.target.value) } })}
                disabled={disabled}
                className={`${inputClass} mt-1`}
              />
            </label>
          ))}
        </div>
      </Section>

      <Section title={t("document_template_editor.version_notes")}>
        <input
          value={versionNotes}
          onChange={(event) => onVersionNotesChange(event.target.value)}
          disabled={disabled}
          maxLength={1000}
          className={inputClass}
        />
        {saveValidationError && (
          <p role="alert" className="mt-2 rounded-xl bg-red-50 p-3 text-xs text-red-700 dark:bg-red-950/30 dark:text-red-300">
            <span className="font-semibold">{t("document_template_editor.errors.INVALID_TEMPLATE")}</span>
            {` ${saveValidationError}`}
          </p>
        )}
        <div className="mt-3 flex flex-col gap-2">
          <button
            type="button"
            onClick={() => handleSave(false)}
            disabled={disabled}
            className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200"
          >
            <Save className="h-4 w-4" aria-hidden="true" />
            {t("document_template_editor.save_draft")}
          </button>
          <button
            type="button"
            onClick={() => handleSave(true)}
            disabled={disabled}
            className="min-h-11 w-full cursor-pointer rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("document_template_editor.publish_version")}
          </button>
        </div>
        <p className="mt-2 text-[11px] text-gray-500 dark:text-gray-400">
          {template.name}
        </p>
      </Section>
    </aside>
  );
}
