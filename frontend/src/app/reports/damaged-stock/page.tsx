"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import {
  ChevronRight,
  ClipboardList,
  Home,
  RefreshCw,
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
import { apiError, houseHeaders } from "@/components/inventory/helpers";

interface ProductOption {
  id: number;
  product_name: string;
  product_code?: string | null;
}

interface EmployeeOption {
  id: number;
  employee_name?: string | null;
  dms_code?: string | null;
  employee_type?: string | null;
}

interface ReportRow {
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  opening: number;
  marked: number;
  returned: number;
  returned_to_house: number;
  received_from_retailer: number;
  on_hand_house: number;
  on_hand_employee: number;
}

interface FilterValues {
  productId: string;
  employeeId: string;
  location: string;
  dateFrom: string;
  dateTo: string;
}

const EMPTY_FILTERS: FilterValues = {
  productId: "",
  employeeId: "",
  location: "",
  dateFrom: "",
  dateTo: "",
};

export default function DamagedStockReportPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;
  const canView = hasPermission("inventory.damaged.view");

  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [filters, setFilters] = useState<FilterValues>(EMPTY_FILTERS);
  const [draftFilters, setDraftFilters] = useState<FilterValues>(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [products, setProducts] = useState<ProductOption[]>([]);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);

  const fetchReport = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = {};
      if (filters.productId) params.product_id = Number(filters.productId);
      if (filters.employeeId) params.employee_id = Number(filters.employeeId);
      if (filters.location) params.location = filters.location;
      if (filters.dateFrom) params.date_from = filters.dateFrom;
      if (filters.dateTo) params.date_to = filters.dateTo;
      const res = await axios.get("/v1/inventory/damaged/report", {
        params,
        headers: houseHeaders(houseId),
      });
      setRows(res.data.data || []);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setLoading(false);
    }
  }, [houseId, filters, t]);

  useEffect(() => {
    fetchReport();
  }, [fetchReport]);

  const fetchLookups = useCallback(async () => {
    if (!houseId) return;
    try {
      const [prodRes, empRes] = await Promise.all([
        axios.get("/v1/inventory/products", { headers: houseHeaders(houseId) }),
        axios.get("/v1/inventory/employees", { headers: houseHeaders(houseId) }),
      ]);
      setProducts(prodRes.data.data || []);
      setEmployees(empRes.data.data || []);
    } catch {
      // Lookups are secondary; the report stays usable without them.
    }
  }, [houseId]);

  useEffect(() => {
    fetchLookups();
  }, [fetchLookups]);

  const activeFilterCount = Object.values(filters).filter(Boolean).length;

  const productItems = products.map((product) => ({
    id: String(product.id),
    label: product.product_name,
    sublabel: product.product_code || undefined,
  }));

  const employeeItems = employees.map((employee) => ({
    id: String(employee.id),
    label: employee.employee_name || employee.dms_code || `#${employee.id}`,
    sublabel: employee.dms_code || undefined,
    badge: employee.employee_type ? employee.employee_type.toUpperCase() : undefined,
  }));

  const locationItems = ["house", "employee"].map((value) => ({
    id: value,
    label: t(`inventory.damaged_report.location_${value}`),
  }));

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

  const totals = rows.reduce(
    (accumulator, row) => ({
      opening: accumulator.opening + row.opening,
      marked: accumulator.marked + row.marked,
      returned: accumulator.returned + row.returned,
      received: accumulator.received + row.received_from_retailer,
      house: accumulator.house + row.on_hand_house,
      employee: accumulator.employee + row.on_hand_employee,
    }),
    { opening: 0, marked: 0, returned: 0, received: 0, house: 0, employee: 0 }
  );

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
            <li>{t("nav.reports_center")}</li>
            <li aria-hidden="true">
              <ChevronRight className="h-3.5 w-3.5" />
            </li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-200">
              {t("inventory.damaged_report.title")}
            </li>
          </ol>
        </nav>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2 sm:gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-100 dark:bg-rose-500/20">
              <ClipboardList className="h-5 w-5 text-rose-600 dark:text-rose-400" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-xl font-bold text-gray-900 dark:text-gray-100 sm:text-2xl">
                  {t("inventory.damaged_report.title")}
                </h1>
                <PageGuideModal pageKey="inventory.damaged_report" />
              </div>
              <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 sm:text-sm">
                {t("inventory.damaged_report.description")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={fetchReport}
            className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-4 w-4" />
            {t("inventory.common.refresh")}
          </button>
        </div>
      </header>

      <div className="overflow-hidden rounded-xl border border-gray-100 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-slate-800">
          <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
            {t("inventory.damaged_report.table_title")}
          </h2>
          <button
            type="button"
            onClick={() => {
              setDraftFilters(filters);
              setFiltersOpen(true);
            }}
            title={t("inventory.damaged_report.filter.open")}
            aria-label={t("inventory.damaged_report.filter.open")}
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

        {loading ? (
          <div className="divide-y divide-gray-100 dark:divide-slate-800">
            {Array.from({ length: 5 }).map((_, index) => (
              <div key={index} className="flex animate-pulse items-center gap-4 px-4 py-4">
                <div className="h-3 w-36 rounded bg-gray-200 dark:bg-slate-700" />
                <div className="h-3 w-12 rounded bg-gray-100 dark:bg-slate-800" />
                <div className="hidden flex-1 sm:block">
                  <div className="h-3 w-48 rounded bg-gray-100 dark:bg-slate-800" />
                </div>
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <ClipboardList className="mx-auto mb-2 h-10 w-10 text-gray-300 dark:text-slate-600" />
            <p className="text-sm font-semibold text-gray-700 dark:text-gray-200">
              {t("inventory.damaged_report.empty")}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t("inventory.damaged_report.empty_desc")}
            </p>
          </div>
        ) : (
          <>
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                  <tr>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.product")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_report.opening")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_report.marked")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_report.returned")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_report.received_from_retailer")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_report.on_hand_house")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_report.on_hand_employee")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.product_id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p className="font-medium">{row.product_name || "—"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {row.product_code || ""}
                        </p>
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {row.opening}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {row.marked}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {row.returned_to_house}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {row.received_from_retailer}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                        {row.on_hand_house}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                        {row.on_hand_employee}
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
                      {totals.opening}
                    </td>
                    <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                      {totals.marked}
                    </td>
                    <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                      {totals.returned}
                    </td>
                    <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                      {totals.received}
                    </td>
                    <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                      {totals.house}
                    </td>
                    <td className="border border-gray-200 px-2 py-2 text-right font-bold dark:border-slate-700">
                      {totals.employee}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            <div className="space-y-2 p-3 lg:hidden">
              {rows.map((row) => (
                <div
                  key={row.product_id}
                  className="rounded-xl border border-gray-200 p-3 dark:border-slate-700"
                >
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                    {row.product_name || "—"}
                  </p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {row.product_code || ""}
                  </p>
                  <div className="mt-2 grid grid-cols-2 gap-2 border-t border-gray-100 pt-2 text-[11px] dark:border-slate-800">
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("inventory.damaged_report.opening")}
                      </p>
                      <p className="font-semibold">{row.opening}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("inventory.damaged_report.marked")}
                      </p>
                      <p className="font-semibold">{row.marked}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("inventory.damaged_report.returned")}
                      </p>
                      <p className="font-semibold">{row.returned_to_house}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("inventory.damaged_report.received_from_retailer")}
                      </p>
                      <p className="font-semibold">{row.received_from_retailer}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("inventory.damaged_report.on_hand_house")}
                      </p>
                      <p className="font-semibold">{row.on_hand_house}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("inventory.damaged_report.on_hand_employee")}
                      </p>
                      <p className="font-semibold">{row.on_hand_employee}</p>
                    </div>
                  </div>
                </div>
              ))}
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
              aria-label={t("inventory.damaged_report.filter.open")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.damaged_report.filter.title")}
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
                <DateRangePicker
                  label={t("inventory.damaged_report.filter.date_range")}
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
                  placeholder={t("inventory.common.select_product")}
                  searchPlaceholder={t("inventory.common.search")}
                  emptyMessage={t("inventory.common.no_data")}
                  noResultsMessage={t("inventory.common.no_data")}
                  selectAllLabel={t("inventory.common.select_all")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                />
                <EntitySelector
                  label={t("inventory.common.employee")}
                  items={employeeItems}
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
                  label={t("inventory.common.location")}
                  items={locationItems}
                  selectedIds={draftFilters.location ? [draftFilters.location] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      location: ids.length ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.damaged_report.all_locations")}
                  searchPlaceholder={t("inventory.common.search")}
                  emptyMessage={t("inventory.common.no_data")}
                  noResultsMessage={t("inventory.common.no_data")}
                  selectAllLabel={t("inventory.common.select_all")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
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
                    setFiltersOpen(false);
                  }}
                  className="min-h-11 flex-1 cursor-pointer rounded-lg bg-primary-600 px-6 text-sm font-medium text-white hover:bg-primary-700"
                >
                  {t("inventory.damaged_report.filter.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
