"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Package, RefreshCw, Search } from "lucide-react";

import axios from "@/lib/api";
import { houseHeaders } from "@/components/inventory/helpers";
import { useLanguage } from "@/i18n/useLanguage";

export interface EmployeeStockPanelProps {
  houseId: number | null;
  employeeId: number | null;
  employeeName?: string | null;
}

interface EmployeeStockLine {
  product_id: number;
  product_name: string;
  product_code: string | null;
  category: string | null;
  qty: number;
  amount: number | null;
}

interface SummaryRow {
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  total?: number;
}

interface ProductRow {
  id: number;
  mrp?: number | null;
}

export default function EmployeeStockPanel({
  houseId,
  employeeId,
  employeeName,
}: EmployeeStockPanelProps) {
  const { t } = useLanguage();

  const [lines, setLines] = useState<EmployeeStockLine[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [query, setQuery] = useState("");

  useEffect(() => {
    setQuery("");
  }, [houseId, employeeId]);

  useEffect(() => {
    if (!houseId || !employeeId) return;
    let cancelled = false;

    setLoading(true);
    setError(false);
    setLines(null);

    (async () => {
      try {
        const headers = houseHeaders(houseId);
        const [summaryRes, productRes] = await Promise.all([
          axios.get("/v1/inventory/summary", {
            params: { employee_id: employeeId },
            headers,
          }),
          axios.get("/v1/inventory/products", { headers }),
        ]);

        const mrpById = new Map<number, number>(
          ((productRes.data?.data ?? []) as ProductRow[]).map((product) => [
            product.id,
            Number(product.mrp) || 0,
          ])
        );
        const summaryRows = (summaryRes.data?.data?.by_product ?? []) as SummaryRow[];

        // The inventory product list only returns sellable products. Fall back
        // to the full product catalog so an employee holding stock of an
        // inactive product still gets a real MRP.
        if (summaryRows.some((row) => !mrpById.has(row.product_id))) {
          try {
            const catalogRes = await axios.get("/products", { headers });
            const catalog = Array.isArray(catalogRes.data)
              ? (catalogRes.data as ProductRow[])
              : [];
            for (const product of catalog) {
              if (!mrpById.has(product.id)) {
                mrpById.set(product.id, Number(product.mrp) || 0);
              }
            }
          } catch {
            // Users without product-catalog access keep a translated N/A amount
            // instead of a misleading zero for those rows.
          }
        }

        const nextLines = summaryRows
          .map((row) => {
            const qty = Number(row.total) || 0;
            const mrp = mrpById.get(row.product_id);
            return {
              product_id: row.product_id,
              product_name: row.product_name || `#${row.product_id}`,
              product_code: row.product_code ?? null,
              category: row.category ?? null,
              qty,
              amount: mrp === undefined ? null : qty * mrp,
            };
          })
          .sort((a, b) => a.product_name.localeCompare(b.product_name));

        if (!cancelled) setLines(nextLines);
      } catch {
        if (!cancelled) {
          setLines([]);
          setError(true);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [houseId, employeeId, reloadKey]);

  const filteredLines = useMemo(() => {
    if (!lines) return null;
    const term = query.trim().toLowerCase();
    if (!term) return lines;
    return lines.filter((line) =>
      [line.product_name, line.product_code, line.category]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term))
    );
  }, [lines, query]);

  if (!houseId || !employeeId) return null;

  const totalQty = filteredLines?.reduce((sum, line) => sum + line.qty, 0) ?? 0;
  const totalAmount =
    filteredLines?.reduce((sum, line) => sum + (line.amount ?? 0), 0) ?? 0;
  const hasUnknownAmount = filteredLines?.some((line) => line.amount === null) ?? false;

  return (
    <section className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-gray-50/40 dark:bg-slate-800/20 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">
            {t("inventory.issues.employee_stock_title")}
          </h3>
          <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
            {employeeName ? `${employeeName} • ` : ""}
            {t("inventory.issues.employee_stock_desc")}
          </p>
        </div>
        <Package className="w-4 h-4 shrink-0 text-gray-400" />
      </div>

      {!loading && !error && lines && lines.length > 0 ? (
        <div className="relative mt-3">
          <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("inventory.issues.employee_stock_search")}
            className="w-full min-h-11 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-2 text-xs outline-none focus:ring-2 focus:ring-primary-500"
          />
        </div>
      ) : null}

      {loading ? (
        <div className="mt-3 space-y-2 animate-pulse">
          {Array.from({ length: 3 }).map((_, index) => (
            <div
              key={index}
              className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_5rem_6rem] gap-2 py-2"
            >
              <div className="h-3 w-32 sm:w-40 bg-gray-200 dark:bg-slate-700 rounded-md" />
              <div className="h-3 w-12 bg-gray-100 dark:bg-slate-800 rounded-md" />
              <div className="h-3 w-16 bg-gray-100 dark:bg-slate-800 rounded-md" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-500" />
          <p className="text-xs text-red-600 dark:text-red-400">
            {t("inventory.issues.employee_stock_error")}
          </p>
          <button
            type="button"
            onClick={() => setReloadKey((value) => value + 1)}
            className="min-h-11 inline-flex items-center gap-1.5 px-3 rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold cursor-pointer hover:bg-white dark:hover:bg-slate-800"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {t("inventory.issues.employee_stock_retry")}
          </button>
        </div>
      ) : !filteredLines || filteredLines.length === 0 ? (
        <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
          {t(
            lines && lines.length > 0
              ? "inventory.issues.employee_stock_search_empty"
              : "inventory.issues.employee_stock_empty"
          )}
        </p>
      ) : (
        <div className="mt-3">
          <div className="hidden sm:grid grid-cols-[minmax(0,1fr)_5rem_6rem] gap-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
            <span>{t("inventory.issues.employee_stock_product")}</span>
            <span className="text-right">{t("inventory.issues.employee_stock_qty")}</span>
            <span className="text-right">{t("inventory.issues.employee_stock_amount")}</span>
          </div>

          <div className="divide-y divide-gray-100 dark:divide-slate-800">
            {filteredLines.map((line) => {
              const subtitle = [line.product_code, line.category].filter(Boolean).join(" • ");
              return (
                <div
                  key={line.product_id}
                  className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_5rem_6rem] items-center gap-1 sm:gap-2 px-1 py-2"
                >
                  <span className="min-w-0">
                    <span className="block text-xs sm:text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                      {line.product_name}
                    </span>
                    {subtitle ? (
                      <span className="block text-[11px] text-gray-500 dark:text-gray-400 truncate">
                        {subtitle}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-xs sm:text-sm font-semibold text-gray-800 dark:text-gray-200 sm:text-right">
                    <span className="sm:hidden">
                      {t("inventory.issues.employee_stock_qty")}:{" "}
                    </span>
                    {line.qty.toLocaleString()}
                  </span>
                  <span className="text-xs sm:text-sm font-semibold text-gray-800 dark:text-gray-200 sm:text-right">
                    <span className="sm:hidden">
                      {t("inventory.issues.employee_stock_amount")}:{" "}
                    </span>
                    {line.amount === null
                      ? t("inventory.issues.employee_stock_amount_unavailable")
                      : line.amount.toLocaleString()}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="mt-2 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_5rem_6rem] gap-1 sm:gap-2 border-t border-gray-200 dark:border-slate-700 pt-2 text-xs font-bold text-gray-900 dark:text-gray-100">
            <span>
              {t(
                hasUnknownAmount
                  ? "inventory.issues.employee_stock_total_partial"
                  : "inventory.issues.employee_stock_total"
              )}
            </span>
            <span className="sm:text-right">
              <span className="sm:hidden">
                {t("inventory.issues.employee_stock_qty")}:{" "}
              </span>
              {totalQty.toLocaleString()}
            </span>
            <span className="sm:text-right">
              <span className="sm:hidden">
                {t("inventory.issues.employee_stock_amount")}:{" "}
              </span>
              {totalAmount.toLocaleString()}
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
