"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronRight,
  Download,
  FilePlus2,
  FileText,
  Home,
  ImagePlus,
  Loader2,
  Printer,
  Save,
} from "lucide-react";
import PageGuideModal from "@/components/PageGuideModal";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { RichTextEditor } from "@/components/ui/RichTextEditor";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";
import { getDocumentErrorMessage } from "@/lib/documents";

type PageType = "static_image" | "employee_document" | "designed_letter";

interface DocumentType {
  id: number;
  name: string;
  name_bn: string | null;
}

interface PagedTemplate {
  id: number;
  name: string;
  pages_count: number;
}

interface TemplatePage {
  id?: number;
  page_order: number;
  orientation: string;
  margin_type: string;
  page_type: PageType;
  config: Record<string, unknown>;
}

interface PreviewPage extends TemplatePage {
  html: string;
  warnings: { page_order: number; code: string; message: string }[];
}

interface PreviewResult {
  document_html: string;
  page_count: number;
  pages: PreviewPage[];
  warnings: { page_order: number; code: string; message: string }[];
}

interface EmployeeResult {
  id: number;
  employee_name: string | null;
  dms_code: string | null;
  employee_type: string | null;
}

interface GeneratedDocument {
  id: number;
  document_number: string;
  employee_id: number | null;
  pages: PreviewPage[];
  warnings: { page_order: number; code: string; message: string }[];
}

