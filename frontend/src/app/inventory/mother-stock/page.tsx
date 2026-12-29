"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Boxes,
  ChevronRight,
  CreditCard,
  Cpu,
  Home,
  Plus,
  Smartphone,
  Wallet,
  Warehouse,
  X,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { HouseSwitcher } from "@/components/houses/HouseSwitcher";
import { Switch } from "@/components/ui/Switch";
import { apiError, houseHeaders } from "@/components/inventory/helpers";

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
  mrp?: number | null;
  dd_lifting_price?: number | null;
}

interface EmployeeProductStock {
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  good: number;
  damaged: number;
  replacement: number;
  total: number;
  mrp?: number | null;
  dd_lifting_price?: number | null;
}

interface EmployeeStock {
  employee_id: number;
  employee_name?: string | null;
  dms_code?: string | null;
  itopup_number?: string | null;
  pool_number?: string | null;
  employee_type?: string | null;
  assigned: number;
  damaged: number;
  replacement: number;
  products: EmployeeProductStock[];
}

interface Summary {
  house: {
    available: number;
    assigned: number;
    quarantine: number;
  };
  by_product: ProductStock[];
  by_employee?: EmployeeStock[];
}

interface CategoryCard {
  category: string;
  products: number;
  available: number;
  assigned: number;
  quarantine: number;
  total: number;
  mrpAmount: number;
}

interface ItopupHolder {
  employee_id: number;
  name: string | null;
  dms_code: string | null;
  itop_number: string | null;
  balance: number;
}

