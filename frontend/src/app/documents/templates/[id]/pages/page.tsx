"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  FileText,
  Home,
  ImagePlus,
  Loader2,
  Plus,
  Save,
  Trash2,
} from "lucide-react";
import PageGuideModal from "@/components/PageGuideModal";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { RichTextEditor, type RichTextEditorHandle } from "@/components/ui/RichTextEditor";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";
import { getDocumentErrorMessage } from "@/lib/documents";

type PageType = "static_image" | "employee_document" | "designed_letter";
type Orientation = "portrait" | "landscape";
type MarginType = "none" | "narrow" | "normal";

interface StudioPage {
  id?: number;
  page_order: number;
  orientation: Orientation;
  margin_type: MarginType;
  page_type: PageType;
  config: Record<string, unknown>;
}

interface TemplateAsset {
  id: number;
  file_name: string;
  content_type: string;
}

interface StudioTemplate {
  id: number;
  name: string;
  scope: "global" | "house";
  is_active: boolean;
  description: string | null;
  pages: StudioPage[];
  assets: TemplateAsset[];
  latest_version: { version_number: number } | null;
}

interface Shortcode {
  key: string;
  label: string;
  label_bn: string;
}

interface PreviewPage {
  page_order: number;
  page_type: PageType;
  config: Record<string, unknown>;
  warnings: { page_order: number; code: string; message: string }[];
}

interface EmployeeResult {
  id: number;
  employee_name: string | null;
  dms_code: string | null;
  employee_type: string | null;
}

interface PreviewResult {
  document_html: string;
  pages: PreviewPage[];
  warnings: { page_order: number; code: string; message: string }[];
}

const fieldClass =
  "min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100";

const EMPLOYEE_DOC_TYPES = [
  "voter_id",
  "nid",
  "education_certificate",
  "experience_certificate",
  "driving_license",
  "bank_document",
  "appointment_letter",
  "medical_certificate",
  "resignation_letter",
  "other",
];

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number | "" {
  return typeof value === "number" ? value : "";
}

