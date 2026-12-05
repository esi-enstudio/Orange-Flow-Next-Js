"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Loader2, RotateCcw, Search, SlidersHorizontal, X } from "lucide-react";
import axios from "@/lib/api";
import { useLanguage } from "@/i18n/useLanguage";
import EntitySelector, { SelectorItem } from "@/app/zoom-in/_components/EntitySelector";
import { DateRangePicker } from "@/components/date-picker";

export interface ActivationFilters {
  house_id: string;
  sim_msisdn: string;
  employee_ids: string[];
  retailer_codes: string[];
  product_codes: string[];
  /** Inclusive `YYYY-MM-DD` bounds. Only surfaced when `showDateFilter` is set. */
  activation_date_from: string;
  activation_date_to: string;
}

export const defaultActivationFilters: ActivationFilters = {
  house_id: "",
  sim_msisdn: "",
  employee_ids: [],
  retailer_codes: [],
  product_codes: [],
  activation_date_from: "",
  activation_date_to: "",
};

export function countActiveFilters(f: ActivationFilters): number {
  return (
    (f.house_id ? 1 : 0) +
    (f.sim_msisdn ? 1 : 0) +
    (f.employee_ids.length ? 1 : 0) +
    (f.retailer_codes.length ? 1 : 0) +
    (f.product_codes.length ? 1 : 0) +
    (f.activation_date_from || f.activation_date_to ? 1 : 0)
  );
}

interface HouseOption {
  id: number;
  name: string;
  code: string;
  display_name?: string;
}

interface EmployeeOption {
  id: number;
  name: string;
  dms_code: string;
  itop_number?: string | null;
  employee_type?: string;
  status?: string;
}

interface RetailerOption {
  id: string;
  name: string;
  retailer_code: string;
  itop_number?: string | null;
}

interface ProductCodeOption {
  id: string;
  name: string;
}

interface Props {
  /** API prefix that owns this filter, e.g. "/activations" or "/live-activations". */
  apiBase: string;
  filters: ActivationFilters;
  onChange: (filters: ActivationFilters) => void;
  /**
   * Opt-in: render the activation-date range picker. Left off for endpoints
   * that do not accept `activation_date_from` / `activation_date_to`, so the
   * control never sends a parameter the API would silently drop.
   */
  showDateFilter?: boolean;
}

