"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight, FilePlus2, Home, Loader2 } from "lucide-react";
import PageGuideModal from "@/components/PageGuideModal";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";
import { getDocumentErrorMessage, getDocumentFieldErrors } from "@/lib/documents";

interface DocumentType {
  id: number;
  name: string;
  name_bn: string | null;
}

const fieldClass =
  "min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100";

export default function NewPagedTemplatePage() {
  const { t, language } = useLanguage();
  const { user, hasPermission, loading: authLoading, selectedHouse } = useAuth();
  const router = useRouter();
  const canView = hasPermission("documents.templates.view");
  const canManage = hasPermission("documents.templates.manage");
  const isSuperAdmin = Boolean(
    user?.roles?.some((role) => {
      const name = role.name.toLowerCase();
      return name === "super admin" || name === "super_admin";
    }),
  );
  const [types, setTypes] = useState<DocumentType[]>([]);
  const [form, setForm] = useState({
    document_type_id: "",
    name: "",
    description: "",
    scope: "house" as "house" | "global",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const headers = useMemo<Record<string, string>>(() => {
    const result: Record<string, string> = {};
    if (selectedHouse?.id) result["X-House-ID"] = String(selectedHouse.id);
    return result;
  }, [selectedHouse?.id]);

  const loadTypes = useCallback(async () => {
    setLoading(true);
    setErrorMessage("");
    try {
      const response = await apiClient.get("v1/documents/types", {
        params: { per_page: 100 },
        headers,
      });
      setTypes(response.data.data as DocumentType[]);
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_studio.load_error")));
    } finally {
      setLoading(false);
    }
  }, [headers, t]);

  useEffect(() => {
    if (authLoading || !canView) return;
    void loadTypes();
  }, [authLoading, canView, loadTypes]);

  if (!authLoading && !canView) return <AccessDenied />;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !canManage) return;
    const nextErrors: Record<string, string> = {};
    if (!form.document_type_id) nextErrors.document_type_id = t("document_studio.type_required");
    if (!form.name.trim()) nextErrors.name = t("document_studio.name_required");
    if (form.scope === "house" && !selectedHouse?.id) {
      nextErrors.scope = t("document_studio.house_required");
    }
    setErrors(nextErrors);
    setErrorMessage("");
    if (Object.keys(nextErrors).length > 0) return;
    setSaving(true);
    try {
      const response = await apiClient.post(
        "v1/documents/studio/templates",
        {
          document_type_id: Number(form.document_type_id),
          scope: form.scope,
          name: form.name.trim(),
          description: form.description.trim() || null,
          is_default: false,
          pages: [
            {
              page_type: "designed_letter",
              orientation: "portrait",
              margin_type: "normal",
              config: { html: "" },
            },
          ],
        },
        { headers: form.scope === "house" ? headers : {} },
      );
      const id = Number(response.data?.data?.id);
      if (Number.isFinite(id) && id > 0) {
        router.push(`/documents/templates/${id}/pages`);
      }
    } catch (error: unknown) {
      setErrorMessage(getDocumentErrorMessage(error, t("document_studio.create_error")));
      setErrors(getDocumentFieldErrors(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <nav aria-label={t("document_studio.breadcrumb_label")} className="text-[13px]">
        <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
          <li>
            <Link href="/" className="inline-flex min-h-11 items-center gap-1.5 hover:text-gray-700 dark:hover:text-gray-200">
              <Home aria-hidden="true" className="size-4" />
              {t("document_studio.breadcrumb_home")}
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
            {t("document_studio.new_title")}
          </li>
        </ol>
      </nav>

      <header className="border-b border-gray-200 pb-4 dark:border-slate-700">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
            <FilePlus2 aria-hidden="true" className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                {t("document_studio.new_title")}
              </h1>
              <PageGuideModal pageKey="document_studio" />
            </div>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              {t("document_studio.new_subtitle")}
            </p>
          </div>
        </div>
      </header>

      {!selectedHouse?.id && form.scope === "house" && (
        <p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {t("document_studio.select_house")}
        </p>
      )}
      {errorMessage && (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">
          {errorMessage}
        </p>
      )}

      <form onSubmit={(event) => void submit(event)} noValidate className="max-w-2xl space-y-4 rounded-2xl border border-gray-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900">
        {loading ? (
          <div className="space-y-3 animate-pulse">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="h-12 rounded-xl bg-gray-100 dark:bg-slate-800" />
            ))}
          </div>
        ) : (
          <>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("document_studio.document_type")}
              <span className="ml-1 text-red-500">*</span>
              <select
                value={form.document_type_id}
                onChange={(event) => setForm((current) => ({ ...current, document_type_id: event.target.value }))}
                className={fieldClass + " mt-1.5 cursor-pointer"}
                disabled={saving}
              >
                <option value="">{t("document_studio.choose_type")}</option>
                {types.map((type) => (
                  <option key={type.id} value={type.id}>
                    {language === "bn" ? type.name_bn || type.name : type.name}
                  </option>
                ))}
              </select>
              {errors.document_type_id && <span role="alert" className="mt-1 block text-xs text-red-600">{errors.document_type_id}</span>}
            </label>

            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("document_studio.template_name")}
              <span className="ml-1 text-red-500">*</span>
              <input
                type="text"
                maxLength={200}
                value={form.name}
                onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                className={fieldClass + " mt-1.5 cursor-text"}
                disabled={saving}
                placeholder={t("document_studio.template_name_placeholder")}
              />
              {errors.name && <span role="alert" className="mt-1 block text-xs text-red-600">{errors.name}</span>}
            </label>

            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("document_studio.scope")}
              <select
                value={form.scope}
                onChange={(event) => setForm((current) => ({ ...current, scope: event.target.value as "house" | "global" }))}
                className={fieldClass + " mt-1.5 cursor-pointer"}
                disabled={saving}
              >
                <option value="house">{t("document_studio.house")}</option>
                {isSuperAdmin && <option value="global">{t("document_studio.global")}</option>}
              </select>
              {errors.scope && <span role="alert" className="mt-1 block text-xs text-red-600">{errors.scope}</span>}
            </label>

            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("document_studio.description")}
              <textarea
                rows={3}
                maxLength={2000}
                value={form.description}
                onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))}
                className={fieldClass + " mt-1.5 cursor-text resize-y py-2.5"}
                disabled={saving}
              />
            </label>

            <div className="flex flex-col gap-2 pt-2 sm:flex-row sm:justify-end">
              <Link href="/documents/templates" className="inline-flex min-h-11 items-center justify-center rounded-xl border border-gray-200 px-4 text-sm font-semibold text-gray-700 dark:border-slate-700 dark:text-gray-200">
                {t("common.cancel")}
              </Link>
              <button
                type="submit"
                disabled={saving || !canManage}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
                {t("document_studio.create_and_open")}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
