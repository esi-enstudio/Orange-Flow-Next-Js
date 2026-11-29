"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ChevronRight, Download, FilePlus2, Home, ImageUp, RefreshCw, Search, Trash2 } from "lucide-react";
import PageGuideModal from "@/components/PageGuideModal";
import { AccessDenied } from "@/components/ui/AccessDenied";
import EntitySelector, { type SelectorItem } from "@/app/zoom-in/_components/EntitySelector";
import { isUserUploadKey } from "@/app/documents/templates/[id]/_components/editorTypes";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";

interface DocumentType {
  id: number;
  name: string;
  name_bn: string | null;
}

interface GenerationTemplate {
  id: number;
  name: string;
  version_number?: number;
  published_version?: number;
  is_published?: boolean;
}

interface VariableField {
  key: string;
  label: string;
  label_bn?: string;
  type: string;
  data_type?: string;
  source?: string;
  required: boolean;
  readonly: boolean;
  default?: string;
  options?: string[];
}

interface GenerationOptions {
  templates: GenerationTemplate[];
  selected_template_id: number | null;
  fields: VariableField[];
  required_image_keys: string[];
}

interface EmployeeResult {
  id: number;
  employee_name: string | null;
  dms_code: string | null;
  employee_id: string | null;
  itop_number: string | null;
  employee_type: string | null;
}

interface AccessibleHouse {
  id: number;
  display_name: string;
}

interface UploadedImage {
  url: string;
  fileName: string;
  documentId: number;
}

interface ApiErrorInfo {
  code: string;
  fields: Record<string, string>;
  sources: string[];
}

const fieldClass =
  "min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:ring-2 focus:ring-primary-500/30 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100";

// Backend prose is never rendered: every known detail.code resolves to a
// translation key, and unknown codes fall back to a localized generic message.
const ERROR_TRANSLATION_KEYS: Record<string, string> = {
  HOUSE_CONTEXT_REQUIRED: "document_create.errors.house_context_required",
  HOUSE_REQUIRED: "document_create.errors.house_context_required",
  HOUSE_NOT_FOUND: "document_create.errors.house_not_found",
  DOCUMENT_NOT_FOUND: "document_create.errors.document_not_found",
  DOCUMENT_NOT_DRAFT: "document_create.errors.document_not_draft",
  DOCUMENT_NOT_GENERATED: "document_create.errors.document_not_generated",
  DOCUMENT_ALREADY_VOID: "document_create.errors.document_already_void",
  EMPLOYEE_NOT_FOUND: "document_create.errors.employee_not_found",
  EMPLOYEE_NOT_RESIGNED: "document_create.errors.employee_not_resigned",
  TEMPLATE_FORBIDDEN: "document_create.errors.template_forbidden",
  TEMPLATE_INACTIVE: "document_create.errors.template_inactive",
  TEMPLATE_TYPE_MISMATCH: "document_create.errors.template_type_mismatch",
  TEMPLATE_NOT_PUBLISHED: "document_create.errors.template_not_published",
  TEMPLATE_VERSION_MISSING: "document_create.errors.template_version_missing",
  TEMPLATE_MISSING: "document_create.errors.template_missing",
  TEMPLATE_ASSET_NOT_FOUND: "document_create.errors.template_asset_not_found",
  INVALID_DOCUMENT_DATA: "document_create.errors.invalid_document_data",
  DOCUMENT_FIELDS_REQUIRED: "document_create.errors.document_fields_required",
  DOCUMENT_TITLE_REQUIRED: "document_create.errors.document_title_required",
  DOCUMENT_TYPE_UNAVAILABLE: "document_create.errors.document_type_unavailable",
  IMAGE_SOURCE_MISSING: "document_create.errors.image_source_missing",
  IMAGE_NOT_FOUND: "document_create.errors.image_not_found",
  INVALID_IMAGE: "document_create.errors.invalid_image",
  AUDIENCE_MISMATCH: "document_create.errors.audience_mismatch",
  LETTERHEAD_NOT_CONFIGURED: "document_create.errors.letterhead_not_configured",
  PDF_GENERATION_FAILED: "document_create.errors.pdf_generation_failed",
  PDF_NOT_FOUND: "document_create.errors.pdf_not_found",
  VERSION_NOT_FOUND: "document_create.errors.version_not_found",
  TYPE_NOT_FOUND: "document_create.errors.type_not_found",
  TYPE_FORBIDDEN: "document_create.errors.type_forbidden",
  VALIDATION_ERROR: "document_create.errors.validation_error",
  INPUT_EMPLOYEE_REQUIRED: "document_create.errors.input_employee_required",
  INPUT_FILE_INVALID: "document_create.errors.input_file_invalid",
  INPUT_FILE_NOT_FOUND: "document_create.errors.input_file_not_found",
  INPUT_KEY_INVALID: "document_create.errors.input_key_invalid",
  INPUT_HOUSE_MISMATCH: "document_create.errors.input_house_mismatch",
  INPUT_NOT_FOUND: "document_create.errors.input_not_found",
  DOCUMENT_OWNER_REQUIRED: "document_create.errors.document_owner_required",
  GLOBAL_DOCUMENT_ASSET_FORBIDDEN: "document_create.errors.global_asset_forbidden",
  DOCUMENT_ASSET_NOT_FOUND: "document_create.errors.document_asset_not_found",
  INVALID_EMAIL: "document_create.errors.invalid_email",
  INVALID_PHONE: "document_create.errors.invalid_phone",
  INACTIVE_DEFAULT: "document_create.errors.inactive_default",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function readApiError(error: unknown): ApiErrorInfo {
  const root = asRecord(error);
  const response = asRecord(root?.response);
  const data = asRecord(response?.data) ?? {};
  const detail = asRecord(data.detail);
  const code = typeof data.error_code === "string"
    ? data.error_code
    : typeof detail?.code === "string"
      ? detail.code
      : "";
  const rawFields = asRecord(data.fields) ?? asRecord(detail?.fields) ?? {};
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawFields)) {
    fields[key] = typeof value === "string" ? value : "";
  }
  const rawSources = Array.isArray(data.sources)
    ? data.sources
    : Array.isArray(detail?.sources)
      ? detail.sources
      : [];
  const sources = rawSources.filter((value): value is string => typeof value === "string");
  return { code, fields, sources };
}