export default function ActivationFilterBar({ apiBase, filters, onChange, showDateFilter = false }: Props) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ActivationFilters>(filters);
  const [houses, setHouses] = useState<HouseOption[]>([]);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [retailers, setRetailers] = useState<RetailerOption[]>([]);
  const [productCodes, setProductCodes] = useState<ProductCodeOption[]>([]);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [retailerSearch, setRetailerSearch] = useState("");
  const [simMsisdnInput, setSimMsisdnInput] = useState(filters.sim_msisdn);

  // Typing must not fire a query per keystroke, so the input stays local and only
  // lands in the applied filters after a short pause (or immediately on Enter).
  const filtersRef = useRef(filters);
  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);
  useEffect(() => {
    setSimMsisdnInput(filters.sim_msisdn);
  }, [filters.sim_msisdn]);
  const simMsisdnTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync draft when the drawer opens so closing without Apply discards changes.
  useEffect(() => {
    if (open) {
      setDraft(filters);
      setRetailerSearch("");
    }
  }, [open, filters]);

  // Houses come from the shared accessible endpoint, so the filter can never
  // offer a house the user is not allowed to read.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await axios.get("/houses/accessible");
        if (active) setHouses(res.data || []);
      } catch {
        if (active) setHouses([]);
      }
    })();
    return () => { active = false; };
  }, []);

  const loadDependentOptions = useCallback(async (houseId: string) => {
    if (!houseId) {
      setEmployees([]);
      setRetailers([]);
      setProductCodes([]);
      return;
    }
    setOptionsLoading(true);
    try {
      const [empRes, retRes, prodRes] = await Promise.all([
        axios.get(`${apiBase}/filter-options/employees`, { params: { house_id: houseId } }),
        axios.get(`${apiBase}/filter-options/retailers`, { params: { house_id: houseId } }),
        axios.get(`${apiBase}/filter-options/product-codes`, { params: { house_id: houseId } }),
      ]);
      setEmployees(empRes.data || []);
      setRetailers(retRes.data || []);
      setProductCodes(prodRes.data || []);
    } catch {
      setEmployees([]);
      setRetailers([]);
      setProductCodes([]);
    } finally {
      setOptionsLoading(false);
    }
  }, [apiBase]);

  // Load dependent options for the house being edited (draft when open, applied otherwise).
  const activeHouseId = open ? draft.house_id : filters.house_id;
  useEffect(() => { loadDependentOptions(activeHouseId); }, [activeHouseId, loadDependentOptions]);

  // A house holds thousands of retailers, so the retailer list is searched on the
  // server instead of shipping every row to the browser.
  useEffect(() => {
    if (!activeHouseId) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const res = await axios.get(`${apiBase}/filter-options/retailers`, {
          params: { house_id: activeHouseId, search: retailerSearch || undefined },
        });
        if (active) setRetailers(res.data || []);
      } catch {
        if (active) setRetailers([]);
      }
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [apiBase, activeHouseId, retailerSearch]);

  const houseItems: SelectorItem[] = houses.map((h) => ({
    id: h.id,
    label: h.display_name || `${h.name} (${h.code})`,
    sublabel: h.code,
  }));

  const employeeItems: SelectorItem[] = employees.map((e) => ({
    id: e.id,
    label: e.name,
    sublabel: [e.dms_code, e.itop_number].filter(Boolean).join(" | "),
    badge: e.employee_type ? e.employee_type.toUpperCase() : undefined,
  }));

  const retailerItems: SelectorItem[] = retailers.map((r) => ({
    id: r.id,
    label: r.name,
    sublabel: [r.retailer_code, r.itop_number].filter(Boolean).join(" | "),
  }));

  const productItems: SelectorItem[] = productCodes.map((p) => ({
    id: p.id,
    label: p.id,
    sublabel: p.name !== p.id ? p.name : undefined,
  }));

  const handleDraftHouseChange = (ids: (string | number)[]) => {
    const next = String(ids[0] ?? "");
    // Switching house invalidates every dependent selection.
    // The date range is house-independent, so it is deliberately preserved.
    setDraft((prev) => ({
      ...prev,
      house_id: next,
      employee_ids: [],
      retailer_codes: [],
      product_codes: [],
    }));
  };

  const applySimMsisdn = (value: string) => {
    if (simMsisdnTimer.current) clearTimeout(simMsisdnTimer.current);
    // Search applies immediately (toolbar search), preserving other applied filters.
    onChange({ ...filtersRef.current, sim_msisdn: value });
  };

  const handleSimMsisdnChange = (value: string) => {
    setSimMsisdnInput(value);
    if (simMsisdnTimer.current) clearTimeout(simMsisdnTimer.current);
    simMsisdnTimer.current = setTimeout(() => {
      onChange({ ...filtersRef.current, sim_msisdn: value });
    }, 400);
  };

  const applyFilters = () => {
    onChange({ ...draft, sim_msisdn: simMsisdnInput });
    setOpen(false);
  };

  const resetAll = () => {
    setRetailerSearch("");
    setSimMsisdnInput("");
    if (simMsisdnTimer.current) clearTimeout(simMsisdnTimer.current);
    setDraft({ ...defaultActivationFilters });
    onChange({ ...defaultActivationFilters });
    setOpen(false);
  };

  // Count excludes SIM/MSISDN from the "panel" badge? keep total active count.
  const activeCount = countActiveFilters(filters);
  // Panel-only count (filters inside drawer) for the badge on the icon button.
  const panelCount =
    (filters.house_id ? 1 : 0) +
    (filters.employee_ids.length ? 1 : 0) +
    (filters.retailer_codes.length ? 1 : 0) +
    (filters.product_codes.length ? 1 : 0) +
    (filters.activation_date_from || filters.activation_date_to ? 1 : 0);

  const noHouse = !draft.house_id;
  const dependentDisabled = noHouse || optionsLoading;

  return (
    <>
      <div className="px-4 py-3 border-b border-gray-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center sm:justify-end gap-3">
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
          <input
            id="live-activation-sim-msisdn"
            type="text"
            inputMode="search"
            role="searchbox"
            autoComplete="off"
            spellCheck={false}
            value={simMsisdnInput}
            onChange={(e) => handleSimMsisdnChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applySimMsisdn(simMsisdnInput);
              }
            }}
            placeholder={t("activations.filters.sim_msisdn_placeholder")}
            aria-label={t("activations.filters.sim_msisdn_label")}
            className="w-full pl-10 pr-9 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-xl text-sm text-gray-700 dark:text-gray-300 placeholder:text-gray-400 outline-none focus:ring-2 focus:ring-primary-500 transition-colors"
          />
          {simMsisdnInput && (
            <button
              type="button"
              onClick={() => {
                setSimMsisdnInput("");
                applySimMsisdn("");
              }}
              title={t("activations.filters.clear_search")}
              aria-label={t("activations.filters.clear_search")}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {activeCount > 0 && (
            <button
              onClick={resetAll}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-gray-600 dark:text-gray-300 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-lg hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {t("activations.filters.reset")}
            </button>
          )}
          <button
            onClick={() => setOpen(true)}
            title={t("ga_query.filter.open")}
            aria-label={t("ga_query.filter.open")}
            className="relative p-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-600 dark:text-gray-300 hover:border-primary-400 hover:bg-primary-50 dark:hover:bg-primary-500/10 hover:text-primary-600 dark:hover:text-primary-400 transition-colors duration-200 cursor-pointer"
          >
            <SlidersHorizontal className="w-4 h-4" />
            {panelCount > 0 && (
              <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-primary-600 text-white text-[10px] font-semibold flex items-center justify-center">
                {panelCount}
              </span>
            )}
          </button>
        </div>
      </div>

      <AnimatePresence>
        {open && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="fixed inset-0 z-[100] bg-black/30 backdrop-blur-sm"
              onClick={() => setOpen(false)}
            />
            <motion.aside
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              className="fixed inset-y-0 right-0 z-[101] w-full sm:max-w-md bg-white dark:bg-slate-900 border-l border-gray-200 dark:border-slate-800 shadow-2xl flex flex-col"
              aria-label={t("activations.filters.title")}
            >
              <div className="px-5 py-4 border-b border-gray-100 dark:border-slate-800 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <SlidersHorizontal className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                  <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("activations.filters.title")}
                  </h2>
                </div>
                <button
                  onClick={() => setOpen(false)}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="p-2 rounded-lg text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
                <EntitySelector
                  label={t("activations.filters.house")}
                  items={houseItems}
                  selectedIds={draft.house_id ? [Number(draft.house_id)] : []}
                  onChange={handleDraftHouseChange}
                  single
                  portal
                  placeholder={t("activations.filters.house_placeholder")}
                  searchPlaceholder={t("activations.filters.house_search")}
                  emptyMessage={t("activations.filters.no_houses")}
                  noResultsMessage={t("activations.filters.no_houses")}
                />

                {showDateFilter && (
                  <DateRangePicker
                    label={t("common.date_range.label")}
                    value={{ from: draft.activation_date_from || null, to: draft.activation_date_to || null }}
                    onChange={(range) =>
                      setDraft((prev) => ({
                        ...prev,
                        activation_date_from: range.from ?? "",
                        activation_date_to: range.to ?? "",
                      }))
                    }
                  />
                )}

                <EntitySelector
                  label={t("activations.filters.employee")}
                  items={employeeItems}
                  selectedIds={draft.employee_ids.map(Number)}
                  onChange={(ids) => setDraft((prev) => ({ ...prev, employee_ids: ids.map(String) }))}
                  disabled={dependentDisabled}
                  portal
                  placeholder={
                    optionsLoading
                      ? t("activations.filters.employee_loading")
                      : noHouse
                        ? t("activations.filters.retailer_disabled_reason")
                        : t("activations.filters.employee_placeholder")
                  }
                  searchPlaceholder={t("activations.filters.employee_search")}
                  emptyMessage={t("activations.filters.no_employees")}
                  noResultsMessage={t("activations.filters.no_employees")}
                  selectedLabel={t("activations.filters.selected")}
                />

                <EntitySelector
                  label={t("activations.filters.retailer")}
                  items={retailerItems}
                  selectedIds={draft.retailer_codes}
                  onChange={(ids) => setDraft((prev) => ({ ...prev, retailer_codes: ids.map(String) }))}
                  disabled={dependentDisabled}
                  portal
                  onSearchChange={(q) => setRetailerSearch(q)}
                  placeholder={
                    optionsLoading
                      ? t("activations.filters.retailer_loading")
                      : noHouse
                        ? t("activations.filters.retailer_disabled_reason")
                        : t("activations.filters.retailer_placeholder")
                  }
                  searchPlaceholder={t("activations.filters.retailer_search")}
                  emptyMessage={t("activations.filters.no_retailers")}
                  noResultsMessage={t("activations.filters.no_retailers")}
                  selectedLabel={t("activations.filters.selected")}
                />

                <EntitySelector
                  label={t("activations.filters.product_code")}
                  items={productItems}
                  selectedIds={draft.product_codes}
                  onChange={(ids) => setDraft((prev) => ({ ...prev, product_codes: ids.map(String) }))}
                  disabled={dependentDisabled}
                  portal
                  placeholder={
                    optionsLoading
                      ? t("activations.filters.product_loading")
                      : noHouse
                        ? t("activations.filters.retailer_disabled_reason")
                        : t("activations.filters.product_placeholder")
                  }
                  searchPlaceholder={t("activations.filters.product_search")}
                  emptyMessage={t("activations.filters.no_products")}
                  noResultsMessage={t("activations.filters.no_products")}
                  selectedLabel={t("activations.filters.selected")}
                />

                {optionsLoading && (
                  <p className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    {t("activations.filters.applying")}
                  </p>
                )}
              </div>

              <div className="px-5 py-4 border-t border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900">
                <button
                  onClick={applyFilters}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary-600 text-white text-sm font-semibold hover:bg-primary-700 transition-colors cursor-pointer"
                >
                  {t("ga_query.filter.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>
    </>
  );
}