const fieldClass =
  "min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function todayInBangladesh(): string {
  return new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export default function GeneratePagedDocumentPage() {
  const { t, language } = useLanguage();
  const { hasPermission, loading: authLoading, selectedHouse } = useAuth();
  const selectedHouseId = selectedHouse?.id;
  const canCreate = hasPermission("documents.create");
  const canGenerate = hasPermission("documents.generate");
  const canDownload = hasPermission("documents.download");
  const headers = useMemo<Record<string, string>>(() => {
    const result: Record<string, string> = {};
    if (selectedHouseId) result["X-House-ID"] = String(selectedHouseId);
    return result;
  }, [selectedHouseId]);

  const [types, setTypes] = useState<DocumentType[]>([]);
  const [typeId, setTypeId] = useState("");
  const [templates, setTemplates] = useState<PagedTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [templatePages, setTemplatePages] = useState<TemplatePage[]>([]);
  const [employeeQuery, setEmployeeQuery] = useState("");
  const [employeeResults, setEmployeeResults] = useState<EmployeeResult[]>([]);
  const [employee, setEmployee] = useState<EmployeeResult | null>(null);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [uploadingPage, setUploadingPage] = useState<number | null>(null);
  const [draftId, setDraftId] = useState<number | null>(null);
  const [generated, setGenerated] = useState<GeneratedDocument | null>(null);
  const [generatedVersion, setGeneratedVersion] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [successMessage, setSuccessMessage] = useState("");
  const [previewToken, setPreviewToken] = useState(0);
  const previewRequest = useRef(0);
  const documentDate = useRef(todayInBangladesh());

  useEffect(() => {
    if (authLoading || !canCreate || !selectedHouseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    apiClient.get("v1/documents/types", { params: { per_page: 100 }, headers })
      .then((response) => setTypes(response.data.data as DocumentType[]))
      .catch((error: unknown) => setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.load_error"))))
      .finally(() => setLoading(false));
  }, [authLoading, canCreate, headers, selectedHouseId, t]);

  const loadTemplates = useCallback(async (documentTypeId: string) => {
    setTemplates([]);
    setTemplateId("");
    setTemplatePages([]);
    setPreview(null);
    if (!documentTypeId || !selectedHouseId) return;
    setOptionsLoading(true);
    try {
      const response = await apiClient.get("v1/documents/studio/templates", {
        params: { document_type_id: Number(documentTypeId), per_page: 100 },
        headers,
      });
      setTemplates(response.data.data as PagedTemplate[]);
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.load_error")));
    } finally {
      setOptionsLoading(false);
    }
  }, [headers, selectedHouseId, t]);

  useEffect(() => {
    void loadTemplates(typeId);
  }, [loadTemplates, typeId]);

  const loadTemplate = useCallback(async (id: string) => {
    setTemplatePages([]);
    setPreview(null);
    setOverrides({});
    setDraftId(null);
    setGenerated(null);
    if (!id) return;
    setOptionsLoading(true);
    try {
      const response = await apiClient.get(`v1/documents/studio/templates/${id}`, { headers });
      setTemplatePages(response.data.data.pages as TemplatePage[]);
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.load_error")));
    } finally {
      setOptionsLoading(false);
    }
  }, [headers, t]);

  useEffect(() => {
    void loadTemplate(templateId);
  }, [loadTemplate, templateId]);

  useEffect(() => {
    setDraftId(null);
    setGenerated(null);
  }, [employee?.id, templateId]);

  useEffect(() => {
    if (employeeQuery.trim().length < 2 || !selectedHouseId) {
      setEmployeeResults([]);
      return;
    }
    const timer = window.setTimeout(() => {
      apiClient.get("v1/documents/employees/search", {
        params: { q: employeeQuery.trim(), limit: 10 },
        headers,
      })
        .then((response) => setEmployeeResults(response.data.data as EmployeeResult[]))
        .catch(() => setEmployeeResults([]));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [employeeQuery, headers, selectedHouseId]);

  useEffect(() => {
    if (!templateId || templatePages.length === 0 || !selectedHouseId) return;
    const requestId = ++previewRequest.current;
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      apiClient.post(
        `v1/documents/studio/templates/${templateId}/preview`,
        {
          employee_id: employee?.id ?? null,
          document_date: documentDate.current,
          html_overrides: overrides,
        },
        { headers },
      )
        .then((response) => {
          if (requestId !== previewRequest.current) return;
          setPreview(response.data.data as PreviewResult);
        })
        .catch((error: unknown) => {
          if (requestId !== previewRequest.current) return;
          setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.preview_error")));
        })
        .finally(() => {
          if (requestId === previewRequest.current) setPreviewLoading(false);
        });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [employee?.id, headers, overrides, previewToken, selectedHouseId, t, templateId, templatePages.length]);

  const warnings = preview?.warnings ?? [];
  const blockingWarnings = warnings.filter((warning) => warning.code.endsWith("_MISSING"));
  const canPreview = Boolean(templateId && templatePages.length > 0 && selectedHouseId);

  const ensureDraft = useCallback(async (): Promise<number | null> => {
    if (!templateId || !employee) {
      setErrorMessage(t("document_pages_create.needs_employee"));
      return null;
    }
    try {
      if (draftId !== null) {
        await apiClient.patch(
          `v1/documents/studio/documents/${draftId}`,
          { employee_id: employee.id, html_overrides: overrides, document_date: documentDate.current },
          { headers },
        );
        return draftId;
      }
      const response = await apiClient.post(
        "v1/documents/studio/documents",
        {
          template_id: Number(templateId),
          employee_id: employee.id,
          document_date: documentDate.current,
          html_overrides: overrides,
        },
        { headers },
      );
      const id = Number(response.data?.data?.id);
      if (Number.isFinite(id) && id > 0) {
        setDraftId(id);
        return id;
      }
      return null;
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.save_error")));
      return null;
    }
  }, [draftId, employee, headers, overrides, t, templateId]);

  const saveDraft = async () => {
    if (saving) return;
    setSaving(true);
    setErrorMessage("");
    setSuccessMessage("");
    const id = await ensureDraft();
    if (id !== null) setSuccessMessage(t("document_pages_create.draft_saved"));
    setSaving(false);
  };

  const uploadStaticImage = async (pageOrder: number, file: File) => {
    setUploadingPage(pageOrder);
    setErrorMessage("");
    try {
      const id = await ensureDraft();
      if (id === null) return;
      const body = new FormData();
      body.append("file", file);
      await apiClient.post(
        `v1/documents/studio/documents/${id}/pages/${pageOrder}/image`,
        body,
        { headers },
      );
      setPreviewToken((value) => value + 1);
      setSuccessMessage(t("document_pages_create.image_uploaded"));
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.upload_error")));
    } finally {
      setUploadingPage(null);
    }
  };

  const generate = async () => {
    if (generating) return;
    setGenerating(true);
    setErrorMessage("");
    setSuccessMessage("");
    try {
      const id = await ensureDraft();
      if (id === null) return;
      const response = await apiClient.post(
        `v1/documents/studio/documents/${id}/generate`,
        {},
        { headers },
      );
      setSuccessMessage(t("document_pages_create.generate_success"));
      const details = await apiClient.get(`v1/documents/studio/documents/${id}`, { headers });
      setGenerated(details.data.data as GeneratedDocument);
      const version = Number(response.data?.data?.version?.version_number);
      if (Number.isFinite(version) && version > 0) setGeneratedVersion(version);
      if (canDownload && Number.isFinite(version) && version > 0) {
        await downloadVersion(id, version);
      }
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.generate_error")));
    } finally {
      setGenerating(false);
    }
  };

  const downloadVersion = async (id: number, version: number) => {
    setDownloading(true);
    try {
      const response = await apiClient.get(
        `v1/documents/${id}/versions/${version}/download`,
        { headers, responseType: "blob" },
      );
      const url = window.URL.createObjectURL(response.data as Blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${generated?.document_number || "document"}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_create.download_error")));
    } finally {
      setDownloading(false);
    }
  };

  const printPreview = () => {
    if (!preview?.document_html) return;
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      setErrorMessage(t("document_pages_create.print_blocked"));
      return;
    }
    printWindow.document.open();
    printWindow.document.write(preview.document_html);
    printWindow.document.close();
    printWindow.focus();
    window.setTimeout(() => printWindow.print(), 300);
  };

  if (!authLoading && !canCreate) return <AccessDenied />;

  return (
    <div className="space-y-4">
      <nav aria-label={t("document_pages_create.breadcrumb_label")} className="text-[13px]">
        <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
          <li>
            <Link href="/" className="inline-flex min-h-11 items-center gap-1.5 hover:text-gray-700 dark:hover:text-gray-200">
              <Home aria-hidden="true" className="size-4" />
              {t("document_pages_create.breadcrumb_home")}
            </Link>
          </li>
          <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
          <li>{t("nav.documents")}</li>
          <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
          <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
            {t("document_pages_create.title")}
          </li>
        </ol>
      </nav>

      <header className="border-b border-gray-200 pb-4 dark:border-slate-700">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              <FilePlus2 aria-hidden="true" className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{t("document_pages_create.title")}</h1>
                <PageGuideModal pageKey="document_pages_create" />
              </div>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("document_pages_create.subtitle")}</p>
            </div>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            {canDownload && generated && generatedVersion !== null && (
              <button
                type="button"
                onClick={() => void downloadVersion(generated.id, generatedVersion)}
                disabled={downloading}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200"
              >
                {downloading ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <Download aria-hidden="true" className="size-4" />}
                {t("document_pages_create.download")}
              </button>
            )}
            <button
              type="button"
              onClick={printPreview}
              disabled={!preview?.document_html}
              className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200"
            >
              <Printer aria-hidden="true" className="size-4" />
              {t("document_pages_create.print")}
            </button>
            <button
              type="button"
              onClick={() => void saveDraft()}
              disabled={saving || !employee || !templateId}
              className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200"
            >
              {saving ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <Save aria-hidden="true" className="size-4" />}
              {saving ? t("document_pages_create.saving") : t("document_pages_create.save_draft")}
            </button>
            <button
              type="button"
              onClick={() => void generate()}
              disabled={generating || !employee || !templateId || blockingWarnings.length > 0 || !canGenerate}
              className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {generating ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <FileText aria-hidden="true" className="size-4" />}
              {generating ? t("document_pages_create.generating") : t("document_pages_create.generate")}
            </button>
          </div>
        </div>
      </header>

      {!selectedHouseId && <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">{t("document_pages_create.select_house")}</p>}
      {errorMessage && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">{errorMessage}</p>}
      {successMessage && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">{successMessage}</p>}

      <section className="rounded-2xl border border-gray-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
        <h2 className="mb-3 text-sm font-bold text-gray-900 dark:text-gray-100">{t("document_pages_create.options")}</h2>
        {loading ? (
          <div className="grid gap-3 sm:grid-cols-3">
            {Array.from({ length: 3 }).map((_, index) => <div key={index} className="h-12 animate-pulse rounded-xl bg-gray-100 dark:bg-slate-800" />)}
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
              {t("document_pages_create.document_type")}
              <select
                value={typeId}
                onChange={(event) => setTypeId(event.target.value)}
                className={fieldClass + " mt-1 cursor-pointer"}
              >
                <option value="">{t("document_pages_create.choose_type")}</option>
                {types.map((type) => (
                  <option key={type.id} value={type.id}>
                    {language === "bn" ? type.name_bn || type.name : type.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
              {t("document_pages_create.template")}
              <select
                value={templateId}
                onChange={(event) => setTemplateId(event.target.value)}
                disabled={optionsLoading || templates.length === 0}
                className={fieldClass + " mt-1 cursor-pointer"}
              >
                <option value="">{t("document_pages_create.choose_template")}</option>
                {templates.map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
              </select>
            </label>
            <div className="relative">
              <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                {t("document_pages_create.employee")}
                <input
                  type="search"
                  value={employeeQuery}
                  onChange={(event) => {
                    setEmployeeQuery(event.target.value);
                    if (employee) {
                      setEmployee(null);
                      setOverrides({});
                    }
                  }}
                  placeholder={t("document_pages_create.employee_search")}
                  className={fieldClass + " mt-1"}
                />
              </label>
              {employee && (
                <p className="mt-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  {employee.employee_name} · {employee.dms_code}
                </p>
              )}
              {employeeResults.length > 0 && (
                <ul className="absolute z-30 mt-1 max-h-56 w-full overflow-y-auto rounded-xl border border-gray-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-900">
                  {employeeResults.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setEmployee(item);
                          setEmployeeQuery(item.employee_name || "");
                          setEmployeeResults([]);
                          setOverrides({});
                        }}
                        className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-left text-xs hover:bg-gray-50 dark:hover:bg-slate-800"
                      >
                        <span className="font-medium text-gray-800 dark:text-gray-200">{item.employee_name}</span>
                        <span className="text-[11px] text-gray-500">{item.dms_code}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
        {!employee && <p className="mt-3 text-xs text-amber-700 dark:text-amber-300">{t("document_pages_create.needs_employee")}</p>}
        {!templateId && typeId && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">{t("document_pages_create.needs_template")}</p>}
      </section>

      {warnings.length > 0 && (
        <ul role="status" className="space-y-1 rounded-xl bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {warnings.map((warning, index) => (
            <li key={`${warning.page_order}-${index}`}>{t("document_pages_create.page")} {warning.page_order}: {warning.message}</li>
          ))}
        </ul>
      )}
      {blockingWarnings.length > 0 && (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">
          {t("document_pages_create.page_missing_image")}
        </p>
      )}

      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        <section className="min-w-0 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("document_pages_create.preview")}</h2>
            {previewLoading && <Loader2 aria-hidden="true" className="size-4 animate-spin text-gray-400" />}
          </div>
          <div className="overflow-hidden rounded-2xl border border-gray-200 bg-gray-100 p-2 dark:border-slate-700 dark:bg-slate-950 sm:p-4">
            {preview?.document_html ? (
              <iframe title={t("document_pages_create.preview")} srcDoc={preview.document_html} sandbox="" className="h-[72vh] w-full rounded-xl bg-white" />
            ) : (
              <div className="flex h-[60vh] items-center justify-center px-4 text-center text-sm text-gray-500 dark:text-gray-400">
                {canPreview ? t("document_pages_create.preview_loading") : t("document_pages_create.preview_empty")}
              </div>
            )}
          </div>
        </section>

        <aside className="space-y-3">
          <div className="rounded-2xl border border-gray-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
            <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("document_pages_create.page_editors")}</h2>
            <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">{t("document_pages_create.page_editors_hint")}</p>
          </div>
          {(preview?.pages ?? templatePages).map((page) => {
            const order = page.page_order;
            const pageWarnings = warnings.filter((warning) => warning.page_order === order);
            const resolvedHtml = text((page as PreviewPage).config?.html);
            return (
              <article key={order} className="space-y-2 rounded-2xl border border-gray-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-bold text-gray-800 dark:text-gray-200">
                    {t("document_pages_create.page")} {order} · {t(`document_pages_editor.type_${page.page_type}`)}
                  </h3>
                  <span className="rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-gray-600 dark:bg-slate-800 dark:text-gray-300">
                    {page.orientation} · {page.margin_type}
                  </span>
                </div>
                {pageWarnings.length > 0 && (
                  <p role="status" className="rounded-lg bg-amber-50 p-2 text-[11px] text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                    {pageWarnings.map((warning) => warning.message).join(" ")}
                  </p>
                )}
                {page.page_type === "static_image" && (
                  <label className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-gray-200 px-3 text-xs font-semibold text-gray-700 dark:border-slate-700 dark:text-gray-200 ${uploadingPage === order ? "cursor-not-allowed opacity-50" : ""}`}>
                    {uploadingPage === order ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <ImagePlus aria-hidden="true" className="size-4" />}
                    {t("document_pages_create.upload_image")}
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="sr-only"
                      disabled={uploadingPage === order || !employee}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void uploadStaticImage(order, file);
                        event.target.value = "";
                      }}
                    />
                  </label>
                )}
                {page.page_type === "designed_letter" && (
                  <RichTextEditor
                    key={`override-${order}`}
                    value={overrides[String(order)] ?? resolvedHtml}
                    onChange={(html: string) => setOverrides((current) => ({ ...current, [String(order)]: html }))}
                    disabled={!employee}
                    minHeight={180}
                    ariaLabel={`${t("document_pages_create.page")} ${order}`}
                  />
                )}
                {page.page_type === "employee_document" && (
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("document_pages_create.employee_document_hint")}
                  </p>
                )}
              </article>
            );
          })}
        </aside>
      </div>
    </div>
  );
}