function isImageField(field: VariableField): boolean {
  return field.data_type === "image" || field.type === "image";
}

function apiPathFromDownloadUrl(url: string): string {
  return url.replace(/^\/api\/?/, "");
}

function todayInBangladesh(): string {
  return new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export default function CreateDocumentPage() {
  const { t, language } = useLanguage();
  const { hasPermission, loading: authLoading, selectedHouse, setSelectedHouse } = useAuth();
  const selectedHouseId = selectedHouse?.id;
  const canCreate = hasPermission("documents.create");
  const canDownload = hasPermission("documents.download");
  const headers = useMemo(
    () => selectedHouseId ? { "X-House-ID": String(selectedHouseId) } : {},
    [selectedHouseId],
  );
  const [houses, setHouses] = useState<AccessibleHouse[]>([]);
  const [houseLoading, setHouseLoading] = useState(false);
  const [types, setTypes] = useState<DocumentType[]>([]);
  const [templates, setTemplates] = useState<GenerationTemplate[]>([]);
  const [selectedTypeId, setSelectedTypeId] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [fields, setFields] = useState<VariableField[]>([]);
  const [requiredImageKeys, setRequiredImageKeys] = useState<string[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [uploadedImages, setUploadedImages] = useState<Record<string, UploadedImage>>({});
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [employeeQuery, setEmployeeQuery] = useState("");
  const [employeeResults, setEmployeeResults] = useState<EmployeeResult[]>([]);
  const [employee, setEmployee] = useState<EmployeeResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [previewHtml, setPreviewHtml] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [downloadTarget, setDownloadTarget] = useState<{ documentId: number; versionNumber: number } | null>(null);
  const [successMessage, setSuccessMessage] = useState("");
  const previewRequestId = useRef(0);
  const optionsRequestId = useRef(0);
  const draftIdRef = useRef<number | null>(null);
  const draftPromiseRef = useRef<Promise<number | null> | null>(null);
  const draftEpochRef = useRef(0);
  const uploadedUrlsRef = useRef<Record<string, string>>({});

  const localizedError = useCallback((error: unknown, fallbackKey: string) => {
    const { code } = readApiError(error);
    return t(ERROR_TRANSLATION_KEYS[code] ?? fallbackKey);
  }, [t]);

  const reportApiError = useCallback((error: unknown, fallbackKey: string) => {
    const info = readApiError(error);
    const message = t(ERROR_TRANSLATION_KEYS[info.code] ?? fallbackKey);
    const nextFields: Record<string, string> = {};
    const renderedKeys = new Set(fields.map((field) => field.key));
    renderedKeys.add("employee_id");
    let unrenderedKey = false;
    const fieldMessage = info.code === "INVALID_DOCUMENT_DATA"
      ? t("document_create.field_error.invalid")
      : t("document_create.field_error.required");
    if (info.code === "INPUT_EMPLOYEE_REQUIRED") {
      nextFields.employee_id = t("document_create.field_error.employee");
    } else {
      for (const key of Object.keys(info.fields)) {
        if (renderedKeys.has(key)) {
          nextFields[key] = fieldMessage;
        } else {
          unrenderedKey = true;
        }
      }
    }
    if (info.code === "IMAGE_SOURCE_MISSING") {
      for (const source of info.sources) {
        if (renderedKeys.has(source)) {
          nextFields[source] = t("document_create.field_error.image_required");
        } else {
          unrenderedKey = true;
        }
      }
    }
    if (Object.keys(nextFields).length > 0) {
      setFieldErrors((current) => ({ ...current, ...nextFields }));
    }
    // Only keys with a visible control become inline errors. Everything else
    // (including read-only or removed keys) stays in the translated banner.
    if (unrenderedKey || Object.keys(nextFields).length === 0 || info.code === "IMAGE_SOURCE_MISSING") {
      setErrorMessage(message);
    }
    return info.code;
  }, [fields, t]);

  const clearUploadedImages = useCallback(() => {
    for (const url of Object.values(uploadedUrlsRef.current)) window.URL.revokeObjectURL(url);
    uploadedUrlsRef.current = {};
    setUploadedImages({});
  }, []);

  const resetDraft = useCallback(() => {
    draftEpochRef.current += 1;
    draftIdRef.current = null;
    draftPromiseRef.current = null;
    clearUploadedImages();
    setUploadingKey(null);
    setRemovingKey(null);
  }, [clearUploadedImages]);

  useEffect(() => () => {
    for (const url of Object.values(uploadedUrlsRef.current)) window.URL.revokeObjectURL(url);
  }, []);

  const loadTypes = useCallback(async () => {
    setLoading(true);
    setErrorMessage("");
    try {
      const response = await apiClient.get("v1/documents/types", {
        params: { per_page: 100 },
        headers,
      });
      setTypes(response.data.data);
    } catch (error: unknown) {
      setErrorMessage(localizedError(error, "document_create.load_error"));
    } finally {
      setLoading(false);
    }
  }, [headers, localizedError]);

  useEffect(() => {
    if (authLoading || !canCreate || !selectedHouseId) {
      setLoading(false);
      return;
    }
    void loadTypes();
  }, [authLoading, canCreate, selectedHouseId, loadTypes]);

  // The local dropdown and the global header share one house selection, so
  // every request below carries the same X-House-ID.
  useEffect(() => {
    if (authLoading || !canCreate) return;
    let active = true;
    setHouseLoading(true);
    apiClient.get("houses/accessible")
      .then((response) => {
        if (!active) return;
        const rows = Array.isArray(response.data) ? response.data : [];
        setHouses(rows
          .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
          .map((row) => ({
            id: Number(row.id),
            display_name: typeof row.display_name === "string" && row.display_name.trim()
              ? row.display_name
              : String(row.name ?? row.id),
          }))
          .filter((row) => Number.isFinite(row.id) && row.id > 0));
      })
      .catch(() => {
        if (active) setErrorMessage(t("document_create.house_error"));
      })
      .finally(() => {
        if (active) setHouseLoading(false);
      });
    return () => { active = false; };
  }, [authLoading, canCreate, t]);

  const houseItems = useMemo<SelectorItem[]>(
    () => houses.map((house) => ({ id: house.id, label: house.display_name })),
    [houses],
  );

  const changeHouse = useCallback(async (houseId: number) => {
    if (houseId === selectedHouseId) return;
    try {
      await setSelectedHouse(houseId);
    } catch (error: unknown) {
      setErrorMessage(localizedError(error, "document_create.house_error"));
      return;
    }
    resetDraft();
    setEmployee(null);
    setEmployeeQuery("");
    setEmployeeResults([]);
    setSelectedTypeId("");
    setTemplateId("");
    setFieldErrors({});
    setPreviewError("");
    setSuccessMessage("");
    setErrorMessage("");
    // Existing effects refetch types and clear templates/fields/preview with
    // the new X-House-ID; clearing them here could race those refetches.
  }, [localizedError, resetDraft, selectedHouseId, setSelectedHouse]);

  // Template changes refetch the schema with an explicit template_id. The
  // loader is not an effect over templateId: that would refetch when we apply
  // the backend default and could overwrite an explicit user choice.
  const loadOptions = useCallback(async (typeId: string, chosenTemplateId: string) => {
    if (!typeId || !selectedHouseId) {
      optionsRequestId.current += 1;
      setTemplates([]);
      setTemplateId("");
      setFields([]);
      setRequiredImageKeys([]);
      setValues({});
      setFieldErrors({});
      setPreviewHtml("");
      resetDraft();
      return;
    }
    const requestId = ++optionsRequestId.current;
    setSchemaLoading(true);
    setErrorMessage("");
    setSuccessMessage("");
    setFieldErrors({});
    const params: Record<string, number> = { document_type_id: Number(typeId) };
    if (chosenTemplateId) params.template_id = Number(chosenTemplateId);
    try {
      const response = await apiClient.get("v1/documents/generation-options", {
        params,
        headers,
      });
      if (optionsRequestId.current !== requestId) return;
      const options = response.data.data as GenerationOptions;
      const schemaFields = Array.isArray(options.fields) ? options.fields : [];
      setTemplates(Array.isArray(options.templates) ? options.templates : []);
      // Only auto-select the backend default while the user has not chosen.
      if (!chosenTemplateId && options.selected_template_id) {
        setTemplateId(String(options.selected_template_id));
      }
      setFields(schemaFields);
      setRequiredImageKeys(Array.isArray(options.required_image_keys) ? options.required_image_keys : []);
      const initial: Record<string, string> = {};
      for (const field of schemaFields) {
        // Image sources are private files, not document_data text values.
        if (field.readonly || isImageField(field)) continue;
        initial[field.key] = field.default || "";
        if (field.source === "document.document_date" || field.key === "document_date") {
          initial[field.key] = todayInBangladesh();
        }
      }
      setValues(initial);
      setPreviewHtml("");
      resetDraft();
    } catch (error: unknown) {
      if (optionsRequestId.current === requestId) {
        setErrorMessage(localizedError(error, "document_create.load_error"));
      }
    } finally {
      if (optionsRequestId.current === requestId) setSchemaLoading(false);
    }
  }, [headers, selectedHouseId, localizedError, resetDraft]);

  useEffect(() => {
    if (!selectedTypeId || !selectedHouseId) {
      void loadOptions("", "");
      return;
    }
    void loadOptions(selectedTypeId, "");
  }, [selectedTypeId, selectedHouseId, loadOptions]);

  useEffect(() => {
    if (employeeQuery.trim().length < 2 || !selectedHouseId) {
      setEmployeeResults([]);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      apiClient.get("v1/documents/employees/search", {
        params: { q: employeeQuery.trim(), limit: 15 },
        headers,
      }).then((response) => {
        if (active) setEmployeeResults(response.data.data);
      }).catch((error: unknown) => {
        if (active) setErrorMessage(localizedError(error, "document_create.employee_search_error"));
      });
    }, 300);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [employeeQuery, headers, selectedHouseId, localizedError]);

  // The API rejects unknown and read-only keys, and image fields resolve from
  // their private file endpoint instead of document_data.
  const editableDocumentData = useCallback(() => {
    const allowed = new Set(
      fields.filter((field) => !field.readonly && !isImageField(field)).map((field) => field.key),
    );
    return Object.fromEntries(Object.entries(values).filter(([key]) => allowed.has(key)));
  }, [fields, values]);

  const requestPreview = useCallback(async () => {
    if (!templateId || !selectedHouseId || schemaLoading) {
      setPreviewHtml("");
      return;
    }
    const requestId = ++previewRequestId.current;
    setPreviewLoading(true);
    setPreviewError("");
    try {
      const response = await apiClient.post("v1/documents/render/preview", {
        template_id: Number(templateId),
        employee_id: employee?.id || null,
        document_id: draftIdRef.current || undefined,
        document_data: editableDocumentData(),
      }, { headers });
      if (previewRequestId.current === requestId) {
        setPreviewHtml(response.data.data.html);
      }
    } catch (error: unknown) {
      if (previewRequestId.current === requestId) {
        setPreviewError(localizedError(error, "document_create.preview_error"));
      }
    } finally {
      if (previewRequestId.current === requestId) setPreviewLoading(false);
    }
  }, [editableDocumentData, employee, headers, localizedError, schemaLoading, selectedHouseId, templateId]);

  useEffect(() => {
    if (!templateId || schemaLoading) return;
    const timer = window.setTimeout(() => void requestPreview(), 500);
    return () => window.clearTimeout(timer);
  }, [requestPreview, schemaLoading, templateId]);

  const clearEmployeeValues = useCallback(() => {
    setValues((current) => {
      const next = { ...current };
      for (const field of fields) {
        if (field.source?.startsWith("employee.") && !field.readonly) delete next[field.key];
      }
      return next;
    });
  }, [fields]);

  const chooseEmployee = async (item: EmployeeResult) => {
    resetDraft();
    setEmployee(item);
    setEmployeeQuery(item.employee_name || item.dms_code || "");
    setEmployeeResults([]);
    setFieldErrors({});
    setErrorMessage("");
    clearEmployeeValues();
    try {
      const response = await apiClient.get(`v1/documents/employees/${item.id}`, { headers });
      const employeeData = response.data.data as Record<string, unknown>;
      setValues((current) => {
        const next = { ...current };
        for (const field of fields) {
          if (!field.source?.startsWith("employee.") || field.readonly || isImageField(field)) continue;
          const key = field.source.slice("employee.".length);
          const employeeValue = employeeData[key];
          if (employeeValue !== null && employeeValue !== undefined && String(employeeValue).trim()) {
            next[field.key] = String(employeeValue);
          }
        }
        return next;
      });
    } catch (error: unknown) {
      setErrorMessage(localizedError(error, "document_create.employee_search_error"));
    }
  };

  const createDraftOnce = useCallback(async (): Promise<number | null> => {
    if (draftIdRef.current !== null) return draftIdRef.current;
    if (draftPromiseRef.current) return draftPromiseRef.current;
    if (!templateId) {
      setErrorMessage(t("document_create.select_template"));
      return null;
    }
    const epoch = draftEpochRef.current;
    const payload = {
      template_id: Number(templateId),
      employee_id: employee?.id || null,
      document_data: editableDocumentData(),
    };
    const promise = apiClient.post("v1/documents", payload, { headers })
      .then((response) => {
        const id = response.data.data.id as number;
        if (epoch !== draftEpochRef.current) return null;
        draftIdRef.current = id;
        return id;
      })
      .catch((error: unknown) => {
        if (epoch === draftEpochRef.current) {
          reportApiError(error, "document_create.save_error");
        }
        return null;
      })
      .finally(() => {
        if (draftPromiseRef.current === promise) draftPromiseRef.current = null;
      });
    draftPromiseRef.current = promise;
    return promise;
  }, [editableDocumentData, employee, headers, reportApiError, t, templateId]);

  const persistDraft = async (): Promise<number | null> => {
    if (!templateId) {
      setErrorMessage(t("document_create.select_template"));
      return null;
    }
    const payload = {
      template_id: Number(templateId),
      employee_id: employee?.id || null,
      document_data: editableDocumentData(),
    };
    try {
      if (draftIdRef.current !== null) {
        await apiClient.patch(`v1/documents/${draftIdRef.current}`, payload, { headers });
        return draftIdRef.current;
      }
      return await createDraftOnce();
    } catch (error: unknown) {
      reportApiError(error, "document_create.save_error");
      return null;
    }
  };

  const saveDraft = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    setErrorMessage("");
    setFieldErrors({});
    setSuccessMessage("");
    const id = await persistDraft();
    if (id !== null) setSuccessMessage(t("document_create.draft_saved"));
    setSaving(false);
  };

  const uploadImage = async (field: VariableField, file: File) => {
    if (!file.type.startsWith("image/")) {
      setFieldErrors((current) => ({
        ...current,
        [field.key]: t("document_create.upload_invalid_type"),
      }));
      return;
    }
    if (!employee) {
      setFieldErrors((current) => ({
        ...current,
        employee_id: t("document_create.field_error.employee"),
      }));
      setErrorMessage(t("document_create.employee_required"));
      return;
    }
    const epoch = draftEpochRef.current;
    setUploadingKey(field.key);
    setErrorMessage("");
    setFieldErrors((current) => {
      const next = { ...current };
      delete next[field.key];
      delete next.employee_id;
      return next;
    });
    try {
      const id = await createDraftOnce();
      if (id === null || epoch !== draftEpochRef.current) return;
      const formData = new FormData();
      formData.append("document_id", String(id));
      formData.append("input_key", field.key);
      formData.append("upload", file);
      const uploadResponse = await apiClient.post("v1/documents/upload-input", formData, { headers });
      if (epoch !== draftEpochRef.current) return;
      const uploadData = uploadResponse.data.data as { download_url: string };
      const response = await apiClient.get(apiPathFromDownloadUrl(uploadData.download_url), {
        headers,
        responseType: "blob",
      });
      if (epoch !== draftEpochRef.current) return;
      const objectUrl = window.URL.createObjectURL(response.data);
      if (epoch !== draftEpochRef.current) {
        window.URL.revokeObjectURL(objectUrl);
        return;
      }
      const previousUrl = uploadedUrlsRef.current[field.key];
      if (previousUrl) window.URL.revokeObjectURL(previousUrl);
      uploadedUrlsRef.current = { ...uploadedUrlsRef.current, [field.key]: objectUrl };
      setUploadedImages((current) => ({
        ...current,
        [field.key]: { url: objectUrl, fileName: file.name, documentId: id },
      }));
      if (epoch === draftEpochRef.current) void requestPreview();
    } catch (error: unknown) {
      if (epoch === draftEpochRef.current) {
        reportApiError(error, isUserUploadKey(field.key)
          ? "document_create.user_upload_error"
          : "document_create.upload_error");
      }
    } finally {
      if (epoch === draftEpochRef.current) setUploadingKey(null);
    }
  };

  const removeUpload = async (fieldKey: string) => {
    const upload = uploadedImages[fieldKey];
    if (!upload || removingKey === fieldKey) return;
    setErrorMessage("");
    setFieldErrors((current) => {
      const next = { ...current };
      delete next[fieldKey];
      return next;
    });
    setRemovingKey(fieldKey);
    try {
      await apiClient.delete(
        `v1/documents/${upload.documentId}/inputs/${encodeURIComponent(fieldKey)}`,
        { headers },
      );
    } catch (error: unknown) {
      // Keep the preview and the Remove control until the server row is invalidated.
      reportApiError(error, "document_create.upload_error");
      return;
    } finally {
      setRemovingKey(null);
    }
    const previousUrl = uploadedUrlsRef.current[fieldKey];
    if (previousUrl) window.URL.revokeObjectURL(previousUrl);
    const nextUrls = { ...uploadedUrlsRef.current };
    delete nextUrls[fieldKey];
    uploadedUrlsRef.current = nextUrls;
    setUploadedImages((current) => {
      const next = { ...current };
      delete next[fieldKey];
      return next;
    });
    void requestPreview();
  };

  const validateForGeneration = async (): Promise<boolean> => {
    if (!templateId) {
      setErrorMessage(t("document_create.select_template"));
      return false;
    }
    if (!employee) {
      setFieldErrors((current) => ({
        ...current,
        employee_id: t("document_create.field_error.employee"),
      }));
      setErrorMessage(t("document_create.employee_required"));
      return false;
    }
    setErrorMessage("");
    setFieldErrors({});
    try {
      // Uploaded pages live on the private draft, so validation needs its id.
      const draftId = await createDraftOnce();
      if (draftId === null) return false;
      await apiClient.post("v1/documents/validate", {
        template_id: Number(templateId),
        employee_id: employee.id,
        document_id: draftId,
        document_data: editableDocumentData(),
      }, { headers });
      return true;
    } catch (error: unknown) {
      reportApiError(error, "document_create.validate_error");
      return false;
    }
  };

  const downloadGeneratedVersion = async (documentId: number, versionNumber: number) => {
    setDownloadError("");
    try {
      const response = await apiClient.get(
        `v1/documents/${documentId}/versions/${versionNumber}/download`,
        { headers, responseType: "blob" },
      );
      const url = window.URL.createObjectURL(response.data);
      const anchor = window.document.createElement("a");
      anchor.href = url;
      anchor.download = `document-${documentId}-v${versionNumber}.pdf`;
      anchor.click();
      window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
      setDownloadTarget(null);
    } catch (error: unknown) {
      setDownloadTarget({ documentId, versionNumber });
      setDownloadError(localizedError(error, "document_create.download_error"));
    }
  };

  const generate = async () => {
    if (!selectedHouseId) {
      setErrorMessage(t("document_create.select_house"));
      return;
    }
    setGenerating(true);
    setErrorMessage("");
    setSuccessMessage("");
    setFieldErrors({});
    try {
      if (!await validateForGeneration()) return;
      const id = await persistDraft();
      if (id === null) return;
      const response = await apiClient.post(`v1/documents/${id}/generate`, {}, { headers });
      const versionNumber = response.data.data.version.version_number as number;
      setSuccessMessage(t("document_create.generate_success"));
      if (canDownload) {
        setDownloadTarget({ documentId: id, versionNumber });
        await downloadGeneratedVersion(id, versionNumber);
      }
    } catch (error: unknown) {
      reportApiError(error, "document_create.generate_error");
    } finally {
      setGenerating(false);
    }
  };

  const displayLabel = (field: VariableField) => {
    const localized = language === "bn" ? field.label_bn || field.label : field.label;
    if (localized) return localized;
    return isUserUploadKey(field.key)
      ? `${t("document_create.user_upload_label")} · ${field.key}`
      : field.key;
  };
  const noPublishedTemplate = Boolean(selectedTypeId) && !loading && !schemaLoading && templates.length === 0;
  const textFields = fields.filter((field) => !isImageField(field) && !field.readonly);
  const uploadImageFields = fields.filter((field) => isImageField(field) && isUserUploadKey(field.key));
  const autoImageFields = fields.filter((field) => isImageField(field) && !isUserUploadKey(field.key));
  const visibleFields = textFields.length > 0 || uploadImageFields.length > 0 || autoImageFields.length > 0;

  if (!authLoading && !canCreate) return <AccessDenied />;

  return (
    <div className="flex min-w-0 flex-col gap-4 lg:h-[calc(100vh-9rem)]">
      <header className="shrink-0 border-b border-gray-200 pb-4 dark:border-slate-700">
        <nav aria-label={t("document_create.breadcrumb_label")} className="-mt-1 mb-3 text-[13px]">
          <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
            <li>
              <Link href="/" className="inline-flex cursor-pointer items-center gap-1.5 transition-colors hover:text-gray-700 dark:hover:text-gray-200">
                <Home aria-hidden="true" className="size-4" />
                {t("document_create.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
            <li>
              <Link href="/documents" className="cursor-pointer transition-colors hover:text-gray-700 dark:hover:text-gray-200">
                {t("nav.document_history")}
              </Link>
            </li>
            <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">{t("document_create.title")}</li>
          </ol>
        </nav>
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
            <FilePlus2 aria-hidden="true" className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-semibold text-gray-900 dark:text-gray-100">{t("document_create.title")}</h1>
              <PageGuideModal pageKey="document_create" />
            </div>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("document_create.subtitle")}</p>
          </div>
        </div>
      </header>

      {!selectedHouseId && <p role="alert" className="shrink-0 rounded-xl bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">{t("document_create.select_house")}</p>}
      {errorMessage && <p role="alert" className="shrink-0 rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">{errorMessage}</p>}
      {successMessage && <p role="status" className="shrink-0 rounded-xl bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">{successMessage}</p>}
      {downloadError && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          <span>{downloadError}</span>
          {downloadTarget && (
            <button
              type="button"
              onClick={() => void downloadGeneratedVersion(downloadTarget.documentId, downloadTarget.versionNumber)}
              className="min-h-11 cursor-pointer rounded-lg px-3 font-semibold underline"
            >
              {t("document_create.retry_download")}
            </button>
          )}
        </div>
      )}

      <div className="grid min-w-0 grid-cols-1 gap-4 lg:flex lg:min-h-0 lg:flex-1 lg:gap-5">
        <form onSubmit={saveDraft} className="order-2 flex min-w-0 flex-col gap-4 rounded-2xl border border-gray-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900 sm:p-5 lg:order-2 lg:w-[400px] lg:shrink-0 lg:overflow-y-auto xl:w-[420px]">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("document_create.options")}</h2>

          <div className="flex flex-col gap-4">
            <div className="space-y-1.5">
              <EntitySelector
                label={t("document_create.house")}
                items={houseItems}
                selectedIds={selectedHouseId ? [selectedHouseId] : []}
                onChange={(ids) => {
                  const value = Number(ids[0]);
                  if (ids.length > 0 && Number.isFinite(value)) void changeHouse(value);
                }}
                single
                closeOnSelect
                showSelectAll={false}
                portal
                disabled={houseLoading || !canCreate}
                placeholder={t("document_create.select_house")}
                searchPlaceholder={t("document_create.house_search")}
                emptyMessage={houseLoading ? t("document_create.loading_houses") : t("document_create.house_no_results")}
                noResultsMessage={t("document_create.house_no_results")}
                selectedLabel={t("document_create.house_selected")}
                selectAllLabel={t("common.select_all")}
                clearLabel={t("common.clear")}
              />
              <p className="text-[11px] font-normal text-gray-500 dark:text-gray-400">{t("document_create.house_hint")}</p>
              {selectedHouseId && (
                <p className="text-[11px] font-normal text-gray-500 dark:text-gray-400">{t("document_create.house_change_hint")}</p>
              )}
            </div>
            <label className="space-y-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("document_create.document_type")}
              <select
                value={selectedTypeId}
                onChange={(event) => {
                  setSelectedTypeId(event.target.value);
                  setTemplateId("");
                  setFieldErrors({});
                }}
                disabled={loading || !types.length}
                className={`${fieldClass} cursor-pointer disabled:cursor-not-allowed`}
              >
                <option value="">{t("document_create.choose_type")}</option>
                {types.map((type) => <option key={type.id} value={type.id}>{language === "bn" ? type.name_bn || type.name : type.name}</option>)}
              </select>
            </label>
            <label className="space-y-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("document_create.template")}
              <select
                value={templateId}
                onChange={(event) => {
                  const nextTemplateId = event.target.value;
                  setTemplateId(nextTemplateId);
                  setFieldErrors({});
                  resetDraft();
                  void loadOptions(selectedTypeId, nextTemplateId);
                }}
                disabled={schemaLoading || !templates.length}
                className={`${fieldClass} cursor-pointer disabled:cursor-not-allowed`}
              >
                <option value="">{t("document_create.choose_template")}</option>
                {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
              </select>
            </label>
            {noPublishedTemplate && (
              <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{t("document_create.preview_no_template")}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="document-employee-search" className="text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("document_create.employee")}<span className="ml-1 text-red-500">*</span>
            </label>
            <div className="relative">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-gray-400" />
              <input
                id="document-employee-search"
                type="search"
                value={employeeQuery}
                onChange={(event) => {
                  setEmployeeQuery(event.target.value);
                  setEmployee(null);
                  setFieldErrors((current) => {
                    const next = { ...current };
                    delete next.employee_id;
                    return next;
                  });
                  clearEmployeeValues();
                  resetDraft();
                }}
                placeholder={t("document_create.employee_search")}
                aria-invalid={Boolean(fieldErrors.employee_id)}
                className={`${fieldClass} cursor-text pl-10 ${fieldErrors.employee_id ? "border-red-500" : ""}`}
              />
            </div>
            {employeeResults.length > 0 && (
              <div className="max-h-56 overflow-y-auto rounded-xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-900">
                {employeeResults.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => void chooseEmployee(item)}
                    className="flex min-h-11 w-full cursor-pointer flex-col items-start border-b border-gray-100 px-3 py-2 text-left last:border-0 hover:bg-gray-50 dark:border-slate-800 dark:hover:bg-slate-800"
                  >
                    <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{item.employee_name || item.dms_code || `#${item.id}`}</span>
                    <span className="text-[11px] text-gray-500 dark:text-gray-400">{[item.dms_code, item.itop_number, item.employee_type?.toUpperCase()].filter(Boolean).join(" · ")}</span>
                  </button>
                ))}
              </div>
            )}
            {employee && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sky-50 px-3 py-2 text-sm text-sky-800 dark:bg-sky-950/30 dark:text-sky-200">
                <span>{employee.employee_name} · {employee.dms_code || employee.employee_id}</span>
                <button
                  type="button"
                  onClick={() => {
                    setEmployee(null);
                    setEmployeeQuery("");
                    clearEmployeeValues();
                    resetDraft();
                  }}
                  className="min-h-11 cursor-pointer px-2 text-xs font-semibold"
                >
                  {t("document_create.clear_employee")}
                </button>
              </div>
            )}
            {fieldErrors.employee_id && <p className="text-xs text-red-600 dark:text-red-400">{fieldErrors.employee_id}</p>}
          </div>

          {schemaLoading ? (
            <div className="flex animate-pulse flex-col gap-3 motion-reduce:animate-none">
              {Array.from({ length: 5 }).map((_, index) => <div key={index} className="h-11 rounded-xl bg-gray-100 dark:bg-slate-800" />)}
            </div>
          ) : visibleFields ? (
            <div className="flex flex-col gap-4">
              {textFields.map((field) => (
                <div key={field.key} className="space-y-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
                  <label htmlFor={`document-field-${field.key}`}>
                    {displayLabel(field)}{field.required && <span className="ml-1 text-red-500">*</span>}
                  </label>
                  {field.type === "select" ? (
                    <select
                      id={`document-field-${field.key}`}
                      required={field.required}
                      value={values[field.key] || ""}
                      aria-invalid={Boolean(fieldErrors[field.key])}
                      onChange={(event) => {
                        setValues((current) => ({ ...current, [field.key]: event.target.value }));
                        setFieldErrors((current) => {
                          const next = { ...current };
                          delete next[field.key];
                          return next;
                        });
                      }}
                      className={`${fieldClass} cursor-pointer ${fieldErrors[field.key] ? "border-red-500" : ""}`}
                    >
                      <option value="">{t("document_create.choose_value")}</option>
                      {(field.options || []).map((option) => <option key={option} value={option}>{option}</option>)}
                    </select>
                  ) : (
                    <input
                      id={`document-field-${field.key}`}
                      type={field.type === "date" ? "date" : field.type === "number" ? "number" : "text"}
                      required={field.required}
                      value={values[field.key] || ""}
                      aria-invalid={Boolean(fieldErrors[field.key])}
                      onChange={(event) => {
                        setValues((current) => ({ ...current, [field.key]: event.target.value }));
                        setFieldErrors((current) => {
                          const next = { ...current };
                          delete next[field.key];
                          return next;
                        });
                      }}
                      className={`${fieldClass} ${fieldErrors[field.key] ? "border-red-500" : ""}`}
                    />
                  )}
                  {field.source?.startsWith("employee.") && <span className="block text-[11px] font-normal text-gray-500 dark:text-gray-400">{t("document_create.employee_autofill_hint")}</span>}
                  {fieldErrors[field.key] && <p className="text-xs text-red-600 dark:text-red-400">{fieldErrors[field.key]}</p>}
                </div>
              ))}

              {autoImageFields.map((field) => (
                <div key={field.key} className="space-y-1 rounded-xl border border-dashed border-gray-200 bg-gray-50 p-3 text-sm dark:border-slate-700 dark:bg-slate-800/40">
                  <p className="font-medium text-gray-700 dark:text-gray-200">{displayLabel(field)}</p>
                  <p className="text-[11px] font-normal text-gray-500 dark:text-gray-400">{t("document_create.nid_autofill_hint")}</p>
                </div>
              ))}

              {uploadImageFields.map((field) => {
                const upload = uploadedImages[field.key];
                const isRequired = field.required || requiredImageKeys.includes(field.key);
                const fileInputId = `document-image-${field.key}`;
                const uploadDisabled = !employee || uploadingKey !== null || removingKey === field.key;
                return (
                  <div key={field.key} className="space-y-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
                    <span>{displayLabel(field)}{isRequired && <span className="ml-1 text-red-500">*</span>}</span>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative inline-flex">
                        <input
                          id={fileInputId}
                          type="file"
                          accept="image/*"
                          disabled={uploadDisabled}
                          aria-label={displayLabel(field)}
                          aria-invalid={Boolean(fieldErrors[field.key])}
                          className="peer absolute inset-0 z-10 min-h-11 w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            if (file) void uploadImage(field, file);
                          }}
                        />
                        <span
                          aria-hidden="true"
                          className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-gray-200 px-3 text-xs font-semibold hover:bg-gray-50 peer-focus-visible:ring-2 peer-focus-visible:ring-primary-500/50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
                        >
                          <ImageUp aria-hidden="true" className="size-4" />
                          {uploadingKey === field.key
                            ? t("document_create.uploading")
                            : upload
                              ? t("document_create.upload_replace")
                              : t("document_create.upload_choose")}
                        </span>
                      </div>
                      {upload && (
                        <button
                          type="button"
                          onClick={() => void removeUpload(field.key)}
                          disabled={removingKey === field.key}
                          className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950/30"
                        >
                          <Trash2 aria-hidden="true" className="size-4" />
                          {t("document_create.upload_remove")}
                        </button>
                      )}
                    </div>
                    {upload ? (
                      <div className="flex items-center gap-3 rounded-xl border border-gray-200 p-2 dark:border-slate-700">
                        {/* Private object URL from an authenticated blob fetch; next/image cannot optimize it. */}
                        {/* eslint-disable-next-line @next/next/no-img-element -- authenticated blob preview cannot use the image optimizer */}
                        <img src={upload.url} alt={displayLabel(field)} className="size-14 shrink-0 rounded-lg border border-gray-100 object-cover dark:border-slate-800" />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-gray-800 dark:text-gray-200">{upload.fileName}</p>
                          <p className="text-[11px] font-normal text-gray-500 dark:text-gray-400">{t("document_create.upload_private_hint")}</p>
                        </div>
                      </div>
                    ) : (
                      <p className="text-[11px] font-normal text-gray-500 dark:text-gray-400">{t("document_create.user_upload_hint")}</p>
                    )}
                    {fieldErrors[field.key] && <p className="text-xs text-red-600 dark:text-red-400">{fieldErrors[field.key]}</p>}
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2 border-t border-gray-100 pt-4 dark:border-slate-800">
            <button type="submit" disabled={saving || generating || schemaLoading || !templateId || !selectedHouseId} className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800">
              <RefreshCw aria-hidden="true" className={`size-4 ${saving ? "animate-spin" : ""}`} />
              {saving ? t("document_create.saving") : t("document_create.save_draft")}
            </button>
            <button type="button" onClick={() => void generate()} disabled={saving || generating || schemaLoading || !templateId || !selectedHouseId} className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50">
              <Download aria-hidden="true" className="size-4" />
              {generating ? t("document_create.generating") : t("document_create.generate")}
            </button>
          </div>
        </form>

        <section className="order-1 flex h-[560px] min-w-0 flex-col overflow-hidden rounded-2xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-900 lg:order-1 lg:h-full lg:min-h-0 lg:flex-1">
          <div className="flex min-h-14 shrink-0 items-center justify-between gap-3 border-b border-gray-100 px-4 dark:border-slate-800">
            <h2 className="font-semibold text-gray-900 dark:text-gray-100">{t("document_create.preview")}</h2>
            <span className="text-xs text-gray-500 dark:text-gray-400">{previewLoading ? t("document_create.refreshing_preview") : t("document_create.auto_preview")}</span>
          </div>
          {previewError ? (
            <p role="alert" className="p-6 text-sm text-red-700 dark:text-red-300">{previewError}</p>
          ) : previewHtml ? (
            <iframe title={t("document_create.preview")} srcDoc={previewHtml} sandbox="" className="min-h-0 w-full flex-1 bg-white" />
          ) : loading || schemaLoading ? (
            <div className="flex animate-pulse flex-col gap-4 p-8 motion-reduce:animate-none">
              <div className="mx-auto h-5 w-2/3 rounded bg-gray-200 dark:bg-slate-700" />
              <div className="h-3 w-full rounded bg-gray-100 dark:bg-slate-800" />
              <div className="h-3 w-11/12 rounded bg-gray-100 dark:bg-slate-800" />
              <div className="h-3 w-4/5 rounded bg-gray-100 dark:bg-slate-800" />
              <div className="h-32 w-full rounded bg-gray-100 dark:bg-slate-800" />
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-gray-500 dark:text-gray-400">
              {noPublishedTemplate ? t("document_create.preview_no_template") : t("document_create.preview_empty")}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
