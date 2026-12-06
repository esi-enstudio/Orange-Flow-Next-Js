"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronDown,
  ChevronUp,
  Eye,
  PackageMinus,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { InventoryStatusBadge } from "@/components/inventory/InventoryStatusBadge";
import { apiError, formatDate, houseHeaders } from "@/components/inventory/helpers";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";

const PER_PAGE = 20;

interface EmployeeOption {
  id: number;
  employee_name?: string | null;
  employee_id?: string | null;
  dms_code?: string | null;
  itop_number?: string | null;
  pool_number?: string | null;
  employee_type?: string | null;
  assigned_count: number;
}

/** RSOs are identified by their iTop number, BPs by their pool number. */
function employeeNumber(employee: EmployeeOption): string | null {
  const type = (employee.employee_type || "").toLowerCase();
  if (type === "rso") return employee.itop_number || null;
  if (type === "bp") return employee.pool_number || null;
  return null;
}

/** Type chip shown next to the employee name (RSO / BP / Supervisor). */
function employeeTypeLabel(employee: EmployeeOption): string | undefined {
  const type = (employee.employee_type || "").trim().toLowerCase();
  if (!type || type === "unknown") return undefined;
  if (type === "rso" || type === "bp") return type.toUpperCase();
  return type.charAt(0).toUpperCase() + type.slice(1);
}

interface IssueLine {
  id: number;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  quantity: number;
}

interface IssueRow {
  id: number;
  document_no: string | null;
  status: string;
  business_date?: string | null;
  product_name?: string | null;
  product_count?: number;
  employee_name?: string | null;
  dms_code?: string | null;
  total_quantity: number;
  created_at?: string | null;
}

interface IssueDetail extends IssueRow {
  notes?: string | null;
  lines?: IssueLine[];
}

interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

