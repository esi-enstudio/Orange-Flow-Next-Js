"use client";

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { RotateCcw, X } from "lucide-react";

import apiClient from "@/lib/api";
import { useLanguage } from "@/i18n/useLanguage";
import type { HouseFilters } from "@/types/house";
import EntitySelector, {
  type SelectorItem,
} from "@/app/zoom-in/_components/EntitySelector";

interface FilterOptions {
  clusters: string[];
  regions: string[];
  wh_regions: string[];
  districts: string[];
}

const EMPTY_OPTIONS: FilterOptions = {
  clusters: [],
  regions: [],
  wh_regions: [],
  districts: [],
};

interface Props {
  open: boolean;
  onClose: () => void;
  filters: HouseFilters;
  onApply: (filters: HouseFilters) => void;
  onReset: () => void;
}

export default function HouseMasterFilter({
  open,
  onClose,
  filters,
  onApply,
  onReset,
}: Props) {
  const { t } = useLanguage();
  const [options, setOptions] = useState<FilterOptions>(EMPTY_OPTIONS);
  const [draft, setDraft] = useState<HouseFilters>(filters);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    apiClient
      .get<FilterOptions>("/houses/filter-options")
      .then((res) => {
        if (!cancelled && res.data) setOptions(res.data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (open) setDraft(filters);
  }, [open, filters]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  const toItems = (values: string[]): SelectorItem[] =>
    values.map((value) => ({ id: value, label: value }));

  const statusItems: SelectorItem[] = [
    { id: "active", label: t("houses.filter_status_active") },
    { id: "inactive", label: t("houses.filter_status_inactive") },
  ];

  const sharedProps = {
    searchPlaceholder: t("houses.filter_search"),
    emptyMessage: t("houses.filter_no_data"),
    noResultsMessage: t("houses.filter_no_results"),
    selectAllLabel: t("houses.filter_select_all"),
    clearLabel: t("houses.filter_clear"),
    selectedLabel: t("houses.filter_selected"),
    single: true,
    closeOnSelect: true,
    showSelectAll: false,
    portal: true,
  };

  const hasAppliedDrawerFilters = Boolean(
    filters.cluster ||
      filters.region ||
      filters.wh_region ||
      filters.district ||
      filters.is_active !== null
  );

  return (
    <AnimatePresence>
      {open ? (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 z-[100] bg-black/30 backdrop-blur-sm"
          />
          <motion.aside
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", damping: 25, stiffness: 200 }}
            role="dialog"
            aria-modal="true"
            aria-label={t("houses.filter_title")}
            className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
          >
            <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
              <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                {t("houses.filter_title")}
              </h2>
              <button
                type="button"
                onClick={onClose}
                aria-label={t("houses.filter_close")}
                className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <EntitySelector
                label={t("houses.filter_cluster")}
                items={toItems(options.clusters)}
                selectedIds={draft.cluster ? [draft.cluster] : []}
                onChange={(ids) =>
                  setDraft((current) => ({
                    ...current,
                    cluster: ids.length ? String(ids[0]) : "",
                  }))
                }
                placeholder={t("houses.filter_all_clusters")}
                {...sharedProps}
              />
              <EntitySelector
                label={t("houses.filter_region")}
                items={toItems(options.regions)}
                selectedIds={draft.region ? [draft.region] : []}
                onChange={(ids) =>
                  setDraft((current) => ({
                    ...current,
                    region: ids.length ? String(ids[0]) : "",
                  }))
                }
                placeholder={t("houses.filter_all_regions")}
                {...sharedProps}
              />
              <EntitySelector
                label={t("houses.filter_wh_region")}
                items={toItems(options.wh_regions)}
                selectedIds={draft.wh_region ? [draft.wh_region] : []}
                onChange={(ids) =>
                  setDraft((current) => ({
                    ...current,
                    wh_region: ids.length ? String(ids[0]) : "",
                  }))
                }
                placeholder={t("houses.filter_all_wh_regions")}
                {...sharedProps}
              />
              <EntitySelector
                label={t("houses.filter_district")}
                items={toItems(options.districts)}
                selectedIds={draft.district ? [draft.district] : []}
                onChange={(ids) =>
                  setDraft((current) => ({
                    ...current,
                    district: ids.length ? String(ids[0]) : "",
                  }))
                }
                placeholder={t("houses.filter_all_districts")}
                {...sharedProps}
              />
              <EntitySelector
                label={t("houses.filter_status")}
                items={statusItems}
                selectedIds={
                  draft.is_active === null
                    ? []
                    : [draft.is_active ? "active" : "inactive"]
                }
                onChange={(ids) => {
                  const value = ids.length ? String(ids[0]) : "";
                  setDraft((current) => ({
                    ...current,
                    is_active:
                      value === "active"
                        ? true
                        : value === "inactive"
                          ? false
                          : null,
                  }));
                }}
                placeholder={t("houses.filter_all_status")}
                {...sharedProps}
              />
            </div>

            <div className="flex items-center gap-2 border-t border-gray-100 px-5 py-4 dark:border-slate-800">
              <button
                type="button"
                onClick={() => {
                  onReset();
                  onClose();
                }}
                disabled={!hasAppliedDrawerFilters}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
              >
                <RotateCcw className="h-4 w-4" />
                {t("houses.filter_reset")}
              </button>
              <button
                type="button"
                onClick={() => {
                  onApply(draft);
                  onClose();
                }}
                className="min-h-11 flex-1 cursor-pointer rounded-lg bg-primary-600 px-6 text-sm font-medium text-white hover:bg-primary-700"
              >
                {t("houses.filter_apply")}
              </button>
            </div>
          </motion.aside>
        </>
      ) : null}
    </AnimatePresence>
  );
}
