"use client";

import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ClipboardList,
  Eye,
  Home,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
  XCircle,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios, { resolveImageUrl } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { InventoryStatusBadge } from "@/components/inventory/InventoryStatusBadge";
import { apiError, formatDate, houseHeaders } from "@/components/inventory/helpers";
import { money } from "@/components/finance/ui";
import { DateRangePicker } from "@/components/date-picker";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
import { startPageProgress } from "@/lib/page-progress";

const PER_PAGE = 20;
const SALE_STATUSES = ["draft", "submitted", "approved", "rejected"] as const;

interface EmployeeOption {
  id: number;
  employee_name?: string | null;
  employee_type?: string | null;
  dms_code?: string | null;
  assigned_count: number;
}

interface SaleRejection {
  id?: number | null;
  reason: string;
  rejected_at?: string | null;
  rejected_by_name?: string | null;
}

interface SaleLine {
  id: number;
  product_id: number;
  product_name?: string | null;
  quantity: number;
  unit_price: number;
  total_amount: number;
  payment_status?: string | null;
}

interface SaleRow {
  id: number;
  sale_no?: string | null;
  status: string;
  business_date?: string | null;
  employee_id: number;
  employee_name?: string | null;
  dms_code?: string | null;
  itop_number?: string | null;
  photo_url?: string | null;
  retailer_id?: number | null;
  retailer_name?: string | null;
  retailer_code?: string | null;
  route?: string | null;
  route_name?: string | null;
  payment_status: string;
  total_quantity: number;
  total_amount: number;
  paid_amount: number;
  itopup_sold: number;
  itopup_returned: number;
  notes?: string | null;
  reject_reason?: string | null;
  rejections?: SaleRejection[];
  created_at?: string | null;
  submitted_at?: string | null;
  approved_at?: string | null;
  lines: SaleLine[];
}

interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

