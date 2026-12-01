"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  PackageCheck,
  RefreshCw,
  Search,
  UserRound,
  Warehouse,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { apiError, houseHeaders } from "@/components/inventory/helpers";

const PER_PAGE = 20;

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

export default function MotherStockPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [rows, setRows] = useState<BalanceRow[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");

  const fetchSummary = useCallback(async () => {
    if (!houseId) return;
    try {
      const res = await axios.get("/v1/inventory/summary", {
        headers: houseHeaders(houseId),
      });
      setSummary(res.data.data);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    }
  }, [houseId, t]);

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

  if (!hasPermission("inventory.view")) return <AccessDenied />;

  const totalQuantity =
    (summary?.house.available ?? 0) +
    (summary?.house.assigned ?? 0) +
    (summary?.house.quarantine ?? 0);

  const cards = [
    {
      key: "available",
      label: t("inventory.mother_stock.available_stock"),
      value: summary?.house.available ?? 0,
      icon: PackageCheck,
      tone: "text-green-600 bg-green-50 dark:bg-green-500/10",
    },
    {
      key: "assigned",
      label: t("inventory.mother_stock.assigned_stock"),
      value: summary?.house.assigned ?? 0,
      icon: UserRound,
      tone: "text-indigo-600 bg-indigo-50 dark:bg-indigo-500/10",
    },
    {
      key: "damaged",
      label: t("inventory.mother_stock.damaged_stock"),
      value: summary?.house.quarantine ?? 0,
      icon: AlertTriangle,
      tone: "text-red-600 bg-red-50 dark:bg-red-500/10",
    },
    {
      key: "total",
      label: t("inventory.mother_stock.total_stock"),
      value: totalQuantity,
      icon: Warehouse,
      tone: "text-gray-600 bg-gray-100 dark:bg-slate-800",
    },
  ];

  return (
    <div className="p-4 sm:p-6 space-y-5">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="p-2.5 bg-green-100 dark:bg-green-500/20 rounded-xl">
          <Warehouse className="w-5 h-5 text-green-600" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">
              {t("inventory.mother_stock.title")}
            </h1>
            <PageGuideModal pageKey="inventory.mother_stock" />
          </div>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {t("inventory.mother_stock.description")}
          </p>
        </div>
        <button
          onClick={() => {
            fetchBalances();
            fetchSummary();
          }}
          className="min-h-11 min-w-11 inline-flex items-center justify-center rounded-xl border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
          title={t("inventory.common.refresh")}
        >
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>

      {!houseId ? (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {cards.map((card) => (
              <div
                key={card.key}
                className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-3"
              >
                <div className={`inline-flex p-2 rounded-xl ${card.tone}`}>
                  <card.icon className="w-4 h-4" />
                </div>
                <p className="text-2xl font-bold text-gray-900 dark:text-gray-100 mt-2">
                  {card.value}
                </p>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">{card.label}</p>
              </div>
            ))}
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
                          {product.available}
                        </td>
                        <td className="px-2 py-1 text-right">{product.assigned}</td>
                        <td className="px-2 py-1 text-right">{product.quarantine}</td>
                        <td className="px-2 py-1 text-right font-semibold">{product.total}</td>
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
                    <p className="text-sm font-bold text-indigo-600">{employee.assigned}</p>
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
                              {row.product_code} • {row.category}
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
                          <td className="px-2 py-1 text-right font-semibold">{row.quantity}</td>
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
                        <p className="text-sm font-bold shrink-0">{row.quantity}</p>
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
                {pagination.page} / {pagination.total_pages} • {pagination.total}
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