interface ItopupData {
  houseId: number;
  houseBalance: number | null;
  holders: ItopupHolder[];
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

// Amount is a derived, display-only figure: total quantity × the price basis the
// user picks below the table. MRP is the default.
type PriceBasis = "mrp" | "dd";

export default function MotherStockPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse, user } = useAuth();
  const houseId = selectedHouse?.id;
  const canViewItopup = hasPermission("itopup_balance.view");
  const canReceive = hasPermission("inventory.receive");
  const canIssue = hasPermission("inventory.issue");
  const hasMultipleHouses = (user?.houses?.length ?? 0) > 1;

  const [summaryLoading, setSummaryLoading] = useState(true);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [itopup, setItopup] = useState<ItopupData | null>(null);
  const [itopupLoading, setItopupLoading] = useState(false);
  const [itopupError, setItopupError] = useState(false);
  const itopupRequestId = useRef(0);
  const [priceBasis, setPriceBasis] = useState<PriceBasis>("mrp");
  const [selectedEmployee, setSelectedEmployee] = useState<EmployeeStock | null>(null);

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
      // Invalidate any in-flight request so it cannot land after this state change.
      itopupRequestId.current++;
      setItopup(null);
      setItopupLoading(false);
      setItopupError(false);
      return;
    }
    const requestId = ++itopupRequestId.current;
    setItopupLoading(true);
    setItopupError(false);
    // Never show the previous house's money while the new one loads.
    setItopup(null);
    try {
      const res = await axios.get("/itopup-balance", {
        headers: houseHeaders(houseId),
      });
      if (requestId !== itopupRequestId.current) return;
      const data = res.data?.data ?? {};
      const mother = Array.isArray(data.mother)
        ? data.mother.find((row: { house_id: number }) => row.house_id === houseId)
        : null;
      const holders = Array.isArray(data.rso)
        ? data.rso.filter(
            (row: { house_id?: number }) => row.house_id === houseId
          )
        : [];
      setItopup({
        houseId,
        houseBalance: mother?.balance ?? 0,
        holders,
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

  useEffect(() => {
    fetchSummary();
  }, [fetchSummary]);

  useEffect(() => {
    fetchItopup();
  }, [fetchItopup]);

  useEffect(() => {
    if (!selectedEmployee) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedEmployee(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [selectedEmployee]);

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
          mrpAmount: 0,
        } satisfies CategoryCard);
      card.products += 1;
      card.available += product.available;
      card.assigned += product.assigned;
      card.quarantine += product.quarantine;
      card.total += product.total;
      card.mrpAmount += product.total * (product.mrp ?? 0);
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

  // Only the current house's payload may render; a stale one is dropped even
  // before the effect clears it, so a switch never paints old money.
  const itopupView = itopup && itopup.houseId === houseId ? itopup : null;
  const itopupPending = !itopupError && (itopupLoading || !itopupView);

  // Employees holding a non-zero iTopUp balance; zero rows add noise to the small card.
  const itopupHolders = (itopupView?.holders ?? []).filter(
    (holder) => holder.balance !== 0
  );
  const itopupHoldersTotal = itopupHolders.reduce((sum, holder) => sum + holder.balance, 0);

  if (!hasPermission("inventory.view")) return <AccessDenied />;

  const totalQuantity = categoryCards.reduce((sum, card) => sum + card.total, 0);

  const priceFor = (product: ProductStock) =>
    priceBasis === "mrp" ? product.mrp ?? 0 : product.dd_lifting_price ?? 0;

  // One pass over the rows feeds the table's total row; the amount follows the
  // price basis the switch selects, so it never disagrees with the rows above.
  const productTotals = (summary?.by_product ?? []).reduce(
    (totals, product) => ({
      available: totals.available + product.available,
      assigned: totals.assigned + product.assigned,
      quarantine: totals.quarantine + product.quarantine,
      total: totals.total + product.total,
      amount: totals.amount + product.total * priceFor(product),
    }),
    { available: 0, assigned: 0, quarantine: 0, total: 0, amount: 0 }
  );

  const categoryLabel = (category: string) => {
    const key = `inventory.mother_stock.categories.${categoryLabelKey(category)}`;
    const label = t(key);
    return label === key ? category : label;
  };

  const employeePriceFor = (product: EmployeeProductStock) =>
    priceBasis === "mrp" ? product.mrp ?? 0 : product.dd_lifting_price ?? 0;

  const employeeAmount = (employee: EmployeeStock) =>
    (employee.products ?? []).reduce(
      (sum, product) =>
        sum + (product.good + product.damaged) * employeePriceFor(product),
      0
    );

  const employeeHasStock = (employee: EmployeeStock) =>
    employee.assigned + employee.damaged + employee.replacement > 0;

  const rsoEmployees = (summary?.by_employee ?? []).filter(
    (employee) =>
      (employee.employee_type ?? "").toLowerCase() === "rso" &&
      employeeHasStock(employee)
  );
  const bpEmployees = (summary?.by_employee ?? []).filter(
    (employee) =>
      (employee.employee_type ?? "").toLowerCase() === "bp" &&
      employeeHasStock(employee)
  );

  const primaryProduct = (employee: EmployeeStock) =>
    (employee.products ?? [])[0] ?? null;

  const employeeIdentityText = (employee: EmployeeStock) => {
    const isRso = (employee.employee_type ?? "").toLowerCase() === "rso";
    const identifier = isRso
      ? employee.itopup_number || employee.pool_number
      : employee.pool_number || employee.itopup_number;
    return [employee.dms_code, identifier].filter(Boolean).join(" · ");
  };

  const renderEmployeeStock = (title: string, rows: EmployeeStock[]) => (
    <div className="min-w-0 space-y-2">
      <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">{title}</h2>
      {summaryLoading ? (
        <div className="animate-pulse rounded-xl border border-gray-200 p-4 dark:border-slate-700">
          <div className="h-3 w-32 rounded bg-gray-200 dark:bg-slate-700" />
          <div className="mt-3 h-10 rounded bg-gray-100 dark:bg-slate-800" />
          <div className="mt-2 hidden h-10 rounded bg-gray-100 dark:bg-slate-800 lg:block" />
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-gray-200 px-4 py-8 text-center dark:border-slate-700">
          <Boxes className="mx-auto h-8 w-8 text-gray-300 dark:text-slate-600" aria-hidden="true" />
          <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
            {t("inventory.mother_stock.no_employee_stock")}
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {t("inventory.mother_stock.no_employee_stock_desc")}
          </p>
          {canIssue ? (
            <Link
              href="/inventory/issues/new"
              className="mt-3 inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-primary-700"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t("inventory.mother_stock.add_stock")}
            </Link>
          ) : null}
        </div>
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700 lg:block">
            <table className="w-full border-collapse text-sm">
              <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                <tr>
                  <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                    {t("inventory.common.name")}
                  </th>
                  <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                    {t("inventory.common.product")}
                  </th>
                  <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                    {t("inventory.common.quantity")}
                  </th>
                  <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                    {t("inventory.mother_stock.damaged")}
                  </th>
                  <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                    {t("inventory.mother_stock.replacement")}
                  </th>
                  <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                    {t("inventory.common.total")}
                  </th>
                  <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                    {t("inventory.mother_stock.amount")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((employee) => {
                  const product = primaryProduct(employee);
                  const more = Math.max((employee.products?.length ?? 0) - 1, 0);
                  return (
                    <tr
                      key={employee.employee_id}
                      className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40"
                    >
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p className="font-medium">
                          {employee.employee_name || `#${employee.employee_id}`}
                        </p>
                        {employeeIdentityText(employee) ? (
                          <p className="text-[11px] text-gray-500 dark:text-gray-400">
                            {employeeIdentityText(employee)}
                          </p>
                        ) : null}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p className="font-medium">
                          {product?.product_name ?? "—"}
                        </p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {product?.product_code ?? ""}
                          {more > 0 ? (
                            <>
                              {" · "}
                              <button
                                type="button"
                                onClick={() => setSelectedEmployee(employee)}
                                className="cursor-pointer font-semibold text-primary-600 hover:text-primary-700 dark:text-primary-400"
                              >
                                {t("inventory.mother_stock.more_products", { count: more })}
                              </button>
                            </>
                          ) : null}
                        </p>
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {formatQty(employee.assigned)}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {formatQty(employee.damaged)}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {formatQty(employee.replacement)}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                        {formatQty(employee.assigned + employee.damaged)}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right whitespace-nowrap dark:border-slate-700">
                        {`BDT ${formatBDT(employeeAmount(employee))}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="space-y-2 lg:hidden">
            {rows.map((employee) => {
              const product = primaryProduct(employee);
              const more = Math.max((employee.products?.length ?? 0) - 1, 0);
              return (
                <div
                  key={employee.employee_id}
                  className="rounded-xl border border-gray-200 p-3 dark:border-slate-700"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                        {employee.employee_name || employee.dms_code || `#${employee.employee_id}`}
                      </p>
                      <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                        {employeeIdentityText(employee)}
                      </p>
                      <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                        {[product?.product_name, product?.product_code]
                          .filter(Boolean)
                          .join(" • ")}
                        {more > 0 ? (
                          <>
                            {" · "}
                            <button
                              type="button"
                              onClick={() => setSelectedEmployee(employee)}
                              className="cursor-pointer font-semibold text-primary-600 hover:text-primary-700 dark:text-primary-400"
                            >
                              {t("inventory.mother_stock.more_products", { count: more })}
                            </button>
                          </>
                        ) : null}
                      </p>
                    </div>
                    <p className="shrink-0 whitespace-nowrap text-xs font-semibold text-gray-900 dark:text-gray-100">
                      {`BDT ${formatBDT(employeeAmount(employee))}`}
                    </p>
                  </div>
                  <div className="mt-2 grid grid-cols-4 gap-2 border-t border-gray-100 pt-2 text-[11px] dark:border-slate-800">
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">{t("inventory.common.quantity")}</p>
                      <p className="font-semibold">{formatQty(employee.assigned)}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">{t("inventory.mother_stock.damaged")}</p>
                      <p className="font-semibold">{formatQty(employee.damaged)}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">{t("inventory.mother_stock.replacement")}</p>
                      <p className="font-semibold">{formatQty(employee.replacement)}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">{t("inventory.common.total")}</p>
                      <p className="font-semibold">{formatQty(employee.assigned + employee.damaged)}</p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );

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
          {hasMultipleHouses ? (
            <div className="flex shrink-0 items-center justify-end">
              <div className="inline-flex min-h-11 min-w-0 max-w-full items-center gap-1 rounded-xl border border-gray-200 bg-white pl-3 pr-1 dark:border-slate-800 dark:bg-slate-900">
                <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                  {t("common.house_switcher_label")}
                </span>
                <HouseSwitcher />
              </div>
            </div>
          ) : null}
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
                {Array.from({ length: canViewItopup && houseId ? 5 : 4 }).map((_, index) => (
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
            ) : categoryCards.length > 0 || (canViewItopup && houseId) ? (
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
                      {(card.category.toLowerCase().includes("scratch") ||
                        card.category.toLowerCase().includes("sim") ||
                        card.category.toLowerCase().includes("device")) &&
                      card.total > 0 ? (
                        <p className="mt-0.5 text-xs font-semibold text-gray-600 dark:text-gray-300">
                          {t("inventory.mother_stock.category_mrp_amount", {
                            amount: formatBDT(card.mrpAmount),
                          })}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
                {canViewItopup && houseId ? (
                  <div className="min-w-0 rounded-xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="p-2 rounded-lg shrink-0 bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400">
                        <Wallet className="w-4 h-4" />
                      </div>
                    </div>
                    <p className="mt-3 text-[11px] font-semibold text-gray-500 dark:text-gray-400 truncate">
                      {t("inventory.mother_stock.itopup_balance")}
                    </p>
                    {itopupPending ? (
                      <div className="mt-1 h-7 w-32 animate-pulse rounded-md bg-gray-200 dark:bg-slate-700" />
                    ) : (
                      <p
                        className="break-words text-2xl font-bold font-mono text-gray-900 dark:text-gray-100"
                        title={
                          itopupError
                            ? t("inventory.mother_stock.itopup_unavailable")
                            : undefined
                        }
                      >
                        {itopupView?.houseBalance == null
                          ? "—"
                          : `BDT ${formatBDT(itopupView.houseBalance)}`}
                      </p>
                    )}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="rounded-xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-8 text-center">
                <Warehouse className="w-10 h-10 mx-auto text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.mother_stock.empty")}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.mother_stock.empty_desc")}
                </p>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-3 sm:gap-4 lg:grid lg:grid-cols-3 lg:items-start">
            <div
              className={cn(
                "contents lg:block lg:space-y-4",
                canViewItopup ? "lg:col-span-2" : "lg:col-span-3"
              )}
            >
              {/* Stock by product — a bordered table that stands on its own, no section wrapper. */}
              <div className="order-1 min-w-0 lg:order-none">
                {summaryLoading ? (
                  <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
                    <table className="w-full border-collapse text-sm">
                      <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                        <tr>
                          {Array.from({ length: 6 }).map((_, index) => (
                            <th key={index} className="border border-gray-200 px-2 py-2 dark:border-slate-700">
                              <div className="h-3 w-full animate-pulse rounded bg-gray-200 dark:bg-slate-700" />
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {Array.from({ length: 4 }).map((_, rowIndex) => (
                          <tr key={rowIndex}>
                            {Array.from({ length: 6 }).map((__, columnIndex) => (
                              <td key={columnIndex} className="border border-gray-200 px-2 py-3 dark:border-slate-700">
                                <div className="h-3 w-full animate-pulse rounded bg-gray-100 dark:bg-slate-800" />
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : summary?.by_product?.length ? (
                  <>
                    <div className="mb-2 flex flex-col gap-1 rounded-xl border border-gray-200 px-2 py-1 sm:flex-row sm:items-center sm:justify-between dark:border-slate-700">
                      <div className="flex flex-wrap items-center gap-x-3">
                        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                          {t("inventory.mother_stock.price_basis_label")}
                        </span>
                        <Switch
                          checked={priceBasis === "mrp"}
                          onCheckedChange={() => setPriceBasis("mrp")}
                          label={t("inventory.mother_stock.price_basis_mrp")}
                        />
                        <Switch
                          checked={priceBasis === "dd"}
                          onCheckedChange={() => setPriceBasis("dd")}
                          label={t("inventory.mother_stock.price_basis_dd")}
                        />
                      </div>
                      <p className="text-[11px] text-gray-500 dark:text-gray-400">
                        {t("inventory.mother_stock.amount_note")}
                      </p>
                    </div>
                    <h2 className="mb-2 text-sm font-bold text-gray-900 dark:text-gray-100">
                      {t("inventory.mother_stock.house_stock_title")}
                    </h2>
                    <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
                      <table className="w-full border-collapse text-sm">
                        <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                          <tr>
                            <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                              {t("inventory.common.product")}
                            </th>
                            <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                              {t("inventory.status.available")}
                            </th>
                            <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                              {t("inventory.status.assigned")}
                            </th>
                            <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                              {t("inventory.mother_stock.damaged")}
                            </th>
                            <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                              {t("inventory.common.total")}
                            </th>
                            <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                              {t("inventory.mother_stock.amount")}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {summary.by_product.map((product) => (
                            <tr
                              key={product.product_id}
                              className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40"
                            >
                              <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                                <p className="font-medium">{product.product_name}</p>
                                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                  {product.product_code}
                                </p>
                              </td>
                              <td className="border border-gray-200 px-2 py-1 text-right font-semibold text-green-600 dark:border-slate-700">
                                {formatQty(product.available)}
                              </td>
                              <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                                {formatQty(product.assigned)}
                              </td>
                              <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                                {formatQty(product.quarantine)}
                              </td>
                              <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                                {formatQty(product.total)}
                              </td>
                              <td className="border border-gray-200 px-2 py-1 text-right whitespace-nowrap dark:border-slate-700">
                                {`BDT ${formatBDT(product.total * priceFor(product))}`}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot className="bg-gray-50 dark:bg-slate-800/50">
                          <tr>
                            <td className="border border-gray-200 px-2 py-2 font-bold dark:border-slate-700">
                              {t("inventory.common.total")}
                            </td>
                            <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                              {formatQty(productTotals.available)}
                            </td>
                            <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                              {formatQty(productTotals.assigned)}
                            </td>
                            <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                              {formatQty(productTotals.quarantine)}
                            </td>
                            <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                              {formatQty(productTotals.total)}
                            </td>
                            <td className="border border-gray-200 px-2 py-2 text-right font-bold whitespace-nowrap dark:border-slate-700">
                              {`BDT ${formatBDT(productTotals.amount)}`}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </>
                ) : (
                  <div className="rounded-xl border border-gray-200 px-4 py-10 text-center dark:border-slate-700">
                    <Warehouse className="mx-auto h-9 w-9 text-gray-300 dark:text-slate-600" aria-hidden="true" />
                    <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                      {t("inventory.mother_stock.empty")}
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      {t("inventory.mother_stock.empty_desc")}
                    </p>
                    {canReceive ? (
                      <Link
                        href="/inventory/receiving"
                        className="mt-3 inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-primary-700"
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        {t("inventory.mother_stock.add_house_stock")}
                      </Link>
                    ) : null}
                  </div>
                )}
              </div>

              <div className="order-3 min-w-0 space-y-4 lg:order-none">
                {renderEmployeeStock(t("inventory.mother_stock.rso_stock_title"), rsoEmployees)}
                {renderEmployeeStock(t("inventory.mother_stock.bp_stock_title"), bpEmployees)}
              </div>
            </div>

            {/* Employee iTopUp balances — small companion card. */}
            {canViewItopup ? (
              <div className="order-2 min-w-0 self-start rounded-2xl border border-gray-100 bg-white p-4 lg:order-none lg:col-start-3 lg:row-start-1 dark:border-slate-800 dark:bg-slate-900">
                <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.mother_stock.itopup_employee_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.mother_stock.itopup_employee_desc")}
                </p>
                {!itopupError ? (
                  <div className="mt-2 flex items-baseline justify-between gap-2 rounded-lg bg-gray-50 px-2.5 py-1.5 dark:bg-slate-800/40">
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                      {t("inventory.mother_stock.itopup_employee_total")}
                    </span>
                    <span className="font-mono text-sm font-bold text-gray-900 dark:text-gray-100">
                      {itopupPending ? "—" : `BDT ${formatBDT(itopupHoldersTotal)}`}
                    </span>
                  </div>
                ) : null}
                {itopupPending ? (
                  <div className="mt-3 space-y-3">
                    {Array.from({ length: 3 }).map((_, index) => (
                      <div key={index} className="animate-pulse space-y-1.5">
                        <div className="h-3 w-28 rounded bg-gray-200 dark:bg-slate-700" />
                        <div className="h-2.5 w-16 rounded bg-gray-100 dark:bg-slate-800" />
                      </div>
                    ))}
                  </div>
                ) : itopupError ? (
                  <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
                    {t("inventory.mother_stock.itopup_unavailable")}
                  </p>
                ) : itopupHolders.length === 0 ? (
                  <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
                    {t("inventory.mother_stock.itopup_employee_empty")}
                  </p>
                ) : (
                  <ul className="mt-3 divide-y divide-gray-50 dark:divide-slate-800">
                    {itopupHolders.map((holder) => (
                      <li
                        key={holder.employee_id}
                        className="flex items-center justify-between gap-2 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-gray-700 dark:text-gray-200">
                            {holder.name || holder.dms_code || `#${holder.employee_id}`}
                          </p>
                          {holder.dms_code || holder.itop_number ? (
                            <p className="truncate text-[10px] text-gray-400 dark:text-gray-500">
                              {[holder.dms_code, holder.itop_number].filter(Boolean).join(" • ")}
                            </p>
                          ) : null}
                        </div>
                        <p className="shrink-0 font-mono text-sm font-bold text-gray-900 dark:text-gray-100">
                          {formatBDT(holder.balance)}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </div>

        </>
      )}
      {selectedEmployee ? (
        <div
          className="fixed inset-0 z-[110] flex items-end justify-center sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-labelledby="employee-stock-modal-title"
        >
          <button
            type="button"
            className="absolute inset-0 cursor-pointer bg-black/40 backdrop-blur-sm"
            onClick={() => setSelectedEmployee(null)}
            aria-label={t("inventory.common.close")}
          />
          <div className="relative max-h-[92vh] w-full overflow-y-auto rounded-t-2xl border border-gray-100 bg-white p-4 shadow-2xl sm:max-w-3xl sm:rounded-2xl sm:p-6 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2
                  id="employee-stock-modal-title"
                  className="text-lg font-bold text-gray-900 dark:text-gray-100"
                >
                  {t("inventory.mother_stock.employee_stock_details")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {selectedEmployee.employee_name || `#${selectedEmployee.employee_id}`}
                  {employeeIdentityText(selectedEmployee)
                    ? ` · ${employeeIdentityText(selectedEmployee)}`
                    : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEmployee(null)}
                className="min-h-11 min-w-11 shrink-0 cursor-pointer rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800"
                aria-label={t("inventory.common.close")}
              >
                <X className="mx-auto h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 hidden overflow-x-auto rounded-xl border border-gray-200 lg:block dark:border-slate-700">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                  <tr>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.product")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.common.quantity")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.mother_stock.damaged")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.mother_stock.replacement")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.common.total")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.mother_stock.amount")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {selectedEmployee.products.map((product) => {
                    const total = product.good + product.damaged;
                    const amount = total * employeePriceFor(product);
                    return (
                      <tr key={product.product_id}>
                        <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                          <p className="font-medium">{product.product_name || `#${product.product_id}`}</p>
                          {product.product_code ? (
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {product.product_code}
                            </p>
                          ) : null}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                          {formatQty(product.good)}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                          {formatQty(product.damaged)}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                          {formatQty(product.replacement)}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                          {formatQty(total)}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right font-semibold whitespace-nowrap dark:border-slate-700">
                          {`BDT ${formatBDT(amount)}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mt-1 space-y-2 lg:hidden">
              {selectedEmployee.products.map((product) => {
                const total = product.good + product.damaged;
                const amount = total * employeePriceFor(product);
                return (
                  <div
                    key={product.product_id}
                    className="rounded-xl border border-gray-200 p-3 dark:border-slate-700"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold">{product.product_name || `#${product.product_id}`}</p>
                        {product.product_code ? (
                          <p className="text-[11px] text-gray-500 dark:text-gray-400">
                            {product.product_code}
                          </p>
                        ) : null}
                      </div>
                      <p className="shrink-0 text-xs font-semibold">{`BDT ${formatBDT(amount)}`}</p>
                    </div>
                    <div className="mt-2 grid grid-cols-4 gap-2 border-t border-gray-100 pt-2 text-[11px] dark:border-slate-800">
                      <div>
                        <p className="text-gray-500 dark:text-gray-400">{t("inventory.common.quantity")}</p>
                        <p className="font-semibold">{formatQty(product.good)}</p>
                      </div>
                      <div>
                        <p className="text-gray-500 dark:text-gray-400">{t("inventory.mother_stock.damaged")}</p>
                        <p className="font-semibold">{formatQty(product.damaged)}</p>
                      </div>
                      <div>
                        <p className="text-gray-500 dark:text-gray-400">{t("inventory.mother_stock.replacement")}</p>
                        <p className="font-semibold">{formatQty(product.replacement)}</p>
                      </div>
                      <div>
                        <p className="text-gray-500 dark:text-gray-400">{t("inventory.common.total")}</p>
                        <p className="font-semibold">{formatQty(total)}</p>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-3 flex items-center justify-between gap-3 border-t border-gray-100 pt-3 dark:border-slate-800">
              <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                {t("inventory.common.total")}
              </p>
              <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                {`BDT ${formatBDT(employeeAmount(selectedEmployee))}`}
              </p>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
