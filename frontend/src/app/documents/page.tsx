"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, FileText, RefreshCw, SlidersHorizontal, Trash2, X } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import PageGuideModal from "@/components/PageGuideModal";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { DateRangePicker } from "@/components/date-picker";
import { FilterActions, FilterSearch, SearchableSelect } from "@/components/filters";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";
import { formatDocumentDate, getDocumentErrorMessage } from "@/lib/documents";

type DocumentStatus = "DRAFT" | "GENERATED" | "VOID";

interface DocumentType {
  id: number;
  name: string;
  name_bn: string | null;
}

interface DocumentRecord {
  id: number;
  document_number: string;
  document_title: string;
  document_type_id: number;
  document_type_name: string;
  document_type_name_bn: string | null;
  employee_name: string | null;
  status: DocumentStatus;
  current_version: number;
  created_at: string | null;
}

interface Pagination {
  page: number;
  total_pages: number;
  total: number;
  has_next: boolean;
  has_prev: boolean;
}

interface Summary {
  total: number;
  draft: number;
  generated: number;
  void: number;
}

interface HistoryFilters {
  search: string;
  employeeName: string;
  status: DocumentStatus | "";
  documentTypeId: string;
  fromDate: string;
  toDate: string;
}

const initialSummary: Summary = { total: 0, draft: 0, generated: 0, void: 0 };
const emptyFilters: HistoryFilters = {
  search: "",
  employeeName: "",
  status: "",
  documentTypeId: "",
  fromDate: "",
  toDate: "",
};

function statusKey(status: DocumentStatus): string {
  if (status === "GENERATED") return "generated";
  if (status === "VOID") return "void";
  return "draft";
}

