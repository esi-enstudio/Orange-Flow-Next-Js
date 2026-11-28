"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronRight,
  FilePlus2,
  FileText,
  Home,
  Pencil,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import PageGuideModal from "@/components/PageGuideModal";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { Checkbox } from "@/components/ui/checkbox";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";
import DocumentTypeDeleteButton from "./_components/DocumentTypeDeleteButton";
import DocumentTypeModal, {
  type DocumentTypeRow,
  type GlobalTypeOption,
} from "./_components/DocumentTypeModal";

const PER_PAGE = 20;

function DocumentTypesSkeleton() {
  return (
    <div className="p-4 sm:p-6" aria-busy="true">
      <div className="hidden space-y-2 lg:block">
        {Array.from({ length: 8 }).map((_, index) => (
          <div
            key={index}
            className="grid h-16 grid-cols-6 gap-3 rounded-xl border border-gray-100 bg-gray-100 dark:border-slate-800 dark:bg-slate-800"
          >
            {Array.from({ length: 6 }).map((__, cell) => (
              <div key={cell} className="m-3 h-3 rounded bg-gray-200 dark:bg-slate-700" />
            ))}
          </div>
        ))}
      </div>
      <div className="space-y-3 lg:hidden">
        {Array.from({ length: 5 }).map((_, index) => (
          <div key={index} className="h-36 rounded-2xl border border-gray-100 bg-gray-100 dark:border-slate-800 dark:bg-slate-800" />
        ))}
      </div>
    </div>
  );
}

