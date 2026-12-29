"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import apiClient from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import {
  RotateCcw, Download, Building2, Calendar, Clock,
  ArrowUp, ChevronDown, ChevronRight, Wallet, ReceiptText,
  CalendarDays, ListFilter, Store, Inbox,
  SlidersHorizontal, X, Search, Home, BarChart3,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { createPortal } from "react-dom";
import Link from "next/link";
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from "recharts";
import { cn } from "@/lib/utils";
import { exportTransactionsReport, exportRetailerThresholdReport } from "@/lib/export-transactions";
import { toast } from "react-hot-toast";
import { AccessDenied } from "@/components/ui/AccessDenied";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
import { DateRangePicker } from "@/components/date-picker";
import { useLanguage } from "@/i18n/useLanguage";
import PageGuideModal from "@/components/PageGuideModal";

// ------------------------------------------------------------------ types

interface Summary {
  total_value: number;
  total_records: number;
  active_days: number;
  active_retailers: number;
  daily_average: number;
}

interface RetailerDetail {
  retailer_id: number;
  retailer_code: string;
  retailer_name: string;
  itop_number?: string;
  route_code?: string;
  route_name?: string;
  value: number;
}

interface DailyGroup {
  date: string;
  total_value: number;
  record_count: number;
  retailer_count: number;
  retailers: RetailerDetail[];
}

interface TrendPoint {
  date: string;
  value: number;
  count: number;
}

