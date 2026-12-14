"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Boxes,
  ChevronRight,
  CreditCard,
  Cpu,
  Home,
  RefreshCw,
  Search,
  Smartphone,
  Warehouse,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { apiError, houseHeaders } from "@/components/inventory/helpers";

const PER_PAGE = 20;

// Known categories keep a stable, business-first order; anything else follows in
// alphabetical order after them.
const CATEGORY_ORDER = ["sim", "scratch card", "device", "other"];

interface ProductStock {
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  available: number;
  assigned: number;
  quarantine: number;
  sold?: number;
  total: number;
}

interface Summary {
  house: {
    available: number;
    assigned: number;
    quarantine: number;
  };
  by_product: ProductStock[];
  by_employee: {
    employee_id: number;
    employee_name?: string | null;
    dms_code?: string | null;
    assigned: number;
  }[];
}

interface CategoryCard {
  category: string;
  products: number;
  available: number;
  assigned: number;
  quarantine: number;
  total: number;
}

interface ItopupHolder {
  employee_id: number;
  name: string | null;
  dms_code: string | null;
  balance: number;
}

interface ItopupData {
  houseBalance: number | null;
  holders: ItopupHolder[];
}

interface BalanceRow {
  id: number;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  location_key: string;
  employee_id?: number | null;
  employee_name?: string | null;
  dms_code?: string | null;
  quantity: number;
}

interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

function locationLabel(row: BalanceRow): string {
  if (row.location_key === "house") return "house";
  if (row.location_key === "quarantine") return "quarantine";
  return "employee";
}