export default function DailySalesPage() {
  const router = useRouter();
  const [isNavigating, startNavigation] = useTransition();
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<SaleRow[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [employeeFilter, setEmployeeFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [employeesLoading, setEmployeesLoading] = useState(false);

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draftStatus, setDraftStatus] = useState("");
  const [draftEmployee, setDraftEmployee] = useState("");
  const [draftDateFrom, setDraftDateFrom] = useState("");
  const [draftDateTo, setDraftDateTo] = useState("");

  const [detail, setDetail] = useState<SaleRow | null>(null);
  const [approveTarget, setApproveTarget] = useState<SaleRow | null>(null);
  const [rejectTarget, setRejectTarget] = useState<SaleRow | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [actionLoading, setActionLoading] = useState(false);

  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canCreate = hasPermission("field_sales.create");
  const canEdit = hasPermission("field_sales.edit");
  const canApprove = hasPermission("field_sales.approve");
  const canCreateITopUp = hasPermission("itopup_balance.create");
  const canReject = hasPermission("field_sales.reject");

  const activeFilterCount =
    (statusFilter ? 1 : 0) +
    (employeeFilter ? 1 : 0) +
    (dateFrom || dateTo ? 1 : 0);

  const canApproveSale = (sale: SaleRow) =>
    canApprove &&
    (canCreateITopUp ||
      (!(sale.itopup_sold > 0) && !(sale.itopup_returned > 0)));

  const fetchSales = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = { page, per_page: PER_PAGE };
      if (search) params.search = search;
      if (statusFilter) params.status = statusFilter;
      if (employeeFilter) params.employee_id = Number(employeeFilter);
      if (dateFrom) params.date_from = dateFrom;
      if (dateTo) params.date_to = dateTo;
      const res = await axios.get("/v1/sales", { params, headers: houseHeaders(houseId) });
      setRows(res.data.data || []);
      setPagination(res.data.pagination || null);
    } catch (err) {
      toast.error(apiError(err, t("field_sales.common.error_generic")).message);
    } finally {
      setLoading(false);
    }
  }, [houseId, page, search, statusFilter, employeeFilter, dateFrom, dateTo, t]);

  useEffect(() => {
    fetchSales();
  }, [fetchSales]);

  useEffect(() => {
    if (!houseId) {
      setEmployees([]);
      return;
    }
    let cancelled = false;
    setEmployeesLoading(true);
    axios
      .get("/v1/sales/employees", { headers: houseHeaders(houseId) })
      .then((res) => {
        if (cancelled) return;
        setEmployees(res.data?.data || []);
      })
      .catch(() => {
        if (cancelled) return;
        setEmployees([]);
      })
      .finally(() => {
        if (!cancelled) setEmployeesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [houseId]);

  useEffect(() => {
    return () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
    };
  }, []);

  const openCreate = () => {
    startPageProgress();
    startNavigation(() => router.push("/sales/new"));
  };

  const openEdit = (sale: SaleRow) => {
    startPageProgress();
    startNavigation(() => router.push(`/sales/new?id=${sale.id}`));
  };

  const approveSale = async () => {
    if (!approveTarget) return;
    setActionLoading(true);
    try {
      await axios.post(
        `/v1/sales/${approveTarget.id}/approve`,
        {},
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("field_sales.common.approved_toast"));
      setApproveTarget(null);
      await fetchSales();
    } catch (err) {
      toast.error(apiError(err, t("field_sales.common.error_generic")).message);
    } finally {
      setActionLoading(false);
    }
  };

  const rejectSale = async () => {
    if (!rejectTarget) return;
    if (rejectReason.trim().length < 3) {
      toast.error(t("field_sales.common.reject_reason"));
      return;
    }
    setActionLoading(true);
    try {
      await axios.post(
        `/v1/sales/${rejectTarget.id}/reject`,
        { reason: rejectReason.trim() },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("field_sales.common.rejected_toast"));
      setRejectTarget(null);
      setRejectReason("");
      await fetchSales();
    } catch (err) {
      toast.error(apiError(err, t("field_sales.common.error_generic")).message);
    } finally {
      setActionLoading(false);
    }
  };

  const handleSearch = (value: string) => {
    setSearchInput(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => {
      setSearch(value);
      setPage(1);
    }, 350);
  };

  const openFilters = () => {
    setDraftStatus(statusFilter);
    setDraftEmployee(employeeFilter);
    setDraftDateFrom(dateFrom);
    setDraftDateTo(dateTo);
    setFiltersOpen(true);
  };

  const applyFilters = () => {
    setStatusFilter(draftStatus);
    setEmployeeFilter(draftEmployee);
    setDateFrom(draftDateFrom);
    setDateTo(draftDateTo);
    setPage(1);
    setFiltersOpen(false);
  };

  const clearDraftFilters = () => {
    setDraftStatus("");
    setDraftEmployee("");
    setDraftDateFrom("");
    setDraftDateTo("");
  };

  if (!hasPermission("field_sales.view")) return <AccessDenied />;

  return (
    <div className="w-full min-w-0 space-y-3 pb-12 sm:space-y-6">
      <header className="border-b border-gray-200 pb-4 dark:border-slate-800">
        <nav
          aria-label={t("field_sales.common.breadcrumb_label")}
          className="-mt-2 mb-4 text-[13px]"
        >
          <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
            <li>
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 transition-colors hover:text-gray-700 dark:hover:text-gray-200"
              >
                <Home aria-hidden="true" className="size-4" />
                {t("field_sales.common.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </li>
            <li>{t("nav.field_sales")}</li>
            <li aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
              {t("field_sales.daily.title")}
            </li>
          </ol>
        </nav>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              <ClipboardList aria-hidden="true" className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 sm:text-2xl">
                  {t("field_sales.daily.title")}
                </h1>
                <PageGuideModal pageKey="field_sales.daily" />
              </div>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {t("field_sales.daily.description")}
              </p>
            </div>
          </div>

          <div className="flex w-full items-center gap-2 sm:w-auto sm:shrink-0">
            <button
              onClick={fetchSales}
              title={t("field_sales.common.refresh")}
              aria-label={t("field_sales.common.refresh")}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-gray-200 text-gray-600 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />
            </button>
            {canCreate ? (
              <button
                onClick={openCreate}
                disabled={isNavigating}
                aria-busy={isNavigating}
                className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-primary-600 px-3.5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-70 cursor-pointer sm:flex-none"
              >
                {isNavigating ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Plus className="size-4" aria-hidden="true" />
                )}
                {t("field_sales.common.new_sale")}
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {!houseId ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
          {t("field_sales.common.require_house")}
        </div>
      ) : (
        <>
          <div className="overflow-hidden rounded-2xl border border-gray-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-col gap-3 border-b border-gray-100 px-4 py-3 dark:border-slate-800 lg:flex-row lg:items-center lg:justify-between">
              <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                {t("field_sales.daily.table_title")}
              </h2>
              <div className="flex w-full min-w-0 items-center gap-2 lg:w-auto">
                <div className="relative min-w-0 flex-1 lg:w-64 lg:flex-none">
                  <Search
                    aria-hidden="true"
                    className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-gray-400"
                  />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(event) => handleSearch(event.target.value)}
                    placeholder={t("field_sales.common.search_placeholder")}
                    className="w-full rounded-xl border border-gray-200 bg-white py-2.5 pl-9 pr-3 text-sm text-gray-900 outline-none transition-colors focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900 dark:text-gray-100 cursor-text"
                  />
                </div>
                <button
                  type="button"
                  onClick={openFilters}
                  title={t("field_sales.common.filter_drawer_title")}
                  aria-label={t("field_sales.common.filter_drawer_title")}
                  className="relative inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-gray-200 text-gray-600 transition-colors hover:border-primary-400 hover:bg-primary-50 hover:text-primary-600 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-primary-500/10 dark:hover:text-primary-400 cursor-pointer"
                >
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                  {activeFilterCount > 0 && (
                    <span className="absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full bg-primary-600 text-[10px] font-semibold text-white">
                      {activeFilterCount}
                    </span>
                  )}
                </button>
              </div>
            </div>

            {loading ? (
              <div className="divide-y divide-gray-50 dark:divide-slate-800">
                {Array.from({ length: PER_PAGE }).map((_, index) => (
                  <div
                    key={index}
                    className="flex items-center gap-4 px-4 py-3 animate-pulse"
                  >
                    <div className="flex-1 space-y-2">
                      <div className="h-3 w-32 rounded-md bg-gray-200 dark:bg-slate-700" />
                      <div className="h-2.5 w-24 rounded-md bg-gray-100 dark:bg-slate-800" />
                    </div>
                    <div className="hidden flex-1 space-y-2 sm:block">
                      <div className="h-3 w-24 rounded-md bg-gray-200 dark:bg-slate-700" />
                      <div className="h-2.5 w-16 rounded-md bg-gray-100 dark:bg-slate-800" />
                    </div>
                    <div className="h-5 w-16 rounded-full bg-gray-100 dark:bg-slate-800" />
                  </div>
                ))}
              </div>
            ) : rows.length === 0 ? (
              <div className="p-10 text-center">
                <ClipboardList className="mx-auto size-10 text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("field_sales.common.no_data")}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("field_sales.common.no_data_desc")}
                </p>
              </div>
            ) : (
              <>
                <div className="hidden overflow-x-auto lg:block">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                      <tr>
                        <th className="px-2 py-2">{t("field_sales.common.detail_title")}</th>
                        <th className="px-2 py-2">{t("field_sales.common.employee")}</th>
                        <th className="px-2 py-2">{t("field_sales.common.route")}</th>
                        <th className="px-2 py-2 text-right">{t("field_sales.common.quantity")}</th>
                        <th className="px-2 py-2 text-right">{t("field_sales.common.paid_amount")}</th>
                        <th className="px-2 py-2">{t("inventory.common.status")}</th>
                        <th className="px-2 py-2 text-right">{t("field_sales.common.view")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                      {rows.map((row) => (
                        <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                          <td className="px-2 py-1">
                            <p className="font-semibold">{row.sale_no}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {formatDate(row.business_date)}
                            </p>
                          </td>
                          <td className="px-2 py-1">
                            <p className="font-medium">{row.employee_name}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">{row.dms_code}</p>
                          </td>
                          <td className="px-2 py-1">
                            <p>{row.route_name || "-"}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {row.route || "-"}
                            </p>
                          </td>
                          <td className="px-2 py-1 text-right font-semibold">{row.total_quantity}</td>
                          <td className="px-2 py-1 text-right">
                            <p className="font-semibold">{row.paid_amount.toFixed(2)}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {t(`field_sales.payment.${row.payment_status}`)}
                            </p>
                          </td>
                          <td className="px-2 py-1">
                            <InventoryStatusBadge status={row.status} />
                          </td>
                          <td className="px-2 py-1 text-right">
                            <div className="flex items-center justify-end gap-1">
                              {(row.status === "draft" || row.status === "rejected") && canEdit ? (
                                <button
                                  onClick={() => openEdit(row)}
                                  className="p-1.5 rounded-lg border border-gray-200 hover:bg-gray-50 dark:border-slate-700 dark:hover:bg-slate-800 cursor-pointer"
                                  title={t("inventory.common.edit")}
                                  aria-label={t("inventory.common.edit")}
                                >
                                  <Pencil className="size-3.5" aria-hidden="true" />
                                </button>
                              ) : null}
                              {row.status === "submitted" && canApproveSale(row) ? (
                                <button
                                  onClick={() => setApproveTarget(row)}
                                  className="p-1.5 rounded-lg bg-green-600 text-white hover:bg-green-700 cursor-pointer"
                                  title={t("field_sales.common.approve")}
                                  aria-label={t("field_sales.common.approve")}
                                >
                                  <CheckCircle2 className="size-3.5" aria-hidden="true" />
                                </button>
                              ) : null}
                              {row.status === "submitted" && canReject ? (
                                <button
                                  onClick={() => {
                                    setRejectTarget(row);
                                    setRejectReason("");
                                  }}
                                  className="p-1.5 rounded-lg bg-red-600 text-white hover:bg-red-700 cursor-pointer"
                                  title={t("field_sales.common.reject")}
                                  aria-label={t("field_sales.common.reject")}
                                >
                                  <XCircle className="size-3.5" aria-hidden="true" />
                                </button>
                              ) : null}
                              <button
                                onClick={() => setDetail(row)}
                                className="p-1.5 rounded-lg border border-gray-200 hover:bg-gray-50 dark:border-slate-700 dark:hover:bg-slate-800 cursor-pointer"
                                title={t("field_sales.common.view")}
                                aria-label={t("field_sales.common.view")}
                              >
                                <Eye className="size-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="divide-y divide-gray-100 dark:divide-slate-800 lg:hidden">
                  {rows.map((row) => {
                    const open = expandedId === row.id;
                    return (
                      <div key={row.id}>
                        <button
                          onClick={() => setExpandedId(open ? null : row.id)}
                          aria-expanded={open}
                          className="flex w-full items-center gap-3 px-4 py-3 text-left cursor-pointer"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold">{row.sale_no}</p>
                            <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                              {row.employee_name} • {row.total_quantity} • {row.total_amount.toFixed(2)}
                            </p>
                          </div>
                          <InventoryStatusBadge status={row.status} />
                          {open ? (
                            <ChevronUp className="size-4" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="size-4" aria-hidden="true" />
                          )}
                        </button>
                        {open ? (
                          <div className="space-y-2 px-4 pb-4 text-sm">
                            <InfoRow label={t("field_sales.common.route_name")} value={row.route_name || "-"} />
                            <InfoRow label={t("field_sales.common.route_code")} value={row.route || "-"} />
                            <InfoRow
                              label={t("field_sales.common.payment_status")}
                              value={t(`field_sales.payment.${row.payment_status}`)}
                            />
                            <InfoRow label={t("field_sales.common.paid_amount")} value={row.paid_amount.toFixed(2)} />
                            {row.reject_reason ? (
                              <p className="text-[11px] text-red-500">{row.reject_reason}</p>
                            ) : null}
                            <div className="flex flex-wrap gap-2 pt-1">
                              <button
                                onClick={() => setDetail(row)}
                                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-gray-200 px-3 py-2 text-xs font-semibold dark:border-slate-700 cursor-pointer"
                              >
                                <Eye className="size-3.5" aria-hidden="true" /> {t("field_sales.common.view")}
                              </button>
                              {row.status === "submitted" && canApproveSale(row) ? (
                                <button
                                  onClick={() => setApproveTarget(row)}
                                  className="inline-flex min-h-11 items-center gap-1 rounded-lg bg-green-600 px-3 py-2 text-xs font-semibold text-white cursor-pointer"
                                >
                                  <CheckCircle2 className="size-3.5" aria-hidden="true" /> {t("field_sales.common.approve")}
                                </button>
                              ) : null}
                              {row.status === "submitted" && canReject ? (
                                <button
                                  onClick={() => {
                                    setRejectTarget(row);
                                    setRejectReason("");
                                  }}
                                  className="inline-flex min-h-11 items-center gap-1 rounded-lg bg-red-600 px-3 py-2 text-xs font-semibold text-white cursor-pointer"
                                >
                                  <XCircle className="size-3.5" aria-hidden="true" /> {t("field_sales.common.reject")}
                                </button>
                              ) : null}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {pagination && pagination.total_pages > 1 ? (
              <div className="flex flex-col gap-2 border-t border-gray-100 px-4 py-3 text-xs text-gray-500 dark:border-slate-800 dark:text-gray-400 sm:flex-row sm:items-center sm:justify-between">
                <span>
                  {pagination.page} / {pagination.total_pages} • {pagination.total}
                </span>
                <div className="flex gap-2">
                  <button
                    onClick={() => setPage((value) => Math.max(1, value - 1))}
                    disabled={!pagination.has_prev}
                    className="min-h-11 rounded-lg border border-gray-200 px-3 py-1.5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 cursor-pointer"
                  >
                    {t("field_sales.common.previous")}
                  </button>
                  <button
                    onClick={() => setPage((value) => value + 1)}
                    disabled={!pagination.has_next}
                    className="min-h-11 rounded-lg border border-gray-200 px-3 py-1.5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 cursor-pointer"
                  >
                    {t("field_sales.common.next")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </>
      )}

      <AnimatePresence>
        {filtersOpen && (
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
              aria-label={t("field_sales.common.filter_drawer_title")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("field_sales.common.filter_drawer_title")}
                </h2>
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="p-2 rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-slate-800 dark:hover:text-gray-300 cursor-pointer"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
                <DateRangePicker
                  label={t("field_sales.common.date_range")}
                  value={{ from: draftDateFrom || null, to: draftDateTo || null }}
                  onChange={(range) => {
                    setDraftDateFrom(range.from ?? "");
                    setDraftDateTo(range.to ?? "");
                  }}
                />

                <EntitySelector
                  label={t("field_sales.common.status_filter")}
                  items={SALE_STATUSES.map((status) => ({
                    id: status,
                    label: t(`field_sales.status.${status}`),
                  }))}
                  selectedIds={draftStatus ? [draftStatus] : []}
                  onChange={(ids) => setDraftStatus(ids[0] ? String(ids[0]) : "")}
                  placeholder={t("field_sales.common.all_status")}
                  searchPlaceholder={t("field_sales.common.search_statuses")}
                  emptyMessage={t("field_sales.common.all_status")}
                  noResultsMessage={t("field_sales.common.all_status")}
                  single
                  showSelectAll={false}
                  clearLabel={t("field_sales.common.all_status")}
                  disabled={loading}
                />

                <EntitySelector
                  label={t("field_sales.common.employee")}
                  items={employees.map((employee) => ({
                    id: employee.id,
                    label:
                      employee.employee_name ||
                      employee.dms_code ||
                      `#${employee.id}`,
                    sublabel:
                      [employee.dms_code, employee.employee_type]
                        .filter(Boolean)
                        .join(" · ") || undefined,
                  }))}
                  selectedIds={draftEmployee ? [draftEmployee] : []}
                  onChange={(ids) => setDraftEmployee(ids[0] ? String(ids[0]) : "")}
                  placeholder={t("field_sales.common.all_employees")}
                  searchPlaceholder={t("field_sales.common.search_employees")}
                  emptyMessage={
                    employeesLoading
                      ? t("field_sales.common.loading_employees")
                      : t("field_sales.common.no_employees")
                  }
                  noResultsMessage={t("field_sales.common.no_employees")}
                  single
                  showSelectAll={false}
                  clearLabel={t("field_sales.common.all_employees")}
                  disabled={employeesLoading}
                />
              </div>

              <div className="flex items-center gap-2 border-t border-gray-100 px-5 py-4 dark:border-slate-800 sm:gap-3">
                <button
                  type="button"
                  onClick={clearDraftFilters}
                  className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-300 dark:hover:bg-slate-700 cursor-pointer"
                >
                  {t("field_sales.common.clear_filters")}
                </button>
                <button
                  type="button"
                  onClick={applyFilters}
                  className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-primary-600 px-6 py-2.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-primary-700 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Search className="size-4" aria-hidden="true" />
                  {t("field_sales.common.apply_filters")}
                </button>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {detail ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
          <div className="fixed inset-0 bg-black/40" onClick={() => setDetail(null)} />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("field_sales.common.detail_title")}
            className="relative max-h-[92vh] w-full overflow-y-auto rounded-t-2xl border border-gray-100 bg-white p-4 shadow-2xl dark:border-slate-800 dark:bg-slate-900 sm:max-w-2xl sm:rounded-2xl sm:p-6"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <span className="relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary-50 text-sm font-semibold text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
                  {employeeInitials(detail.employee_name, detail.dms_code)}
                  {resolveImageUrl(detail.photo_url) ? (
                    <img
                      src={resolveImageUrl(detail.photo_url) || ""}
                      alt=""
                      className="absolute inset-0 size-full object-cover"
                      onError={(event) => {
                        event.currentTarget.style.display = "none";
                      }}
                    />
                  ) : null}
                </span>
                <div className="min-w-0">
                  <h2 className="truncate text-lg font-bold text-gray-900 dark:text-gray-100">
                    {detail.employee_name || "-"}
                  </h2>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
                    <span className="font-medium text-gray-700 dark:text-gray-300">
                      {detail.dms_code || "-"}
                    </span>
                    <span
                      aria-hidden="true"
                      className="text-base leading-none text-gray-400 dark:text-gray-500"
                    >
                      •
                    </span>
                    <span className="font-medium text-gray-700 dark:text-gray-300">
                      {detail.itop_number || "-"}
                    </span>
                    <span
                      aria-hidden="true"
                      className="text-base leading-none text-gray-400 dark:text-gray-500"
                    >
                      •
                    </span>
                    <span className="font-medium text-gray-700 dark:text-gray-300">
                      {formatSubmissionDateTime(detail.submitted_at || detail.created_at)}
                    </span>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setDetail(null)}
                  className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
                  aria-label={t("field_sales.common.close")}
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="mt-3 overflow-hidden rounded-xl border border-gray-200 dark:border-slate-700">
              <table className="w-full border-collapse text-sm">
                <tbody>
                  <DetailTableRow
                    label={t("inventory.common.status")}
                    value={
                      <div className="flex flex-wrap items-center gap-2">
                        <InventoryStatusBadge status={detail.status} className="capitalize" />
                        {detail.approved_at ? (
                          <span className="text-xs text-gray-500 dark:text-gray-400">
                            {formatSubmissionDateTime(detail.approved_at)}
                          </span>
                        ) : null}
                      </div>
                    }
                  />
                  <DetailTableRow
                    label={t("field_sales.common.route_name")}
                    value={detail.route_name || "-"}
                  />
                  <DetailTableRow
                    label={t("field_sales.common.route_code")}
                    value={detail.route || "-"}
                  />
                  {detail.rejections && detail.rejections.length > 0 ? (
                    <>
                      <tr>
                        <th
                          colSpan={2}
                          className="border border-gray-200 bg-gray-50 px-2 py-1 text-left text-xs font-bold dark:border-slate-700 dark:bg-slate-800"
                        >
                          {t("field_sales.common.rejection_history")}
                        </th>
                      </tr>
                      {detail.rejections.map((rejection, index) => (
                        <DetailTableRow
                          key={`${rejection.rejected_at || "rejection"}-${index}`}
                          label={formatSubmissionDateTime(rejection.rejected_at)}
                          value={
                            <span className="text-red-600 dark:text-red-400">
                              {rejection.reason}
                            </span>
                          }
                        />
                      ))}
                    </>
                  ) : detail.reject_reason ? (
                    <DetailTableRow
                      label={t("field_sales.common.reject_reason")}
                      value={<span className="text-red-600 dark:text-red-400">{detail.reject_reason}</span>}
                    />
                  ) : null}
                  {detail.notes ? (
                    <DetailTableRow
                      label={t("field_sales.common.notes")}
                      value={<span className="whitespace-pre-wrap">{detail.notes}</span>}
                    />
                  ) : null}
                </tbody>
              </table>
            </div>

            {detail.lines.length > 0 ? (
              <div className="mt-3 overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
                <table className="w-full min-w-[36rem] border-collapse text-sm">
                  <thead>
                    <tr className="bg-gray-50 dark:bg-slate-800">
                      <th className="border border-gray-200 px-2 py-1 text-left dark:border-slate-700">
                        {t("field_sales.common.product")}
                      </th>
                      <th className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {t("field_sales.common.quantity")}
                      </th>
                      <th className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {t("field_sales.common.unit_price")}
                      </th>
                      <th className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {t("field_sales.common.total_amount")}
                      </th>
                      <th className="border border-gray-200 px-2 py-1 text-left dark:border-slate-700">
                        {t("field_sales.common.payment_status")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.lines.map((line) => (
                      <tr key={line.id}>
                        <td className="break-words border border-gray-200 px-2 py-1 dark:border-slate-700">
                          {line.product_name || "-"}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                          {line.quantity}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                          {line.unit_price.toFixed(2)}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                          {line.total_amount.toFixed(2)}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                          {line.payment_status
                            ? t(`field_sales.payment.${line.payment_status}`)
                            : "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50 font-semibold dark:bg-slate-800">
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        {t("field_sales.common.total")}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {detail.total_quantity}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        -
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {detail.total_amount.toFixed(2)}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700" />
                    </tr>
                  </tfoot>
                </table>
              </div>
            ) : null}

            {detail.itopup_sold > 0 || detail.itopup_returned > 0 ? (
              <div className="mt-3 overflow-hidden rounded-xl border border-gray-200 dark:border-slate-700">
                <div className="border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs font-bold dark:border-slate-700 dark:bg-slate-800">
                  {t("field_sales.common.itopup_title")}
                </div>
                <div className="grid grid-cols-2 divide-x divide-gray-200 dark:divide-slate-700">
                  <div className="p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {t("field_sales.common.itopup_sold")}
                    </p>
                    <p className="mt-0.5 text-base font-semibold text-gray-900 dark:text-gray-100">
                      {money(detail.itopup_sold)}
                    </p>
                  </div>
                  <div className="p-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {t("field_sales.common.itopup_returned")}
                    </p>
                    <p className="mt-0.5 text-base font-semibold text-gray-900 dark:text-gray-100">
                      {money(detail.itopup_returned)}
                    </p>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-primary-100 bg-primary-50/60 px-4 py-3 dark:border-primary-500/20 dark:bg-primary-500/10">
              <span className="text-sm font-semibold text-gray-700 dark:text-gray-200">
                {t("field_sales.common.paid_amount")}
              </span>
              <span className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                {money(detail.paid_amount)}
              </span>
            </div>

            {detail.status === "submitted" ? (
              <div className="mt-4 flex gap-2">
                {canApproveSale(detail) ? (
                  <button
                    onClick={() => {
                      setDetail(null);
                      setApproveTarget(detail);
                    }}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl bg-green-600 px-3 py-2.5 text-sm font-semibold text-white cursor-pointer"
                  >
                    <CheckCircle2 className="size-4" aria-hidden="true" /> {t("field_sales.common.approve")}
                  </button>
                ) : null}
                {canReject ? (
                  <button
                    onClick={() => {
                      setDetail(null);
                      setRejectTarget(detail);
                      setRejectReason("");
                    }}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl bg-red-600 px-3 py-2.5 text-sm font-semibold text-white cursor-pointer"
                  >
                    <XCircle className="size-4" aria-hidden="true" /> {t("field_sales.common.reject")}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {approveTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div
            className="fixed inset-0 bg-black/40"
            onClick={() => !actionLoading && setApproveTarget(null)}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("field_sales.common.confirm_approve_title")}
            className="relative mx-4 w-full max-w-sm rounded-2xl border border-gray-100 bg-white p-6 shadow-2xl dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="text-center">
              <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-green-100 dark:bg-green-500/20">
                <CheckCircle2 className="size-6 text-green-600" aria-hidden="true" />
              </div>
              <h3 className="mb-2 text-lg font-bold text-gray-900 dark:text-gray-100">
                {t("field_sales.common.confirm_approve_title")}
              </h3>
              <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
                {t("field_sales.common.confirm_approve_desc")}
              </p>
              <p className="mb-4 text-xs text-gray-400">{approveTarget.sale_no}</p>
              {approveTarget.itopup_sold > 0 || approveTarget.itopup_returned > 0 ? (
                <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-violet-100 bg-violet-50/50 px-3 py-3 text-left dark:border-violet-500/20 dark:bg-violet-500/5">
                  <span className="text-sm font-semibold text-gray-700 dark:text-gray-200">
                    {t("field_sales.common.paid_amount")}
                  </span>
                  <span className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                    {money(approveTarget.paid_amount)}
                  </span>
                </div>
              ) : null}
              <div className="flex justify-center gap-3">
                <button
                  onClick={() => setApproveTarget(null)}
                  disabled={actionLoading}
                  className="rounded-xl border border-gray-200 px-4 py-2 text-sm hover:bg-gray-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {t("field_sales.common.cancel")}
                </button>
                <button
                  onClick={approveSale}
                  disabled={actionLoading}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-green-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 cursor-pointer"
                >
                  {actionLoading ? <Loader2 className="size-4 animate-spin" /> : null}
                  {t("field_sales.common.approve")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {rejectTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div
            className="fixed inset-0 bg-black/40"
            onClick={() => !actionLoading && setRejectTarget(null)}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("field_sales.common.reject_title")}
            className="relative mx-4 w-full max-w-sm rounded-2xl border border-gray-100 bg-white p-6 shadow-2xl dark:border-slate-800 dark:bg-slate-900"
          >
            <h3 className="mb-1 text-lg font-bold text-gray-900 dark:text-gray-100">
              {t("field_sales.common.reject_title")}
            </h3>
            <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">{rejectTarget.sale_no}</p>
            <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
              {t("field_sales.common.reject_reason")}
            </label>
            <textarea
              rows={3}
              value={rejectReason}
              onChange={(event) => setRejectReason(event.target.value)}
              placeholder={t("field_sales.common.reject_placeholder")}
              className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900 cursor-text"
            />
            <div className="mt-4 flex justify-end gap-3">
              <button
                onClick={() => setRejectTarget(null)}
                disabled={actionLoading}
                className="rounded-xl border border-gray-200 px-4 py-2 text-sm hover:bg-gray-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800 cursor-pointer"
              >
                {t("field_sales.common.cancel")}
              </button>
              <button
                onClick={rejectSale}
                disabled={actionLoading}
                className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 cursor-pointer"
              >
                {actionLoading ? <Loader2 className="size-4 animate-spin" /> : null}
                {t("field_sales.common.reject")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function employeeInitials(name?: string | null, dmsCode?: string | null): string {
  const words = (name || "").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toLocaleUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toLocaleUpperCase();
  const code = (dmsCode || "").trim();
  return code ? code.slice(0, 2).toLocaleUpperCase() : "#";
}

function formatSubmissionDateTime(value?: string | null): string {
  if (!value) return "-";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed
    .toLocaleString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    })
    .replace(/\b(am|pm)\b/i, (match) => match.toUpperCase());
}

function InfoRow({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-gray-500 dark:text-gray-400">{label}</span>
      <span className="text-right text-sm font-medium text-gray-900 dark:text-gray-100">{value}</span>
    </div>
  );
}

function DetailTableRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <tr>
      <th
        scope="row"
        className="w-2/5 border border-gray-200 bg-gray-50 px-2 py-1 text-left font-semibold dark:border-slate-700 dark:bg-slate-800"
      >
        {label}
      </th>
      <td className="break-words border border-gray-200 px-2 py-1 dark:border-slate-700">
        {value}
      </td>
    </tr>
  );
}
