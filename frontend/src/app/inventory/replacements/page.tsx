"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Home,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { DateRangePicker } from "@/components/date-picker";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
import { InventoryStatusBadge } from "@/components/inventory/InventoryStatusBadge";
import { apiError, formatDate, houseHeaders } from "@/components/inventory/helpers";
import { DAMAGE_REASON_VALUES, damageReasonKey } from "@/components/inventory/damageReasons";

const PER_PAGE = 20;
const TODAY = new Date().toISOString().slice(0, 10);

interface ProductOption {
  id: number;
  product_name: string;
  product_code?: string | null;
  category?: string | null;
}

interface EmployeeOption {
  id: number;
  employee_name?: string | null;
  dms_code?: string | null;
  employee_type?: string | null;
}

interface RetailerOption {
  id: number;
  name: string;
  retailer_code?: string | null;
  employee_id?: number | null;
  itop_number?: string | null;
  thana?: string | null;
}

interface ReplacementRow {
  id: number;
  request_no?: string | null;
  status: string;
  employee_id: number;
  employee_name?: string | null;
  dms_code?: string | null;
  retailer_id: number;
  retailer_name?: string | null;
  retailer_code?: string | null;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  sale_id?: number | null;
  sale_no?: string | null;
  requested_quantity: number;
  approved_quantity: number;
  delivered_quantity: number;
  damage_reason: string;
  reason_details?: string | null;
  reported_date?: string | null;
  business_date?: string | null;
  notes?: string | null;
  verification_notes?: string | null;
  reject_reason?: string | null;
  issue_document_no?: string | null;
  created_at?: string | null;
}

interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

interface FilterValues {
  status: string;
  retailerId: string;
  employeeId: string;
  productId: string;
  dateFrom: string;
  dateTo: string;
}

const EMPTY_FILTERS: FilterValues = {
  status: "",
  retailerId: "",
  employeeId: "",
  productId: "",
  dateFrom: "",
  dateTo: "",
};

interface Eligibility {
  sold: number;
  replaced: number;
  eligible: number;
}