// Product categories come from the database; translate the known ones and fall
// back to the stored value for any custom category.
function categoryLabelKey(category: string): string {
  return category
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// Static class strings (never built dynamically) so Tailwind keeps them in the bundle.
function categoryStyle(category: string) {
  const value = category.toLowerCase();
  if (value.includes("scratch")) {
    return {
      icon: CreditCard,
      tone: "bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-400",
    };
  }
  if (value.includes("sim")) {
    return {
      icon: Smartphone,
      tone: "bg-blue-50 text-blue-600 dark:bg-blue-500/10 dark:text-blue-400",
    };
  }
  if (value.includes("device")) {
    return {
      icon: Cpu,
      tone: "bg-violet-50 text-violet-600 dark:bg-violet-500/10 dark:text-violet-400",
    };
  }
  return {
    icon: Boxes,
    tone: "bg-gray-100 text-gray-600 dark:bg-slate-800 dark:text-gray-300",
  };
}

function formatQty(value: number): string {
  return value.toLocaleString("en-US");
}

// Lakh grouping (15,36,256) matches how BDT is written locally; decimals only
// appear when the stored balance actually carries them.
function formatBDT(value: number): string {
  return value.toLocaleString("en-IN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}

export default function MotherStockPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;
  const canViewItopup = hasPermission("itopup_balance.view");

  const [loading, setLoading] = useState(true);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [itopup, setItopup] = useState<ItopupData | null>(null);
  const [itopupLoading, setItopupLoading] = useState(false);
  const [itopupError, setItopupError] = useState(false);
  const itopupRequestId = useRef(0);
  const [rows, setRows] = useState<BalanceRow[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");

  const fetchSummary = useCallback(async () => {
    if (!houseId) {
      setSummary(null);
      setSummaryLoading(false);
      return;
    }
    setSummaryLoading(true);
    try {
      const res = await axios.get("/v1/inventory/summary", {
        headers: houseHeaders(houseId),
      });
      setSummary(res.data.data);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setSummaryLoading(false);
    }
  }, [houseId, t]);

  const fetchItopup = useCallback(async () => {
    if (!houseId || !canViewItopup) {
      setItopup(null);
      setItopupLoading(false);
      setItopupError(false);
      return;
    }
    const requestId = ++itopupRequestId.current;
    setItopupLoading(true);
    setItopupError(false);
    try {
      const res = await axios.get("/itopup-balance", {
        headers: houseHeaders(houseId),
      });
      if (requestId !== itopupRequestId.current) return;
      const data = res.data?.data ?? {};
      const mother = Array.isArray(data.mother)
        ? data.mother.find((row: { house_id: number }) => row.house_id === houseId)
        : null;
      setItopup({
        houseBalance: mother?.balance ?? 0,
        holders: Array.isArray(data.rso) ? data.rso : [],
      });
    } catch {
      // Secondary metric: keep the header quiet (—) instead of stacking toasts.
      if (requestId !== itopupRequestId.current) return;
      setItopup(null);
      setItopupError(true);
    } finally {
      if (requestId === itopupRequestId.current) setItopupLoading(false);
    }
  }, [houseId, canViewItopup]);

  const fetchBalances = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = { page, per_page: PER_PAGE };
      if (search) params.search = search;
      const res = await axios.get("/v1/inventory/stock-balances", {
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
  }, [houseId, page, search, t]);

  useEffect(() => {
    fetchBalances();
  }, [fetchBalances]);

  useEffect(() => {
    fetchSummary();
  }, [fetchSummary]);

  useEffect(() => {
    fetchItopup();
  }, [fetchItopup]);

  // The search box is an immediate filter, so it is debounced.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 400);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Products belong to a house, so a house switch clears the search.
  useEffect(() => {
    setSearchInput("");
    setSearch("");
    setPage(1);
  }, [houseId]);

  // Roll every product balance up into one card per product category. The total
  // is the combined house + employee + quarantine quantity, matching the product
  // table's total column.
  const categoryCards = useMemo<CategoryCard[]>(() => {
    const grouped = new Map<string, CategoryCard>();
    for (const product of summary?.by_product ?? []) {
      const label = (product.category ?? "").trim() || "Other";
      const key = label.toLowerCase();
      const card =
        grouped.get(key) ??
        ({
          category: label,
          products: 0,
          available: 0,
          assigned: 0,
          quarantine: 0,
          total: 0,
        } satisfies CategoryCard);
      card.products += 1;
      card.available += product.available;
      card.assigned += product.assigned;
      card.quarantine += product.quarantine;
      card.total += product.total;
      grouped.set(key, card);
    }

    const orderIndex = (category: string) => {
      const index = CATEGORY_ORDER.indexOf(category.toLowerCase());
      return index === -1 ? CATEGORY_ORDER.length : index;
    };

    return [...grouped.values()].sort(
      (a, b) =>
        orderIndex(a.category) - orderIndex(b.category) ||
        a.category.localeCompare(b.category)
    );
  }, [summary]);

  if (!hasPermission("inventory.view")) return <AccessDenied />;

  const totalQuantity = categoryCards.reduce((sum, card) => sum + card.total, 0);

  const categoryLabel = (category: string) => {
    const key = `inventory.mother_stock.categories.${categoryLabelKey(category)}`;
    const label = t(key);
    return label === key ? category : label;
  };

  return (
    <div className="w-full min-w-0 space-y-3 sm:space-y-5">
      <header className="space-y-3 pb-3 border-b border-gray-100 dark:border-slate-800">
        <nav
          aria-label={t("inventory.common.breadcrumb_label")}
          className="text-xs text-gray-500 dark:text-gray-400"
        >
          <ol className="flex flex-wrap items-center gap-1.5">
            <li>
              <Link href="/" className="inline-flex items-center gap-1 transition-colors hover:text-gray-700 dark:hover:text-gray-200">
                <Home aria-hidden="true" className="w-3.5 h-3.5" />
                {t("inventory.common.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true"><ChevronRight className="w-3.5 h-3.5" /></li>
            <li>{t("nav.inventory")}</li>
            <li aria-hidden="true"><ChevronRight className="w-3.5 h-3.5" /></li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-200">
              {t("inventory.mother_stock.title")}
            </li>
          </ol>
        </nav>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-2 sm:gap-3 min-w-0 flex-1">
            <div className="w-10 h-10 rounded-xl bg-green-100 dark:bg-green-500/20 flex items-center justify-center shrink-0">
              <Warehouse className="w-5 h-5 text-green-600" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100 truncate">
                  {t("inventory.mother_stock.title")}
                </h1>
                <PageGuideModal pageKey="inventory.mother_stock" />
              </div>
              <p className="text-xs sm:text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                {t("inventory.mother_stock.description")}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
            {canViewItopup && houseId ? (
              <div className="min-w-0 text-left sm:text-right">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500 sm:text-[11px]">
                  {t("inventory.mother_stock.itopup_balance")}
                </p>
                {itopupLoading && !itopup ? (
                  <div className="mt-1 h-5 w-24 animate-pulse rounded-md bg-gray-200 dark:bg-slate-700 sm:ml-auto" />
                ) : (
                  <p
                    className="text-base font-bold font-mono text-gray-900 dark:text-gray-100 sm:text-xl"
                    title={itopupError ? t("inventory.mother_stock.itopup_unavailable") : undefined}
                  >
                    {itopup?.houseBalance == null ? "—" : `BDT ${formatBDT(itopup.houseBalance)}`}
                  </p>
                )}
              </div>
            ) : null}
            <button
              onClick={() => {
                fetchBalances();
                fetchSummary();
              fetchItopup();
            }}
            className="min-h-11 min-w-11 shrink-0 inline-flex items-center justify-center rounded-xl border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
            title={t("inventory.common.refresh")}
            aria-label={t("inventory.common.refresh")}
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          </div>
        </div>
      </header>

      {!houseId ? (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      ) : (
        <>
          {/* Category summary: every card stands on its own, outside any section wrapper. */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.mother_stock.by_category_title")}
                </h2>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                  {t("inventory.mother_stock.by_category_desc")}
                </p>
              </div>
              <div className="text-right shrink-0">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                  {t("inventory.mother_stock.total_stock")}
                </p>
                <p className="text-lg font-bold font-mono text-gray-900 dark:text-gray-100">
                  {formatQty(totalQuantity)}
                </p>
              </div>
            </div>

            {summaryLoading && !summary ? (
              <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-3 sm:gap-4">
                {Array.from({ length: 4 }).map((_, index) => (
                  <div
                    key={index}
                    className="rounded-xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-4 animate-pulse"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="w-8 h-8 rounded-lg bg-gray-200 dark:bg-slate-700" />
                      <div className="h-2.5 w-16 rounded-md bg-gray-100 dark:bg-slate-800" />
                    </div>
                    <div className="mt-4 h-2.5 w-20 rounded-md bg-gray-100 dark:bg-slate-800" />
                    <div className="mt-2 h-6 w-24 rounded-md bg-gray-200 dark:bg-slate-700" />
                    <div className="mt-3 grid grid-cols-3 gap-2 border-t border-gray-100 dark:border-slate-800 pt-2.5">
                      {Array.from({ length: 3 }).map((__, cell) => (
                        <div key={cell} className="space-y-1.5">
                          <div className="h-2 w-10 rounded-md bg-gray-100 dark:bg-slate-800" />
                          <div className="h-3 w-8 rounded-md bg-gray-200 dark:bg-slate-700" />
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : categoryCards.length === 0 ? (
              <div className="rounded-xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-8 text-center">
                <Warehouse className="w-10 h-10 mx-auto text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.mother_stock.empty")}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.mother_stock.empty_desc")}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-3 sm:gap-4">
                {categoryCards.map((card) => {
                  const { icon: Icon, tone } = categoryStyle(card.category);
                  return (
                    <div
                      key={card.category}
                      className="min-w-0 rounded-xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-4"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className={cn("p-2 rounded-lg shrink-0", tone)}>
                          <Icon className="w-4 h-4" />
                        </div>
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                          {t("inventory.mother_stock.category_products", {
                            count: card.products,
                          })}
                        </span>
                      </div>
                      <p className="mt-3 text-[11px] font-semibold text-gray-500 dark:text-gray-400 truncate">
                        {categoryLabel(card.category)}
                      </p>
                      <p className="text-2xl font-bold font-mono text-gray-900 dark:text-gray-100">
                        {formatQty(card.total)}
                      </p>
                      <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-gray-100 dark:border-slate-800 pt-2.5">
                        <div className="min-w-0">
                          <dt className="text-[10px] text-gray-400 dark:text-gray-500 truncate">
                            {t("inventory.mother_stock.chip_house")}
                          </dt>
                          <dd className="text-xs font-bold font-mono text-emerald-600 dark:text-emerald-400">
                            {formatQty(card.available)}
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] text-gray-400 dark:text-gray-500 truncate">
                            {t("inventory.mother_stock.chip_employee")}
                          </dt>
                          <dd className="text-xs font-bold font-mono text-indigo-600 dark:text-indigo-400">
                            {formatQty(card.assigned)}
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] text-gray-400 dark:text-gray-500 truncate">
                            {t("inventory.mother_stock.chip_damaged")}
                          </dt>
                          <dd className="text-xs font-bold font-mono text-rose-600 dark:text-rose-400">
                            {formatQty(card.quarantine)}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100 mb-2">
              {t("inventory.mother_stock.by_product_title")}
            </h2>
            {summary?.by_product?.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-[11px] uppercase text-gray-500 dark:text-gray-400">
                    <tr>
                      <th className="px-2 py-1.5">{t("inventory.common.product")}</th>
                      <th className="px-2 py-1.5 text-right">{t("inventory.status.available")}</th>
                      <th className="px-2 py-1.5 text-right">{t("inventory.status.assigned")}</th>
                      <th className="px-2 py-1.5 text-right">{t("inventory.status.quarantine")}</th>
                      <th className="px-2 py-1.5 text-right">{t("inventory.common.total")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                    {summary.by_product.map((product) => (
                      <tr key={product.product_id}>
                        <td className="px-2 py-1">
                          <p className="font-medium">{product.product_name}</p>
                          <p className="text-[11px] text-gray-500 dark:text-gray-400">
                            {product.product_code}
                          </p>
                        </td>
                        <td className="px-2 py-1 text-right font-semibold text-green-600">
                          {formatQty(product.available)}
                        </td>
                        <td className="px-2 py-1 text-right">{formatQty(product.assigned)}</td>
                        <td className="px-2 py-1 text-right">{formatQty(product.quarantine)}</td>
                        <td className="px-2 py-1 text-right font-semibold">
                          {formatQty(product.total)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("inventory.mother_stock.empty")}
              </p>
            )}
          </div>

          {summary?.by_employee?.length ? (
            <div className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100 mb-2">
                {t("inventory.mother_stock.by_employee_title")}
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {summary.by_employee.map((employee) => (
                  <div
                    key={employee.employee_id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-gray-100 dark:border-slate-800 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold truncate">{employee.employee_name}</p>
                      <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                        {employee.dms_code}
                      </p>
                    </div>
                    <p className="text-sm font-bold text-indigo-600">
                      {formatQty(employee.assigned)}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder={t("inventory.mother_stock.product_search")}
              className="w-full min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-9 pr-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
            />
          </div>

          <div className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            {loading ? (
              <div className="divide-y divide-gray-50 dark:divide-slate-800">
                {Array.from({ length: 5 }).map((_, index) => (
                  <div key={index} className="flex items-center gap-4 px-4 py-4 animate-pulse">
                    <div className="space-y-2 flex-1">
                      <div className="h-3 w-36 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="h-2.5 w-24 bg-gray-100 dark:bg-slate-800 rounded-md" />
                    </div>
                    <div className="h-5 w-16 bg-gray-100 dark:bg-slate-800 rounded-full" />
                  </div>
                ))}
              </div>
            ) : rows.length === 0 ? (
              <div className="p-10 text-center">
                <Warehouse className="w-10 h-10 mx-auto text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.mother_stock.empty")}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.mother_stock.empty_desc")}
                </p>
              </div>
            ) : (
              <>
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      <tr>
                        <th className="px-2 py-2">{t("inventory.common.product")}</th>
                        <th className="px-2 py-2">{t("inventory.common.location")}</th>
                        <th className="px-2 py-2">{t("inventory.common.employee")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.quantity")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                      {rows.map((row) => (
                        <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                          <td className="px-2 py-1">
                            <p className="font-medium">{row.product_name}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {row.product_code} • {row.category ? categoryLabel(row.category) : "-"}
                            </p>
                          </td>
                          <td className="px-2 py-1">{t(`inventory.location.${locationLabel(row)}`)}</td>
                          <td className="px-2 py-1">
                            {row.employee_name ? (
                              <>
                                <p>{row.employee_name}</p>
                                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                  {row.dms_code}
                                </p>
                              </>
                            ) : (
                              "-"
                            )}
                          </td>
                          <td className="px-2 py-1 text-right font-semibold">
                            {formatQty(row.quantity)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="md:hidden divide-y divide-gray-100 dark:divide-slate-800">
                  {rows.map((row) => (
                    <div key={row.id} className="px-4 py-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold truncate">{row.product_name}</p>
                          <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                            {row.product_code} • {t(`inventory.location.${locationLabel(row)}`)}
                          </p>
                          {row.employee_name ? (
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                              {row.employee_name}
                            </p>
                          ) : null}
                        </div>
                        <p className="text-sm font-bold shrink-0">{formatQty(row.quantity)}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          {pagination && pagination.total_pages > 1 ? (
            <div className="flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
              <span>
                {pagination.page} / {pagination.total_pages} • {formatQty(pagination.total)}
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => setPage((value) => Math.max(1, value - 1))}
                  disabled={!pagination.has_prev}
                  className="min-h-11 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {t("inventory.common.previous")}
                </button>
                <button
                  onClick={() => setPage((value) => value + 1)}
                  disabled={!pagination.has_next}
                  className="min-h-11 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {t("inventory.common.next")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