export default function DocumentTypesPage() {
  const { t, language } = useLanguage();
  const {
    user,
    hasPermission,
    loading: authLoading,
    selectedHouse,
  } = useAuth();
  const selectedHouseId = selectedHouse?.id;
  const canView = hasPermission("documents.types.view");
  const canManage = hasPermission("documents.types.manage");
  const isSuperAdmin = Boolean(
    user?.roles?.some((role) => {
      const name = role.name.toLowerCase();
      return name === "super_admin" || name === "super admin";
    })
  );

  const [rows, setRows] = useState<DocumentTypeRow[]>([]);
  const [globalTypes, setGlobalTypes] = useState<GlobalTypeOption[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [includeInactive, setIncludeInactive] = useState(false);
  const [draftIncludeInactive, setDraftIncludeInactive] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<DocumentTypeRow | null>(null);
  const [expandedCards, setExpandedCards] = useState<Set<number>>(new Set());
  const globalCatalogRef = useRef<DocumentTypeRow[]>([]);

  const houseHeaders = useMemo<Record<string, string>>(() => {
    const headers: Record<string, string> = {};
    if (selectedHouseId) headers["X-House-ID"] = String(selectedHouseId);
    return headers;
  }, [selectedHouseId]);

  // The API defines a header-less types request as the global-only catalog.
  // It is needed to identify which effective rows are house overrides because
  // the current serializer does not expose is_override / base_type_id. Inactive
  // globals must be included so an active override still matches its baseline.
  const loadGlobalCatalog = useCallback(async (): Promise<DocumentTypeRow[]> => {
    const collected: DocumentTypeRow[] = [];
    let catalogPage = 1;
    while (true) {
      const response = await apiClient.get("v1/documents/types", {
        params: {
          page: catalogPage,
          per_page: 100,
          include_inactive: true,
        },
        headers: {},
      });
      const batch = (response.data?.data ?? []) as DocumentTypeRow[];
      collected.push(...batch);
      const catalogTotal = Number(response.data?.total ?? collected.length);
      if (batch.length === 0 || collected.length >= catalogTotal) break;
      catalogPage += 1;
    }
    return collected;
  }, []);

  const loadTypes = useCallback(
    async (pageNumber: number, keyword: string, showInactive: boolean) => {
      setLoading(true);
      setLoadError(false);
      try {
        // The house-scoped list is authoritative; the catalog is supplementary.
        const listResponse = await apiClient.get("v1/documents/types", {
          params: {
            page: pageNumber,
            per_page: PER_PAGE,
            search: keyword || undefined,
            include_inactive: showInactive,
          },
          headers: houseHeaders,
        });
        let globalRows = globalCatalogRef.current;
        try {
          globalRows = await loadGlobalCatalog();
          globalCatalogRef.current = globalRows;
        } catch {
          // Keep the last known catalog when only the supplementary call fails.
        }

        const baselineById = new Map(globalRows.map((row) => [row.code, row]));
        const decorated = ((listResponse.data?.data ?? []) as DocumentTypeRow[]).map((row) => {
          const baseline = baselineById.get(row.code);
          const fromHouseField =
            typeof row.house_id === "number" && selectedHouseId !== undefined
              ? row.house_id === selectedHouseId
              : undefined;
          const isOverride =
            row.is_override ??
            fromHouseField ??
            (selectedHouseId !== undefined && baseline !== undefined && baseline.id !== row.id);
          return {
            ...row,
            is_override: isOverride,
            base_type_id: row.base_type_id ?? (isOverride ? baseline?.id ?? null : null),
          };
        });

        setGlobalTypes(
          globalRows.map(({ id, code, name, name_bn }) => ({ id, code, name, name_bn }))
        );
        setRows(decorated);
        setTotal(Number(listResponse.data?.total ?? decorated.length));
      } catch {
        setLoadError(true);
      } finally {
        setLoading(false);
      }
    },
    [globalCatalogRef, houseHeaders, loadGlobalCatalog, selectedHouseId]
  );

  useEffect(() => {
    setPage(1);
    setModalOpen(false);
    setExpandedCards(new Set());
  }, [selectedHouseId]);

  useEffect(() => {
    if (authLoading || !canView) return;
    const timer = setTimeout(() => {
      void loadTypes(page, search, includeInactive);
    }, search ? 300 : 0);
    return () => clearTimeout(timer);
  }, [authLoading, canView, includeInactive, loadTypes, page, search]);

  const handleSaved = useCallback(async () => {
    await loadTypes(page, search, includeInactive);
  }, [includeInactive, loadTypes, page, search]);

  const handleDeleted = useCallback(async () => {
    if (rows.length <= 1 && page > 1) setPage(page - 1);
    else await loadTypes(page, search, includeInactive);
  }, [includeInactive, loadTypes, page, rows.length, search, setPage]);

  const overriddenBaseIds = useMemo(
    () =>
      new Set(
        rows
          .filter((row) => row.is_override && typeof row.base_type_id === "number")
          .map((row) => row.base_type_id as number)
      ),
    [rows]
  );

  const openFilters = () => {
    setDraftIncludeInactive(includeInactive);
    setFiltersOpen(true);
  };

  const applyFilters = () => {
    setIncludeInactive(draftIncludeInactive);
    setPage(1);
    setFiltersOpen(false);
  };

  const toggleCard = (id: number) => {
    setExpandedCards((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    if (!filtersOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFiltersOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [filtersOpen]);

  if (!authLoading && !canView) return <AccessDenied />;

  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const displayName = (row: DocumentTypeRow) =>
    language === "bn" ? row.name_bn || row.name : row.name;
  const scopeOf = (row: DocumentTypeRow): "global" | "house" =>
    row.is_override ? "house" : "global";
  const canMutate = (row: DocumentTypeRow) =>
    canManage && (scopeOf(row) === "house" || isSuperAdmin);

  const statusLabel = (row: DocumentTypeRow) =>
    t(row.is_active ? "document_types.status_active" : "document_types.status_inactive");

  const scopeBadge = (row: DocumentTypeRow) => (
    <span
      className={`inline-flex min-h-7 items-center rounded-lg px-2 text-[11px] font-semibold ${
        row.is_override
          ? "bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300"
          : "bg-primary-50 text-primary-700 dark:bg-primary-500/10 dark:text-primary-300"
      }`}
    >
      {t(row.is_override ? "document_types.scope_house" : "document_types.scope_global")}
    </span>
  );

  const editButton = (row: DocumentTypeRow, full: boolean) =>
    canMutate(row) ? (
      <button
        type="button"
        title={t("document_types.edit_action")}
        aria-label={t("document_types.edit_action")}
        onClick={() => {
          setEditingItem(row);
          setModalOpen(true);
        }}
        className={
          full
            ? "inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-gray-200 px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800"
            : "inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-gray-200 text-gray-600 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
        }
      >
        <Pencil aria-hidden="true" className="size-4" />
        {full && t("document_types.edit_action")}
      </button>
    ) : null;

  return (
    <div className="space-y-6">
      <header className="border-b border-gray-200 pb-4 dark:border-slate-700">
        <nav aria-label={t("document_types.breadcrumb_label")} className="-mt-1 mb-3 text-[13px]">
          <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
            <li>
              <Link
                href="/"
                className="inline-flex cursor-pointer items-center gap-1.5 transition-colors hover:text-gray-700 dark:hover:text-gray-200"
              >
                <Home aria-hidden="true" className="size-4" />
                {t("document_types.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
            <li>{t("document_types.breadcrumb_documents")}</li>
            <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
              {t("document_types.title")}
            </li>
          </ol>
        </nav>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              <FileText aria-hidden="true" className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-2xl font-semibold text-gray-900 dark:text-gray-100">
                  {t("document_types.title")}
                </h1>
                <PageGuideModal pageKey="document_types" />
              </div>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {t("document_types.subtitle")}
              </p>
            </div>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            {canManage && (
              <button
                type="button"
                onClick={() => {
                  setEditingItem(null);
                  setModalOpen(true);
                }}
                className="inline-flex w-full min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-primary-700 sm:w-auto"
              >
                <FilePlus2 aria-hidden="true" className="size-4" />
                {t("document_types.new_type")}
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadTypes(page, search, includeInactive)}
              disabled={loading}
              className="inline-flex w-full min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800"
            >
              <RefreshCw aria-hidden="true" className={`size-4 ${loading ? "animate-spin motion-reduce:animate-none" : ""}`} />
              {t("document_types.refresh")}
            </button>
          </div>
        </div>
      </header>

      <section className="overflow-hidden rounded-2xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-900">
        <div className="flex flex-col gap-3 border-b border-gray-200 px-4 py-3 dark:border-slate-700 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <label className="relative block w-full sm:max-w-sm">
            <span className="sr-only">{t("document_types.search_placeholder")}</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-gray-400" />
            <input
              type="search"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              placeholder={t("document_types.search_placeholder")}
              className="min-h-11 w-full cursor-text rounded-xl border border-gray-200 bg-white py-2.5 pl-10 pr-3 text-sm text-gray-900 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100"
            />
          </label>
          <button
            type="button"
            onClick={openFilters}
            className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800"
          >
            <SlidersHorizontal aria-hidden="true" className="size-4" />
            {t("document_types.filter_open")}
            {includeInactive && (
              <span className="rounded-full bg-primary-600 px-2 py-0.5 text-[11px] font-semibold text-white">
                {t("document_types.filter_active_count", { count: 1 })}
              </span>
            )}
          </button>
        </div>

        {loading ? (
          <DocumentTypesSkeleton />
        ) : loadError ? (
          <div role="alert" className="m-4 rounded-xl border border-red-200 bg-red-50 p-6 text-center dark:border-red-900/50 dark:bg-red-950/20 sm:m-6">
            <p className="text-sm font-medium text-red-700 dark:text-red-300">
              {t("document_types.load_error")}
            </p>
            <button
              type="button"
              onClick={() => void loadTypes(page, search, includeInactive)}
              className="mt-4 min-h-11 cursor-pointer rounded-xl bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700"
            >
              {t("document_types.retry")}
            </button>
          </div>
        ) : rows.length === 0 ? (
          <div className="py-14 text-center">
            <FileText className="mx-auto mb-3 size-10 text-gray-300 dark:text-slate-600" />
            <p className="font-semibold text-gray-800 dark:text-gray-200">
              {t("document_types.empty_title")}
            </p>
          </div>
        ) : (
          <div className="p-4 sm:p-6">
            <div className="hidden lg:block">
              <table className="w-full table-fixed text-sm">
                <colgroup>
                  <col className="w-[14%]" />
                  <col className="w-[26%]" />
                  <col className="w-[16%]" />
                  <col className="w-[16%]" />
                  <col className="w-[12%]" />
                  <col className="w-[16%]" />
                </colgroup>
                <thead>
                  <tr className="border-b border-gray-200 bg-gray-50 dark:border-slate-700 dark:bg-slate-800/60">
                    <th className="px-2 py-1 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {t("document_types.table.code")}
                    </th>
                    <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {t("document_types.table.name")}
                    </th>
                    <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {t("document_types.table.prefix")}
                    </th>
                    <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {t("document_types.table.scope")}
                    </th>
                    <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {t("document_types.table.status")}
                    </th>
                    <th className="px-2 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {t("document_types.table.actions")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td className="px-2 py-1 font-mono text-xs text-gray-700 dark:text-gray-300">
                        <span className="block break-all">{row.code}</span>
                      </td>
                      <td className="px-2 py-1">
                        <span className="block break-words font-medium text-gray-900 dark:text-gray-100">
                          {displayName(row)}
                        </span>
                        {row.is_override && (
                          <span className="mt-0.5 block text-[11px] text-amber-600 dark:text-amber-400">
                            {t("document_types.badge_override")}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-1 font-mono text-xs text-gray-700 dark:text-gray-300">
                        <span className="block break-all">{row.number_prefix}</span>
                      </td>
                      <td className="px-2 py-1">{scopeBadge(row)}</td>
                      <td className="px-2 py-1 text-xs text-gray-700 dark:text-gray-300">{statusLabel(row)}</td>
                      <td className="px-2 py-1">
                        <div className="flex items-center gap-1">
                          {editButton(row, false)}
                          <DocumentTypeDeleteButton
                            typeId={row.id}
                            typeName={displayName(row)}
                            scope={scopeOf(row)}
                            canManage={canManage}
                            isSuperAdmin={isSuperAdmin}
                            headers={houseHeaders}
                            onDeleted={handleDeleted}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="space-y-3 lg:hidden">
              {rows.map((row) => {
                const expanded = expandedCards.has(row.id);
                return (
                  <article key={row.id} className="min-w-0 rounded-2xl border border-gray-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h2 className="break-words font-semibold text-gray-900 dark:text-gray-100">
                          {displayName(row)}
                        </h2>
                        <p className="mt-0.5 break-all font-mono text-xs text-gray-500 dark:text-gray-400">
                          {row.code}
                        </p>
                      </div>
                      {scopeBadge(row)}
                    </div>
                    <dl className="mt-3 grid grid-cols-2 gap-3 text-xs">
                      <div className="min-w-0">
                        <dt className="text-gray-500 dark:text-gray-400">{t("document_types.table.prefix")}</dt>
                        <dd className="mt-0.5 break-all font-mono font-medium text-gray-800 dark:text-gray-200">
                          {row.number_prefix}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-gray-500 dark:text-gray-400">{t("document_types.table.status")}</dt>
                        <dd className="mt-0.5 font-medium text-gray-800 dark:text-gray-200">{statusLabel(row)}</dd>
                      </div>
                    </dl>
                    <button
                      type="button"
                      onClick={() => toggleCard(row.id)}
                      aria-expanded={expanded}
                      className="mt-3 min-h-11 cursor-pointer text-xs font-semibold text-primary-700 dark:text-primary-300"
                    >
                      {t(expanded ? "document_types.card_hide" : "document_types.card_details")}
                    </button>
                    {expanded && (
                      <p className="mt-1 break-words text-xs text-gray-600 dark:text-gray-300">
                        {row.description || "-"}
                      </p>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {editButton(row, true)}
                      <DocumentTypeDeleteButton
                        typeId={row.id}
                        typeName={displayName(row)}
                        scope={scopeOf(row)}
                        canManage={canManage}
                        isSuperAdmin={isSuperAdmin}
                        headers={houseHeaders}
                        onDeleted={handleDeleted}
                        variant="full"
                      />
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {!loading && !loadError && rows.length > 0 && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {t("document_types.page_count", { page, total: totalPages, count: total })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              disabled={page <= 1}
              className="min-h-11 min-w-11 cursor-pointer rounded-xl border border-gray-200 bg-white text-sm text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200"
            >
              {t("common.prev")}
            </button>
            <button
              type="button"
              onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
              disabled={page >= totalPages}
              className="min-h-11 min-w-11 cursor-pointer rounded-xl border border-gray-200 bg-white text-sm text-gray-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200"
            >
              {t("common.next")}
            </button>
          </div>
        </div>
      )}

      <AnimatePresence>
        {filtersOpen && (
          <>
            <motion.button
              type="button"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setFiltersOpen(false)}
              aria-label={t("common.close")}
              className="fixed inset-0 z-[100] cursor-default bg-black/30 backdrop-blur-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-500"
            />
            <motion.aside
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              role="dialog"
              aria-modal="true"
              aria-label={t("document_types.filter_title")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl sm:max-w-md dark:bg-slate-900"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                  {t("document_types.filter_title")}
                </h2>
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="flex size-11 cursor-pointer items-center justify-center rounded-xl text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-slate-800"
                >
                  <X aria-hidden="true" className="size-5" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-5">
                <label className="flex min-h-11 cursor-pointer items-start gap-3">
                  <Checkbox
                    checked={draftIncludeInactive}
                    onCheckedChange={(checked) => setDraftIncludeInactive(checked === true)}
                    className="mt-1"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-gray-800 dark:text-gray-200">
                      {t("document_types.filter_include_inactive")}
                    </span>
                    <span className="mt-1 block text-[11px] text-gray-500 dark:text-gray-400">
                      {t("document_types.filter_hint")}
                    </span>
                  </span>
                </label>
              </div>
              <div className="flex items-center justify-end gap-2 border-t border-gray-100 px-5 py-4 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  className="min-h-11 min-w-11 cursor-pointer rounded-xl border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  onClick={applyFilters}
                  className="min-h-11 min-w-11 cursor-pointer rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-primary-700"
                >
                  {t("document_types.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      <DocumentTypeModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        item={editingItem}
        globalTypes={globalTypes}
        overriddenBaseIds={overriddenBaseIds}
        selectedHouseId={selectedHouseId}
        canCreateGlobal={isSuperAdmin}
        onSaved={handleSaved}
      />
    </div>
  );
}