export default function StockIssuePage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<IssueRow[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [employeeFilter, setEmployeeFilter] = useState("");
  const [draftEmployeeFilter, setDraftEmployeeFilter] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  // List filter employees (always scoped to the globally selected house).
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);

  const filterEmployeeItems = useMemo(
    () =>
      employees.map((employee) => ({
        id: employee.id,
        label: employee.employee_name || employee.dms_code || `#${employee.id}`,
        sublabel: [employee.dms_code, employeeNumber(employee)]
          .filter(Boolean)
          .join(" • "),
        badge: employeeTypeLabel(employee),
      })),
    [employees]
  );

  const activeFilterCount = employeeFilter ? 1 : 0;

  const applyFilters = () => {
    setEmployeeFilter(draftEmployeeFilter);
    setPage(1);
    setFiltersOpen(false);
  };

  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canIssue = hasPermission("inventory.issue");

  const fetchIssues = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = { page, per_page: PER_PAGE };
      if (search) params.search = search;
      if (employeeFilter) params.employee_id = Number(employeeFilter);
      const res = await axios.get("/v1/inventory/issues", {
        params,
        headers: houseHeaders(houseId),
      });
      setRows(res.data.data || []);
      setPagination(res.data.pagination || null);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setLoading(false);
    }
  }, [houseId, page, search, employeeFilter, t]);

  useEffect(() => {
    fetchIssues();
  }, [fetchIssues]);

  useEffect(() => {
    if (!houseId) return;
    axios
      .get("/v1/inventory/employees", { headers: houseHeaders(houseId) })
      .then((res) => setEmployees(res.data.data || []))
      .catch(() => setEmployees([]));
  }, [houseId]);

  const openDetail = async (id: number, forHouseId: number | undefined = houseId) => {
    setDetailLoading(true);
    setDetail(null);
    try {
      const res = await axios.get(`/v1/inventory/issues/${id}`, {
        headers: houseHeaders(forHouseId),
      });
      setDetail(res.data.data);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleSearch = (value: string) => {
    setSearch(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => setPage(1), 400);
  };

  useEffect(() => {
    if (!houseId) {
      setEmployeeFilter("");
      setDraftEmployeeFilter("");
      setFiltersOpen(false);
    }
  }, [houseId]);

  if (!hasPermission("inventory.view")) return <AccessDenied />;

  return (
    <div className="sm:p-4 md:p-6 space-y-3 sm:space-y-4">
      <div className="space-y-3 pb-3 border-b border-gray-100 dark:border-slate-800">
        <nav aria-label={t("inventory.common.breadcrumb_label")} className="text-xs text-gray-500 dark:text-gray-400">
          <ol className="flex flex-wrap items-center gap-1.5">
            <li>
              <Link href="/" className="hover:text-gray-700 dark:hover:text-gray-200 transition-colors">
                {t("inventory.common.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li>{t("nav.inventory")}</li>
            <li aria-hidden="true">/</li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-200">
              {t("inventory.issues.title")}
            </li>
          </ol>
        </nav>

        <div className="flex items-start justify-between gap-2 sm:gap-3">
          <div className="flex items-start gap-2 sm:gap-3 min-w-0 flex-1">
            <div className="w-10 h-10 rounded-xl bg-indigo-100 dark:bg-indigo-500/20 flex items-center justify-center shrink-0">
              <PackageMinus className="w-5 h-5 text-indigo-600" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100 truncate">
                  {t("inventory.issues.title")}
                </h1>
                <PageGuideModal pageKey="inventory.issues" />
              </div>
              <p className="text-xs sm:text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                {t("inventory.issues.description")}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              onClick={fetchIssues}
              className="min-h-11 min-w-11 inline-flex items-center justify-center rounded-xl border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
              title={t("inventory.common.refresh")}
              aria-label={t("inventory.common.refresh")}
            >
              <RefreshCw className="w-4 h-4" />
            </button>
            {canIssue ? (
              <Link
                href="/inventory/issues/new"
                className="min-h-11 min-w-11 sm:w-auto inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3.5 py-2.5 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold cursor-pointer"
                aria-label={t("inventory.common.new_issue")}
              >
                <Plus className="w-4 h-4" />
                <span className="hidden sm:inline">{t("inventory.common.new_issue")}</span>
              </Link>
            ) : null}
          </div>
        </div>
      </div>

      {!houseId ? (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-500/10 p-3 sm:p-4 text-sm text-amber-800 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                value={search}
                onChange={(event) => handleSearch(event.target.value)}
                placeholder={t("inventory.common.search_placeholder")}
                className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-9 pr-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setDraftEmployeeFilter(employeeFilter);
                setFiltersOpen(true);
              }}
              title={t("inventory.issues.filters_open")}
              aria-label={t("inventory.issues.filters_open")}
              className="relative shrink-0 inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-gray-600 dark:text-gray-300 hover:border-primary-400 hover:bg-primary-50 dark:hover:bg-primary-500/10 hover:text-primary-600 dark:hover:text-primary-400 cursor-pointer"
            >
              <SlidersHorizontal className="w-4 h-4" />
              {activeFilterCount > 0 ? (
                <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-primary-600 text-white text-[10px] font-semibold flex items-center justify-center">
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
          </div>

          <div className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            {loading ? (
              <div className="divide-y divide-gray-50 dark:divide-slate-800">
                {Array.from({ length: 5 }).map((_, index) => (
                  <div key={index} className="flex items-center gap-3 px-3 sm:px-4 py-3 sm:py-4 animate-pulse">
                    <div className="space-y-2 flex-1 min-w-0">
                      <div className="h-3 w-28 sm:w-32 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="h-2.5 w-20 sm:w-24 bg-gray-100 dark:bg-slate-800 rounded-md" />
                    </div>
                    <div className="h-5 w-14 bg-gray-100 dark:bg-slate-800 rounded-full shrink-0" />
                  </div>
                ))}
              </div>
            ) : rows.length === 0 ? (
              <div className="p-8 sm:p-10 text-center">
                <PackageMinus className="w-10 h-10 mx-auto text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.issues.empty")}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.issues.empty_desc")}
                </p>
              </div>
            ) : (
              <>
                <div className="hidden lg:block overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      <tr>
                        <th className="px-2 py-2">{t("inventory.common.document_no")}</th>
                        <th className="px-2 py-2">{t("inventory.common.employee")}</th>
                        <th className="px-2 py-2">{t("inventory.common.product")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.quantity")}</th>
                        <th className="px-2 py-2">{t("inventory.common.status")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.details")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                      {rows.map((row) => (
                        <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                          <td className="px-2 py-1">
                            <p className="font-semibold">{row.document_no}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {formatDate(row.business_date)}
                            </p>
                          </td>
                          <td className="px-2 py-1">
                            <p className="font-medium">{row.employee_name}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">{row.dms_code}</p>
                          </td>
                          <td className="px-2 py-1">
                            <p className="font-medium">{row.product_name}</p>
                            {row.product_count && row.product_count > 1 ? (
                              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                +{row.product_count - 1} {t("inventory.receiving.more_products")}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-2 py-1 text-right font-semibold">{row.total_quantity}</td>
                          <td className="px-2 py-1">
                            <InventoryStatusBadge status={row.status} />
                          </td>
                          <td className="px-2 py-1 text-right">
                            <button
                              onClick={() => openDetail(row.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              {t("inventory.common.view")}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                  {rows.map((row) => {
                    const open = expandedId === row.id;
                    return (
                      <div key={row.id}>
                        <button
                          onClick={() => setExpandedId(open ? null : row.id)}
                          className="w-full flex items-center gap-2 px-3 py-2.5 text-left cursor-pointer"
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <p className="font-semibold text-sm truncate">{row.document_no}</p>
                              <InventoryStatusBadge status={row.status} />
                            </div>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate mt-0.5">
                              {row.employee_name} • {row.product_name}
                              {row.product_count && row.product_count > 1
                                ? ` • +${row.product_count - 1} ${t("inventory.receiving.more_products")}`
                                : ""}
                            </p>
                          </div>
                          <span className="text-sm font-bold shrink-0">{row.total_quantity}</span>
                          {open ? (
                            <ChevronUp className="w-4 h-4 shrink-0 text-gray-400" />
                          ) : (
                            <ChevronDown className="w-4 h-4 shrink-0 text-gray-400" />
                          )}
                        </button>
                        {open ? (
                          <div className="px-3 pb-3 space-y-2 text-sm">
                            <div className="flex justify-between gap-3">
                              <span className="text-[11px] text-gray-500 dark:text-gray-400">{t("inventory.common.date")}</span>
                              <span className="text-sm font-medium">{formatDate(row.business_date)}</span>
                            </div>
                            <div className="flex justify-between gap-3">
                              <span className="text-[11px] text-gray-500 dark:text-gray-400">{t("inventory.common.employee")}</span>
                              <span className="text-sm font-medium text-right truncate">
                                {row.employee_name}
                                {row.dms_code ? ` (${row.dms_code})` : ""}
                              </span>
                            </div>
                            <div className="flex justify-between gap-3">
                              <span className="text-[11px] text-gray-500 dark:text-gray-400">{t("inventory.common.product")}</span>
                              <span className="text-sm font-medium text-right">
                                {row.product_name}
                                {row.product_count && row.product_count > 1
                                  ? ` +${row.product_count - 1}`
                                  : ""}
                              </span>
                            </div>
                            <button
                              onClick={() => openDetail(row.id)}
                              className="min-h-11 w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold cursor-pointer hover:bg-gray-50 dark:hover:bg-slate-800"
                            >
                              <Eye className="w-3.5 h-3.5" /> {t("inventory.common.view")}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          {pagination && pagination.total_pages > 1 ? (
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
              <span className="text-center sm:text-left">
                {pagination.page} / {pagination.total_pages} • {pagination.total}
              </span>
              <div className="grid grid-cols-2 sm:flex gap-2">
                <button
                  onClick={() => setPage((value) => Math.max(1, value - 1))}
                  disabled={!pagination.has_prev}
                  className="min-h-11 px-3 py-2 rounded-lg border border-gray-200 dark:border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {t("inventory.common.previous")}
                </button>
                <button
                  onClick={() => setPage((value) => value + 1)}
                  disabled={!pagination.has_next}
                  className="min-h-11 px-3 py-2 rounded-lg border border-gray-200 dark:border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {t("inventory.common.next")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}

      <AnimatePresence>
        {filtersOpen ? (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setFiltersOpen(false)}
              className="fixed inset-0 z-[100] bg-black/30 backdrop-blur-sm"
            />
            <motion.aside
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              role="dialog"
              aria-modal="true"
              aria-label={t("inventory.issues.filters_title")}
              className="fixed inset-y-0 right-0 z-[101] w-full sm:max-w-md bg-white dark:bg-slate-900 shadow-2xl flex flex-col"
            >
              <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-4 border-b border-gray-100 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.issues.filters_title")}
                </h2>
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  aria-label={t("inventory.common.close")}
                  className="min-h-11 min-w-11 inline-flex items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-4">
                <EntitySelector
                  label={t("inventory.common.employee")}
                  items={filterEmployeeItems}
                  selectedIds={draftEmployeeFilter ? [Number(draftEmployeeFilter)] : []}
                  onChange={(ids) =>
                    setDraftEmployeeFilter(ids[0] != null ? String(ids[0]) : "")
                  }
                  placeholder={t("inventory.common.all_employees")}
                  searchPlaceholder={t("inventory.common.employee_search")}
                  emptyMessage={t("inventory.issues.no_employees")}
                  noResultsMessage={t("inventory.issues.no_employees_search")}
                  clearLabel={t("inventory.common.clear")}
                  single
                  closeOnSelect
                  showSelectAll={false}
                />
              </div>

              <div className="px-4 sm:px-5 py-4 border-t border-gray-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={applyFilters}
                  className="w-full min-h-11 inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-lg text-sm font-semibold bg-primary-600 text-white hover:bg-primary-700 shadow-sm shadow-primary-600/25 cursor-pointer"
                >
                  <Search className="w-4 h-4" />
                  {t("inventory.issues.apply_filters")}
                </button>
              </div>
            </motion.aside>
          </>
        ) : null}
      </AnimatePresence>

      {detail || detailLoading ? (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
          <div className="fixed inset-0 bg-black/40" onClick={() => setDetail(null)} />
          <div className="relative w-full sm:max-w-lg max-h-[92vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 p-4 sm:p-6">
            {detailLoading || !detail ? (
              <div className="space-y-3 animate-pulse">
                <div className="h-4 w-40 bg-gray-200 dark:bg-slate-700 rounded" />
                <div className="h-20 bg-gray-100 dark:bg-slate-800 rounded-xl" />
                <div className="mt-3 border-t border-gray-100 pt-3 dark:border-slate-800">
                  <div className="h-3 w-24 bg-gray-200 dark:bg-slate-700 rounded" />
                  <div className="mt-2 h-11 bg-gray-100 dark:bg-slate-800 rounded-lg" />
                  <div className="mt-2 h-24 bg-gray-100 dark:bg-slate-800 rounded-xl" />
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-3 mb-3">
                  <div>
                    <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
                      {detail.document_no}
                    </h2>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {detail.employee_name} • {formatDate(detail.business_date)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <InventoryStatusBadge status={detail.status} />
                    <button
                      onClick={() => setDetail(null)}
                      className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
                      aria-label={t("inventory.common.close")}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <div className="mb-3">
                  <p className="text-[11px] font-bold uppercase text-gray-500 dark:text-gray-400 mb-1.5">
                    {t("inventory.issues.products_label")} ({detail.lines?.length || 0})
                  </p>
                  <div className="rounded-xl border border-gray-100 dark:border-slate-800 divide-y divide-gray-50 dark:divide-slate-800">
                    {(detail.lines || []).map((line) => (
                      <div key={line.id} className="flex items-center justify-between gap-3 px-3 py-2">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                            {line.product_name}
                          </p>
                          <p className="text-[11px] text-gray-500 dark:text-gray-400">
                            {line.product_code} • {line.category}
                          </p>
                        </div>
                        <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                          {line.quantity}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {detail.notes ? (
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-3">{detail.notes}</p>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