export default function RetailerReplacementsPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const canView = hasPermission("inventory.replacement.view");
  const canCreate = hasPermission("inventory.replacement.create");
  const canDeliver = hasPermission("inventory.replacement.deliver");

  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<ReplacementRow[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<FilterValues>(EMPTY_FILTERS);
  const [draftFilters, setDraftFilters] = useState<FilterValues>(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [retailers, setRetailers] = useState<RetailerOption[]>([]);
  const [retailerQuery, setRetailerQuery] = useState("");
  const retailerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retailerId, setRetailerId] = useState("");
  const [productId, setProductId] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [saleId, setSaleId] = useState("");
  const [requestedQuantity, setRequestedQuantity] = useState("");
  const [damageReason, setDamageReason] = useState("");
  const [reasonDetails, setReasonDetails] = useState("");
  const [reportedDate, setReportedDate] = useState(TODAY);
  const [notes, setNotes] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [eligibility, setEligibility] = useState<Eligibility | null>(null);
  const [eligibilityLoading, setEligibilityLoading] = useState(false);

  const [detailRow, setDetailRow] = useState<ReplacementRow | null>(null);
  const [deliverRow, setDeliverRow] = useState<ReplacementRow | null>(null);
  const [deliverQty, setDeliverQty] = useState("");
  const [deliverNotes, setDeliverNotes] = useState("");
  const [deliverError, setDeliverError] = useState<string | null>(null);
  const [savingDeliver, setSavingDeliver] = useState(false);

  const fetchList = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = { page, per_page: PER_PAGE };
      if (search) params.search = search;
      if (filters.status) params.status = filters.status;
      if (filters.retailerId) params.retailer_id = Number(filters.retailerId);
      if (filters.employeeId) params.employee_id = Number(filters.employeeId);
      if (filters.productId) params.product_id = Number(filters.productId);
      if (filters.dateFrom) params.date_from = filters.dateFrom;
      if (filters.dateTo) params.date_to = filters.dateTo;
      const res = await axios.get("/v1/inventory/replacements", {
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
  }, [houseId, page, search, filters, t]);

  useEffect(() => {
    fetchList();
  }, [fetchList]);

  const fetchLookups = useCallback(async () => {
    if (!houseId) return;
    try {
      const [empRes, prodRes] = await Promise.all([
        axios.get("/v1/inventory/employees", { headers: houseHeaders(houseId) }),
        axios.get("/v1/inventory/products", { headers: houseHeaders(houseId) }),
      ]);
      setEmployees(empRes.data.data || []);
      const simProducts = (prodRes.data.data || []).filter((product: ProductOption) =>
        (product.category || "").toLowerCase().includes("sim")
      );
      setProducts(simProducts);
    } catch {
      // Lookups are secondary; the list stays usable without them.
    }
  }, [houseId]);

  useEffect(() => {
    fetchLookups();
  }, [fetchLookups]);

  const fetchRetailers = useCallback(
    async (query: string) => {
      if (!houseId) return;
      try {
        const res = await axios.get("/v1/inventory/replacements/lookups/retailers", {
          params: { search: query || undefined, limit: 50 },
          headers: houseHeaders(houseId),
        });
        setRetailers(res.data.data || []);
      } catch {
        setRetailers([]);
      }
    },
    [houseId]
  );

  useEffect(() => {
    if (retailerTimer.current) clearTimeout(retailerTimer.current);
    retailerTimer.current = setTimeout(() => {
      fetchRetailers(retailerQuery);
    }, 300);
    return () => {
      if (retailerTimer.current) clearTimeout(retailerTimer.current);
    };
  }, [retailerQuery, fetchRetailers]);

  useEffect(() => {
    if (!createOpen || !houseId || !retailerId || !productId) {
      setEligibility(null);
      return;
    }
    let cancelled = false;
    setEligibilityLoading(true);
    axios
      .get("/v1/inventory/replacements/eligibility", {
        params: { retailer_id: Number(retailerId), product_id: Number(productId) },
        headers: houseHeaders(houseId),
      })
      .then((res) => {
        if (!cancelled) setEligibility(res.data.data || null);
      })
      .catch(() => {
        if (!cancelled) setEligibility(null);
      })
      .finally(() => {
        if (!cancelled) setEligibilityLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [createOpen, houseId, retailerId, productId]);

  const activeFilterCount = Object.values(filters).filter(Boolean).length;

  const employeesItems = employees.map((employee) => ({
    id: String(employee.id),
    label: employee.employee_name || employee.dms_code || `#${employee.id}`,
    sublabel: employee.dms_code || undefined,
    badge: employee.employee_type ? employee.employee_type.toUpperCase() : undefined,
  }));

  const productsItems = products.map((product) => ({
    id: String(product.id),
    label: product.product_name,
    sublabel: product.product_code || undefined,
  }));

  const retailerItems = useMemo(
    () =>
      retailers.map((retailer) => ({
        id: String(retailer.id),
        label: retailer.name,
        sublabel: [retailer.retailer_code, retailer.itop_number].filter(Boolean).join(" • ") || undefined,
      })),
    [retailers]
  );

  const statusItems = [
    "submitted",
    "received",
    "replacement_issued",
    "partially_delivered",
    "completed",
    "rejected",
  ].map((value) => ({ id: value, label: t(`inventory.status.${value}`) }));

  const reasonItems = DAMAGE_REASON_VALUES.map((value) => ({
    id: value,
    label: t(damageReasonKey(value)),
  }));

  const openCreateModal = () => {
    setRetailerId("");
    setProductId("");
    setEmployeeId("");
    setSaleId("");
    setRequestedQuantity("");
    setDamageReason("");
    setReasonDetails("");
    setReportedDate(TODAY);
    setNotes("");
    setFormError(null);
    setFieldErrors({});
    setEligibility(null);
    setRetailerQuery("");
    setCreateOpen(true);
    fetchRetailers("");
  };

  const openDeliverModal = (row: ReplacementRow) => {
    const remaining = Math.max(row.approved_quantity - row.delivered_quantity, 0);
    setDeliverQty(String(remaining));
    setDeliverNotes("");
    setDeliverError(null);
    setDeliverRow(row);
  };

  const submitCreate = async () => {
    setFormError(null);
    setFieldErrors({});
    if (!retailerId) {
      setFieldErrors({ retailer_id: t("inventory.replacements.required_retailer") });
      return;
    }
    if (!productId) {
      setFieldErrors({ product_id: t("inventory.common.required_product") });
      return;
    }
    const quantity = Number.parseInt(requestedQuantity, 10);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      setFieldErrors({ requested_quantity: t("inventory.common.invalid_quantity") });
      return;
    }
    if (eligibility && quantity > eligibility.eligible) {
      setFieldErrors({
        requested_quantity: t("inventory.replacements.eligible_exceeded", {
          eligible: eligibility.eligible,
        }),
      });
      return;
    }
    if (!damageReason) {
      setFieldErrors({ damage_reason: t("inventory.damaged.missing_reason") });
      return;
    }
    if (!reportedDate) {
      setFieldErrors({ reported_date: t("inventory.replacements.required_date") });
      return;
    }
    setSaving(true);
    try {
      await axios.post(
        "/v1/inventory/replacements",
        {
          employee_id: employeeId ? Number(employeeId) : undefined,
          retailer_id: Number(retailerId),
          product_id: Number(productId),
          requested_quantity: quantity,
          sale_id: saleId ? Number(saleId) : undefined,
          damage_reason: damageReason,
          reason_details: reasonDetails.trim() || undefined,
          reported_date: reportedDate,
          notes: notes.trim() || undefined,
          idempotency_key: crypto.randomUUID(),
        },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.replacements.created_success"));
      setCreateOpen(false);
      fetchList();
    } catch (err) {
      const parsed = apiError(err, t("inventory.common.error_generic"));
      setFormError(parsed.message);
      setFieldErrors(parsed.fields || {});
    } finally {
      setSaving(false);
    }
  };

  const submitDeliver = async () => {
    if (!deliverRow) return;
    setDeliverError(null);
    const quantity = Number.parseInt(deliverQty, 10);
    const remaining = deliverRow.approved_quantity - deliverRow.delivered_quantity;
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > remaining) {
      setDeliverError(
        t("inventory.replacements.deliver_max", { remaining: Math.max(remaining, 0) })
      );
      return;
    }
    setSavingDeliver(true);
    try {
      await axios.post(
        `/v1/inventory/replacements/${deliverRow.id}/deliver`,
        { delivered_quantity: quantity, notes: deliverNotes.trim() || undefined },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.replacements.deliver_success"));
      setDeliverRow(null);
      setDetailRow(null);
      fetchList();
    } catch (err) {
      setDeliverError(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setSavingDeliver(false);
    }
  };

  if (!canView) return <AccessDenied />;

  if (!houseId) {
    return (
      <div className="w-full min-w-0 space-y-3">
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      </div>
    );
  }

  const canDeliverRow = (row: ReplacementRow) =>
    canDeliver &&
    (row.status === "replacement_issued" || row.status === "partially_delivered");

  return (
    <div className="w-full min-w-0 space-y-3 sm:space-y-5">
      <header className="space-y-3 border-b border-gray-100 pb-3 dark:border-slate-800">
        <nav
          aria-label={t("inventory.common.breadcrumb_label")}
          className="text-xs text-gray-500 dark:text-gray-400"
        >
          <ol className="flex flex-wrap items-center gap-1.5">
            <li>
              <Link
                href="/"
                className="inline-flex items-center gap-1 transition-colors hover:text-gray-700 dark:hover:text-gray-200"
              >
                <Home aria-hidden="true" className="h-3.5 w-3.5" />
                {t("inventory.common.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true">
              <ChevronRight className="h-3.5 w-3.5" />
            </li>
            <li>{t("nav.inventory")}</li>
            <li aria-hidden="true">
              <ChevronRight className="h-3.5 w-3.5" />
            </li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-200">
              {t("inventory.replacements.title")}
            </li>
          </ol>
        </nav>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2 sm:gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-100 dark:bg-indigo-500/20">
              <Repeat className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-xl font-bold text-gray-900 dark:text-gray-100 sm:text-2xl">
                  {t("inventory.replacements.title")}
                </h1>
                <PageGuideModal pageKey="inventory.replacements" />
              </div>
              <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 sm:text-sm">
                {t("inventory.replacements.description")}
              </p>
            </div>
          </div>
          {canCreate ? (
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700"
            >
              <Plus className="h-4 w-4" />
              {t("inventory.replacements.new_button")}
            </button>
          ) : null}
        </div>
      </header>

      <div className="overflow-hidden rounded-xl border border-gray-100 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 border-b border-gray-100 px-4 py-3 dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="relative min-w-0 flex-1 sm:max-w-xs">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
                placeholder={t("inventory.replacements.search_placeholder")}
                className="w-full rounded-lg border border-gray-200 bg-white py-2 pl-9 pr-3 text-sm text-gray-900 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-100"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setDraftFilters(filters);
                setFiltersOpen(true);
              }}
              title={t("inventory.replacements.filter.open")}
              aria-label={t("inventory.replacements.filter.open")}
              className="relative shrink-0 cursor-pointer rounded-lg border border-gray-200 bg-white p-2.5 text-gray-600 hover:border-primary-400 hover:text-primary-600 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-300"
            >
              <SlidersHorizontal className="h-4 w-4" />
              {activeFilterCount > 0 ? (
                <span className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-primary-600 text-[10px] font-semibold text-white">
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
          </div>
          <button
            type="button"
            onClick={fetchList}
            className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-4 w-4" />
            {t("inventory.common.refresh")}
          </button>
        </div>

        {loading ? (
          <div className="divide-y divide-gray-100 dark:divide-slate-800">
            {Array.from({ length: 5 }).map((_, index) => (
              <div key={index} className="flex animate-pulse items-center gap-4 px-4 py-4">
                <div className="h-3 w-24 rounded bg-gray-200 dark:bg-slate-700" />
                <div className="h-3 w-32 rounded bg-gray-100 dark:bg-slate-800" />
                <div className="hidden flex-1 sm:block">
                  <div className="h-3 w-40 rounded bg-gray-100 dark:bg-slate-800" />
                </div>
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <Repeat className="mx-auto mb-2 h-10 w-10 text-gray-300 dark:text-slate-600" />
            <p className="text-sm font-semibold text-gray-700 dark:text-gray-200">
              {t("inventory.replacements.empty")}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t("inventory.replacements.empty_desc")}
            </p>
          </div>
        ) : (
          <>
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                  <tr>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.replacements.request_no")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.replacements.retailer")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.employee")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.product")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.replacements.requested")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.replacements.approved")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.replacements.delivered")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.status")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_verification.actions")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                      <td className="border border-gray-200 px-2 py-1 font-medium dark:border-slate-700">
                        {row.request_no || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p>{row.retailer_name || "—"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {row.retailer_code || ""}
                        </p>
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        {row.employee_name || row.dms_code || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p>{row.product_name || "—"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {row.product_code || ""}
                        </p>
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {row.requested_quantity}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {row.approved_quantity}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {row.delivered_quantity}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <InventoryStatusBadge status={row.status} />
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setDetailRow(row)}
                            className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-3 text-xs font-medium text-gray-600 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
                          >
                            {t("inventory.common.view")}
                          </button>
                          {canDeliverRow(row) ? (
                            <button
                              type="button"
                              onClick={() => openDeliverModal(row)}
                              className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-3 text-xs font-medium text-white hover:bg-primary-700"
                            >
                              {t("inventory.replacements.deliver_button")}
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="space-y-2 p-3 lg:hidden">
              {rows.map((row) => {
                const expanded = expandedId === row.id;
                return (
                  <div key={row.id} className="rounded-xl border border-gray-200 dark:border-slate-700">
                    <button
                      type="button"
                      onClick={() => setExpandedId(expanded ? null : row.id)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 p-3 text-left"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold">{row.request_no || "—"}</p>
                        <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                          {row.retailer_name || "—"} · {row.product_name || "—"}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <InventoryStatusBadge status={row.status} />
                        {expanded ? <ChevronUp className="h-4 w-4 text-gray-400" /> : <ChevronDown className="h-4 w-4 text-gray-400" />}
                      </div>
                    </button>
                    {expanded ? (
                      <div className="space-y-2 border-t border-gray-100 p-3 text-xs dark:border-slate-800">
                        <p>
                          {t("inventory.common.employee")}: {row.employee_name || "—"}
                        </p>
                        <p>
                          {t("inventory.replacements.requested")}: {row.requested_quantity} ·{" "}
                          {t("inventory.replacements.approved")}: {row.approved_quantity} ·{" "}
                          {t("inventory.replacements.delivered")}: {row.delivered_quantity}
                        </p>
                        {row.reported_date ? (
                          <p>
                            {t("inventory.replacements.reported_date")}: {formatDate(row.reported_date)}
                          </p>
                        ) : null}
                        <div className="flex gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => setDetailRow(row)}
                            className="min-h-11 flex-1 cursor-pointer rounded-lg border border-gray-200 px-3 text-xs font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
                          >
                            {t("inventory.common.view")}
                          </button>
                          {canDeliverRow(row) ? (
                            <button
                              type="button"
                              onClick={() => openDeliverModal(row)}
                              className="min-h-11 flex-1 cursor-pointer rounded-lg bg-primary-600 px-3 text-xs font-medium text-white"
                            >
                              {t("inventory.replacements.deliver_button")}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-gray-100 px-4 py-3 dark:border-slate-800">
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("inventory.common.page_info", {
                  current: page,
                  total: Math.max(pagination?.total_pages ?? 1, 1),
                })}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!pagination?.has_prev}
                  onClick={() => setPage((current) => Math.max(current - 1, 1))}
                  className="inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-gray-200 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700"
                >
                  {t("inventory.common.previous")}
                </button>
                <button
                  type="button"
                  disabled={!pagination?.has_next}
                  onClick={() => setPage((current) => current + 1)}
                  className="inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-gray-200 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700"
                >
                  {t("inventory.common.next")}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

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
              aria-label={t("inventory.replacements.filter.open")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.replacements.filter.title")}
                </h2>
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  aria-label={t("inventory.common.close")}
                  className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
                <EntitySelector
                  label={t("inventory.common.status")}
                  items={statusItems}
                  selectedIds={draftFilters.status ? [draftFilters.status] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      status: ids.length ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.common.all_status")}
                  searchPlaceholder={t("inventory.common.search")}
                  emptyMessage={t("inventory.common.no_data")}
                  noResultsMessage={t("inventory.common.no_data")}
                  selectAllLabel={t("inventory.common.select_all")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                />
                <EntitySelector
                  label={t("inventory.replacements.retailer")}
                  items={retailerItems}
                  selectedIds={draftFilters.retailerId ? [draftFilters.retailerId] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      retailerId: ids.length ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.replacements.retailer_placeholder")}
                  searchPlaceholder={t("inventory.replacements.retailer_search")}
                  emptyMessage={t("inventory.replacements.no_retailers")}
                  noResultsMessage={t("inventory.replacements.no_retailers")}
                  onSearchChange={(q) => fetchRetailers(q)}
                  selectAllLabel={t("inventory.common.select_all")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                />
                <EntitySelector
                  label={t("inventory.common.employee")}
                  items={employeesItems}
                  selectedIds={draftFilters.employeeId ? [draftFilters.employeeId] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      employeeId: ids.length ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.common.select_employee")}
                  searchPlaceholder={t("inventory.common.employee_search")}
                  emptyMessage={t("inventory.common.no_data")}
                  noResultsMessage={t("inventory.common.no_data")}
                  selectAllLabel={t("inventory.common.select_all")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                />
                <EntitySelector
                  label={t("inventory.common.product")}
                  items={productsItems}
                  selectedIds={draftFilters.productId ? [draftFilters.productId] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      productId: ids.length ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.common.select_product")}
                  searchPlaceholder={t("inventory.common.search")}
                  emptyMessage={t("inventory.common.no_data")}
                  noResultsMessage={t("inventory.common.no_data")}
                  selectAllLabel={t("inventory.common.select_all")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                />
                <DateRangePicker
                  label={t("inventory.replacements.filter.date_range")}
                  value={{
                    from: draftFilters.dateFrom || null,
                    to: draftFilters.dateTo || null,
                  }}
                  onChange={(range) =>
                    setDraftFilters((current) => ({
                      ...current,
                      dateFrom: range.from ?? "",
                      dateTo: range.to ?? "",
                    }))
                  }
                />
              </div>
              <div className="flex items-center gap-2 border-t border-gray-100 px-5 py-4 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setDraftFilters(EMPTY_FILTERS)}
                  className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
                >
                  {t("inventory.common.clear")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFilters(draftFilters);
                    setPage(1);
                    setFiltersOpen(false);
                  }}
                  className="min-h-11 flex-1 cursor-pointer rounded-lg bg-primary-600 px-6 text-sm font-medium text-white hover:bg-primary-700"
                >
                  {t("inventory.replacements.filter.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        ) : null}
      </AnimatePresence>

      {createOpen ? (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.replacements.create_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.create_desc")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                aria-label={t("inventory.common.close")}
                className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4">
              <EntitySelector
                label={t("inventory.replacements.retailer")}
                items={retailerItems}
                selectedIds={retailerId ? [retailerId] : []}
                onChange={(ids) => setRetailerId(ids.length ? String(ids[0]) : "")}
                placeholder={t("inventory.replacements.retailer_placeholder")}
                searchPlaceholder={t("inventory.replacements.retailer_search")}
                emptyMessage={t("inventory.replacements.no_retailers")}
                noResultsMessage={t("inventory.replacements.no_retailers")}
                onSearchChange={(q) => {
                  setRetailerQuery(q);
                  fetchRetailers(q);
                }}
                remoteSearch
                selectAllLabel={t("inventory.common.select_all")}
                clearLabel={t("inventory.common.clear")}
                selectedLabel={t("inventory.common.selected")}
                error={fieldErrors.retailer_id}
                single
                portal
              />
              <EntitySelector
                label={t("inventory.common.product")}
                items={productsItems}
                selectedIds={productId ? [productId] : []}
                onChange={(ids) => setProductId(ids.length ? String(ids[0]) : "")}
                placeholder={t("inventory.common.select_product")}
                searchPlaceholder={t("inventory.common.search")}
                emptyMessage={t("inventory.common.no_data")}
                noResultsMessage={t("inventory.common.no_data")}
                selectAllLabel={t("inventory.common.select_all")}
                clearLabel={t("inventory.common.clear")}
                selectedLabel={t("inventory.common.selected")}
                error={fieldErrors.product_id}
                single
                portal
              />
              <EntitySelector
                label={t("inventory.common.employee")}
                items={employeesItems}
                selectedIds={employeeId ? [employeeId] : []}
                onChange={(ids) => setEmployeeId(ids.length ? String(ids[0]) : "")}
                placeholder={t("inventory.replacements.employee_placeholder")}
                searchPlaceholder={t("inventory.common.employee_search")}
                emptyMessage={t("inventory.common.no_data")}
                noResultsMessage={t("inventory.common.no_data")}
                selectAllLabel={t("inventory.common.select_all")}
                clearLabel={t("inventory.common.clear")}
                selectedLabel={t("inventory.common.selected")}
                error={fieldErrors.employee_id}
                single
                portal
              />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                    {t("inventory.replacements.requested_quantity")}
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={requestedQuantity}
                    onChange={(event) => setRequestedQuantity(event.target.value)}
                    className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                  />
                  {eligibilityLoading ? (
                    <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                      {t("inventory.replacements.eligible_loading")}
                    </p>
                  ) : eligibility ? (
                    <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                      {t("inventory.replacements.eligible_hint", {
                        eligible: eligibility.eligible,
                        sold: eligibility.sold,
                        replaced: eligibility.replaced,
                      })}
                    </p>
                  ) : null}
                  {fieldErrors.requested_quantity ? (
                    <p className="mt-1 text-xs text-red-500">
                      {fieldErrors.requested_quantity}
                    </p>
                  ) : null}
                </div>
                <div>
                  <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                    {t("inventory.replacements.reported_date")}
                  </label>
                  <input
                    type="date"
                    value={reportedDate}
                    max={TODAY}
                    onChange={(event) => setReportedDate(event.target.value)}
                    className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                  />
                  {fieldErrors.reported_date ? (
                    <p className="mt-1 text-xs text-red-500">
                      {fieldErrors.reported_date}
                    </p>
                  ) : null}
                </div>
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.replacements.sale_id")}
                </label>
                <input
                  type="number"
                  min={1}
                  value={saleId}
                  onChange={(event) => setSaleId(event.target.value)}
                  className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
                <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.sale_id_hint")}
                </p>
                {fieldErrors.sale_id ? (
                  <p className="mt-1 text-xs text-red-500">{fieldErrors.sale_id}</p>
                ) : null}
              </div>
              <EntitySelector
                label={t("inventory.common.reason")}
                items={reasonItems}
                selectedIds={damageReason ? [damageReason] : []}
                onChange={(ids) => setDamageReason(ids.length ? String(ids[0]) : "")}
                placeholder={t("inventory.damaged.select_reason")}
                searchPlaceholder={t("inventory.common.search")}
                emptyMessage={t("inventory.common.no_data")}
                noResultsMessage={t("inventory.common.no_data")}
                selectAllLabel={t("inventory.common.select_all")}
                clearLabel={t("inventory.common.clear")}
                selectedLabel={t("inventory.common.selected")}
                error={fieldErrors.damage_reason}
                single
                portal
              />
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.replacements.reason_details")}
                </label>
                <textarea
                  value={reasonDetails}
                  onChange={(event) => setReasonDetails(event.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.common.notes")}
                </label>
                <textarea
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
              </div>
              {formError ? (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-500/10 dark:text-red-300">
                  {formError}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
                >
                  {t("inventory.common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={submitCreate}
                  className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {saving ? t("inventory.common.saving") : t("inventory.common.submit")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {detailRow ? (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {detailRow.request_no || t("inventory.replacements.detail_title")}
                </h2>
                <div className="mt-1">
                  <InventoryStatusBadge status={detailRow.status} />
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDetailRow(null)}
                aria-label={t("inventory.common.close")}
                className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.retailer")}
                </p>
                <p className="font-medium">
                  {detailRow.retailer_name || "—"}
                  {detailRow.retailer_code ? ` (${detailRow.retailer_code})` : ""}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.common.employee")}
                </p>
                <p className="font-medium">
                  {detailRow.employee_name || detailRow.dms_code || "—"}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.common.product")}
                </p>
                <p className="font-medium">
                  {detailRow.product_name || "—"}
                  {detailRow.product_code ? ` (${detailRow.product_code})` : ""}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.sale_id")}
                </p>
                <p className="font-medium">{detailRow.sale_no || detailRow.sale_id || "—"}</p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.requested")}
                </p>
                <p className="font-medium">{detailRow.requested_quantity}</p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.approved")}
                </p>
                <p className="font-medium">{detailRow.approved_quantity}</p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.delivered")}
                </p>
                <p className="font-medium">{detailRow.delivered_quantity}</p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.reported_date")}
                </p>
                <p className="font-medium">{formatDate(detailRow.reported_date)}</p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.common.reason")}
                </p>
                <p className="font-medium">{t(damageReasonKey(detailRow.damage_reason))}</p>
              </div>
              <div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.issue_document")}
                </p>
                <p className="font-medium">{detailRow.issue_document_no || "—"}</p>
              </div>
              {detailRow.reason_details ? (
                <div className="sm:col-span-2">
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("inventory.replacements.reason_details")}
                  </p>
                  <p className="font-medium">{detailRow.reason_details}</p>
                </div>
              ) : null}
              {detailRow.notes ? (
                <div className="sm:col-span-2">
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("inventory.common.notes")}
                  </p>
                  <p className="font-medium">{detailRow.notes}</p>
                </div>
              ) : null}
              {detailRow.verification_notes ? (
                <div className="sm:col-span-2">
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("inventory.damaged_verification.verification_notes")}
                  </p>
                  <p className="font-medium">{detailRow.verification_notes}</p>
                </div>
              ) : null}
              {detailRow.reject_reason ? (
                <div className="sm:col-span-2">
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("inventory.damaged_verification.reject_reason")}
                  </p>
                  <p className="font-medium">{detailRow.reject_reason}</p>
                </div>
              ) : null}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              {canDeliverRow(detailRow) ? (
                <button
                  type="button"
                  onClick={() => {
                    setDetailRow(null);
                    openDeliverModal(detailRow);
                  }}
                  className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700"
                >
                  {t("inventory.replacements.deliver_button")}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setDetailRow(null)}
                className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
              >
                {t("inventory.common.close")}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {deliverRow ? (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.replacements.deliver_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.deliver_desc")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDeliverRow(null)}
                aria-label={t("inventory.common.close")}
                className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.replacements.delivered_quantity")}
                </label>
                <input
                  type="number"
                  min={1}
                  value={deliverQty}
                  onChange={(event) => setDeliverQty(event.target.value)}
                  className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
                <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.replacements.deliver_max", {
                    remaining: Math.max(
                      deliverRow.approved_quantity - deliverRow.delivered_quantity,
                      0
                    ),
                  })}
                </p>
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.common.notes")}
                </label>
                <textarea
                  value={deliverNotes}
                  onChange={(event) => setDeliverNotes(event.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
              </div>
              {deliverError ? (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-500/10 dark:text-red-300">
                  {deliverError}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDeliverRow(null)}
                  className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
                >
                  {t("inventory.common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={savingDeliver}
                  onClick={submitDeliver}
                  className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {savingDeliver
                    ? t("inventory.common.saving")
                    : t("inventory.replacements.deliver_submit")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