interface Pagination {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

interface ReportData {
  success: boolean;
  house_id: number | null;
  summary: Summary;
  trend: TrendPoint[];
  data: DailyGroup[];
  pagination: Pagination;
  /** Enabled retailers of the selected RSO; null when no single RSO is selected. */
  enabled_retailers: number | null;
}

interface HouseOption {
  id: number;
  name: string;
  code: string;
  display_name: string;
}

interface EntityOption {
  id: number;
  code: string;
  name: string;
  itop_number?: string;
  rso_name?: string;
  rso_itop_number?: string;
}

interface ThresholdRetailer {
  retailer_id: number;
  retailer_code: string;
  retailer_name: string;
  itop_number?: string;
  rso_name?: string;
  type_totals: Record<string, number>;
  record_count: number;
  active_days: number;
  total_value: number;
  balance: number;
}

interface ThresholdData {
  success: boolean;
  report_types: string[];
  amounts: Record<string, number>;
  data: ThresholdRetailer[];
  pagination: Pagination;
}

interface ThresholdQuery {
  types: ReportType[];
  amounts: Record<ReportType, string>;
  from: string;
  to: string;
  rsoId: string;
}

const REPORT_TYPES = ["C2C", "C2S", "Balance"] as const;
type ReportType = (typeof REPORT_TYPES)[number];
type EntityType = "rso" | "retailer";
type TimeMode = "day" | "month" | "range";

const THR_TYPE_STYLES: Record<ReportType, { dot: string; badge: string }> = {
  C2C: { dot: "bg-primary-500", badge: "bg-primary-50 text-primary-700 dark:bg-primary-500/10 dark:text-primary-300" },
  C2S: { dot: "bg-emerald-500", badge: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300" },
  Balance: { dot: "bg-indigo-500", badge: "bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300" },
};

// ------------------------------------------------------------------ helpers

function toDateStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function monthRange(month: number, year: number): { start: string; end: string } {
  const start = new Date(year, month - 1, 1);
  const end = new Date(year, month, 0);
  return { start: toDateStr(start), end: toDateStr(end) };
}

function formatNumber(n: number): string {
  if (n === undefined || n === null) return "0";
  return Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function formatDate(dateStr: string, lang: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  if (lang === "bn") {
    const bnDays = ["রবি", "সোম", "মঙ্গল", "বুধ", "বৃহস্পতি", "শুক্র", "শনি"];
    const bnMonths = ["জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন", "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর"];
    const bnNum = (n: number) => String(n).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);
    return `${bnDays[dt.getDay()]}, ${bnNum(d)} ${bnMonths[m - 1]} ${bnNum(y)}`;
  }
  return dt.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

// ------------------------------------------------------------------ skeleton

const SkeletonRow = () => (
  <div className="flex items-center gap-4 px-6 py-4 animate-pulse border-b border-gray-50 dark:border-slate-800">
    <div className="w-10 h-10 rounded-lg bg-gray-200 dark:bg-slate-700 shrink-0" />
    <div className="space-y-2 flex-1">
      <div className="h-3 w-28 bg-gray-200 dark:bg-slate-700 rounded-md" />
      <div className="h-2.5 w-20 bg-gray-100 dark:bg-slate-800 rounded-md" />
    </div>
    <div className="hidden sm:block flex-1 space-y-2">
      <div className="h-3 w-16 bg-gray-200 dark:bg-slate-700 rounded-md" />
    </div>
    <div className="w-20 h-6 rounded-md bg-gray-200 dark:bg-slate-700" />
  </div>
);

// ------------------------------------------------------------------ component

export default function TransactionsReportPage() {
  const { selectedHouse, hasPermission, loading: authLoading } = useAuth();
  const { t, language } = useLanguage();

  const today = new Date();
  const [selectedHouseId, setSelectedHouseId] = useState<string>(selectedHouse ? String(selectedHouse.id) : "");
  const [houses, setHouses] = useState<HouseOption[]>([]);

  const [reportType, setReportType] = useState<ReportType>("C2C");
  const [entityType, setEntityType] = useState<EntityType>("rso");
  const [entities, setEntities] = useState<EntityOption[]>([]);
  const [selectedEntity, setSelectedEntity] = useState<string>("");
  const [entitySearch, setEntitySearch] = useState<string>("");

  const [timeMode, setTimeMode] = useState<TimeMode | "">("");
  const [month, setMonth] = useState(today.getMonth() + 1);
  const [year, setYear] = useState(today.getFullYear());
  const [singleDate, setSingleDate] = useState(toDateStr(today));
  const [startDate, setStartDate] = useState(toDateStr(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [endDate, setEndDate] = useState(toDateStr(today));

  // Filter drawer values are staged here and only committed by Apply, so closing
  // the drawer with the backdrop or X leaves the report untouched.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draftHouseId, setDraftHouseId] = useState<string>(selectedHouse ? String(selectedHouse.id) : "");
  const [draftReportType, setDraftReportType] = useState<ReportType>("C2C");
  const [draftEntityType, setDraftEntityType] = useState<EntityType>("rso");
  const [draftEntity, setDraftEntity] = useState<string>("");
  const [draftTimeMode, setDraftTimeMode] = useState<TimeMode | "">("month");
  const [draftMonth, setDraftMonth] = useState(today.getMonth() + 1);
  const [draftYear, setDraftYear] = useState(today.getFullYear());
  const [draftSingleDate, setDraftSingleDate] = useState(toDateStr(today));
  const [draftStartDate, setDraftStartDate] = useState(toDateStr(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [draftEndDate, setDraftEndDate] = useState(toDateStr(today));

  const [data, setData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(false);
  // The report is empty until the user applies a filter: opening the page must
  // never run a report with an implicit default period.
  const [hasAppliedFilters, setHasAppliedFilters] = useState(false);
  const [page, setPage] = useState(1);
  const [detailDate, setDetailDate] = useState<string | null>(null);

  const [thrFrom, setThrFrom] = useState(toDateStr(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [thrTo, setThrTo] = useState(toDateStr(today));
  const [thrTypes, setThrTypes] = useState<ReportType[]>([]);
  const [thrAmounts, setThrAmounts] = useState<Record<ReportType, string>>({ C2C: "0", C2S: "0", Balance: "0" });
  const [thrRsoId, setThrRsoId] = useState<string>("");
  const [thrRsoOptions, setThrRsoOptions] = useState<EntityOption[]>([]);
  const [thrRsoSearch, setThrRsoSearch] = useState<string>("");
  const [thrData, setThrData] = useState<ThresholdData | null>(null);
  const [thrLoading, setThrLoading] = useState(false);
  const [thrExpanded, setThrExpanded] = useState<number | null>(null);

  // Threshold report drawer has its own staged filters because it has its own
  // "Show Retailers" action independent of the daily report filters.
  const [thrFiltersOpen, setThrFiltersOpen] = useState(false);
  const [draftThrFrom, setDraftThrFrom] = useState(toDateStr(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [draftThrTo, setDraftThrTo] = useState(toDateStr(today));
  const [draftThrTypes, setDraftThrTypes] = useState<ReportType[]>([]);
  const [draftThrAmounts, setDraftThrAmounts] = useState<Record<ReportType, string>>({ C2C: "0", C2S: "0", Balance: "0" });
  const [draftThrRsoId, setDraftThrRsoId] = useState<string>("");

  const dateRange = useMemo<{ start: string; end: string }>(() => {
    // Only used as the default window for the entity picker and as the draft
    // fallback. The report itself is fetched only after Apply, so this fallback
    // never decides what the page shows.
    if (!timeMode || timeMode === "month") return monthRange(month, year);
    if (timeMode === "day") return { start: singleDate, end: singleDate };
    return { start: startDate, end: endDate };
  }, [timeMode, singleDate, month, year, startDate, endDate]);

  const draftDateRange = useMemo<{ start: string; end: string }>(() => {
    // No period picked in the drawer yet: keep the applied report's range so the
    // entity list stays valid instead of falling back to stale range inputs.
    if (!draftTimeMode) return dateRange;
    if (draftTimeMode === "day") return { start: draftSingleDate, end: draftSingleDate };
    if (draftTimeMode === "month") return monthRange(draftMonth, draftYear);
    return { start: draftStartDate, end: draftEndDate };
  }, [draftTimeMode, draftSingleDate, draftMonth, draftYear, draftStartDate, draftEndDate, dateRange]);

  useEffect(() => {
    if (!authLoading && hasPermission("transactions.view")) {
      apiClient.get("houses/accessible").then((res) => setHouses(res.data)).catch(() => {});
    }
  }, [authLoading, hasPermission]);

  useEffect(() => {
    if (authLoading || !hasPermission("transactions.view")) return;

    const defaultHouseId = selectedHouse
      ? String(selectedHouse.id)
      : houses[0]
        ? String(houses[0].id)
        : "";
    if (!defaultHouseId) return;

    setSelectedHouseId((current) => current || defaultHouseId);
    setDraftHouseId((current) => current || defaultHouseId);
    setTimeMode((current) => current || "month");
    setDraftTimeMode((current) => current || "month");
    setHasAppliedFilters(true);
  }, [authLoading, hasPermission, selectedHouse, houses]);

  const fetchEntities = useCallback(
    async (
      type: EntityType,
      search: string,
      houseId: string,
      repType: ReportType,
      start: string,
      end: string,
      picked: string,
    ) => {
      if (!houseId) {
        setEntities([]);
        return;
      }
      try {
        const res = await apiClient.get("reports/transactions/entities", {
          params: {
            entity_type: type,
            search: search || undefined,
            house_id: houseId,
            report_type: repType,
            start_date: start,
            end_date: end,
          },
        });
        const list: EntityOption[] = res.data?.data || [];
        // The list is capped at 50 and filtered by period + report type, so a
        // selected option can fall out of it on a refetch. Keep it around —
        // otherwise the trigger would fall back to its placeholder label while
        // the report is still filtered by that entity.
        setEntities((prev) => {
          if (!picked || list.some((o) => String(o.id) === picked)) return list;
          const keep = prev.find((o) => String(o.id) === picked);
          return keep ? [keep, ...list] : list;
        });
      } catch {
        setEntities([]);
      }
    },
    [],
  );

  useEffect(() => {
    setSelectedEntity("");
  }, [entityType, selectedHouseId]);

  useEffect(() => {
    // One fetch path for every trigger. While the drawer is open the entity list
    // must reflect the draft report type/period so the picked entity stays valid.
    const timer = setTimeout(
      () =>
        fetchEntities(
          filtersOpen ? draftEntityType : entityType,
          entitySearch,
          filtersOpen ? draftHouseId : selectedHouseId,
          filtersOpen ? draftReportType : reportType,
          filtersOpen ? draftDateRange.start : dateRange.start,
          filtersOpen ? draftDateRange.end : dateRange.end,
          filtersOpen ? draftEntity : selectedEntity,
        ),
      300,
    );
    return () => clearTimeout(timer);
  }, [
    entitySearch,
    entityType,
    selectedEntity,
    selectedHouseId,
    reportType,
    dateRange.start,
    dateRange.end,
    filtersOpen,
    draftEntityType,
    draftEntity,
    draftHouseId,
    draftReportType,
    draftDateRange.start,
    draftDateRange.end,
    fetchEntities,
  ]);

  const fetchThrRsoOptions = useCallback(async (search: string, picked: string) => {
    if (!selectedHouseId) {
      setThrRsoOptions([]);
      return;
    }
    try {
      const res = await apiClient.get("reports/transactions/entities", {
        params: { entity_type: "rso", search: search || undefined, house_id: selectedHouseId },
      });
      const list: EntityOption[] = res.data?.data || [];
      // Keep the picked RSO visible even when a search or the 50-row cap excludes it.
      setThrRsoOptions((prev) => {
        if (!picked || list.some((o) => String(o.id) === picked)) return list;
        const keep = prev.find((o) => String(o.id) === picked);
        return keep ? [keep, ...list] : list;
      });
    } catch {
      setThrRsoOptions([]);
    }
  }, [selectedHouseId]);

  useEffect(() => {
    setThrRsoId("");
    setThrExpanded(null);
    fetchThrRsoOptions("", "");
    setThrData(null);
  }, [selectedHouseId, fetchThrRsoOptions]);

  useEffect(() => {
    const timer = setTimeout(() => fetchThrRsoOptions(thrRsoSearch, draftThrRsoId), 300);
    return () => clearTimeout(timer);
  }, [thrRsoSearch, draftThrRsoId, fetchThrRsoOptions]);

  const fetchReport = useCallback(async (targetPage: number) => {
    if (!hasAppliedFilters) {
      setData(null);
      setLoading(false);
      return;
    }
    if (!selectedHouseId) {
      setData(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, any> = {
        report_type: reportType,
        start_date: dateRange.start,
        end_date: dateRange.end,
        house_id: selectedHouseId,
        page: targetPage,
        per_page: 15,
      };
      if (entityType === "retailer" && selectedEntity) params.retailer_id = selectedEntity;
      if (entityType === "rso" && selectedEntity) params.rso_id = selectedEntity;
      const res = await apiClient.get("reports/transactions", { params });
      setData(res.data);
    } catch {
      toast.error(t("transactions_report.messages.error"));
    } finally {
      setLoading(false);
    }
  }, [hasAppliedFilters, selectedHouseId, reportType, entityType, selectedEntity, dateRange.start, dateRange.end, t]);

  useEffect(() => {
    if (!hasAppliedFilters) return;
    if (!authLoading && hasPermission("transactions.view")) {
      fetchReport(page);
    }
  }, [authLoading, hasPermission, hasAppliedFilters, selectedHouseId, reportType, entityType, selectedEntity, dateRange.start, dateRange.end, page, fetchReport]);

  const changePage = (p: number) => {
    setPage(p);
    setDetailDate(null);
  };

  const fetchThreshold = useCallback(async (targetPage: number, overrides?: ThresholdQuery) => {
    const types = overrides?.types ?? thrTypes;
    const amounts = overrides?.amounts ?? thrAmounts;
    const from = overrides?.from ?? thrFrom;
    const to = overrides?.to ?? thrTo;
    const rsoId = overrides?.rsoId ?? thrRsoId;
    if (!selectedHouseId || types.length === 0) {
      setThrData(null);
      return;
    }
    setThrLoading(true);
    try {
      const params: Record<string, string | number> = {
        report_types: types.join(","),
        amounts: types.map((rt) => Number(amounts[rt]) || 0).join(","),
        start_date: from,
        end_date: to,
        house_id: Number(selectedHouseId),
        page: targetPage,
        per_page: 10,
      };
      if (rsoId) params.rso_id = Number(rsoId);
      const res = await apiClient.get("reports/transactions/retailer-threshold", { params });
      setThrData(res.data);
    } catch {
      toast.error(t("transactions_report.threshold.error"));
    } finally {
      setThrLoading(false);
    }
  }, [selectedHouseId, thrTypes, thrAmounts, thrFrom, thrTo, thrRsoId, t]);

  const changeThresholdPage = (p: number) => {
    setThrExpanded(null);
    fetchThreshold(p);
  };

  // ── Main report filter drawer ─────────────────────────────────────────────
  const openFilters = () => {
    setDraftHouseId(selectedHouseId);
    setDraftReportType(reportType);
    setDraftEntityType(entityType);
    setDraftEntity(selectedEntity);
    setDraftTimeMode(timeMode || "month");
    setDraftMonth(month);
    setDraftYear(year);
    setDraftSingleDate(singleDate);
    setDraftStartDate(startDate);
    setDraftEndDate(endDate);
    setEntitySearch("");
    setFiltersOpen(true);
  };

  const closeFilters = () => {
    setFiltersOpen(false);
    setEntitySearch("");
  };

  const applyFilters = () => {
    if (!draftHouseId) {
      toast.error(t("transactions_report.filters.house_required"));
      return;
    }
    if (!draftTimeMode) {
      toast.error(t("transactions_report.filters.period_required"));
      return;
    }
    if (draftTimeMode === "range") {
      if (!draftStartDate || !draftEndDate) {
        toast.error(t("common.date_range.select_range_first"));
        return;
      }
      if (draftStartDate > draftEndDate) {
        toast.error(t("common.date_range.invalid_order"));
        return;
      }
    }
    const houseChanged = draftHouseId !== selectedHouseId;
    const entityTypeChanged = draftEntityType !== entityType;
    if (houseChanged) setSelectedHouseId(draftHouseId);
    setReportType(draftReportType);
    setEntityType(draftEntityType);
    // Changing the entity type (or house) invalidates the previous pick.
    setSelectedEntity(houseChanged || entityTypeChanged ? "" : draftEntity);
    setTimeMode(draftTimeMode);
    setMonth(draftMonth);
    setYear(draftYear);
    setSingleDate(draftSingleDate);
    setStartDate(draftStartDate);
    setEndDate(draftEndDate);
    setHasAppliedFilters(true);
    setPage(1);
    setDetailDate(null);
    closeFilters();
  };

  const clearMainFilters = () => {
    const now = new Date();
    setDraftReportType("C2C");
    setDraftEntityType("rso");
    setDraftEntity("");
    setDraftTimeMode("month");
    setDraftMonth(now.getMonth() + 1);
    setDraftYear(now.getFullYear());
    setDraftSingleDate(toDateStr(now));
    setDraftStartDate(toDateStr(new Date(now.getFullYear(), now.getMonth(), 1)));
    setDraftEndDate(toDateStr(now));
  };

  // ── Threshold report filter drawer ────────────────────────────────────────
  const openThresholdFilters = () => {
    setDraftThrFrom(thrFrom);
    setDraftThrTo(thrTo);
    setDraftThrTypes(thrTypes);
    setDraftThrAmounts(thrAmounts);
    setDraftThrRsoId(thrRsoId);
    setThrRsoSearch("");
    setThrFiltersOpen(true);
  };

  const closeThresholdFilters = () => {
    setThrFiltersOpen(false);
    setThrRsoSearch("");
  };

  const toggleDraftThrType = (rt: ReportType) => {
    setDraftThrTypes((prev) =>
      prev.includes(rt)
        ? prev.filter((x) => x !== rt)
        : REPORT_TYPES.filter((t) => prev.includes(t) || t === rt),
    );
  };

  const applyThreshold = () => {
    if (!selectedHouseId) {
      toast.error(t("transactions_report.filters.house_required"));
      return;
    }
    if (draftThrTypes.length === 0) {
      toast.error(t("transactions_report.threshold.types_required"));
      return;
    }
    if (!draftThrFrom || !draftThrTo) {
      toast.error(t("common.date_range.select_range_first"));
      return;
    }
    if (draftThrFrom > draftThrTo) {
      toast.error(t("common.date_range.invalid_order"));
      return;
    }
    setThrFrom(draftThrFrom);
    setThrTo(draftThrTo);
    setThrTypes(draftThrTypes);
    setThrAmounts(draftThrAmounts);
    setThrRsoId(draftThrRsoId);
    setThrExpanded(null);
    closeThresholdFilters();
    fetchThreshold(1, {
      types: draftThrTypes,
      amounts: draftThrAmounts,
      from: draftThrFrom,
      to: draftThrTo,
      rsoId: draftThrRsoId,
    });
  };

  const handleThresholdExport = async () => {
    if (thrTypes.length === 0) {
      toast.error(t("transactions_report.threshold.types_required"));
      return;
    }
    try {
      await exportRetailerThresholdReport({
        report_types: thrTypes,
        amounts: thrTypes.map((rt) => Number(thrAmounts[rt]) || 0),
        start_date: thrFrom,
        end_date: thrTo,
        house_id: selectedHouseId ? Number(selectedHouseId) : null,
        rso_id: thrRsoId ? Number(thrRsoId) : null,
      });
      toast.success(t("transactions_report.threshold.export_success"));
    } catch {
      toast.error(t("transactions_report.threshold.export_failed"));
    }
  };

  const handleExport = async () => {
    try {
      await exportTransactionsReport({
        report_type: reportType,
        start_date: dateRange.start,
        end_date: dateRange.end,
        house_id: selectedHouseId ? Number(selectedHouseId) : null,
        rso_id: entityType === "rso" && selectedEntity ? Number(selectedEntity) : null,
        retailer_id: entityType === "retailer" && selectedEntity ? Number(selectedEntity) : null,
      });
      toast.success(t("transactions_report.messages.export_success"));
    } catch {
      toast.error(t("transactions_report.messages.export_failed"));
    }
  };

  const getMonthName = (m: number) => {
    if (language === "bn") {
      const bnMonths: Record<number, string> = {
        1: "জানুয়ারি", 2: "ফেব্রুয়ারি", 3: "মার্চ", 4: "এপ্রিল",
        5: "মে", 6: "জুন", 7: "জুলাই", 8: "আগস্ট",
        9: "সেপ্টেম্বর", 10: "অক্টোবর", 11: "নভেম্বর", 12: "ডিসেম্বর",
      };
      return bnMonths[m] || "";
    }
    const enMonths = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    return enMonths[m - 1] || "";
  };

  if (!authLoading && !hasPermission("transactions.view")) {
    return <AccessDenied />;
  }

  const detailGroup = data?.data.find((g) => g.date === detailDate) ?? null;

  const activeFilterCount =
    (reportType !== "C2C" ? 1 : 0) +
    (selectedEntity ? 1 : 0) +
    (timeMode !== "" && timeMode !== "month" ? 1 : 0) +
    (timeMode === "month" && (month !== today.getMonth() + 1 || year !== today.getFullYear()) ? 1 : 0);

  // Daily Transactions "Retailers" column shows "active / total enabled" for the
  // selected RSO (backend sends enabled_retailers). With no single RSO selected
  // (All RSOs) or a single retailer selected, only the per-day count is shown.
  const totalEnabledRetailers =
    entityType === "rso" && selectedEntity && data?.enabled_retailers != null
      ? data.enabled_retailers
      : null;

  const retailerCountLabel = (activeCount: number): string =>
    totalEnabledRetailers != null
      ? `${formatNumber(activeCount)} / ${formatNumber(totalEnabledRetailers)}`
      : formatNumber(activeCount);

  const s = data?.summary;

  // Nothing is counted until a filter is applied, so the cards show a dash
  // instead of a misleading zero.
  const summaryValue = (value: number | undefined): string =>
    hasAppliedFilters ? formatNumber(value ?? 0) : "—";

  return (
    <div className="w-full min-w-0 space-y-3 sm:space-y-6 pb-12">
      {/* Header */}
      <header className="border-b border-gray-200 pb-4 dark:border-slate-800">
        <nav aria-label={t("transactions_report.breadcrumb_label")} className="-mt-2 mb-4 text-[13px]">
          <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
            <li>
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 transition-colors hover:text-gray-700 dark:hover:text-gray-200"
              >
                <Home aria-hidden="true" className="size-4" />
                {t("transactions_report.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </li>
            <li>{t("transactions_report.breadcrumb_reports")}</li>
            <li aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
              {t("transactions_report.title")}
            </li>
          </ol>
        </nav>
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              <BarChart3 aria-hidden="true" className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100">
                  {t("transactions_report.title")}
                </h1>
                <PageGuideModal pageKey="transactions_report" />
              </div>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                {t("transactions_report.subtitle")}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={openFilters}
            title={t("transactions_report.filters.open")}
            aria-label={t("transactions_report.filters.open")}
            className="relative inline-flex items-center justify-center p-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 rounded-lg hover:border-primary-400 hover:bg-primary-50 dark:hover:bg-primary-500/10 hover:text-primary-600 dark:hover:text-primary-400 transition-colors duration-200 shadow-sm cursor-pointer"
          >
            <SlidersHorizontal className="w-4 h-4" />
            {activeFilterCount > 0 && (
              <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-primary-600 text-white text-[10px] font-semibold flex items-center justify-center">
                {activeFilterCount}
              </span>
            )}
          </button>
          <button
            onClick={handleExport}
            disabled={!data}
            className="inline-flex items-center justify-center p-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 rounded-lg hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors shadow-sm disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            title={t("transactions_report.actions.export")}
            aria-label={t("transactions_report.actions.export")}
          >
            <Download className="w-4 h-4" />
          </button>
          <button
            onClick={() => fetchReport(page)}
            disabled={loading || !hasAppliedFilters}
            className="inline-flex items-center gap-2 px-4 py-2.5 bg-primary-500 text-white rounded-lg text-sm font-bold hover:bg-primary-600 transition-colors shadow-sm disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
          >
            <RotateCcw className={cn("w-4 h-4", loading && "animate-spin")} />
            {t("transactions_report.actions.refresh")}
          </button>
          </div>
        </div>
      </header>

      {/* Summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 shadow-sm p-4">
          <div className="flex items-center gap-2 mb-2">
            <Wallet className="w-4 h-4 text-primary-500" />
            <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">{t("transactions_report.summary.total_value")}</span>
          </div>
          <p className="text-xl font-bold text-gray-900 dark:text-gray-100">
            {loading ? <span className="animate-pulse text-gray-300 dark:text-gray-700">---</span> : summaryValue(s?.total_value)}
          </p>
          <p className="text-[11px] text-gray-400 mt-1">BDT</p>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 shadow-sm p-4">
          <div className="flex items-center gap-2 mb-2">
            <ReceiptText className="w-4 h-4 text-emerald-500" />
            <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">{t("transactions_report.summary.transactions")}</span>
          </div>
          <p className="text-xl font-bold text-gray-900 dark:text-gray-100">
            {loading ? <span className="animate-pulse text-gray-300 dark:text-gray-700">---</span> : summaryValue(s?.total_records)}
          </p>
          <p className="text-[11px] text-gray-400 mt-1">{t("transactions_report.summary.records")}</p>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 shadow-sm p-4">
          <div className="flex items-center gap-2 mb-2">
            <CalendarDays className="w-4 h-4 text-indigo-500" />
            <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">{t("transactions_report.summary.active_days")}</span>
          </div>
          <p className="text-xl font-bold text-gray-900 dark:text-gray-100">
            {loading ? <span className="animate-pulse text-gray-300 dark:text-gray-700">---</span> : summaryValue(s?.active_days)}
          </p>
          <p className="text-[11px] text-gray-400 mt-1">
            {hasAppliedFilters ? t("transactions_report.summary.retailers", { count: s?.active_retailers ?? 0 }) : "—"}
          </p>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 shadow-sm p-4">
          <div className="flex items-center gap-2 mb-2">
            <Clock className="w-4 h-4 text-amber-500" />
            <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">{t("transactions_report.summary.daily_average")}</span>
          </div>
          <p className="text-xl font-bold text-gray-900 dark:text-gray-100">
            {loading ? <span className="animate-pulse text-gray-300 dark:text-gray-700">---</span> : summaryValue(s?.daily_average)}
          </p>
          <p className="text-[11px] text-gray-400 mt-1">BDT</p>
        </div>
      </div>
      {/* Daily grouped table */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-gray-50 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("transactions_report.table.title")}</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              {data ? `${data.pagination.total} ${t("transactions_report.table.days")}` : ""}
            </p>
          </div>
          {data && data.data.length > 0 && (
            <span className="text-xs font-medium text-gray-500 dark:text-gray-400 hidden sm:block">
              {t("transactions_report.table.page_of", { page: data.pagination.page, total: data.pagination.total_pages })}
            </span>
          )}
        </div>

        {loading ? (
          <>
            {Array.from({ length: 5 }).map((_, i) => <SkeletonRow key={i} />)}
          </>
        ) : !hasAppliedFilters ? (
          <div className="p-10 text-center">
            <ListFilter className="w-10 h-10 text-gray-200 dark:text-gray-700 mx-auto mb-3" />
            <p className="text-sm text-gray-400 dark:text-gray-500 font-medium">{t("transactions_report.messages.select_filters")}</p>
          </div>
        ) : !data || data.data.length === 0 ? (
          <div className="p-10 text-center">
            <Inbox className="w-10 h-10 text-gray-200 dark:text-gray-700 mx-auto mb-3" />
            <p className="text-sm text-gray-400 dark:text-gray-500 font-medium">{t("transactions_report.messages.no_data")}</p>
          </div>
        ) : (
          <>
            {/* Mobile accordion */}
            <div className="lg:hidden divide-y divide-gray-50 dark:divide-slate-800">
              {data.data.map((g) => {
                return (
                  <div key={g.date}>
                    <button
                      onClick={() => setDetailDate(g.date)}
                      className="w-full flex items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-gray-50/30 dark:hover:bg-slate-800/30 cursor-pointer"
                    >
                      <div className="w-9 h-9 rounded-lg bg-primary-50 dark:bg-primary-500/10 flex items-center justify-center shrink-0">
                        <Calendar className="w-4 h-4 text-primary-500" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-gray-900 dark:text-gray-100">{formatDate(g.date, language)}</p>
                        <p
                          className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 whitespace-nowrap"
                          title={totalEnabledRetailers != null ? t("transactions_report.table.retailers_hint") : undefined}
                        >
                          {retailerCountLabel(g.retailer_count)} {t("transactions_report.table.retailers")}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-bold text-gray-900 dark:text-gray-100 whitespace-nowrap">
                          <span className="text-[10px] font-semibold text-gray-500 dark:text-gray-400 mr-1">BDT</span>
                          {formatNumber(g.total_value)}
                        </p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-gray-400 shrink-0" />
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Desktop table */}
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full text-left border-collapse border border-gray-200 dark:border-slate-800">
                <thead>
                  <tr className="bg-gray-50/50 dark:bg-slate-800/50 text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest border-b border-gray-50 dark:border-slate-800">
                    <th className="px-2 py-3 border border-gray-200 dark:border-slate-800">{t("transactions_report.table.date")}</th>
                    <th className="px-2 py-3 border border-gray-200 dark:border-slate-800 text-right">{t("transactions_report.table.amount")}</th>
                    <th className="px-2 py-3 border border-gray-200 dark:border-slate-800 text-center">{t("transactions_report.table.trans_count")}</th>
                    <th
                      className="px-2 py-3 text-center border border-gray-200 dark:border-slate-800"
                      title={totalEnabledRetailers != null ? t("transactions_report.table.retailers_hint") : undefined}
                    >
                      {t("transactions_report.table.retailers")}
                    </th>
                    <th className="px-2 py-3 border border-gray-200 dark:border-slate-800"></th>
                  </tr>
                </thead>
                <tbody>
                  {data.data.map((g) => (
                    <tr key={g.date} className="hover:bg-gray-50/30 dark:hover:bg-slate-800/30 transition-colors">
                      <td className="px-2 py-1 border border-gray-200 dark:border-slate-800">
                        <p className="font-medium text-gray-900 dark:text-gray-100">{formatDate(g.date, language)}</p>
                      </td>
                      <td className="px-2 py-1 border border-gray-200 dark:border-slate-800 text-right">
                        <p className="font-bold text-gray-900 dark:text-gray-100 whitespace-nowrap">
                          <span className="text-[11px] font-semibold text-gray-500 dark:text-gray-400 mr-1">BDT</span>
                          {formatNumber(g.total_value)}
                        </p>
                      </td>
                      <td className="px-2 py-1 border border-gray-200 dark:border-slate-800 text-center">
                        <span className="inline-flex items-center justify-center min-w-[2rem] px-2 py-1 rounded-md bg-gray-100 dark:bg-slate-800 text-xs font-semibold text-gray-600 dark:text-gray-300">
                          {formatNumber(g.record_count)}
                        </span>
                      </td>
                      <td className="px-2 py-1 border border-gray-200 dark:border-slate-800 text-center">
                        <span
                          className="inline-flex items-center justify-center min-w-[2rem] px-2 py-1 rounded-md bg-blue-50 dark:bg-blue-500/10 text-xs font-semibold text-blue-600 dark:text-blue-400"
                          title={totalEnabledRetailers != null ? t("transactions_report.table.retailers_hint") : undefined}
                        >
                          {retailerCountLabel(g.retailer_count)}
                        </span>
                      </td>
                      <td className="px-2 py-1 border border-gray-200 dark:border-slate-800 text-right">
                        <button
                          onClick={() => setDetailDate(g.date)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-[11px] font-bold text-primary-600 dark:text-primary-400 hover:bg-primary-50 dark:hover:bg-primary-500/10 transition-colors cursor-pointer"
                        >
                          {t("transactions_report.table.view_detail")}
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            {data.pagination.total_pages > 1 && (
              <div className="flex items-center justify-between px-4 py-3 border-t border-gray-50 dark:border-slate-800">
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {t("transactions_report.table.page_of", { page: data.pagination.page, total: data.pagination.total_pages })}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => changePage(data.pagination.page - 1)}
                    disabled={!data.pagination.has_prev}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors"
                  >
                    {t("transactions_report.table.prev")}
                  </button>
                  <span className="px-3 py-1.5 text-xs font-bold text-gray-700 dark:text-gray-200 bg-primary-50 dark:bg-primary-500/10 rounded-lg">
                    {data.pagination.page}
                  </span>
                  <button
                    onClick={() => changePage(data.pagination.page + 1)}
                    disabled={!data.pagination.has_next}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors"
                  >
                    {t("transactions_report.table.next")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Daily trend chart */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 shadow-sm p-6">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("transactions_report.chart.title")}</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              {dateRange.start} → {dateRange.end}
            </p>
          </div>
          <TrendPill loading={loading} />
        </div>
        {loading ? (
          <div className="h-56 animate-pulse bg-gray-100 dark:bg-slate-800 rounded-lg" />
        ) : !hasAppliedFilters ? (
          <div className="h-56 flex flex-col items-center justify-center text-center">
            <ListFilter className="w-10 h-10 text-gray-200 dark:text-gray-700 mb-3" />
            <p className="text-sm text-gray-400 dark:text-gray-500 font-medium">{t("transactions_report.messages.select_filters")}</p>
          </div>
        ) : data && data.trend.length > 0 ? (
          <ResponsiveContainer width="100%" height={224}>
            <BarChart data={data.trend} margin={{ top: 5, right: 5, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" className="stroke-gray-100 dark:stroke-slate-800" vertical={false} />
              <XAxis dataKey="date" tickFormatter={(d) => d.slice(5)} tick={{ fontSize: 11 }} stroke="#94a3b8" />
              <YAxis tick={{ fontSize: 11 }} stroke="#94a3b8" />
              <Tooltip
                cursor={{ fill: "rgba(148,163,184,0.08)" }}
                content={({ active, payload, label }) => {
                  if (!active || !payload?.length) return null;
                  return (
                    <div className="bg-white dark:bg-slate-900 border border-gray-100 dark:border-slate-800 rounded-xl shadow-xl px-3 py-2 text-xs">
                      <p className="font-bold text-gray-900 dark:text-gray-100 mb-1">{formatDate(String(label), language)}</p>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("transactions_report.chart.value")}: <span className="font-bold text-gray-900 dark:text-gray-100">{formatNumber(Number(payload[0].value))}</span> BDT
                      </p>
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("transactions_report.chart.count")}: <span className="font-bold text-gray-900 dark:text-gray-100">{formatNumber(Number(payload[1]?.value ?? 0))}</span>
                      </p>
                    </div>
                  );
                }}
              />
              <Bar dataKey="value" fill="var(--chart-1, #f97316)" radius={[4, 4, 0, 0]} maxBarSize={32} />
            </BarChart>
          </ResponsiveContainer>
        ) : (
          <div className="h-56 flex flex-col items-center justify-center text-center">
            <Inbox className="w-10 h-10 text-gray-200 dark:text-gray-700 mb-3" />
            <p className="text-sm text-gray-400 dark:text-gray-500 font-medium">{t("transactions_report.messages.no_data")}</p>
          </div>
        )}
      </div>

      {/* Retailer threshold report */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-gray-50 dark:border-slate-800 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t("transactions_report.threshold.title")}</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{t("transactions_report.threshold.subtitle")}</p>
            <p className="text-[10px] text-gray-400 mt-1">{t("transactions_report.threshold.only_enabled")}</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={openThresholdFilters}
              title={t("transactions_report.threshold.filter_open")}
              aria-label={t("transactions_report.threshold.filter_open")}
              className="relative inline-flex items-center justify-center p-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 rounded-lg hover:border-primary-400 hover:bg-primary-50 dark:hover:bg-primary-500/10 hover:text-primary-600 dark:hover:text-primary-400 transition-colors duration-200 shadow-sm cursor-pointer"
            >
              <SlidersHorizontal className="w-4 h-4" />
              {thrTypes.length > 0 && (
                <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-primary-600 text-white text-[10px] font-semibold flex items-center justify-center">
                  {thrTypes.length}
                </span>
              )}
            </button>
            <button
              onClick={handleThresholdExport}
              disabled={!selectedHouseId}
              className="inline-flex items-center justify-center p-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 rounded-lg hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors shadow-sm disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
              title={t("transactions_report.actions.export")}
              aria-label={t("transactions_report.actions.export")}
            >
              <Download className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Summary */}
        {thrData && !thrLoading && thrData.data.length > 0 && (
          <div className="px-4 py-3 border-b border-gray-50 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-gray-700 dark:text-gray-200">
              {thrData.report_types.every((rt) => (thrData.amounts?.[rt] ?? 0) === 0)
                ? t("transactions_report.threshold.summary_all_zero", { count: thrData.pagination.total })
                : t("transactions_report.threshold.summary", { count: thrData.pagination.total })}
            </span>
            <span className="text-[11px] text-gray-500 dark:text-gray-400">
              {thrData.report_types.map((rt) => `${rt} ≤ ${formatNumber(thrData.amounts?.[rt] ?? 0)}`).join("  •  ")}
            </span>
            {thrData.pagination.total_pages > 1 && (
              <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                {t("transactions_report.threshold.page_of", { page: thrData.pagination.page, total: thrData.pagination.total_pages })}
              </span>
            )}
          </div>
        )}

        {/* Body */}
        {thrLoading ? (
          <>
            {Array.from({ length: 5 }).map((_, i) => <SkeletonRow key={i} />)}
          </>
        ) : !thrData ? (
          <div className="p-10 text-center">
            <ListFilter className="w-10 h-10 text-gray-200 dark:text-gray-700 mx-auto mb-3" />
            <p className="text-sm text-gray-400 dark:text-gray-500 font-medium">{t("transactions_report.threshold.select_filters")}</p>
          </div>
        ) : thrData.data.length === 0 ? (
          <div className="p-10 text-center">
            <Inbox className="w-10 h-10 text-gray-200 dark:text-gray-700 mx-auto mb-3" />
            <p className="text-sm text-gray-400 dark:text-gray-500 font-medium">{t("transactions_report.threshold.no_data")}</p>
          </div>
        ) : (
          <>
            {/* Mobile accordion */}
            <div className="lg:hidden divide-y divide-gray-50 dark:divide-slate-800">
              {thrData.data.map((r) => {
                const isOpen = thrExpanded === r.retailer_id;
                return (
                  <div key={r.retailer_id}>
                    <button
                      onClick={() => setThrExpanded(isOpen ? null : r.retailer_id)}
                      className="w-full flex items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-gray-50/30 dark:hover:bg-slate-800/30"
                    >
                      <div className="w-9 h-9 rounded-lg bg-primary-50 dark:bg-primary-500/10 flex items-center justify-center shrink-0">
                        <Store className="w-4 h-4 text-primary-500" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-gray-900 dark:text-gray-100 truncate">{r.retailer_name}</p>
                        <p className="text-[11px] text-gray-400 font-mono">
                          {r.retailer_code}
                          {r.itop_number ? <span> • {r.itop_number}</span> : null}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-bold text-gray-900 dark:text-gray-100">{formatNumber(r.total_value)}</p>
                        <p className="text-[10px] text-gray-400">BDT</p>
                      </div>
                      <ChevronDown className={cn("w-4 h-4 text-gray-400 shrink-0 transition-transform duration-200", isOpen && "rotate-180")} />
                    </button>
                    {isOpen && (
                      <div className="px-4 pb-4 pt-1 space-y-2">
                        {thrData.report_types.map((rt) => (
                          <div key={rt} className="flex items-center justify-between py-1.5 border-t border-gray-50 dark:border-slate-800 text-sm">
                            <span className="text-xs font-medium text-gray-500 dark:text-gray-400">{rt}</span>
                            <span className="font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">{formatNumber(r.type_totals[rt] ?? 0)}</span>
                          </div>
                        ))}
                        {r.rso_name && (
                          <div className="flex items-center justify-between py-1.5 border-t border-gray-50 dark:border-slate-800 text-sm">
                            <span className="text-xs font-medium text-gray-500 dark:text-gray-400">{t("transactions_report.threshold.columns.rso")}</span>
                            <span className="font-semibold text-gray-900 dark:text-gray-100">{r.rso_name}</span>
                          </div>
                        )}
                        <div className="flex items-center justify-between py-1.5 border-t border-gray-50 dark:border-slate-800 text-sm">
                          <span className="text-xs font-medium text-gray-500 dark:text-gray-400">{t("transactions_report.threshold.columns.balance")}</span>
                          <span className="font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">{formatNumber(r.balance ?? 0)}</span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Desktop table */}
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full text-left border-collapse border border-gray-200 dark:border-slate-800">
                <thead>
                  <tr className="bg-gray-50/50 dark:bg-slate-800/50 text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest border-b border-gray-50 dark:border-slate-800">
                    <th className="px-4 py-3 border border-gray-200 dark:border-slate-800">{t("transactions_report.threshold.columns.retailer")}</th>
                    <th className="px-4 py-3 border border-gray-200 dark:border-slate-800">{t("transactions_report.threshold.columns.rso")}</th>
                    {thrData.report_types.map((rt) => (
                      <th key={rt} className="px-4 py-3 text-right border border-gray-200 dark:border-slate-800">{rt}</th>
                    ))}
                    <th className="px-4 py-3 border border-gray-200 dark:border-slate-800 text-right">{t("transactions_report.threshold.columns.total")}</th>
                    <th className="px-4 py-3 border border-gray-200 dark:border-slate-800 text-center">{t("transactions_report.threshold.columns.records")}</th>
                    <th className="px-4 py-3 border border-gray-200 dark:border-slate-800 text-right">{t("transactions_report.threshold.columns.balance")}</th>
                  </tr>
                </thead>
                <tbody>
                  {thrData.data.map((r) => (
                    <tr key={r.retailer_id} className="hover:bg-gray-50/30 dark:hover:bg-slate-800/30 transition-colors">
                      <td className="px-2 py-1.5 border border-gray-200 dark:border-slate-800">
                        <p className="font-medium text-gray-900 dark:text-gray-100">{r.retailer_name}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400 font-mono">
                          {r.retailer_code}
                          {r.itop_number ? <span> • {r.itop_number}</span> : null}
                        </p>
                      </td>
                      <td className="px-2 py-1.5 border border-gray-200 dark:border-slate-800">
                        <span className="text-xs text-gray-600 dark:text-gray-300">{r.rso_name || "-"}</span>
                      </td>
                      {thrData.report_types.map((rt) => (
                        <td key={rt} className="px-2 py-1.5 text-right border border-gray-200 dark:border-slate-800">
                          <span className="text-xs font-semibold text-gray-700 dark:text-gray-200">{formatNumber(r.type_totals[rt] ?? 0)}</span>
                        </td>
                      ))}
                      <td className="px-2 py-1.5 border border-gray-200 dark:border-slate-800 text-right">
                        <p className="font-bold text-gray-900 dark:text-gray-100">{formatNumber(r.total_value)}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">BDT</p>
                      </td>
                      <td className="px-2 py-1.5 border border-gray-200 dark:border-slate-800 text-center">
                        <span className="inline-flex items-center justify-center min-w-[2rem] px-2 py-1 rounded-md bg-gray-100 dark:bg-slate-800 text-xs font-semibold text-gray-600 dark:text-gray-300">
                          {formatNumber(r.record_count)}
                        </span>
                      </td>
                      <td className="px-2 py-1.5 border border-gray-200 dark:border-slate-800 text-right">
                        <p className="font-bold text-gray-900 dark:text-gray-100">{formatNumber(r.balance ?? 0)}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">BDT</p>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            {thrData.pagination.total_pages > 1 && (
              <div className="flex items-center justify-between px-4 py-3 border-t border-gray-50 dark:border-slate-800">
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {t("transactions_report.threshold.page_of", { page: thrData.pagination.page, total: thrData.pagination.total_pages })}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => changeThresholdPage(thrData.pagination.page - 1)}
                    disabled={!thrData.pagination.has_prev}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors"
                  >
                    {t("transactions_report.threshold.prev")}
                  </button>
                  <span className="px-3 py-1.5 text-xs font-bold text-gray-700 dark:text-gray-200 bg-primary-50 dark:bg-primary-500/10 rounded-lg">
                    {thrData.pagination.page}
                  </span>
                  <button
                    onClick={() => changeThresholdPage(thrData.pagination.page + 1)}
                    disabled={!thrData.pagination.has_next}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors"
                  >
                    {t("transactions_report.threshold.next")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Main report filter drawer */}
      <AnimatePresence>
        {filtersOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={closeFilters}
              className="fixed inset-0 z-[100] bg-black/30 backdrop-blur-sm"
            />
            <motion.aside
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              role="dialog"
              aria-modal="true"
              aria-label={t("transactions_report.filters.title")}
              className="fixed inset-y-0 right-0 z-[101] w-full sm:max-w-md bg-white dark:bg-slate-900 shadow-2xl flex flex-col"
            >
              <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-gray-100 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("transactions_report.filters.title")}
                </h2>
                <button
                  type="button"
                  onClick={closeFilters}
                  aria-label={t("common.close")}
                  className="p-2 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800 hover:text-gray-600 dark:hover:text-gray-300 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
                {houses.length > 1 && (
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
                      <Building2 className="w-4 h-4 text-primary-500" />
                      {t("transactions_report.filters.house")}
                    </label>
                    <select
                      value={draftHouseId}
                      onChange={(e) => {
                        setDraftHouseId(e.target.value);
                        setDraftEntity("");
                      }}
                      className="w-full px-3 py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-primary-500/40 focus:border-primary-500 transition-colors cursor-pointer"
                    >
                      <option value="">{t("transactions_report.filters.house")}</option>
                      {houses.map((h) => (
                        <option key={h.id} value={h.id}>{h.display_name}</option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                    {t("transactions_report.filters.report_type")}
                  </label>
                  <select
                    value={draftReportType}
                    onChange={(e) => {
                      setDraftReportType(e.target.value as ReportType);
                      setDraftEntity("");
                    }}
                    className="w-full min-h-11 rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none transition-colors focus:border-primary-500 focus:ring-2 focus:ring-primary-500/40 dark:border-slate-800 dark:bg-slate-900 dark:text-gray-100 cursor-pointer"
                  >
                    {REPORT_TYPES.map((rt) => (
                      <option key={rt} value={rt}>{rt}</option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                    {t("transactions_report.filters.entity_type")}
                  </label>
                  <select
                    value={draftEntityType}
                    onChange={(e) => {
                      setDraftEntityType(e.target.value as EntityType);
                      setDraftEntity("");
                    }}
                    className="w-full min-h-11 rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none transition-colors focus:border-primary-500 focus:ring-2 focus:ring-primary-500/40 dark:border-slate-800 dark:bg-slate-900 dark:text-gray-100 cursor-pointer"
                  >
                    <option value="rso">{t("transactions_report.filters.rso")}</option>
                    <option value="retailer">{t("transactions_report.filters.retailer")}</option>
                  </select>
                </div>

                <EntitySelector
                  label={t("transactions_report.filters.select_entity")}
                  items={entities.map((e) => ({
                    id: String(e.id),
                    label: e.name,
                    sublabel: [e.code, e.itop_number].filter(Boolean).join(" • ") || undefined,
                  }))}
                  selectedIds={draftEntity ? [draftEntity] : []}
                  onChange={(ids) => setDraftEntity(ids.length ? String(ids[0]) : "")}
                  placeholder={t("transactions_report.filters.select_entity")}
                  searchPlaceholder={t("transactions_report.filters.search_placeholder")}
                  emptyMessage={t("transactions_report.messages.no_entities")}
                  noResultsMessage={t("transactions_report.messages.no_entities")}
                  onSearchChange={setEntitySearch}
                  remoteSearch
                  single
                  showSelectAll={false}
                  clearLabel={t("common.clear")}
                  disabled={!draftHouseId}
                />

                <div className="space-y-1.5">
                  <label
                    htmlFor="transactions-period"
                    className="block text-sm font-medium text-gray-700 dark:text-gray-300"
                  >
                    {t("transactions_report.filters.period")}
                  </label>
                  <select
                    id="transactions-period"
                    value={draftTimeMode}
                    onChange={(e) => setDraftTimeMode(e.target.value as TimeMode | "")}
                    aria-label={t("transactions_report.filters.period")}
                    className={cn(
                      "w-full min-h-11 rounded-xl border border-gray-200 bg-white px-3 text-sm outline-none transition-colors focus:border-primary-500 focus:ring-2 focus:ring-primary-500/40 dark:border-slate-800 dark:bg-slate-900 cursor-pointer",
                      draftTimeMode
                        ? "text-gray-900 dark:text-gray-100"
                        : "text-gray-400 dark:text-gray-500",
                    )}
                  >
                    <option value="">{t("transactions_report.filters.select_period")}</option>
                    <option value="day">{t("transactions_report.filters.day")}</option>
                    <option value="month">{t("transactions_report.filters.month")}</option>
                    <option value="range">{t("transactions_report.filters.range")}</option>
                  </select>

                  {draftTimeMode === "day" && (
                    <div className="pt-1.5">
                      <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                        {t("transactions_report.filters.day")}
                      </label>
                      <input
                        type="date"
                        value={draftSingleDate}
                        onChange={(e) => setDraftSingleDate(e.target.value)}
                        className="w-full px-3 h-11 lg:h-9 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-xl text-sm dark:text-gray-200 outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500 transition-all"
                      />
                    </div>
                  )}

                  {draftTimeMode === "month" && (
                    <div className="flex flex-col gap-2 pt-1.5">
                      <select
                        value={draftMonth}
                        onChange={(e) => setDraftMonth(Number(e.target.value))}
                        className="w-full px-2 h-11 lg:h-9 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-xl text-sm dark:text-gray-200 outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500 transition-all cursor-pointer"
                      >
                        {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                          <option key={m} value={m}>{getMonthName(m)}</option>
                        ))}
                      </select>
                      <select
                        value={draftYear}
                        onChange={(e) => setDraftYear(Number(e.target.value))}
                        className="w-full px-2 h-11 lg:h-9 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-xl text-sm dark:text-gray-200 outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500 transition-all cursor-pointer"
                      >
                        {Array.from({ length: 5 }, (_, i) => today.getFullYear() - 2 + i).map((y) => (
                          <option key={y} value={y}>{y}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  {draftTimeMode === "range" && (
                    <div className="pt-1">
                      <DateRangePicker
                        label={t("transactions_report.filters.range")}
                        value={{ from: draftStartDate || null, to: draftEndDate || null }}
                        onChange={(range) => {
                          setDraftStartDate(range.from ?? "");
                          setDraftEndDate(range.to ?? "");
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>

              <div className="px-5 py-4 border-t border-gray-100 dark:border-slate-800 flex items-center gap-2 sm:gap-3">
                <button
                  type="button"
                  onClick={clearMainFilters}
                  className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium text-gray-600 transition-all hover:bg-gray-50 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-300 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" />
                  {t("transactions_report.filters.clear")}
                </button>
                <button
                  type="button"
                  onClick={applyFilters}
                  disabled={!draftHouseId}
                  className={cn(
                    "inline-flex min-h-11 flex-1 items-center justify-center gap-2 px-6 py-2.5 rounded-lg text-sm font-medium transition-all disabled:cursor-not-allowed",
                    draftHouseId
                      ? "bg-primary-600 text-white hover:bg-primary-700 shadow-sm shadow-primary-600/25 active:scale-[0.98] cursor-pointer"
                      : "bg-gray-200 dark:bg-slate-700 text-gray-500 dark:text-gray-400",
                  )}
                >
                  <Search className="w-4 h-4" />
                  {t("transactions_report.filters.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* Threshold report filter drawer */}
      <AnimatePresence>
        {thrFiltersOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={closeThresholdFilters}
              className="fixed inset-0 z-[100] bg-black/30 backdrop-blur-sm"
            />
            <motion.aside
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              role="dialog"
              aria-modal="true"
              aria-label={t("transactions_report.threshold.filters_title")}
              className="fixed inset-y-0 right-0 z-[101] w-full sm:max-w-md bg-white dark:bg-slate-900 shadow-2xl flex flex-col"
            >
              <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-gray-100 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("transactions_report.threshold.filters_title")}
                </h2>
                <button
                  type="button"
                  onClick={closeThresholdFilters}
                  aria-label={t("common.close")}
                  className="p-2 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800 hover:text-gray-600 dark:hover:text-gray-300 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
                <DateRangePicker
                  label={t("transactions_report.threshold.date_range")}
                  value={{ from: draftThrFrom || null, to: draftThrTo || null }}
                  onChange={(range) => {
                    setDraftThrFrom(range.from ?? "");
                    setDraftThrTo(range.to ?? "");
                  }}
                />

                <EntitySelector
                  label={t("transactions_report.threshold.rso_label")}
                  items={[
                    { id: "", label: t("transactions_report.threshold.all_rso") },
                    ...thrRsoOptions.map((e) => ({
                      id: String(e.id),
                      label: e.name,
                      sublabel: [e.code, e.itop_number].filter(Boolean).join(" • ") || undefined,
                    })),
                  ]}
                  selectedIds={[draftThrRsoId]}
                  onChange={(ids) => setDraftThrRsoId(ids.length ? String(ids[0]) : "")}
                  placeholder={t("transactions_report.threshold.all_rso")}
                  searchPlaceholder={t("transactions_report.threshold.rso_search_placeholder")}
                  emptyMessage={t("transactions_report.messages.no_entities")}
                  noResultsMessage={t("transactions_report.messages.no_entities")}
                  onSearchChange={setThrRsoSearch}
                  remoteSearch
                  single
                  showSelectAll={false}
                  clearLabel={t("common.clear")}
                  disabled={!selectedHouseId}
                />

                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                    {t("transactions_report.threshold.type_label")}
                  </label>
                  <div className="flex items-center gap-1 bg-gray-100 dark:bg-slate-800 rounded-lg p-1">
                    {REPORT_TYPES.map((rt) => {
                      const active = draftThrTypes.includes(rt);
                      return (
                        <button
                          key={rt}
                          type="button"
                          onClick={() => toggleDraftThrType(rt)}
                          className={cn(
                            "flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-2 rounded-md text-[11px] font-bold transition-all cursor-pointer",
                            active
                              ? "bg-primary-500 text-white shadow-sm"
                              : "text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 hover:bg-gray-200/70 dark:hover:bg-slate-700/60",
                          )}
                        >
                          <span className={cn("w-1.5 h-1.5 rounded-full", active ? "bg-white" : THR_TYPE_STYLES[rt].dot)} />
                          {rt}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {draftThrTypes.length > 0 && (
                  <div className="space-y-2">
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                      {t("transactions_report.threshold.amounts_title")}
                    </label>
                    {draftThrTypes.map((rt) => {
                      const st = THR_TYPE_STYLES[rt];
                      return (
                        <div
                          key={rt}
                          className="flex items-center gap-3 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 shadow-sm"
                        >
                          <span className={cn("inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] font-bold shrink-0", st.badge)}>
                            <span className={cn("w-1.5 h-1.5 rounded-full", st.dot)} />
                            {rt}
                          </span>
                          <div className="relative flex-1">
                            <input
                              type="number"
                              min={0}
                              value={draftThrAmounts[rt]}
                              onChange={(e) => setDraftThrAmounts((prev) => ({ ...prev, [rt]: e.target.value }))}
                              placeholder={t("transactions_report.threshold.amount_placeholder")}
                              className="w-full pl-9 pr-3 py-2 bg-gray-50 dark:bg-slate-800 border border-transparent rounded-lg text-xs dark:text-gray-200 outline-none focus:border-primary-500 transition-all"
                            />
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[10px] font-bold text-gray-400">BDT</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="px-5 py-4 border-t border-gray-100 dark:border-slate-800 flex items-center gap-2 sm:gap-3">
                <button
                  type="button"
                  onClick={() => {
                    const now = new Date();
                    setDraftThrTypes([]);
                    setDraftThrAmounts({ C2C: "0", C2S: "0", Balance: "0" });
                    setDraftThrRsoId("");
                    setDraftThrFrom(toDateStr(new Date(now.getFullYear(), now.getMonth(), 1)));
                    setDraftThrTo(toDateStr(now));
                  }}
                  className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium text-gray-600 transition-all hover:bg-gray-50 dark:border-slate-700 dark:bg-slate-800 dark:text-gray-300 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" />
                  {t("transactions_report.filters.clear")}
                </button>
                <button
                  type="button"
                  onClick={applyThreshold}
                  disabled={!selectedHouseId || thrLoading}
                  className={cn(
                    "inline-flex min-h-11 flex-1 items-center justify-center gap-2 px-6 py-2.5 rounded-lg text-sm font-medium transition-all disabled:cursor-not-allowed",
                    selectedHouseId
                      ? "bg-primary-600 text-white hover:bg-primary-700 shadow-sm shadow-primary-600/25 active:scale-[0.98] cursor-pointer"
                      : "bg-gray-200 dark:bg-slate-700 text-gray-500 dark:text-gray-400",
                  )}
                >
                  <Search className="w-4 h-4" />
                  {t("transactions_report.threshold.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* Daily transaction drill-down modal */}
      <AnimatePresence>
        {detailGroup && (
          <TransactionDetailModal
            key={detailGroup.date}
            group={detailGroup}
            onClose={() => setDetailDate(null)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

function TransactionDetailTable({ retailers }: { retailers: RetailerDetail[] }) {
  const { t } = useLanguage();
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left border-collapse border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <thead>
          <tr className="bg-gray-50/70 dark:bg-slate-800/60 text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">
            <th className="px-2 py-2 border border-gray-200 dark:border-slate-800">
              {t("transactions_report.table.detail.retailer")}
            </th>
            <th className="hidden sm:table-cell px-2 py-2 border border-gray-200 dark:border-slate-800">
              {t("transactions_report.table.detail.code")}
            </th>
            <th className="hidden sm:table-cell px-2 py-2 border border-gray-200 dark:border-slate-800">
              {t("transactions_report.table.detail.itop")}
            </th>
            <th className="hidden sm:table-cell px-2 py-2 border border-gray-200 dark:border-slate-800">
              {t("transactions_report.table.detail.route")}
            </th>
            <th className="px-2 py-2 text-right border border-gray-200 dark:border-slate-800">
              {t("transactions_report.table.detail.amount")}
            </th>
          </tr>
        </thead>
        <tbody>
          {retailers.map((r) => {
            const routeLabel = [r.route_code, r.route_name].filter(Boolean).join(" • ");
            return (
              <tr key={r.retailer_id} className="hover:bg-gray-50/30 dark:hover:bg-slate-800/30 transition-colors">
                <td className="px-2 py-1 border border-gray-200 dark:border-slate-800">
                  <p className="text-xs font-semibold text-gray-900 dark:text-gray-100">{r.retailer_name}</p>
                  <p className="sm:hidden text-[11px] text-gray-500 dark:text-gray-400 font-mono">
                    {r.retailer_code}
                    {r.itop_number ? <span> • {r.itop_number}</span> : null}
                  </p>
                  {routeLabel ? (
                    <p className="sm:hidden text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
                      <span className="font-medium text-gray-400 dark:text-gray-500">
                        {t("transactions_report.table.detail.route")}:
                      </span>{" "}
                      <span className="font-mono">{routeLabel}</span>
                    </p>
                  ) : null}
                </td>
                <td className="hidden sm:table-cell px-2 py-1 border border-gray-200 dark:border-slate-800 font-mono text-xs text-gray-600 dark:text-gray-300 whitespace-nowrap">
                  {r.retailer_code}
                </td>
                <td className="hidden sm:table-cell px-2 py-1 border border-gray-200 dark:border-slate-800 font-mono text-xs text-gray-600 dark:text-gray-300 whitespace-nowrap">
                  {r.itop_number || "-"}
                </td>
                <td className="hidden sm:table-cell px-2 py-1 border border-gray-200 dark:border-slate-800">
                  {routeLabel ? (
                    <div className="min-w-0">
                      <p className="text-xs font-mono text-gray-700 dark:text-gray-200 truncate">{r.route_code}</p>
                      {r.route_name ? (
                        <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">{r.route_name}</p>
                      ) : null}
                    </div>
                  ) : (
                    <span className="text-xs text-gray-400 dark:text-gray-500">-</span>
                  )}
                </td>
                <td className="px-2 py-1 text-right border border-gray-200 dark:border-slate-800 whitespace-nowrap">
                  <span className="text-[11px] font-semibold text-gray-500 dark:text-gray-400 mr-1">BDT</span>
                  <span className="text-xs font-bold text-gray-900 dark:text-gray-100">{formatNumber(r.value)}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function TransactionDetailModal({
  group,
  onClose,
}: {
  group: DailyGroup;
  onClose: () => void;
}) {
  const { t, language } = useLanguage();

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.15 }}
      onClick={onClose}
      className="fixed inset-0 z-[200] flex items-center justify-center p-3 sm:p-6 bg-black/60 backdrop-blur-sm"
    >
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tx-detail-title"
        onClick={(event) => event.stopPropagation()}
        initial={{ scale: 0.96, opacity: 0, y: 12 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        exit={{ scale: 0.96, opacity: 0, y: 12 }}
        transition={{ duration: 0.18, ease: "easeOut" }}
        className="w-full sm:max-w-5xl max-h-[90vh] bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 flex flex-col overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-4 border-b border-gray-100 dark:border-slate-800 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-primary-50 dark:bg-primary-500/10 flex items-center justify-center shrink-0">
              <CalendarDays className="w-5 h-5 text-primary-500" />
            </div>
            <div className="min-w-0">
              <h2
                id="tx-detail-title"
                className="text-base sm:text-lg font-bold text-gray-900 dark:text-gray-100 truncate"
              >
                {formatDate(group.date, language)}
              </h2>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("transactions_report.summary.retailers", { count: group.retailers.length })}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="w-11 h-11 shrink-0 rounded-xl flex items-center justify-center text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-3 sm:px-5 py-4">
          <TransactionDetailTable retailers={group.retailers} />
        </div>

        <div className="shrink-0 flex items-center justify-between gap-3 px-4 sm:px-6 py-3.5 border-t border-gray-100 dark:border-slate-800 bg-gray-50/60 dark:bg-slate-800/40">
          <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
            {t("transactions_report.summary.total_value")}
          </span>
          <span className="text-sm font-bold text-gray-900 dark:text-gray-100 whitespace-nowrap">
            <span className="text-[11px] font-semibold text-gray-500 dark:text-gray-400 mr-1">BDT</span>
            {formatNumber(group.total_value)}
          </span>
        </div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}

function TrendPill({ loading }: { loading: boolean }) {
  const { t } = useLanguage();
  if (loading) {
    return <div className="w-24 h-6 animate-pulse bg-gray-200 dark:bg-slate-700 rounded-full" />;
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-50 dark:bg-emerald-500/10 text-xs font-bold text-emerald-600 dark:text-emerald-400">
      <ArrowUp className="w-3.5 h-3.5" />
      {t("transactions_report.chart.daily")}
    </span>
  );
}