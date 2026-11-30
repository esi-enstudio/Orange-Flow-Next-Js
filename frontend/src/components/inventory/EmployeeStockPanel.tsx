"use client";

import { useEffect, useRef, useState } from "react";
import { AlertCircle, ChevronDown, ChevronUp, Package, RefreshCw } from "lucide-react";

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

interface SerialsPagination {
  has_next: boolean;
}

interface SerialRow {
  serial_number: string;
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

const SERIALS_PER_PAGE = 20;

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

  const [expandedProductId, setExpandedProductId] = useState<number | null>(null);
  const [serials, setSerials] = useState<SerialRow[]>([]);
  const [serialsPage, setSerialsPage] = useState(1);
  const [serialsPagination, setSerialsPagination] = useState<SerialsPagination | null>(null);
  const [serialsLoading, setSerialsLoading] = useState(false);
  const [serialsError, setSerialsError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const serialRequestToken = useRef(0);

  useEffect(() => {
    setExpandedProductId(null);
    setSerials([]);
    setSerialsPage(1);
    setSerialsPagination(null);
    setSerialsError(false);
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

        // The inventory product list only returns active SIM/Scratch Card
        // products. Fall back to the full product catalog so an employee
        // holding stock of an inactive product still gets a real MRP.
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

  useEffect(() => {
    serialRequestToken.current += 1;
    const token = serialRequestToken.current;
    setSerials([]);
    setSerialsPage(1);
    setSerialsPagination(null);
    setSerialsError(false);
    setLoadingMore(false);

    if (expandedProductId === null || !houseId || !employeeId) return;
    let cancelled = false;

    setSerialsLoading(true);
    (async () => {
      try {
        const res = await axios.get("/v1/inventory/serials", {
          params: {
            employee_id: employeeId,
            product_id: expandedProductId,
            page: 1,
            per_page: SERIALS_PER_PAGE,
          },
          headers: houseHeaders(houseId),
        });
        if (cancelled || token !== serialRequestToken.current) return;
        setSerials((res.data?.data ?? []) as SerialRow[]);
        setSerialsPagination(res.data?.pagination ?? null);
      } catch {
        if (!cancelled && token === serialRequestToken.current) {
          setSerialsError(true);
        }
      } finally {
        if (!cancelled && token === serialRequestToken.current) setSerialsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [expandedProductId, houseId, employeeId]);

  const handleLoadMore = async () => {
    if (
      !houseId ||
      !employeeId ||
      expandedProductId === null ||
      !serialsPagination?.has_next ||
      loadingMore
    ) {
      return;
    }

    const nextPage = serialsPage + 1;
    const token = serialRequestToken.current;
    setLoadingMore(true);
    try {
      const res = await axios.get("/v1/inventory/serials", {
        params: {
          employee_id: employeeId,
          product_id: expandedProductId,
          page: nextPage,
          per_page: SERIALS_PER_PAGE,
        },
        headers: houseHeaders(houseId),
      });
      if (token !== serialRequestToken.current) return;
      const seen = new Set(serials.map((row) => row.serial_number));
      const incoming = ((res.data?.data ?? []) as SerialRow[]).filter(
        (row) => !seen.has(row.serial_number)
      );
      setSerials((current) => [...current, ...incoming]);
      setSerialsPagination(res.data?.pagination ?? null);
      setSerialsPage(nextPage);
    } catch {
      if (token === serialRequestToken.current) {
        setSerialsError(true);
      }
    } finally {
      if (token === serialRequestToken.current) setLoadingMore(false);
    }
  };

  if (!houseId || !employeeId) return null;

  const totalQty = lines?.reduce((sum, line) => sum + line.qty, 0) ?? 0;
  const totalAmount =
    lines?.reduce((sum, line) => sum + (line.amount ?? 0), 0) ?? 0;
  const hasUnknownAmount = lines?.some((line) => line.amount === null) ?? false;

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

      {loading ? (
        <div className="mt-3 space-y-2 animate-pulse">
          {Array.from({ length: 3 }).map((_, index) => (
            <div
              key={index}
              className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_5rem_6rem_1rem] gap-2 py-2"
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
      ) : !lines || lines.length === 0 ? (
        <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
          {t("inventory.issues.employee_stock_empty")}
        </p>
      ) : (
        <div className="mt-3">
          <div className="hidden sm:grid grid-cols-[minmax(0,1fr)_5rem_6rem_1rem] gap-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
            <span>{t("inventory.issues.employee_stock_product")}</span>
            <span className="text-right">{t("inventory.issues.employee_stock_qty")}</span>
            <span className="text-right">{t("inventory.issues.employee_stock_amount")}</span>
            <span />
          </div>

          <div className="divide-y divide-gray-100 dark:divide-slate-800">
            {lines.map((line) => {
              const expanded = expandedProductId === line.product_id;
              const subtitle = [line.product_code, line.category].filter(Boolean).join(" • ");
              return (
                <div key={line.product_id}>
                  <button
                    type="button"
                    onClick={() => setExpandedProductId(expanded ? null : line.product_id)}
                    aria-expanded={expanded}
                    className="w-full min-h-11 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_5rem_6rem_1rem] items-center gap-1 sm:gap-2 px-1 py-2 text-left cursor-pointer hover:bg-white/60 dark:hover:bg-slate-800/40"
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
                    {expanded ? (
                      <ChevronUp className="w-4 h-4 hidden sm:block text-gray-400 justify-self-end" />
                    ) : (
                      <ChevronDown className="w-4 h-4 hidden sm:block text-gray-400 justify-self-end" />
                    )}
                  </button>

                  {expanded ? (
                    <div className="px-1 pb-3 pt-1 border-t border-gray-100 dark:border-slate-800">
                      <p className="text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        {t("inventory.issues.employee_stock_serials_title", {
                          product: line.product_name,
                        })}
                      </p>

                      {serialsLoading ? (
                        <p className="mt-2 text-[11px] text-gray-500 dark:text-gray-400">
                          {t("inventory.issues.employee_stock_serials_loading")}
                        </p>
                      ) : serialsError ? (
                        <p className="mt-2 text-[11px] text-red-600 dark:text-red-400">
                          {t("inventory.issues.employee_stock_serials_error")}
                        </p>
                      ) : serials.length === 0 ? (
                        <p className="mt-2 text-[11px] text-gray-500 dark:text-gray-400">
                          {t("inventory.issues.employee_stock_serials_empty")}
                        </p>
                      ) : (
                        <>
                          <ul className="mt-2 max-h-36 overflow-y-auto rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 divide-y divide-gray-100 dark:divide-slate-800">
                            {serials.map((serial) => (
                              <li
                                key={serial.serial_number}
                                className="px-2.5 py-1.5 font-mono text-[11px] text-gray-800 dark:text-gray-200 break-all"
                              >
                                {serial.serial_number}
                              </li>
                            ))}
                          </ul>
                          {serialsPagination?.has_next ? (
                            <button
                              type="button"
                              onClick={handleLoadMore}
                              disabled={loadingMore}
                              className="mt-2 min-h-11 w-full inline-flex items-center justify-center rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold cursor-pointer hover:bg-white dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              {t("inventory.issues.employee_stock_load_more")}
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="mt-2 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_5rem_6rem_1rem] gap-1 sm:gap-2 border-t border-gray-200 dark:border-slate-700 pt-2 text-xs font-bold text-gray-900 dark:text-gray-100">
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
            <span />
          </div>
        </div>
      )}
    </section>
  );
}