function parseTemplateId(value: string | string[] | undefined): number | null {
  const id = Number(Array.isArray(value) ? value[0] : value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function defaultPage(order: number): StudioPage {
  return {
    page_order: order,
    orientation: "portrait",
    margin_type: "normal",
    page_type: "designed_letter",
    config: { html: "" },
  };
}

export default function PagedTemplateEditorPage() {
  const { t, language } = useLanguage();
  const { user, hasPermission, loading: authLoading, selectedHouse } = useAuth();
  const params = useParams<{ id: string }>();
  const templateId = parseTemplateId(params.id);
  const canView = hasPermission("documents.templates.view");
  const canManage = hasPermission("documents.templates.manage");
  const isSuperAdmin = Boolean(
    user?.roles?.some((role) => {
      const name = role.name.toLowerCase();
      return name === "super admin" || name === "super_admin";
    }),
  );
  const headers = useMemo<Record<string, string>>(() => {
    const result: Record<string, string> = {};
    if (selectedHouse?.id) result["X-House-ID"] = String(selectedHouse.id);
    return result;
  }, [selectedHouse?.id]);

  const [template, setTemplate] = useState<StudioTemplate | null>(null);
  const [pages, setPages] = useState<StudioPage[]>([]);
  const [assets, setAssets] = useState<TemplateAsset[]>([]);
  const [shortcodes, setShortcodes] = useState<Shortcode[]>([]);
  const [selected, setSelected] = useState(0);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewEmployee, setPreviewEmployee] = useState<EmployeeResult | null>(null);
  const [employeeQuery, setEmployeeQuery] = useState("");
  const [employeeResults, setEmployeeResults] = useState<EmployeeResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [successMessage, setSuccessMessage] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);
  const editors = useRef<Record<number, RichTextEditorHandle | null>>({});
  const previewRequest = useRef(0);

  const load = useCallback(async () => {
    if (!templateId) {
      setLoading(false);
      setErrorMessage(t("document_pages_editor.load_error"));
      return;
    }
    setLoading(true);
    setErrorMessage("");
    try {
      const [templateResponse, shortcodeResponse] = await Promise.all([
        apiClient.get(`v1/documents/studio/templates/${templateId}`, { headers }),
        apiClient.get("v1/documents/studio/shortcodes", { headers }),
      ]);
      const data = templateResponse.data.data as StudioTemplate;
      setTemplate(data);
      setPages(data.pages);
      setAssets(data.assets || []);
      setSelected(0);
      setShortcodes(shortcodeResponse.data.data as Shortcode[]);
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_editor.load_error")));
    } finally {
      setLoading(false);
    }
  }, [headers, t, templateId]);

  useEffect(() => {
    if (authLoading || !canView) return;
    void load();
  }, [authLoading, canView, load]);

  useEffect(() => {
    if (employeeQuery.trim().length < 2 || !selectedHouse?.id) {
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
  }, [employeeQuery, headers, selectedHouse?.id]);

  // Server-rendered preview: the same renderer builds the PDF, so the A4 page
  // shown here is exactly what will be printed. Every page is sent as an
  // independent record; editing one never mutates another.
  useEffect(() => {
    if (!templateId || loading || pages.length === 0) return;
    const requestId = ++previewRequest.current;
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      apiClient.post(
        `v1/documents/studio/templates/${templateId}/preview`,
        {
          pages: pages.map((page) => ({
            page_type: page.page_type,
            orientation: page.orientation,
            margin_type: page.margin_type,
            config: page.config,
          })),
          employee_id: previewEmployee?.id ?? null,
        },
        { headers },
      )
        .then((response) => {
          if (requestId !== previewRequest.current) return;
          setPreview(response.data.data as PreviewResult);
          setPreviewError("");
        })
        .catch((error: unknown) => {
          if (requestId !== previewRequest.current) return;
          setPreviewError(getDocumentErrorMessage(error, t("document_pages_editor.preview_error")));
        })
        .finally(() => {
          if (requestId === previewRequest.current) setPreviewLoading(false);
        });
    }, 450);
    return () => window.clearTimeout(timer);
  }, [headers, loading, pages, previewEmployee?.id, refreshToken, t, templateId]);

  if (!authLoading && !canView) return <AccessDenied />;

  const globalReadOnly = template?.scope === "global" && !isSuperAdmin;
  const editable = canManage && !globalReadOnly && Boolean(selectedHouse?.id);
  const current = pages[selected] ?? pages[0];

  const updatePage = (index: number, patch: Partial<StudioPage>) => {
    setPages((currentPages) =>
      currentPages.map((page, pageIndex) =>
        pageIndex === index ? { ...page, ...patch } : page,
      ),
    );
  };

  const updateConfig = (index: number, patch: Record<string, unknown>) => {
    setPages((currentPages) =>
      currentPages.map((page, pageIndex) =>
        pageIndex === index
          ? { ...page, config: { ...page.config, ...patch } }
          : page,
      ),
    );
  };

  const addPage = () => {
    setPages((currentPages) => {
      const next = [...currentPages, defaultPage(currentPages.length + 1)];
      setSelected(next.length - 1);
      return next;
    });
  };

  const removePage = (index: number) => {
    if (pages.length <= 1) return;
    setPages((currentPages) =>
      currentPages
        .filter((_, pageIndex) => pageIndex !== index)
        .map((page, pageIndex) => ({ ...page, page_order: pageIndex + 1 })),
    );
    setSelected((currentIndex) => Math.max(0, Math.min(currentIndex, pages.length - 2)));
  };

  const movePage = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= pages.length) return;
    setPages((currentPages) => {
      const next = [...currentPages];
      [next[index], next[target]] = [next[target], next[index]];
      return next.map((page, pageIndex) => ({ ...page, page_order: pageIndex + 1 }));
    });
    setSelected(target);
  };

  const uploadAsset = async (file: File) => {
    if (!templateId || !editable) return;
    setUploading(true);
    setErrorMessage("");
    try {
      const body = new FormData();
      body.append("file", file);
      const response = await apiClient.post(
        `v1/documents/templates/${templateId}/assets`,
        body,
        { headers },
      );
      const asset = response.data.data as TemplateAsset;
      setAssets((currentAssets) => [...currentAssets, asset]);
      updateConfig(selected, { asset_id: asset.id });
      setRefreshToken((value) => value + 1);
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_editor.upload_error")));
    } finally {
      setUploading(false);
    }
  };

  const save = async () => {
    if (!templateId || !editable || saving) return;
    setSaving(true);
    setErrorMessage("");
    setSuccessMessage("");
    try {
      const response = await apiClient.put(
        `v1/documents/studio/templates/${templateId}/pages`,
        {
          pages: pages.map((page) => ({
            page_type: page.page_type,
            orientation: page.orientation,
            margin_type: page.margin_type,
            config: page.config,
          })),
        },
        { headers },
      );
      const data = response.data.data as StudioTemplate;
      setTemplate((currentTemplate) =>
        currentTemplate ? { ...currentTemplate, ...data } : data,
      );
      setPages(data.pages);
      setSelected((index) => Math.min(index, data.pages.length - 1));
      setSuccessMessage(t("document_pages_editor.saved"));
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_pages_editor.save_error")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <nav aria-label={t("document_pages_editor.breadcrumb_label")} className="text-[13px]">
        <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
          <li>
            <Link href="/" className="inline-flex min-h-11 items-center gap-1.5 hover:text-gray-700 dark:hover:text-gray-200">
              <Home aria-hidden="true" className="size-4" />
              {t("document_pages_editor.breadcrumb_home")}
            </Link>
          </li>
          <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
          <li>{t("nav.documents")}</li>
          <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
          <li>
            <Link href="/documents/templates" className="inline-flex min-h-11 items-center hover:text-gray-700 dark:hover:text-gray-200">
              {t("nav.document_templates")}
            </Link>
          </li>
          <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
          <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
            {template?.name || t("document_pages_editor.title")}
          </li>
        </ol>
      </nav>

      <header className="border-b border-gray-200 pb-4 dark:border-slate-700">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              <FileText aria-hidden="true" className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <h1 className="truncate text-2xl font-bold text-gray-900 dark:text-gray-100">
                  {template?.name || t("document_pages_editor.title")}
                </h1>
                <PageGuideModal pageKey="document_pages_editor" />
              </div>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {t("document_pages_editor.subtitle")}
              </p>
            </div>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <Link href="/documents/templates" className="inline-flex min-h-11 items-center justify-center rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 dark:border-slate-700 dark:text-gray-200">
              {t("common.back")}
            </Link>
            {editable && (
              <button
                type="button"
                onClick={() => void save()}
                disabled={saving || pages.length === 0}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <Save aria-hidden="true" className="size-4" />}
                {saving ? t("document_pages_editor.saving") : t("document_pages_editor.save")}
              </button>
            )}
          </div>
        </div>
      </header>

      {globalReadOnly && (
        <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {t("document_pages_editor.read_only")}
        </p>
      )}
      {!selectedHouse?.id && (
        <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {t("document_pages_editor.select_house")}
        </p>
      )}
      {errorMessage && (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">{errorMessage}</p>
      )}
      {successMessage && (
        <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">{successMessage}</p>
      )}

      {loading ? (
        <div className="grid gap-4 lg:grid-cols-[220px_minmax(0,1fr)_340px]">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="h-[640px] animate-pulse rounded-2xl bg-gray-100 dark:bg-slate-800" />
          ))}
        </div>
      ) : !template ? (
        <p role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-6 text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300">
          {errorMessage || t("document_pages_editor.load_error")}
        </p>
      ) : (
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[220px_minmax(0,1fr)_360px]">
          <aside className="rounded-2xl border border-gray-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("document_pages_editor.pages")}</h2>
              {editable && (
                <button type="button" onClick={addPage} title={t("document_pages_editor.add_page")} aria-label={t("document_pages_editor.add_page")} className="inline-flex size-11 cursor-pointer items-center justify-center rounded-xl border border-gray-200 text-primary-700 hover:bg-primary-50 dark:border-slate-700 dark:text-primary-300 dark:hover:bg-slate-800">
                  <Plus aria-hidden="true" className="size-4" />
                </button>
              )}
            </div>
            <ol className="space-y-1.5">
              {pages.map((page, index) => (
                <li key={`${page.id ?? "new"}-${index}`}>
                  <button
                    type="button"
                    onClick={() => setSelected(index)}
                    aria-current={index === selected ? "true" : undefined}
                    className={`flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-xl border px-2 py-1.5 text-left text-xs ${index === selected ? "border-primary-300 bg-primary-50 text-primary-800 dark:border-primary-500/40 dark:bg-primary-500/10 dark:text-primary-200" : "border-gray-200 text-gray-700 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"}`}
                  >
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-white text-[11px] font-bold dark:bg-slate-900">{index + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-semibold">{t(`document_pages_editor.type_${page.page_type}`)}</span>
                      <span className="block truncate text-[11px] text-gray-500 dark:text-gray-400">{t(`document_pages_editor.${page.orientation}`)} · {t(`document_pages_editor.margin_${page.margin_type}`)}</span>
                    </span>
                  </button>
                  {editable && index === selected && (
                    <div className="mt-1 flex items-center gap-1">
                      <button type="button" onClick={() => movePage(index, -1)} disabled={index === 0} title={t("document_pages_editor.move_up")} aria-label={t("document_pages_editor.move_up")} className="inline-flex size-11 cursor-pointer items-center justify-center rounded-lg border border-gray-200 text-gray-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:text-gray-300">
                        <ArrowUp aria-hidden="true" className="size-4" />
                      </button>
                      <button type="button" onClick={() => movePage(index, 1)} disabled={index === pages.length - 1} title={t("document_pages_editor.move_down")} aria-label={t("document_pages_editor.move_down")} className="inline-flex size-11 cursor-pointer items-center justify-center rounded-lg border border-gray-200 text-gray-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:text-gray-300">
                        <ArrowDown aria-hidden="true" className="size-4" />
                      </button>
                      <button type="button" onClick={() => removePage(index)} disabled={pages.length <= 1} title={t("document_pages_editor.delete_page")} aria-label={t("document_pages_editor.delete_page")} className="inline-flex size-11 cursor-pointer items-center justify-center rounded-lg border border-red-200 text-red-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-red-900/50 dark:text-red-300">
                        <Trash2 aria-hidden="true" className="size-4" />
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </aside>

          <section className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-gray-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
              <div>
                <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("document_pages_editor.preview")}</h2>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">{t("document_pages_editor.preview_hint")}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={employeeQuery}
                  onChange={(event) => setEmployeeQuery(event.target.value)}
                  placeholder={t("document_pages_editor.employee_search")}
                  className="min-h-11 w-full max-w-56 rounded-xl border border-gray-200 bg-white px-3 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100"
                />
                {previewEmployee && (
                  <button type="button" onClick={() => { setPreviewEmployee(null); setEmployeeQuery(""); }} className="min-h-11 cursor-pointer rounded-xl border border-gray-200 px-3 text-xs dark:border-slate-700 dark:text-gray-200">
                    {t("common.clear")}
                  </button>
                )}
                {previewLoading && <Loader2 aria-hidden="true" className="size-4 animate-spin text-gray-400" />}
              </div>
            </div>
            {employeeResults.length > 0 && (
              <ul className="space-y-1 rounded-xl border border-gray-200 bg-white p-1 dark:border-slate-700 dark:bg-slate-900">
                {employeeResults.map((employee) => (
                  <li key={employee.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setPreviewEmployee(employee);
                        setEmployeeQuery(employee.employee_name || "");
                        setEmployeeResults([]);
                      }}
                      className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-left text-xs hover:bg-gray-50 dark:hover:bg-slate-800"
                    >
                      <span className="font-medium text-gray-800 dark:text-gray-200">{employee.employee_name}</span>
                      <span className="text-[11px] text-gray-500">{employee.dms_code}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {previewError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">{previewError}</p>}
            {preview && preview.warnings.length > 0 && (
              <ul role="status" className="space-y-1 rounded-xl bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                {preview.warnings.map((warning, index) => (
                  <li key={`${warning.page_order}-${index}`}>{t("document_pages_editor.page")} {warning.page_order}: {warning.message}</li>
                ))}
              </ul>
            )}
            <div className="overflow-hidden rounded-2xl border border-gray-200 bg-gray-100 p-2 dark:border-slate-700 dark:bg-slate-950 sm:p-4">
              {preview?.document_html ? (
                <iframe title={t("document_pages_editor.preview")} srcDoc={preview.document_html} sandbox="" className="h-[72vh] w-full rounded-xl bg-white" />
              ) : (
                <div className="flex h-[60vh] items-center justify-center text-sm text-gray-500 dark:text-gray-400">{t("document_pages_editor.preview_loading")}</div>
              )}
            </div>
          </section>

          <aside className="min-w-0 space-y-3 rounded-2xl border border-gray-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
            {current ? (
              <>
                <div>
                  <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("document_pages_editor.page_settings")}</h2>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">{t("document_pages_editor.page")} {selected + 1}</p>
                </div>

                <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                  {t("document_pages_editor.page_type")}
                  <select
                    value={current.page_type}
                    disabled={!editable}
                    onChange={(event) => {
                      const page_type = event.target.value as PageType;
                      updatePage(selected, {
                        page_type,
                        config: page_type === "static_image"
                          ? { asset_id: null, fit: "contain", caption: "" }
                          : page_type === "employee_document"
                            ? { doc_type: "nid", label: "" }
                            : { html: "" },
                      });
                    }}
                    className={fieldClass + " mt-1 cursor-pointer"}
                  >
                    <option value="static_image">{t("document_pages_editor.type_static_image")}</option>
                    <option value="employee_document">{t("document_pages_editor.type_employee_document")}</option>
                    <option value="designed_letter">{t("document_pages_editor.type_designed_letter")}</option>
                  </select>
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                    {t("document_pages_editor.orientation")}
                    <select
                      value={current.orientation}
                      disabled={!editable}
                      onChange={(event) => updatePage(selected, { orientation: event.target.value as Orientation })}
                      className={fieldClass + " mt-1 cursor-pointer"}
                    >
                      <option value="portrait">{t("document_pages_editor.portrait")}</option>
                      <option value="landscape">{t("document_pages_editor.landscape")}</option>
                    </select>
                  </label>
                  <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                    {t("document_pages_editor.margin")}
                    <select
                      value={current.margin_type}
                      disabled={!editable}
                      onChange={(event) => updatePage(selected, { margin_type: event.target.value as MarginType })}
                      className={fieldClass + " mt-1 cursor-pointer"}
                    >
                      <option value="none">{t("document_pages_editor.margin_none")}</option>
                      <option value="narrow">{t("document_pages_editor.margin_narrow")}</option>
                      <option value="normal">{t("document_pages_editor.margin_normal")}</option>
                    </select>
                  </label>
                </div>

                {current.page_type === "static_image" && (
                  <div className="space-y-2 border-t border-gray-100 pt-3 dark:border-slate-800">
                    <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                      {t("document_pages_editor.image")}
                      <select
                        value={String(numberValue(current.config.asset_id))}
                        disabled={!editable}
                        onChange={(event) => updateConfig(selected, { asset_id: event.target.value ? Number(event.target.value) : null })}
                        className={fieldClass + " mt-1 cursor-pointer"}
                      >
                        <option value="">{t("document_pages_editor.choose_image")}</option>
                        {assets.map((asset) => (
                          <option key={asset.id} value={asset.id}>{asset.file_name}</option>
                        ))}
                      </select>
                    </label>
                    <label className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-gray-200 px-3 text-xs font-semibold text-gray-700 dark:border-slate-700 dark:text-gray-200 ${!editable || uploading ? "cursor-not-allowed opacity-50" : ""}`}>
                      {uploading ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <ImagePlus aria-hidden="true" className="size-4" />}
                      {t("document_pages_editor.upload_image")}
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="sr-only"
                        disabled={!editable || uploading}
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          if (file) void uploadAsset(file);
                          event.target.value = "";
                        }}
                      />
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                        {t("document_pages_editor.fit")}
                        <select
                          value={text(current.config.fit) || "contain"}
                          disabled={!editable}
                          onChange={(event) => updateConfig(selected, { fit: event.target.value })}
                          className={fieldClass + " mt-1 cursor-pointer"}
                        >
                          <option value="contain">{t("document_pages_editor.contain")}</option>
                          <option value="cover">{t("document_pages_editor.cover")}</option>
                        </select>
                      </label>
                      <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                        {t("document_pages_editor.caption")}
                        <input
                          type="text"
                          maxLength={200}
                          value={text(current.config.caption)}
                          disabled={!editable}
                          onChange={(event) => updateConfig(selected, { caption: event.target.value })}
                          className={fieldClass + " mt-1 cursor-text"}
                        />
                      </label>
                    </div>
                  </div>
                )}

                {current.page_type === "employee_document" && (
                  <div className="space-y-2 border-t border-gray-100 pt-3 dark:border-slate-800">
                    <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300">
                      {t("document_pages_editor.employee_doc_category")}
                      <select
                        value={text(current.config.doc_type) || "nid"}
                        disabled={!editable}
                        onChange={(event) => updateConfig(selected, { doc_type: event.target.value })}
                        className={fieldClass + " mt-1 cursor-pointer"}
                      >
                        {EMPLOYEE_DOC_TYPES.map((docType) => (
                          <option key={docType} value={docType}>{docType.replaceAll("_", " ")}</option>
                        ))}
                      </select>
                    </label>
                    <p className="text-[11px] text-gray-500 dark:text-gray-400">{t("document_pages_editor.employee_doc_hint")}</p>
                  </div>
                )}

                {current.page_type === "designed_letter" && (
                  <div className="space-y-2 border-t border-gray-100 pt-3 dark:border-slate-800">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold text-gray-600 dark:text-gray-300">{t("document_pages_editor.letter_content")}</h3>
                      <span className="text-[11px] text-gray-400">{t("document_pages_editor.page_isolation")}</span>
                    </div>
                    <RichTextEditor
                      key={`editor-${selected}-${current.id ?? "new"}`}
                      value={text(current.config.html)}
                      onChange={(html: string) => updateConfig(selected, { html })}
                      disabled={!editable}
                      minHeight={260}
                      ariaLabel={t("document_pages_editor.letter_content")}
                      ref={(handle: RichTextEditorHandle | null) => { editors.current[selected] = handle; }}
                    />
                    <div className="rounded-xl border border-gray-200 p-2 dark:border-slate-700">
                      <p className="mb-2 text-[11px] font-semibold text-gray-500 dark:text-gray-400">{t("document_pages_editor.shortcodes")}</p>
                      <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                        {shortcodes.map((shortcode) => (
                          <button
                            key={shortcode.key}
                            type="button"
                            disabled={!editable}
                            onClick={() => editors.current[selected]?.insertText(`{{${shortcode.key}}}`)}
                            className="min-h-9 cursor-pointer rounded-lg border border-gray-200 px-2 text-[11px] font-medium text-gray-700 hover:bg-primary-50 hover:text-primary-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
                          >
                            {language === "bn" && shortcode.label_bn ? shortcode.label_bn : shortcode.label}
                          </button>
                        ))}
                      </div>
                      <p className="mt-2 text-[11px] text-gray-500 dark:text-gray-400">{t("document_pages_editor.shortcode_hint")}</p>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <p className="text-sm text-gray-500 dark:text-gray-400">{t("document_pages_editor.no_pages")}</p>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
