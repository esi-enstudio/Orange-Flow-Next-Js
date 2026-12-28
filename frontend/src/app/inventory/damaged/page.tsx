"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Home,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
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
import {
  apiError,
  employeeOptionLabel,
  formatDate,
  groupEmployeesByType,
  houseHeaders,
} from "@/components/inventory/helpers";
import { DAMAGE_REASON_VALUES, damageReasonKey } from "@/components/inventory/damageReasons";

const PER_PAGE = 20;

// Known categories keep a stable, business-first order; anything else follows
// in alphabetical order after them.
const CATEGORY_ORDER = ["sim", "scratch card", "device", "other"];

function categoryLabelKey(category: string): string {
  return category
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

interface HouseOption {
  id: number;
  name: string;
  code?: string | null;
  display_name?: string | null;
}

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
  itop_number?: string | null;
  pool_number?: string | null;
  house_id?: number | null;
}

interface DocumentRow {
  id: number;
  document_no?: string | null;
  document_type?: string;
  return_kind?: string | null;
  status: string;
  business_date?: string | null;
  employee_id?: number | null;
  employee_name?: string | null;
  dms_code?: string | null;
  product_name?: string | null;
  product_code?: string | null;
  total_quantity: number;
  reason?: string | null;
  notes?: string | null;
  created_at?: string | null;
}

interface CombinedRow {
  key: string;
  kind: "damage" | "return";
  row: DocumentRow;
}

interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

interface SummaryProduct {
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  good: number;
  damaged: number;
  replacement: number;
  total?: number;
}

interface SummaryEmployee {
  employee_id: number;
  products: SummaryProduct[];
}

interface Summary {
  by_employee?: SummaryEmployee[];
}

interface MarkLine {
  product_id: string;
  quantity: string;
}

interface FilterValues {
  employeeId: string;
  status: string;
  productId: string;
  dateFrom: string;
  dateTo: string;
}

const EMPTY_FILTERS: FilterValues = {
  employeeId: "",
  status: "",
  productId: "",
  dateFrom: "",
  dateTo: "",
};