export default function DocumentsPage() {
  const { t, language } = useLanguage();
  const { hasPermission, loading: authLoading, selectedHouse } = useAuth();
  const selectedHouseId = selectedHouse?.id;
  const canView = hasPermission("documents.view");
  const canDelete = hasPermission("documents.delete");
  const headers = useMemo(
    () => selectedHouseId ? { "X-House-ID": String(selectedHouseId) } : {},
    [selectedHouseId],
  );
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const filterCloseRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const [records, setRecords] = useState<DocumentRecord[]>([]);
  const [types, setTypes] = useState<DocumentType[]>([]);
  const [summary, setSummary] = useState<Summary>(initialSummary);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [filters, setFilters] = useState<HistoryFilters>(emptyFilters);
  const [draftFilters, setDraftFilters] = useState<HistoryFilters>(emptyFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const { search, employeeName, status, documentTypeId, fromDate, toDate } = filters;

  const loadRecords = useCallback(async () => {
    if (!selectedHouseId) {
      setLoading(false);
      setRecords([]);
      setPagination(null);
      return;
    }
    setLoading(true);
    setLoadError("");
    try {
      const params = {
        page,
        per_page: 20,
        search: search.trim() || undefined,
        employee_name: employeeName.trim() || undefined,
        status: status || undefined,
        document_type_id: documentTypeId || undefined,
        from_date: fromDate || undefined,
        to_date: toDate || undefined,
      };
      const [listResponse, summaryResponse] = await Promise.all([
        apiClient.get("v1/documents/records", { params, headers }),
        apiClient.get("v1/documents/records/summary", { headers }),
      ]);
      setRecords(listResponse.data.data);
      setPagination(listResponse.data.pagination);
      setSummary(summaryResponse.data.data);
    } catch (error: unknown) {
      setLoadError(getDocumentErrorMessage(error, t("documents.load_error")));
    } finally {
      setLoading(false);
    }
  }, [documentTypeId, employeeName, fromDate, headers, page, search, selectedHouseId, status, t, toDate]);

  const deleteRecord = useCallback(async (record: DocumentRecord) => {
    if (!canDelete) return;
    if (!window.confirm(t("document_studio.delete_confirm", { number: record.document_number }))) return;
    try {
      await apiClient.delete(`v1/documents/studio/documents/${record.id}`, { headers });
      await loadRecords();
    } catch (error: unknown) {
      setLoadError(getDocumentErrorMessage(error, t("document_studio.delete_record")));
    }
  }, [canDelete, headers, loadRecords, t]);

  useEffect(() => {
    if (authLoading || !canView) return;
    const timer = window.setTimeout(() => void loadRecords(), search ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [authLoading, canView, loadRecords, search]);

  useEffect(() => {
    if (!selectedHouseId || !canView) {
      setTypes([]);
      return;
    }
    apiClient.get("v1/documents/types", { headers })
      .then((response) => setTypes(response.data.data))
      .catch((error: unknown) => setLoadError(getDocumentErrorMessage(error, t("documents.load_error"))));
  }, [canView, headers, selectedHouseId, t]);

  const closeFilters = useCallback(() => {
    setFiltersOpen(false);
    filterTriggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!filtersOpen) return;
    filterCloseRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Run in the capture phase so an open EntitySelector menu is still in the
      // DOM; its own Escape listener then dismisses only the menu. A second
      // Escape reaches this handler with no listbox and closes the drawer.
      if (drawerRef.current?.querySelector('[role="listbox"]')) return;
      event.preventDefault();
      closeFilters();
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [closeFilters, filtersOpen]);

  if (!authLoading && !canView) return <AccessDenied />;

  const typeNames = new Map(
    types.map((type) => [type.id, language === "bn" ? type.name_bn || type.name : type.name]),
  );

  const openFilters = () => {
    setDraftFilters(filters);
    setFiltersOpen(true);
  };

  const applyFilters = () => {
    setFilters({ ...draftFilters, search: draftFilters.search.trim() });
    setPage(1);
    closeFilters();
  };

  const activeFilterCount = [
    search.trim() ? 1 : 0,
    employeeName.trim() ? 1 : 0,
    status ? 1 : 0,
    documentTypeId ? 1 : 0,
    fromDate || toDate ? 1 : 0,
  ].reduce((total, current) => total + current, 0);
  const hasDraftFilters = Boolean(
    draftFilters.search.trim() || draftFilters.employeeName.trim() || draftFilters.status
    || draftFilters.documentTypeId || draftFilters.fromDate || draftFilters.toDate,
  );
  const filterTriggerLabel = activeFilterCount > 0
    ? t("documents.history_filter_open_count", { count: activeFilterCount })
    : t("documents.history_filter_open");

  const statusItems = [
    { id: "DRAFT", label: t("document_detail.draft") },
    { id: "GENERATED", label: t("document_detail.generated") },
    { id: "VOID", label: t("document_detail.void") },
  ];
  const typeItems = types.map((type) => ({
    id: String(type.id),
    label: language === "bn" ? type.name_bn || type.name : type.name,
  }));

  const statusLabel = (recordStatus: DocumentStatus) => t(`document_detail.${statusKey(recordStatus)}`);
  const statCards = [
    { key: "total_documents", value: summary.total, tone: "text-gray-900 dark:text-gray-100" },
    { key: "draft_documents", value: summary.draft, tone: "text-amber-700 dark:text-amber-300" },
    { key: "generated_documents", value: summary.generated, tone: "text-emerald-700 dark:text-emerald-300" },
    { key: "void_documents", value: summary.void, tone: "text-rose-700 dark:text-rose-300" },
  ];

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-50 text-sky-600 dark:bg-sky-500/10 dark:text-sky-400">
            <FileText className="h-5 w-5" />
          </div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{t("documents.history_title")}</h1>
          <PageGuideModal pageKey="document_history" />
        </div>
        <button
          type="button"
          onClick={() => void loadRecords()}
          disabled={loading || !selectedHouseId}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          {t("documents.refresh")}
        </button>
      </header>

      <p className="text-sm text-gray-500 dark:text-gray-400">{t("documents.history_description")}</p>
      {!selectedHouseId && <p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">{t("document_detail.select_house")}</p>}

      <section className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {statCards.map((card) => (
          <article key={card.key} className="rounded-2xl border border-gray-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900 sm:p-5">
            <p className="text-sm text-gray-500 dark:text-gray-400">{t(`documents.${card.key}`)}</p>
            <p className={`mt-2 text-2xl font-bold ${card.tone}`}>{loading ? "—" : card.value}</p>
          </article>
        ))}
      </section>

      <div className="flex justify-end">
        <button
          ref={filterTriggerRef}
          type="button"
          onClick={openFilters}
          title={filterTriggerLabel}
          aria-label={filterTriggerLabel}
          className="relative inline-flex size-11 cursor-pointer items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-600 transition-colors hover:border-primary-400 hover:bg-primary-50 hover:text-primary-700 focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-300 dark:hover:bg-primary-500/10 dark:hover:text-primary-300 dark:focus-visible:ring-offset-slate-900"
        >
          <SlidersHorizontal aria-hidden="true" className="size-5" />
          {activeFilterCount > 0 && (
            <span aria-hidden="true" className="absolute -right-1 -top-1 inline-flex size-5 items-center justify-center rounded-full bg-primary-600 text-[11px] font-bold text-white">
              {activeFilterCount}
            </span>
          )}
        </button>
      </div>

      {loadError ? (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-6 text-center dark:border-red-900/50 dark:bg-red-950/20">
          <p className="text-sm font-medium text-red-700 dark:text-red-300">{loadError}</p>
          <button type="button" onClick={() => void loadRecords()} className="mt-4 min-h-11 cursor-pointer rounded-xl bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700">{t("documents.try_again")}</button>
        </div>
      ) : loading ? (
        <div className="space-y-3 animate-pulse">
          {Array.from({ length: 8 }).map((_, index) => <div key={index} className="h-16 rounded-xl bg-gray-100 dark:bg-slate-800" />)}
        </div>
      ) : records.length === 0 ? (
        <div className="rounded-2xl border border-gray-200 bg-white py-14 text-center dark:border-slate-700 dark:bg-slate-900">
          <FileText className="mx-auto mb-3 h-10 w-10 text-gray-300 dark:text-slate-600" />
          <p className="font-semibold text-gray-800 dark:text-gray-200">{t("documents.no_records")}</p>
        </div>
      ) : (
        <>
          <div className="hidden overflow-hidden rounded-2xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-900 lg:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 bg-gray-50 dark:border-slate-700 dark:bg-slate-800/60">
                  <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t("documents.document_number")}</th>
                  <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t("documents.type")}</th>
                  <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t("documents.employee")}</th>
                  <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t("documents.status")}</th>
                  <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t("documents.created")}</th>
                  <th className="px-2 py-2 text-right text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{t("documents.delete")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                {records.map((record) => (
                  <tr key={record.id}>
                    <td className="px-2 py-1">
                      <Link href={`/documents/${record.id}`} className="font-semibold text-primary-700 hover:underline dark:text-primary-300">{record.document_number}</Link>
                      <p className="text-[11px] text-gray-500 dark:text-gray-400">{record.document_title}</p>
                    </td>
                    <td className="px-2 py-1 text-gray-700 dark:text-gray-300">{language === "bn" ? record.document_type_name_bn || record.document_type_name : record.document_type_name || typeNames.get(record.document_type_id)}</td>
                    <td className="px-2 py-1 text-gray-700 dark:text-gray-300">{record.employee_name || "-"}</td>
                    <td className="px-2 py-1"><span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-semibold text-gray-700 dark:bg-slate-800 dark:text-gray-200">{statusLabel(record.status)}</span></td>
                    <td className="px-2 py-1 text-gray-700 dark:text-gray-300">{formatDocumentDate(record.created_at)}</td>
                    <td className="px-2 py-1 text-right">
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => void deleteRecord(record)}
                          title={t("document_studio.delete_record")}
                          aria-label={t("document_studio.delete_record")}
                          className="inline-flex size-11 cursor-pointer items-center justify-center rounded-lg text-red-600 hover:bg-red-50 dark:text-red-300 dark:hover:bg-red-950/30"
                        >
                          <Trash2 aria-hidden="true" className="size-4" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="space-y-3 lg:hidden">
            {records.map((record) => {
              const expanded = expandedId === record.id;
              return (
                <article key={record.id} className="overflow-hidden rounded-2xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-900">
                  <button type="button" onClick={() => setExpandedId(expanded ? null : record.id)} aria-expanded={expanded} className="flex min-h-16 w-full cursor-pointer items-center gap-3 p-4 text-left">
                    {expanded ? <ChevronDown className="h-4 w-4 shrink-0 text-gray-500" /> : <ChevronRight className="h-4 w-4 shrink-0 text-gray-500" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-semibold text-gray-900 dark:text-gray-100">{record.document_number}</span>
                      <span className="block truncate text-[11px] text-gray-500 dark:text-gray-400">{record.document_title}</span>
                    </span>
                    <span className="shrink-0 rounded-full bg-gray-100 px-2 py-1 text-[11px] font-semibold text-gray-700 dark:bg-slate-800 dark:text-gray-200">{statusLabel(record.status)}</span>
                  </button>
                  {expanded && (
                    <div className="space-y-3 border-t border-gray-100 px-4 py-3 dark:border-slate-800">
                      <dl className="grid grid-cols-2 gap-3 text-xs">
                        <div><dt className="text-gray-500 dark:text-gray-400">{t("documents.type")}</dt><dd className="mt-0.5 font-medium text-gray-800 dark:text-gray-200">{language === "bn" ? record.document_type_name_bn || record.document_type_name : record.document_type_name || typeNames.get(record.document_type_id)}</dd></div>
                        <div><dt className="text-gray-500 dark:text-gray-400">{t("documents.employee")}</dt><dd className="mt-0.5 font-medium text-gray-800 dark:text-gray-200">{record.employee_name || "-"}</dd></div>
                        <div><dt className="text-gray-500 dark:text-gray-400">{t("documents.created")}</dt><dd className="mt-0.5 font-medium text-gray-800 dark:text-gray-200">{formatDocumentDate(record.created_at)}</dd></div>
                        <div><dt className="text-gray-500 dark:text-gray-400">{t("documents.version")}</dt><dd className="mt-0.5 font-medium text-gray-800 dark:text-gray-200">{record.current_version || "-"}</dd></div>
                      </dl>
                      <div className="flex flex-wrap items-center gap-2">
                        <Link href={`/documents/${record.id}`} className="inline-flex min-h-11 items-center font-semibold text-primary-700 hover:underline dark:text-primary-300">{t("documents.open_document")}</Link>
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => void deleteRecord(record)}
                            className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-xl border border-red-200 px-3 text-xs font-semibold text-red-700 dark:border-red-900/50 dark:text-red-300"
                          >
                            <Trash2 aria-hidden="true" className="size-4" />
                            {t("document_studio.delete_record")}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {pagination && pagination.total_pages > 1 && (
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-gray-500 dark:text-gray-400">{t("documents.record_page_count", { page: pagination.page, total: pagination.total_pages, count: pagination.total })}</p>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={!pagination.has_prev} className="min-h-11 min-w-11 cursor-pointer rounded-xl border border-gray-200 bg-white text-sm text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200">{t("common.prev")}</button>
                <button type="button" onClick={() => setPage((current) => current + 1)} disabled={!pagination.has_next} className="min-h-11 min-w-11 cursor-pointer rounded-xl border border-gray-200 bg-white text-sm text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200">{t("common.next")}</button>
              </div>
            </div>
          )}
        </>
      )}

      <AnimatePresence>
        {filtersOpen && (
          <>
            <motion.button
              type="button"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={closeFilters}
              aria-label={t("common.close")}
              className="fixed inset-0 z-[100] cursor-default bg-black/30 backdrop-blur-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-500"
            />
            <motion.aside
              ref={drawerRef}
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              role="dialog"
              aria-modal="true"
              aria-label={t("documents.history_filter_title")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl sm:max-w-md dark:bg-slate-900"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                <h2 className="min-w-0 text-lg font-semibold text-gray-900 dark:text-gray-100">{t("documents.history_filter_title")}</h2>
                <button
                  ref={filterCloseRef}
                  type="button"
                  onClick={closeFilters}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-gray-500 transition-colors hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-primary-500 dark:text-gray-400 dark:hover:bg-slate-800"
                >
                  <X aria-hidden="true" className="size-5" />
                </button>
              </div>
              <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4">
                <FilterSearch
                  value={draftFilters.search}
                  onChange={(value) => setDraftFilters((current) => ({ ...current, search: value }))}
                  placeholder={t("documents.search_records")}
                  clearLabel={t("documents.history_filter_clear_search")}
                  className="[&_input]:pr-12 [&_button]:size-11"
                />
                <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300">
                  {t("document_studio.employee_filter")}
                  <input
                    type="search"
                    value={draftFilters.employeeName}
                    onChange={(event) => setDraftFilters((current) => ({ ...current, employeeName: event.target.value }))}
                    placeholder={t("document_studio.employee_filter_placeholder")}
                    className="mt-1.5 min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100"
                  />
                </label>
                <SearchableSelect
                  label={t("documents.status")}
                  items={statusItems}
                  value={draftFilters.status}
                  onChange={(value) => setDraftFilters((current) => ({ ...current, status: value as DocumentStatus | "" }))}
                  placeholder={t("documents.all_statuses")}
                  searchPlaceholder={t("documents.history_filter_status_search")}
                  emptyMessage={t("documents.history_filter_no_options")}
                  noResultsMessage={t("documents.history_filter_no_results")}
                  portal={false}
                  className="[&_button]:min-h-11"
                />
                <SearchableSelect
                  label={t("documents.type")}
                  items={typeItems}
                  value={draftFilters.documentTypeId}
                  onChange={(value) => setDraftFilters((current) => ({ ...current, documentTypeId: value }))}
                  placeholder={t("documents.all_types")}
                  searchPlaceholder={t("documents.history_filter_type_search")}
                  emptyMessage={t("documents.history_filter_no_options")}
                  noResultsMessage={t("documents.history_filter_no_results")}
                  portal={false}
                  className="[&_button]:min-h-11"
                />
                <DateRangePicker
                  id="document-history-date-range"
                  label={t("documents.history_filter_date_range")}
                  value={{ from: draftFilters.fromDate || null, to: draftFilters.toDate || null }}
                  onChange={(range) => setDraftFilters((current) => ({
                    ...current,
                    fromDate: range.from ?? "",
                    toDate: range.to ?? "",
                  }))}
                />
              </div>
              <FilterActions
                onReset={() => setDraftFilters(emptyFilters)}
                onApply={applyFilters}
                applying={loading}
                hasActiveFilters={hasDraftFilters}
                applyLabel={t("documents.history_filter_apply")}
                applyingLabel={t("common.processing")}
                resetLabel={t("documents.clear_filters")}
                className="[&_button]:min-h-11"
              />
            </motion.aside>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}