export default function DamagedStockPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const canView = hasPermission("inventory.damaged.view");
  const canMark = hasPermission("inventory.damaged.mark");
  const canReturn = hasPermission("inventory.damaged.return");

  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<CombinedRow[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<FilterValues>(EMPTY_FILTERS);
  const [draftFilters, setDraftFilters] = useState<FilterValues>(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);

  const [markOpen, setMarkOpen] = useState(false);
  const [markSaving, setMarkSaving] = useState(false);
  const [houses, setHouses] = useState<HouseOption[]>([]);
  const [markHouseId, setMarkHouseId] = useState("");
  const [markEmployees, setMarkEmployees] = useState<EmployeeOption[]>([]);
  const [markEmployeesLoading, setMarkEmployeesLoading] = useState(false);
  const [markEmployeeStock, setMarkEmployeeStock] = useState<SummaryEmployee | null>(null);
  const [markEmployeeStockLoading, setMarkEmployeeStockLoading] = useState(false);
  const [markEmployee, setMarkEmployee] = useState("");
  const [markReason, setMarkReason] = useState("");
  const [markNotes, setMarkNotes] = useState("");
  const [markLines, setMarkLines] = useState<MarkLine[]>([
    { product_id: "", quantity: "" },
  ]);
  const [markError, setMarkError] = useState<string | null>(null);
  const [markFieldErrors, setMarkFieldErrors] = useState<Record<string, string>>({});

  const [returnOpen, setReturnOpen] = useState(false);
  const [returnSaving, setReturnSaving] = useState(false);
  const [returnEmployee, setReturnEmployee] = useState("");
  const [returnProduct, setReturnProduct] = useState("");
  const [returnQuantity, setReturnQuantity] = useState("");
  const [returnNotes, setReturnNotes] = useState("");
  const [returnError, setReturnError] = useState<string | null>(null);
  const [returnFieldErrors, setReturnFieldErrors] = useState<Record<string, string>>({});

  const fetchLists = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = { page, per_page: PER_PAGE };
      if (search) params.search = search;
      if (filters.employeeId) params.employee_id = Number(filters.employeeId);
      if (filters.status) params.status = filters.status;
      if (filters.productId) params.product_id = Number(filters.productId);
      if (filters.dateFrom) params.date_from = filters.dateFrom;
      if (filters.dateTo) params.date_to = filters.dateTo;
      const res = await axios.get("/v1/inventory/damaged/records", {
        params,
        headers: houseHeaders(houseId),
      });
      setRows(
        (res.data.data || []).map((row: DocumentRow) => ({
          key: `${row.document_type === "damage" ? "damage" : "return"}-${row.id}`,
          kind: row.document_type === "damage" ? ("damage" as const) : ("return" as const),
          row,
        }))
      );
      setPagination(res.data.pagination || null);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setLoading(false);
    }
  }, [houseId, page, search, filters, t]);

  useEffect(() => {
    fetchLists();
  }, [fetchLists]);

  const fetchLookups = useCallback(async () => {
    if (!houseId) return;
    try {
      const [empRes, prodRes, summaryRes] = await Promise.all([
        axios.get("/v1/inventory/employees", { headers: houseHeaders(houseId) }),
        axios.get("/v1/inventory/products", { headers: houseHeaders(houseId) }),
        axios.get("/v1/inventory/summary", { headers: houseHeaders(houseId) }),
      ]);
      setEmployees(empRes.data.data || []);
      setProducts(prodRes.data.data || []);
      setSummary(summaryRes.data.data || null);
    } catch {
      // Lookups are secondary; the list stays usable without them.
    }
  }, [houseId]);

  useEffect(() => {
    fetchLookups();
  }, [fetchLookups]);

  // Accessible houses for the mark-damaged modal picker.
  useEffect(() => {
    if (!canMark) return;
    let cancelled = false;
    axios
      .get("/houses/accessible")
      .then((res) => {
        if (!cancelled) setHouses(Array.isArray(res.data) ? res.data : []);
      })
      .catch(() => {
        if (!cancelled) setHouses([]);
      });
    return () => {
      cancelled = true;
    };
  }, [canMark]);

  // Employees follow the house picked inside the mark-damaged modal.
  useEffect(() => {
    if (!markOpen || !markHouseId) {
      setMarkEmployees([]);
      setMarkEmployeesLoading(false);
      return;
    }
    let cancelled = false;
    setMarkEmployeesLoading(true);
    axios
      .get("/v1/inventory/employees", {
        headers: houseHeaders(Number(markHouseId)),
      })
      .then((res) => {
        if (!cancelled) setMarkEmployees(res.data.data || []);
      })
      .catch(() => {
        if (!cancelled) setMarkEmployees([]);
      })
      .finally(() => {
        if (!cancelled) setMarkEmployeesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [markOpen, markHouseId]);

  // Selected employee's full current stock (good, damaged, replacement).
  useEffect(() => {
    if (!markOpen || !markHouseId || !markEmployee) {
      setMarkEmployeeStock(null);
      setMarkEmployeeStockLoading(false);
      return;
    }
    let cancelled = false;
    setMarkEmployeeStockLoading(true);
    axios
      .get("/v1/inventory/summary", {
        headers: {
          ...houseHeaders(Number(markHouseId)),
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
        params: {
          employee_id: Number(markEmployee),
          _ts: Date.now(),
        },
      })
      .then((res) => {
        if (cancelled) return;
        const rows: SummaryEmployee[] = res.data?.data?.by_employee ?? [];
        setMarkEmployeeStock(
          rows.find((row) => row.employee_id === Number(markEmployee)) ?? null
        );
      })
      .catch(() => {
        if (!cancelled) setMarkEmployeeStock(null);
      })
      .finally(() => {
        if (!cancelled) setMarkEmployeeStockLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [markOpen, markHouseId, markEmployee]);

  const totalRows = pagination?.total ?? rows.length;
  const totalPages = Math.max(pagination?.total_pages ?? Math.ceil(totalRows / PER_PAGE), 1);
  const hasNext = Boolean(pagination?.has_next);
  const hasPrev = Boolean(pagination?.has_prev ?? page > 1);

  const activeFilterCount =
    Number(Boolean(filters.employeeId)) +
    Number(Boolean(filters.status)) +
    Number(Boolean(filters.productId)) +
    Number(Boolean(filters.dateFrom || filters.dateTo));

  const employeesItems = employees.map((employee) => ({
    id: String(employee.id),
    label: employee.employee_name || employee.dms_code || `#${employee.id}`,
    sublabel: employee.dms_code || undefined,
    badge: employee.employee_type ? employee.employee_type.toUpperCase() : undefined,
  }));

  // Same grouped, formatted employee list as the Stock Returns modal.
  const markEmployeeGroups = useMemo(
    () =>
      groupEmployeesByType(markEmployees).map((group) => ({
        ...group,
        label: t(`inventory.common.employee_groups.${group.key}`),
      })),
    [markEmployees, t]
  );

  const markStockGroups = useMemo(() => {
    const stockProducts = markEmployeeStock?.products ?? [];
    const groups = new Map<string, SummaryProduct[]>();
    for (const product of stockProducts) {
      const category = (product.category || "other").trim() || "other";
      const list = groups.get(category);
      if (list) list.push(product);
      else groups.set(category, [product]);
    }
    const orderIndex = (category: string) => {
      const index = CATEGORY_ORDER.indexOf(category.toLowerCase());
      return index === -1 ? CATEGORY_ORDER.length : index;
    };
    return Array.from(groups.entries())
      .sort(([a], [b]) => {
        const diff = orderIndex(a) - orderIndex(b);
        return diff !== 0 ? diff : a.localeCompare(b);
      })
      .map(([category, items]) => ({
        category,
        products: [...items].sort((a, b) =>
          (a.product_name || "").localeCompare(b.product_name || "")
        ),
      }));
  }, [markEmployeeStock]);

  const categoryLabel = (category: string) => {
    const key = `inventory.common.product_categories.${categoryLabelKey(category)}`;
    const label = t(key);
    return label === key ? category : label;
  };

  const productItems = products.map((product) => ({
    id: String(product.id),
    label: product.product_name,
    sublabel: product.product_code || undefined,
  }));

  const statusItems = ["submitted", "verified", "posted", "rejected"].map((value) => ({
    id: value,
    label: t(`inventory.status.${value}`),
  }));

  const damagedAvailable = useMemo(() => {
    const employeeId = Number(returnEmployee);
    const productId = Number(returnProduct);
    if (!employeeId || !productId) return 0;
    const employee = (summary?.by_employee ?? []).find(
      (item) => item.employee_id === employeeId
    );
    const product = (employee?.products ?? []).find(
      (item) => item.product_id === productId
    );
    return product?.damaged ?? 0;
  }, [summary, returnEmployee, returnProduct]);

  const openMarkModal = () => {
    setMarkHouseId(selectedHouse?.id ? String(selectedHouse.id) : "");
    setMarkEmployee("");
    setMarkReason("");
    setMarkNotes("");
    setMarkLines([{ product_id: "", quantity: "" }]);
    setMarkError(null);
    setMarkFieldErrors({});
    setMarkOpen(true);
  };

  const openReturnModal = () => {
    setReturnEmployee("");
    setReturnProduct("");
    setReturnQuantity("");
    setReturnNotes("");
    setReturnError(null);
    setReturnFieldErrors({});
    setReturnOpen(true);
  };

  const submitMark = async () => {
    setMarkError(null);
    setMarkFieldErrors({});
    if (!markHouseId) {
      setMarkFieldErrors({ house_id: t("inventory.common.required_house") });
      return;
    }
    if (!markEmployee) {
      setMarkFieldErrors({ employee_id: t("inventory.common.required_employee") });
      return;
    }
    if (!markReason) {
      setMarkFieldErrors({ reason: t("inventory.damaged.missing_reason") });
      return;
    }
    const lines: { product_id: number; quantity: number }[] = [];
    for (const line of markLines) {
      if (!line.product_id) {
        setMarkFieldErrors({ lines: t("inventory.common.required_product") });
        return;
      }
      const quantity = Number.parseInt(line.quantity, 10);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        setMarkFieldErrors({ quantity: t("inventory.damaged.invalid_quantity") });
        return;
      }
      lines.push({ product_id: Number(line.product_id), quantity });
    }
    if (lines.length === 0) {
      setMarkFieldErrors({ lines: t("inventory.common.required_product") });
      return;
    }
    setMarkSaving(true);
    try {
      await axios.post(
        "/v1/inventory/damages",
        {
          employee_id: Number(markEmployee),
          reason: markReason,
          notes: markNotes.trim() || undefined,
          idempotency_key: crypto.randomUUID(),
          lines,
        },
        { headers: houseHeaders(Number(markHouseId)) }
      );
      toast.success(t("inventory.damaged.mark_success"));
      setMarkOpen(false);
      fetchLists();
      fetchLookups();
    } catch (err) {
      const parsed = apiError(err, t("inventory.common.error_generic"));
      setMarkError(parsed.message);
      setMarkFieldErrors(parsed.fields || {});
    } finally {
      setMarkSaving(false);
    }
  };

  const submitReturn = async () => {
    setReturnError(null);
    setReturnFieldErrors({});
    if (!returnEmployee) {
      setReturnFieldErrors({ employee_id: t("inventory.common.required_employee") });
      return;
    }
    if (!returnProduct) {
      setReturnFieldErrors({ product_id: t("inventory.common.required_return_product") });
      return;
    }
    const quantity = Number.parseInt(returnQuantity, 10);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      setReturnFieldErrors({ quantity: t("inventory.damaged.invalid_quantity") });
      return;
    }
    if (quantity > damagedAvailable) {
      setReturnError(
        t("inventory.damaged.return_insufficient", { available: damagedAvailable })
      );
      return;
    }
    setReturnSaving(true);
    try {
      await axios.post(
        "/v1/inventory/damaged/returns",
        {
          employee_id: Number(returnEmployee),
          product_id: Number(returnProduct),
          quantity,
          notes: returnNotes.trim() || undefined,
          idempotency_key: crypto.randomUUID(),
        },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.damaged.return_success"));
      setReturnOpen(false);
      fetchLists();
      fetchLookups();
    } catch (err) {
      const parsed = apiError(err, t("inventory.common.error_generic"));
      setReturnError(parsed.message);
      setReturnFieldErrors(parsed.fields || {});
    } finally {
      setReturnSaving(false);
    }
  };

  if (!canView) return <AccessDenied />;

  if (!houseId) {
    return (
      <div className="w-full min-w-0 space-y-3 sm:space-y-5">
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      </div>
    );
  }

  const renderRowDetails = (item: CombinedRow) => {
    const { row, kind } = item;
    return (
      <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
        <div>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t("inventory.damaged.type")}
          </p>
          <p className="font-medium">
            {kind === "damage"
              ? t("inventory.damaged.kind_damage")
              : t("inventory.damaged.kind_return")}
          </p>
        </div>
        <div>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t("inventory.common.employee")}
          </p>
          <p className="font-medium">
            {row.employee_name || row.dms_code || "—"}
          </p>
        </div>
        <div>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t("inventory.common.product")}
          </p>
          <p className="font-medium">
            {row.product_name || "—"}
            {row.product_code ? ` (${row.product_code})` : ""}
          </p>
        </div>
        <div>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t("inventory.common.quantity")}
          </p>
          <p className="font-medium">{row.total_quantity}</p>
        </div>
        <div>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t("inventory.common.business_date")}
          </p>
          <p className="font-medium">{formatDate(row.business_date)}</p>
        </div>
        {row.reason ? (
          <div>
            <p className="text-[11px] text-gray-500 dark:text-gray-400">
              {t("inventory.common.reason")}
            </p>
            <p className="font-medium">{t(damageReasonKey(row.reason))}</p>
          </div>
        ) : null}
      </div>
    );
  };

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
            <li
              aria-current="page"
              className="font-medium text-gray-700 dark:text-gray-200"
            >
              {t("inventory.damaged.title")}
            </li>
          </ol>
        </nav>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2 sm:gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 dark:bg-amber-500/20">
              <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-xl font-bold text-gray-900 dark:text-gray-100 sm:text-2xl">
                  {t("inventory.damaged.title")}
                </h1>
                <PageGuideModal pageKey="inventory.damaged" />
              </div>
              <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 sm:text-sm">
                {t("inventory.damaged.description")}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canMark ? (
              <button
                type="button"
                onClick={openMarkModal}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-700"
              >
                <Plus className="h-4 w-4" />
                {t("inventory.damaged.mark_button")}
              </button>
            ) : null}
            {canReturn ? (
              <button
                type="button"
                onClick={openReturnModal}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-200 dark:hover:bg-slate-700"
              >
                <AlertTriangle className="h-4 w-4" />
                {t("inventory.damaged.return_button")}
              </button>
            ) : null}
          </div>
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
                placeholder={t("inventory.common.search_placeholder")}
                className="w-full rounded-lg border border-gray-200 bg-white py-2 pl-9 pr-3 text-sm text-gray-900 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-100"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setDraftFilters(filters);
                setFiltersOpen(true);
              }}
              title={t("inventory.damaged.filter.open")}
              aria-label={t("inventory.damaged.filter.open")}
              className="relative shrink-0 cursor-pointer rounded-lg border border-gray-200 bg-white p-2.5 text-gray-600 transition-colors hover:border-primary-400 hover:text-primary-600 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-300"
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
            onClick={fetchLists}
            className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-4 w-4" />
            {t("inventory.common.refresh")}
          </button>
        </div>

        {loading ? (
          <div className="divide-y divide-gray-100 dark:divide-slate-800">
            {Array.from({ length: 5 }).map((_, index) => (
              <div
                key={index}
                className="flex animate-pulse items-center gap-4 px-4 py-4"
              >
                <div className="h-3 w-24 rounded bg-gray-200 dark:bg-slate-700" />
                <div className="h-3 w-32 rounded bg-gray-100 dark:bg-slate-800" />
                <div className="hidden flex-1 sm:block">
                  <div className="h-3 w-40 rounded bg-gray-100 dark:bg-slate-800" />
                </div>
                <div className="h-3 w-12 rounded bg-gray-200 dark:bg-slate-700" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <AlertTriangle className="mx-auto mb-2 h-10 w-10 text-gray-300 dark:text-slate-600" />
            <p className="text-sm font-semibold text-gray-700 dark:text-gray-200">
              {t("inventory.damaged.empty")}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t("inventory.damaged.empty_desc")}
            </p>
          </div>
        ) : (
          <>
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                  <tr>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.document_no")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.damaged.type")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.employee")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.product")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.common.quantity")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.business_date")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.status")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((item) => (
                    <tr
                      key={item.key}
                      className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40"
                    >
                      <td className="border border-gray-200 px-2 py-1 font-medium dark:border-slate-700">
                        {item.row.document_no || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        {item.kind === "damage"
                          ? t("inventory.damaged.kind_damage")
                          : t("inventory.damaged.kind_return")}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p>{item.row.employee_name || "—"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {item.row.dms_code || ""}
                        </p>
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p>{item.row.product_name || "—"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {item.row.product_code || ""}
                        </p>
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                        {item.row.total_quantity}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 whitespace-nowrap dark:border-slate-700">
                        {formatDate(item.row.business_date)}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <InventoryStatusBadge status={item.row.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="space-y-2 p-3 lg:hidden">
              {rows.map((item) => {
                const expanded = expandedKey === item.key;
                return (
                  <div
                    key={item.key}
                    className="rounded-xl border border-gray-200 dark:border-slate-700"
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedKey(expanded ? null : item.key)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 p-3 text-left"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                          {item.row.document_no || "—"}
                        </p>
                        <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                          {item.row.employee_name || "—"} ·{" "}
                          {item.row.product_name || "—"} · {item.row.total_quantity}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <InventoryStatusBadge status={item.row.status} />
                        {expanded ? (
                          <ChevronUp className="h-4 w-4 text-gray-400" />
                        ) : (
                          <ChevronDown className="h-4 w-4 text-gray-400" />
                        )}
                      </div>
                    </button>
                    {expanded ? (
                      <div className="border-t border-gray-100 p-3 dark:border-slate-800">
                        {renderRowDetails(item)}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-gray-100 px-4 py-3 dark:border-slate-800">
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("inventory.damaged.page_info", {
                  current: page,
                  total: totalPages,
                })}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!hasPrev}
                  onClick={() => setPage((current) => Math.max(current - 1, 1))}
                  className="inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-gray-200 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700"
                >
                  {t("inventory.common.previous")}
                </button>
                <button
                  type="button"
                  disabled={!hasNext}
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
              aria-label={t("inventory.damaged.filter.open")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.damaged.filter.title")}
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
                  label={t("inventory.common.employee")}
                  items={employeesItems}
                  selectedIds={
                    draftFilters.employeeId ? [draftFilters.employeeId] : []
                  }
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
                  closeOnSelect
                  showSelectAll={false}
                />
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
                  closeOnSelect
                  showSelectAll={false}
                />
                <EntitySelector
                  label={t("inventory.common.product")}
                  items={productItems}
                  selectedIds={draftFilters.productId ? [draftFilters.productId] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      productId: ids.length ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.common.all_products")}
                  searchPlaceholder={t("inventory.common.search")}
                  emptyMessage={t("inventory.common.no_data")}
                  noResultsMessage={t("inventory.common.no_data")}
                  selectAllLabel={t("inventory.common.select_all")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                  closeOnSelect
                  showSelectAll={false}
                />
                <DateRangePicker
                  label={t("inventory.damaged.filter.date_range")}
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
                  onClick={() => {
                    setDraftFilters(EMPTY_FILTERS);
                  }}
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
                  {t("inventory.damaged.filter.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        ) : null}
      </AnimatePresence>

      {markOpen ? (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900 sm:p-6">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.damaged.mark_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.damaged.mark_desc")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMarkOpen(false)}
                aria-label={t("inventory.common.close")}
                className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="mark-house"
                    className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300"
                  >
                    {t("inventory.common.house")} <span className="text-red-500">*</span>
                  </label>
                  <select
                    id="mark-house"
                    value={markHouseId}
                    onChange={(event) => {
                      setMarkHouseId(event.target.value);
                      setMarkEmployee("");
                      setMarkFieldErrors((current) => ({
                        ...current,
                        house_id: "",
                        employee_id: "",
                      }));
                    }}
                    disabled={markSaving}
                    className="min-h-11 w-full cursor-pointer rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900"
                  >
                    <option value="">{t("inventory.common.select_house")}</option>
                    {houses.map((house) => (
                      <option key={house.id} value={house.id}>
                        {house.display_name ||
                          `${house.name}${house.code ? ` (${house.code})` : ""}`}
                      </option>
                    ))}
                  </select>
                  {markFieldErrors.house_id ? (
                    <p className="mt-1 text-xs text-red-600">{markFieldErrors.house_id}</p>
                  ) : null}
                </div>
                <div>
                  <label
                    htmlFor="mark-employee"
                    className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300"
                  >
                    {t("inventory.common.employee")} <span className="text-red-500">*</span>
                  </label>
                  <select
                    id="mark-employee"
                    value={markEmployee}
                    onChange={(event) => {
                      setMarkEmployee(event.target.value);
                      setMarkFieldErrors((current) => ({ ...current, employee_id: "" }));
                    }}
                    disabled={markSaving || !markHouseId || markEmployeesLoading}
                    className="min-h-11 w-full cursor-pointer rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900"
                  >
                    <option value="">
                      {!markHouseId
                        ? t("inventory.common.select_house")
                        : markEmployeesLoading
                          ? t("inventory.common.loading")
                          : t("inventory.common.select_employee")}
                    </option>
                    {markEmployeeGroups.map((group) => (
                      <optgroup key={group.key} label={group.label}>
                        {group.items.map((employee) => (
                          <option key={employee.id} value={employee.id}>
                            {employeeOptionLabel(employee)}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  {markFieldErrors.employee_id ? (
                    <p className="mt-1 text-xs text-red-600">{markFieldErrors.employee_id}</p>
                  ) : null}
                </div>
              </div>

              {markEmployee ? (
                <div className="rounded-xl border border-gray-100 bg-gray-50/60 p-3 dark:border-slate-800 dark:bg-slate-800/30">
                  <h3 className="mb-2 text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("inventory.damaged.employee_stock_title")}
                  </h3>
                  {markEmployeeStockLoading ? (
                    <div className="grid grid-cols-1 gap-2 animate-pulse sm:grid-cols-2">
                      {Array.from({ length: 4 }).map((_, index) => (
                        <div
                          key={index}
                          className="space-y-2 rounded-xl border border-gray-100 p-3 dark:border-slate-800"
                        >
                          <div className="h-3 w-32 rounded bg-gray-200 dark:bg-slate-700" />
                          <div className="h-2.5 w-20 rounded bg-gray-100 dark:bg-slate-800" />
                        </div>
                      ))}
                    </div>
                  ) : markStockGroups.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-gray-200 p-4 text-center text-sm text-gray-500 dark:border-slate-700 dark:text-gray-400">
                      {t("inventory.damaged.employee_stock_empty")}
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {markStockGroups.map((group) => (
                        <div key={group.category}>
                          <h4 className="mb-1.5 text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                            {categoryLabel(group.category)}
                          </h4>
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            {group.products.map((product) => (
                              <div
                                key={product.product_id}
                                className="rounded-xl border border-gray-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                                      {product.product_name || `#${product.product_id}`}
                                    </p>
                                    <p className="mt-0.5 font-mono text-[11px] text-gray-500 dark:text-gray-400">
                                      {product.product_code || "—"}
                                    </p>
                                  </div>
                                  <div className="shrink-0 text-right">
                                    <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                                      {t("inventory.common.total")}
                                    </p>
                                    <p className="text-sm font-bold tabular-nums text-gray-900 dark:text-gray-100">
                                      {Number(product.total ?? 0).toLocaleString()}
                                    </p>
                                  </div>
                                </div>
                                <div className="mt-2 grid grid-cols-3 gap-1 text-center">
                                  <div className="rounded-lg bg-emerald-50 px-1 py-1 dark:bg-emerald-500/10">
                                    <p className="text-[10px] text-emerald-700 dark:text-emerald-300">
                                      {t("inventory.damaged.stock_good")}
                                    </p>
                                    <p className="text-xs font-bold tabular-nums text-emerald-800 dark:text-emerald-200">
                                      {Number(product.good ?? 0).toLocaleString()}
                                    </p>
                                  </div>
                                  <div className="rounded-lg bg-red-50 px-1 py-1 dark:bg-red-500/10">
                                    <p className="text-[10px] text-red-700 dark:text-red-300">
                                      {t("inventory.damaged.stock_damaged")}
                                    </p>
                                    <p className="text-xs font-bold tabular-nums text-red-800 dark:text-red-200">
                                      {Number(product.damaged ?? 0).toLocaleString()}
                                    </p>
                                  </div>
                                  <div className="rounded-lg bg-amber-50 px-1 py-1 dark:bg-amber-500/10">
                                    <p className="text-[10px] text-amber-700 dark:text-amber-300">
                                      {t("inventory.damaged.stock_replacement")}
                                    </p>
                                    <p className="text-xs font-bold tabular-nums text-amber-800 dark:text-amber-200">
                                      {Number(product.replacement ?? 0).toLocaleString()}
                                    </p>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              <div className="space-y-2">
                {markLines.map((line, index) => (
                  <div
                    key={index}
                    className="grid grid-cols-1 gap-2 rounded-xl border border-gray-200 p-3 dark:border-slate-700 sm:grid-cols-[1fr_110px_auto]"
                  >
                    <div className="min-w-0">
                      <label
                        htmlFor={`mark-product-${index}`}
                        className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300"
                      >
                        {t("inventory.common.product")} <span className="text-red-500">*</span>
                      </label>
                      <select
                        id={`mark-product-${index}`}
                        value={line.product_id}
                        onChange={(event) =>
                          setMarkLines((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index
                                ? { ...row, product_id: event.target.value }
                                : row
                            )
                          )
                        }
                        disabled={markSaving}
                        className="h-11 w-full cursor-pointer rounded-xl border border-gray-200 bg-white px-3 text-sm outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 lg:h-9"
                      >
                        <option value="">{t("inventory.common.select_product")}</option>
                        {products.map((product) => (
                          <option key={product.id} value={product.id}>
                            {product.product_name}
                            {product.product_code ? ` (${product.product_code})` : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                        {t("inventory.common.quantity")}
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={line.quantity}
                        onChange={(event) =>
                          setMarkLines((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index
                                ? { ...row, quantity: event.target.value }
                                : row
                            )
                          )
                        }
                        className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900 lg:h-9"
                      />
                    </div>
                    <div className="flex items-end">
                      <button
                        type="button"
                        disabled={markLines.length === 1}
                        onClick={() =>
                          setMarkLines((current) =>
                            current.filter((_, rowIndex) => rowIndex !== index)
                          )
                        }
                        aria-label={t("inventory.damaged.remove_product")}
                        className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl border border-gray-200 text-gray-500 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 lg:h-9 lg:w-9"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setMarkLines((current) => [
                      ...current,
                      { product_id: "", quantity: "" },
                    ])
                  }
                  className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-gray-300 px-3 text-sm text-gray-600 dark:border-slate-600 dark:text-gray-300"
                >
                  <Plus className="h-4 w-4" />
                  {t("inventory.damaged.add_product")}
                </button>
                {markFieldErrors.lines ? (
                  <p className="text-xs text-red-500">{markFieldErrors.lines}</p>
                ) : null}
                {markFieldErrors.quantity ? (
                  <p className="text-xs text-red-500">{markFieldErrors.quantity}</p>
                ) : null}
              </div>
              <div>
                <label
                  htmlFor="mark-reason"
                  className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300"
                >
                  {t("inventory.common.reason")} <span className="text-red-500">*</span>
                </label>
                <select
                  id="mark-reason"
                  value={markReason}
                  onChange={(event) => {
                    setMarkReason(event.target.value);
                    setMarkFieldErrors((current) => ({ ...current, reason: "" }));
                  }}
                  disabled={markSaving}
                  className="min-h-11 w-full cursor-pointer rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900"
                >
                  <option value="">{t("inventory.damaged.select_reason")}</option>
                  {DAMAGE_REASON_VALUES.map((value) => (
                    <option key={value} value={value}>
                      {t(damageReasonKey(value))}
                    </option>
                  ))}
                </select>
                {markFieldErrors.reason ? (
                  <p className="mt-1 text-xs text-red-600">{markFieldErrors.reason}</p>
                ) : null}
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.common.notes")}
                </label>
                <textarea
                  value={markNotes}
                  onChange={(event) => setMarkNotes(event.target.value)}
                  rows={3}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
              </div>
              {markError ? (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-500/10 dark:text-red-300">
                  {markError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMarkOpen(false)}
                  className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
                >
                  {t("inventory.common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={markSaving}
                  onClick={submitMark}
                  className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {markSaving
                    ? t("inventory.common.saving")
                    : t("inventory.damaged.submit_mark")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {returnOpen ? (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.damaged.return_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.damaged.return_desc")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReturnOpen(false)}
                aria-label={t("inventory.common.close")}
                className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4">
              <EntitySelector
                label={t("inventory.common.employee")}
                items={employeesItems}
                selectedIds={returnEmployee ? [returnEmployee] : []}
                onChange={(ids) => setReturnEmployee(ids.length ? String(ids[0]) : "")}
                placeholder={t("inventory.common.select_employee")}
                searchPlaceholder={t("inventory.common.employee_search")}
                emptyMessage={t("inventory.common.no_data")}
                noResultsMessage={t("inventory.common.no_data")}
                selectAllLabel={t("inventory.common.select_all")}
                clearLabel={t("inventory.common.clear")}
                selectedLabel={t("inventory.common.selected")}
                error={returnFieldErrors.employee_id}
                single
                portal
              />
              <EntitySelector
                label={t("inventory.common.product")}
                items={productItems}
                selectedIds={returnProduct ? [returnProduct] : []}
                onChange={(ids) => setReturnProduct(ids.length ? String(ids[0]) : "")}
                placeholder={t("inventory.common.select_product")}
                searchPlaceholder={t("inventory.common.search")}
                emptyMessage={t("inventory.common.no_data")}
                noResultsMessage={t("inventory.common.no_data")}
                selectAllLabel={t("inventory.common.select_all")}
                clearLabel={t("inventory.common.clear")}
                selectedLabel={t("inventory.common.selected")}
                error={returnFieldErrors.product_id}
                single
                portal
              />
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.common.quantity")}
                </label>
                <input
                  type="number"
                  min={1}
                  value={returnQuantity}
                  onChange={(event) => setReturnQuantity(event.target.value)}
                  className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
                <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.damaged.damaged_available", {
                    available: damagedAvailable,
                  })}
                </p>
                {returnFieldErrors.quantity ? (
                  <p className="mt-1 text-xs text-red-500">
                    {returnFieldErrors.quantity}
                  </p>
                ) : null}
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.common.notes")}
                </label>
                <textarea
                  value={returnNotes}
                  onChange={(event) => setReturnNotes(event.target.value)}
                  rows={3}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
              </div>
              {returnError ? (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-500/10 dark:text-red-300">
                  {returnError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setReturnOpen(false)}
                  className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
                >
                  {t("inventory.common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={returnSaving}
                  onClick={submitReturn}
                  className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {returnSaving
                    ? t("inventory.common.saving")
                    : t("inventory.damaged.submit_return")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
