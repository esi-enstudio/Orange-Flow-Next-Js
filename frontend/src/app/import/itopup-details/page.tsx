"use client";
import { useState, useRef, useEffect, useCallback } from "react";
import { useLanguage } from "@/i18n/useLanguage";
import { useAuth } from "@/context/AuthContext";
import {
  Search, Upload, Download, ChevronLeft, ChevronRight, ChevronDown,
  Loader2, Database, X, CheckCircle2,
  SlidersHorizontal, Store, Building2, Trash2,
} from "lucide-react";
import { toast } from "react-hot-toast";
import axios from "@/lib/api";
import Cookies from "js-cookie";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { DateRangePicker } from "@/components/date-picker";
import EntitySelector, { type SelectorItem } from "@/app/zoom-in/_components/EntitySelector";
import { cn } from "@/lib/utils";
import { AnimatePresence, motion } from "framer-motion";
import Link from "next/link";
import { Home } from "lucide-react";
import PageGuideModal from "@/components/PageGuideModal";

interface ItopUpRecord {
  id: number; report_type: string; report_date: string; daily_value: number;
  house?: { id: number; name: string; code: string };
  retailer?: {
    id: number; retailer_code: string; name: string; itop_number: string;
    employee?: {
      id: number; dms_code: string; itop_number: string; employee_type: string;
      employee_name?: string | null;
    };
  };
}

interface Pagination {
  page: number; per_page: number; total: number;
  total_pages: number; has_next: boolean; has_prev: boolean;
}

interface Filters {
  search: string; report_type: string;
  start_date: string; end_date: string; retailer_search: string;
  house_id: string; rso_id: string;
}

interface HouseOption {
  id: number; name: string; code: string; display_name: string;
}

interface RsoOption {
  id: number; name: string; dms_code: string; itop_number: string;
}

interface RetailerOption {
  retailer_code: string; name: string; itop_number?: string | null;
}

const REPORT_TYPES = ["C2C", "C2S", "Balance"] as const;

const defaultFilters: Filters = {
  search: "", report_type: "",
  start_date: "", end_date: "", retailer_search: "",
  house_id: "", rso_id: "",
};

export default function ImportItopUpPage() {
  const { t } = useLanguage();
  const { hasPermission, loading: authLoading, selectedHouse } = useAuth();
  const [data, setData] = useState<ItopUpRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [importProgress, setImportProgress] = useState<{percent: number; message: string} | null>(null);
  const [showSummary, setShowSummary] = useState(false);
  const [summaryData, setSummaryData] = useState<{message: string; count: number} | null>(null);
  const [summaryType, setSummaryType] = useState<"success" | "error">("success");
  const [showImportModal, setShowImportModal] = useState(false);
  const [selectedType, setSelectedType] = useState<string>("C2C");
  const today = new Date();
  const yesterdayDate = new Date(today);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const firstOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
  const fmtDate = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const [appliedFilters, setAppliedFilters] = useState<Filters | null>(null);
  const [filters, setFilters] = useState<Filters>({
    ...defaultFilters,
    start_date: fmtDate(firstOfMonth),
    end_date: fmtDate(yesterdayDate),
  });
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [houses, setHouses] = useState<HouseOption[]>([]);
  const [rsos, setRsos] = useState<RsoOption[]>([]);
  const [searchInput, setSearchInput] = useState("");
  const [retailers, setRetailers] = useState<RetailerOption[]>([]);
  const [retailerSearch, setRetailerSearch] = useState("");
  const [selectedRetailer, setSelectedRetailer] = useState<RetailerOption | null>(null);
  const [rsoSearch, setRsoSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const perPage = 10;

  const formatDate = (dateStr: string) => {
    if (!dateStr) return "-";
    const d = new Date(dateStr);
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  };

  const fetchData = useCallback(async () => {
    if (!appliedFilters) return;
    setLoading(true);
    try {
      const f = appliedFilters;
      const params: Record<string, string | number> = {
        page, per_page: perPage, sort_by: "report_date", sort_order: "asc",
      };
      const headers: Record<string, string> = {};
      if (selectedHouse?.id) headers["X-House-ID"] = String(selectedHouse.id);
      if (f.search) params.search = f.search;
      if (f.report_type) params.report_type = f.report_type;
      if (f.start_date) params.start_date = f.start_date;
      if (f.end_date) params.end_date = f.end_date;
      if (f.retailer_search) params.retailer_search = f.retailer_search;
      if (f.house_id) params.house_id = f.house_id;
      if (f.rso_id) params.rso_id = f.rso_id;
      const res = await axios.get("/itopup-details", { params, headers });
      setData(res.data.data || []);
      setPagination(res.data.pagination || null);
    } catch {
      toast.error("Failed to load");
    } finally {
      setLoading(false);
    }
  }, [page, appliedFilters, selectedHouse]);

  useEffect(() => {
    if (appliedFilters) fetchData();
  }, [fetchData, appliedFilters]);

  useEffect(() => {
    axios.get("/houses/accessible").then(r => setHouses(r.data || [])).catch(() => {});
  }, []);

  const fetchRsos = useCallback(async (houseId: string, search: string) => {
    const params: Record<string, string> = {};
    if (houseId) params.house_id = houseId;
    if (search) params.search = search;
    try {
      const r = await axios.get("/itopup-details/rso-list", { params });
      setRsos(r.data || []);
    } catch {}
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchRsos(filters.house_id, rsoSearch);
    }, 300);
    return () => clearTimeout(timer);
  }, [filters.house_id, rsoSearch, fetchRsos]);

  const fetchRetailers = useCallback(async (houseId: string, search: string) => {
    if (!houseId) {
      setRetailers([]);
      return;
    }
    const params: Record<string, string> = { house_id: houseId };
    if (search) params.search = search;
    try {
      const r = await axios.get("/itopup-details/retailer-list", { params });
      setRetailers(r.data || []);
    } catch {
      setRetailers([]);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchRetailers(filters.house_id, retailerSearch);
    }, 300);
    return () => clearTimeout(timer);
  }, [filters.house_id, retailerSearch, fetchRetailers]);

  const handleApplyFilters = () => {
    setAppliedFilters({
      search: searchInput.trim(),
      report_type: filters.report_type,
      start_date: filters.start_date,
      end_date: filters.end_date,
      retailer_search: filters.retailer_search.trim(),
      house_id: filters.house_id,
      rso_id: filters.rso_id,
    });
    setPage(1);
    setExpandedId(null);
    setFiltersOpen(false);
  };

  const handleClearFilters = () => {
    setSearchInput("");
    setRetailerSearch("");
    setSelectedRetailer(null);
    setRsoSearch("");
    setFilters({ ...defaultFilters });
    setAppliedFilters(null);
    setData([]);
    setPagination(null);
    setPage(1);
    setExpandedId(null);
    setFiltersOpen(false);
  };

  const openFilters = () => {
    setFilters({
      ...defaultFilters,
      search: appliedFilters?.search || "",
      report_type: appliedFilters?.report_type || "",
      start_date: appliedFilters?.start_date || "",
      end_date: appliedFilters?.end_date || "",
      retailer_search: appliedFilters?.retailer_search || "",
      house_id: appliedFilters?.house_id || "",
      rso_id: appliedFilters?.rso_id || "",
    });
    setSearchInput(appliedFilters?.search || "");
    setFiltersOpen(true);
  };

  const updateFilter = (key: keyof Filters, value: string) => {
    setFilters(prev => ({ ...prev, [key]: value }));
  };

  // RSO and retailer options are house-scoped, so switching house must drop both
  // selections and the server-side search terms rather than leave stale picks.
  const handleHouseChange = (value: string) => {
    setFilters(prev => ({ ...prev, house_id: value, rso_id: "", retailer_search: "" }));
    setSelectedRetailer(null);
    setRetailerSearch("");
    setPage(1);
  };

  // Ids are normalised to strings so the selector's identity check matches the
  // (string) `filters.rso_id` regardless of how the API serialises the id.
  const rsoItems: SelectorItem[] = rsos.map(r => ({
    id: String(r.id),
    label: r.name,
    sublabel: [r.dms_code, r.itop_number].filter(Boolean).join(" | "),
  }));

  // The selected retailer may fall outside the current server-side search window
  // after the term is cleared, so it is kept in the list to stop the trigger from
  // reverting to its placeholder while the filter is still applied.
  const retailerItems: SelectorItem[] = [
    ...(selectedRetailer && !retailers.some(r => r.retailer_code === selectedRetailer.retailer_code)
      ? [{
          id: selectedRetailer.retailer_code,
          label: selectedRetailer.name,
          sublabel: [selectedRetailer.retailer_code, selectedRetailer.itop_number].filter(Boolean).join(" | "),
        }]
      : []),
    ...retailers.map(r => ({
      id: r.retailer_code,
      label: r.name,
      sublabel: [r.retailer_code, r.itop_number].filter(Boolean).join(" | "),
    })),
  ];

  const handlePageChange = (newPage: number) => {
    if (newPage === page || !pagination) return;
    setPage(newPage);
    setExpandedId(null);
  };

  const readSSEStream = async (response: Response) => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: any = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("data: ")) {
          try {
            const d = JSON.parse(line.slice(6));
            if (d.type === "progress") {
              const msg = d.message || "";
              const pctMatch = msg.match(/(\d+)%/);
              const pct = pctMatch ? parseInt(pctMatch[1]) : 0;
              setImportProgress({ percent: pct, message: msg });
            } else if (d.type === "complete") {
              result = d;
              setSummaryData({ message: d.message, count: d.count });
              setSummaryType("success");
              setShowSummary(true);
              setTimeout(() => setShowSummary(false), 6000);
            } else if (d.type === "error") {
              setSummaryData({ message: d.message, count: 0 });
              setSummaryType("error");
              setShowSummary(true);
              setTimeout(() => setShowSummary(false), 6000);
              throw new Error(d.message);
            }
          } catch (e: any) {
            if (e.message !== "Unexpected end of JSON input") throw e;
          }
        }
      }
    }
    return result;
  };

  const handleModalUpload = () => { fileInputRef.current?.click(); };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setShowImportModal(false);
    setImporting(true);
    setImportProgress({ percent: 0, message: t('import.uploading') });
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("report_type", selectedType);
      const token = Cookies.get("token");
      const baseURL = process.env.NEXT_PUBLIC_API_URL || "/api";
      const response = await fetch(`${baseURL}/itopup-details/import`, {
        method: "POST",
        body: form,
        headers: token ? { "Authorization": `Bearer ${token}` } : {},
      });
      if (!response.ok) {
        const errText = await response.text();
        let errMsg = "Import failed";
        try { const errJson = JSON.parse(errText); errMsg = errJson.detail || errMsg; } catch {}
        throw new Error(errMsg);
      }
      const result = await readSSEStream(response);
      if (result) {
        toast.success(result.message);
        fetchData();
      }
    } catch (err: any) {
      const msg = err?.message || "Import failed";
      toast.error(typeof msg === "string" ? msg : JSON.stringify(msg));
    } finally {
      setImporting(false);
      setImportProgress(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const [showTruncateConfirm, setShowTruncateConfirm] = useState(false);
  const [truncating, setTruncating] = useState(false);
  const [truncateHouseId, setTruncateHouseId] = useState("");

  const handleTruncate = async () => {
    setTruncating(true);
    try {
      const params: Record<string, string> = {};
      if (truncateHouseId) params.house_id = truncateHouseId;
      await axios.delete("/itopup-details/truncate", { params });
      const msg = truncateHouseId
        ? `iTopUp details deleted for ${houses.find(h => String(h.id) === truncateHouseId)?.name || "selected house"}`
        : "All iTopUp details deleted";
      toast.success(msg);
      setData([]);
      setPagination(null);
      setShowTruncateConfirm(false);
      setTruncateHouseId("");
    } catch {
      toast.error("Failed to delete");
    } finally {
      setTruncating(false);
    }
  };

  const handleExport = async () => {
    try {
      const params: Record<string, string> = {};
      const headers: Record<string, string> = {};
      if (selectedHouse?.id) headers["X-House-ID"] = String(selectedHouse.id);
      if (appliedFilters?.search) params.search = appliedFilters.search;
      if (appliedFilters?.report_type) params.report_type = appliedFilters.report_type;
      if (appliedFilters?.start_date) params.start_date = appliedFilters.start_date;
      if (appliedFilters?.end_date) params.end_date = appliedFilters.end_date;
      if (appliedFilters?.retailer_search) params.retailer_search = appliedFilters.retailer_search;
      if (appliedFilters?.house_id) params.house_id = appliedFilters.house_id;
      if (appliedFilters?.rso_id) params.rso_id = appliedFilters.rso_id;
      const res = await axios.get("/itopup-details/export", { params, headers, responseType: "blob" });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement("a"); a.href = url; a.download = "itopup_details.xlsx"; a.click();
      window.URL.revokeObjectURL(url);
      toast.success("Exported");
    } catch { toast.error("Export failed"); }
  };

  const activeChipList: { label: string; onRemove: () => void }[] = [];
  if (appliedFilters?.search) activeChipList.push({ label: `${t("itopup_details.chip_search")}: ${appliedFilters.search}`, onRemove: () => { setSearchInput(""); setAppliedFilters(a => a ? { ...a, search: "" } : a); } });
  if (appliedFilters?.report_type) activeChipList.push({ label: `${t("itopup_details.chip_type")}: ${appliedFilters.report_type}`, onRemove: () => setAppliedFilters(a => a ? { ...a, report_type: "" } : a) });
  if (appliedFilters?.start_date) activeChipList.push({ label: `${t("itopup_details.chip_from")}: ${formatDate(appliedFilters.start_date)}`, onRemove: () => setAppliedFilters(a => a ? { ...a, start_date: "" } : a) });
  if (appliedFilters?.end_date) activeChipList.push({ label: `${t("itopup_details.chip_to")}: ${formatDate(appliedFilters.end_date)}`, onRemove: () => setAppliedFilters(a => a ? { ...a, end_date: "" } : a) });
  if (appliedFilters?.retailer_search) activeChipList.push({ label: `${t("itopup_details.chip_retailer")}: ${selectedRetailer?.name || appliedFilters.retailer_search}`, onRemove: () => { setSelectedRetailer(null); setRetailerSearch(""); setAppliedFilters(a => a ? { ...a, retailer_search: "" } : a); } });
  if (appliedFilters?.house_id) {
    const h = houses.find(hh => String(hh.id) === appliedFilters?.house_id);
    if (h) activeChipList.push({ label: `${t("itopup_details.chip_house")}: ${h.name}`, onRemove: () => setAppliedFilters(a => a ? { ...a, house_id: "" } : a) });
  }
  if (appliedFilters?.rso_id) {
    const r = rsos.find(rr => String(rr.id) === appliedFilters?.rso_id);
    if (r) activeChipList.push({ label: `${t("itopup_details.chip_rso")}: ${r.name}`, onRemove: () => setAppliedFilters(a => a ? { ...a, rso_id: "" } : a) });
  }

  if (!authLoading && !hasPermission("itopup.import")) { return <AccessDenied />; }

  return (
    <div className="w-full min-w-0 space-y-6 pb-12">
      <style>{`
        @keyframes slideDown { from { transform: translateY(-100%); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
        @keyframes slideUp { from { transform: translateY(0); opacity: 1; } to { transform: translateY(-100%); opacity: 0; } }
        .animate-slide-down { animation: slideDown 0.35s ease-out; }
        .animate-slide-up { animation: slideUp 0.35s ease-out forwards; }
      `}</style>

      {showImportModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-xl border border-gray-100 dark:border-slate-800 p-6 w-full max-w-sm mx-4 animate-in zoom-in-95 duration-200">
            <h3 className="text-lg font-bold text-gray-900 dark:text-gray-100 mb-1">{t('import.progress_title')}</h3>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-5">{t('import.itopup_desc')}</p>
            <div className="space-y-3 mb-6">
              {REPORT_TYPES.map((rt) => (
                <button key={rt} onClick={() => setSelectedType(rt)}
                  className={cn("w-full flex items-center justify-between px-4 py-3 rounded-xl text-sm font-medium text-left transition-all border",
                    selectedType === rt
                      ? "bg-primary-100 dark:bg-primary-500/20 border-primary-300 dark:border-primary-600 text-primary-700 dark:text-primary-300"
                      : "bg-gray-50 dark:bg-slate-800 border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-700"
                  )}>
                  <span>{rt}</span>
                  {selectedType === rt && <CheckCircle2 className="w-5 h-5 text-emerald-500" />}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <button onClick={() => setShowImportModal(false)}
                className="flex-1 px-4 py-2.5 border border-gray-200 dark:border-slate-700 rounded-xl text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors">
                {t("common.cancel")}
              </button>
              <button onClick={handleModalUpload}
                className="flex-1 px-4 py-2.5 bg-primary-600 text-white rounded-xl text-sm font-medium hover:bg-primary-700 transition-colors">
                {t("itopup_details.import_excel")}
              </button>
            </div>
          </div>
        </div>
      )}

      {showSummary && summaryData && (
        <div className="fixed top-0 left-0 right-0 z-[9999] pointer-events-none">
          <div className="mx-auto max-w-md mt-4 pointer-events-auto animate-slide-down">
            <div className={cn("rounded-2xl shadow-[0_8px_32px_rgba(0,0,0,0.12)] border p-5",
              summaryType === "success"
                ? "bg-white dark:bg-slate-800 border-gray-100 dark:border-slate-700"
                : "bg-red-50 dark:bg-red-900/20 border-red-100 dark:border-red-800"
            )}>
              <div className="flex items-start gap-4">
                <div className={cn("flex-shrink-0 w-10 h-10 rounded-full flex items-center justify-center",
                  summaryType === "success"
                    ? "bg-emerald-100 dark:bg-emerald-500/20"
                    : "bg-red-100 dark:bg-red-500/20"
                )}>
                  {summaryType === "success"
                    ? <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                    : <X className="w-5 h-5 text-red-600" />
                  }
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="font-semibold text-gray-900 dark:text-gray-100">
                    {summaryType === "success" ? t('import.complete_title') : t('import.failed_title')}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400 mt-1 break-words">{summaryData.message}</p>
                  {summaryType === "success" && (
                    <div className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 bg-emerald-50 dark:bg-emerald-500/10 rounded-lg">
                      <span className="text-sm font-semibold text-emerald-600">{summaryData.count}</span>
                      <span className="text-xs text-emerald-500">{t('import.records_label')}</span>
                    </div>
                  )}
                </div>
                <button onClick={() => setShowSummary(false)} className="flex-shrink-0 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <header className="border-b border-gray-200 pb-4 dark:border-slate-800">
        <nav aria-label={t("itopup_details.breadcrumb_label")} className="-mt-2 mb-4 text-[13px]">
          <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
            <li>
              <Link href="/" className="inline-flex items-center gap-1.5 transition-colors hover:text-gray-700 dark:hover:text-gray-200">
                <Home aria-hidden="true" className="size-4" />
                {t("itopup_details.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
            <li>{t("itopup_details.breadcrumb_import")}</li>
            <li aria-hidden="true"><ChevronRight className="size-3.5" /></li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">{t("nav.import_itopup")}</li>
          </ol>
        </nav>
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              <Database aria-hidden="true" className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100">{t('nav.import_itopup')}</h1>
                <PageGuideModal pageKey="itopup_details" />
              </div>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t('import.itopup_desc')}</p>
            </div>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2 sm:justify-end">
          <input type="file" ref={fileInputRef} onChange={handleFileChange} className="hidden" accept=".xlsx,.xls" />
          <button onClick={() => setShowImportModal(true)} disabled={importing}
            className="group flex items-center gap-2 px-4 py-2 bg-primary-600 text-white rounded-xl text-sm font-medium hover:bg-primary-700 disabled:opacity-50 transition-colors shadow-lg shadow-primary-200 dark:shadow-primary-900/30">
            {importing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4 group-hover:scale-110 transition-transform" />}
            {importing ? `${t('common.processing')}...` : t("itopup_details.import_excel")}
          </button>
          <button onClick={handleExport}
            className="group flex items-center gap-2 px-4 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-xl text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors">
            <Download className="w-4 h-4 group-hover:text-primary-600 transition-colors" /> {t("common.export")}
          </button>
          {pagination && pagination.total > 0 && (
            <button onClick={() => setShowTruncateConfirm(true)}
              className="group flex items-center gap-2 px-4 py-2 bg-white dark:bg-slate-900 border border-red-200 dark:border-red-800/50 rounded-xl text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors">
              <Trash2 className="w-4 h-4" /> {t("itopup_details.clear_all")}
            </button>
          )}
        </div>
      </header>

      {importProgress && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm p-5">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-primary-600" />
              <span className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('import.progress_title')}</span>
            </div>
            <span className="text-sm font-semibold text-primary-600">{importProgress.percent}%</span>
          </div>
          <div className="w-full bg-gray-100 dark:bg-slate-700 rounded-full h-2.5">
            <div className="bg-primary-600 h-2.5 rounded-full transition-all duration-500 ease-out" style={{ width: `${importProgress.percent}%` }} />
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">{importProgress.message}</p>
        </div>
      )}

      <AnimatePresence>
        {filtersOpen && (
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
              aria-label={t("itopup_details.filter_title")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("itopup_details.filter_title")}
                </h2>
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  title={t("common.close")}
                  aria-label={t("common.close")}
                  className="flex size-11 cursor-pointer items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-slate-800 dark:hover:text-gray-300"
                >
                  <X className="size-4" />
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
                <div className="space-y-1.5">
                  <label htmlFor="itopup-house" className="flex items-center gap-1.5 text-sm font-bold text-gray-700 dark:text-gray-300">
                    <Building2 className="size-4 text-primary-500" />
                    {t("itopup_details.house")}
                  </label>
                  <select
                    id="itopup-house"
                    value={filters.house_id}
                    onChange={(e) => handleHouseChange(e.target.value)}
                    className="min-h-[44px] w-full cursor-pointer rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none focus:ring-2 focus:ring-primary-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100"
                  >
                    <option value="">{t("itopup_details.all_houses")}</option>
                    {houses.map((h) => (
                      <option key={h.id} value={h.id}>{h.display_name || h.name}</option>
                    ))}
                  </select>
                </div>

                <EntitySelector
                  label={t("itopup_details.rso")}
                  items={rsoItems}
                  selectedIds={filters.rso_id ? [filters.rso_id] : []}
                  onChange={(ids) => updateFilter("rso_id", ids[0] != null ? String(ids[0]) : "")}
                  single
                  portal
                  placeholder={t("itopup_details.rso_placeholder")}
                  searchPlaceholder={t("itopup_details.rso_search")}
                  emptyMessage={t("itopup_details.no_rso")}
                  noResultsMessage={t("itopup_details.no_rso")}
                  onSearchChange={(q) => setRsoSearch(q)}
                  selectAllLabel={t("common.select_all")}
                  clearLabel={t("common.clear")}
                  selectedLabel={t("common.selected")}
                />

                <div className="space-y-1.5">
                  <label htmlFor="itopup-report-type" className="block text-sm font-bold text-gray-700 dark:text-gray-300">
                    {t("itopup_details.report_type")}
                  </label>
                  <select
                    id="itopup-report-type"
                    value={filters.report_type}
                    onChange={(e) => updateFilter("report_type", e.target.value)}
                    className="min-h-[44px] w-full cursor-pointer rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none focus:ring-2 focus:ring-primary-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100"
                  >
                    <option value="">{t("itopup_details.all_types")}</option>
                    {REPORT_TYPES.map((rt) => <option key={rt} value={rt}>{rt}</option>)}
                  </select>
                </div>

                <DateRangePicker
                  id="itopup-date-range"
                  label={t("common.date_range.label")}
                  value={{ from: filters.start_date || null, to: filters.end_date || null }}
                  onChange={(range) => setFilters((prev) => ({
                    ...prev,
                    start_date: range.from ?? "",
                    end_date: range.to ?? "",
                  }))}
                />

                <EntitySelector
                  label={t("itopup_details.retailer")}
                  items={retailerItems}
                  selectedIds={filters.retailer_search ? [filters.retailer_search] : []}
                  onChange={(ids) => {
                    const code = ids[0] != null ? String(ids[0]) : "";
                    setSelectedRetailer(code ? retailers.find((r) => r.retailer_code === code) ?? null : null);
                    updateFilter("retailer_search", code);
                  }}
                  single
                  portal
                  disabled={!filters.house_id}
                  placeholder={filters.house_id ? t("itopup_details.retailer_placeholder") : t("itopup_details.select_house_first")}
                  searchPlaceholder={t("itopup_details.retailer_search")}
                  emptyMessage={t("itopup_details.no_retailers")}
                  noResultsMessage={t("itopup_details.no_retailers")}
                  onSearchChange={(q) => setRetailerSearch(q)}
                  selectAllLabel={t("common.select_all")}
                  clearLabel={t("common.clear")}
                  selectedLabel={t("common.selected")}
                />
              </div>

              <div className="flex gap-2 border-t border-gray-100 px-5 py-4 dark:border-slate-800">
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="min-h-[44px] flex-1 cursor-pointer rounded-xl border border-gray-200 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
                >
                  {t("common.clear")}
                </button>
                <button
                  type="button"
                  onClick={handleApplyFilters}
                  className="min-h-[44px] flex-[2] cursor-pointer rounded-xl bg-primary-600 px-4 text-sm font-medium text-white transition-colors hover:bg-primary-700"
                >
                  {t("itopup_details.apply_filters")}
                </button>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* Table Section */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm">
        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-2 p-4 border-b border-gray-100 dark:border-slate-800">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleApplyFilters();
                }
              }}
              placeholder={t("itopup_details.search_placeholder")}
              aria-label={t("itopup_details.search_placeholder")}
              className="min-h-[44px] w-full cursor-text rounded-xl border border-gray-200 bg-white pl-9 pr-3 text-sm text-gray-900 placeholder:text-gray-400 focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-500/20 dark:border-slate-800 dark:bg-slate-900 dark:text-gray-100"
            />
          </div>
          <button
            type="button"
            onClick={openFilters}
            title={t("itopup_details.filter_open")}
            aria-label={t("itopup_details.filter_open")}
            className="relative flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-600 transition-colors hover:bg-gray-50 dark:border-slate-800 dark:bg-slate-900 dark:text-gray-300 dark:hover:bg-slate-800"
          >
            <SlidersHorizontal aria-hidden="true" className="size-4" />
            {activeChipList.length > 0 && (
              <span className="absolute -right-1 -top-1 flex min-w-[18px] items-center justify-center rounded-full bg-primary-600 px-1 text-[10px] font-bold text-white">
                {activeChipList.length}
              </span>
            )}
          </button>
        </div>

        {activeChipList.length > 0 && (
          <div className="flex flex-wrap gap-1.5 border-b border-gray-100 px-4 py-3 dark:border-slate-800">
            {activeChipList.map((chip, i) => (
              <span key={i} className="inline-flex items-center gap-1 rounded-full bg-primary-50 px-2 py-1 text-[11px] font-bold text-primary-700 dark:bg-primary-500/10 dark:text-primary-300">
                {chip.label}
                <button type="button" onClick={chip.onRemove} aria-label={t("common.clear")} className="cursor-pointer text-gray-400 transition-colors hover:text-red-500">
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {!appliedFilters ? (
          <div className="py-24 text-center px-4">
            <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-primary-50 dark:bg-primary-500/10 flex items-center justify-center">
              <SlidersHorizontal className="w-8 h-8 text-primary-400" />
            </div>
            <p className="text-gray-600 dark:text-gray-300 font-semibold text-base">No records loaded</p>
            <p className="text-sm text-gray-400 dark:text-gray-500 mt-1 max-w-sm mx-auto">
              Use the filters above and click <span className="font-semibold text-primary-600 dark:text-primary-400">Apply&nbsp;Filters</span> to load the iTopUp details you need.
            </p>
          </div>
        ) : loading ? (
          <div>
            {/* Desktop skeleton — matches table columns */}
            <div className="hidden lg:block">
              <div className="divide-y divide-gray-50 dark:divide-slate-800">
                {Array.from({ length: perPage }).map((_, i) => (
                  <div key={i} className="flex items-center px-2 py-1 animate-pulse">
                    <div className="w-[130px] shrink-0 space-y-1">
                      <div className="h-3 w-20 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="h-2.5 w-12 bg-gray-100 dark:bg-slate-800 rounded-md" />
                    </div>
                    <div className="w-[120px] shrink-0">
                      <div className="h-3 w-16 bg-gray-200 dark:bg-slate-700 rounded-md" />
                    </div>
                    <div className="w-[180px] shrink-0 space-y-1">
                      <div className="h-3 w-24 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="h-2.5 w-16 bg-gray-100 dark:bg-slate-800 rounded-md" />
                    </div>
                    <div className="flex-1 space-y-1">
                      <div className="h-3 w-28 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="h-2.5 w-20 bg-gray-100 dark:bg-slate-800 rounded-md" />
                    </div>
                    <div className="w-[100px] shrink-0 text-right">
                      <div className="h-3 w-14 bg-gray-200 dark:bg-slate-700 rounded-md ml-auto" />
                    </div>
                    <div className="w-[80px] shrink-0">
                      <div className="h-5 w-12 bg-gray-200 dark:bg-slate-700 rounded-md" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
            {/* Mobile skeleton — card accordion style */}
            <div className="lg:hidden space-y-3 p-4">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="bg-gray-50 dark:bg-slate-800 rounded-xl animate-pulse overflow-hidden">
                  <div className="flex items-center justify-between px-4 py-3">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-gray-200 dark:bg-slate-700 shrink-0" />
                      <div className="space-y-2">
                        <div className="h-3 w-36 bg-gray-200 dark:bg-slate-700 rounded-md" />
                        <div className="h-2.5 w-24 bg-gray-100 dark:bg-slate-800 rounded-md" />
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="h-3 w-14 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="w-4 h-4 bg-gray-200 dark:bg-slate-700 rounded-md" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : data.length === 0 ? (
          <div className="py-20 text-center">
            <Database className="w-12 h-12 text-gray-200 dark:text-gray-700 mx-auto mb-4" />
            <p className="text-gray-500 dark:text-gray-400 font-medium">No records found for the selected filters</p>
          </div>
        ) : (
          <>
            {/* Desktop Table — lg+ */}
            <div className="hidden lg:block overflow-x-auto scrollbar-custom">
              <table className="w-full text-left whitespace-nowrap">
                <thead>
                  <tr className="bg-gray-50/50 dark:bg-slate-800/50 text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest border-b border-gray-50 dark:border-slate-800">
                    <th className="px-2 py-1">House</th>
                    <th className="px-2 py-1">Date</th>
                    <th className="px-2 py-1">RSO</th>
                    <th className="px-2 py-1">Retailer</th>
                    <th className="px-2 py-1 text-right">Amount</th>
                    <th className="px-2 py-1">Type</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                  {data.map((r) => {
                    const rsoName = r.retailer?.employee?.employee_name || r.retailer?.employee?.dms_code;
                    const rsoDms = r.retailer?.employee?.dms_code;
                    const rsoItop = r.retailer?.employee?.itop_number;
                    const hasRso = rsoName || rsoDms || rsoItop;
                    return (
                    <tr key={r.id} className="hover:bg-gray-50/30 dark:hover:bg-slate-800/30 transition-colors group">
                      <td className="px-2 py-1">
                        <p className="text-xs text-gray-700 dark:text-gray-300">{r.house?.name || "-"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">{r.house?.code || ""}</p>
                      </td>
                      <td className="px-2 py-1 text-xs text-gray-600 dark:text-gray-400 whitespace-nowrap">{formatDate(r.report_date)}</td>
                      <td className="px-2 py-1">
                        {hasRso ? (
                          <>
                            <p className="text-xs font-medium text-gray-900 dark:text-gray-100">{rsoName}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">{rsoDms}{rsoItop ? ` | ${rsoItop}` : ""}</p>
                          </>
                        ) : (
                          <span className="text-xs text-gray-400">-</span>
                        )}
                      </td>
                      <td className="px-2 py-1">
                        <p className="text-xs font-medium text-gray-900 dark:text-gray-100">{r.retailer?.name || "-"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {[r.retailer?.retailer_code, r.retailer?.itop_number].filter(Boolean).join(" | ") || ""}
                        </p>
                      </td>
                      <td className="px-2 py-1 text-xs font-semibold text-gray-900 dark:text-gray-100 text-right tabular-nums">{r.daily_value.toLocaleString()}</td>
                      <td className="px-2 py-1">
                        <span className="px-2 py-0.5 bg-primary-100 dark:bg-primary-500/20 text-primary-700 dark:text-primary-300 rounded-md text-[10px] font-bold">{r.report_type}</span>
                      </td>
                    </tr>
                  );})}
                </tbody>
              </table>
            </div>

            {/* Mobile Accordion — below lg */}
            <div className="lg:hidden divide-y divide-gray-50 dark:divide-slate-800">
              {data.map((r) => {
                const rsoName = r.retailer?.employee?.employee_name || r.retailer?.employee?.dms_code;
                const rsoDms = r.retailer?.employee?.dms_code;
                const rsoItop = r.retailer?.employee?.itop_number;
                const hasRso = rsoName || rsoDms || rsoItop;
                return (
                <div key={r.id}>
                  <button onClick={() => setExpandedId(expandedId === r.id ? null : r.id)}
                    className="w-full flex items-center justify-between px-4 py-3 hover:bg-gray-50/30 dark:hover:bg-slate-800/30 transition-colors text-left">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-9 h-9 rounded-xl bg-primary-100 dark:bg-primary-500/20 flex items-center justify-center text-primary-700 dark:text-primary-400 font-bold shadow-sm shrink-0">
                        <Store className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="font-bold text-gray-900 dark:text-gray-100 text-sm truncate">{r.retailer?.name || "-"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">{formatDate(r.report_date)}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold text-gray-900 dark:text-gray-100">{r.daily_value.toLocaleString()}</span>
                      <ChevronDown className={cn("w-4 h-4 text-gray-400 shrink-0 transition-transform duration-300", expandedId === r.id && "rotate-180")} />
                    </div>
                  </button>
                  {expandedId === r.id && (
                    <div className="px-4 pb-4 space-y-3 animate-in slide-in-from-top-1 duration-200">
                      <div className="h-px bg-gray-100 dark:bg-slate-800" />
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <p className="text-[10px] font-bold text-gray-400 uppercase mb-0.5">House</p>
                          <p className="text-xs font-medium text-gray-700 dark:text-gray-200">{r.house?.name || "-"}</p>
                          {r.house?.code && <p className="text-[11px] text-gray-500">{r.house.code}</p>}
                        </div>
                        <div>
                          <p className="text-[10px] font-bold text-gray-400 uppercase mb-0.5">Date</p>
                          <p className="text-xs font-medium text-gray-700 dark:text-gray-200">{formatDate(r.report_date)}</p>
                        </div>
                        <div className="col-span-2">
                          <p className="text-[10px] font-bold text-gray-400 uppercase mb-0.5">RSO</p>
                          {hasRso ? (
                            <>
                              <p className="text-xs font-medium text-gray-700 dark:text-gray-200">{rsoName}</p>
                              <p className="text-[11px] text-gray-500">{rsoDms}{rsoItop ? ` | ${rsoItop}` : ""}</p>
                            </>
                          ) : (
                            <p className="text-xs text-gray-400">-</p>
                          )}
                        </div>
                        <div className="col-span-2">
                          <p className="text-[10px] font-bold text-gray-400 uppercase mb-0.5">Retailer</p>
                          <p className="text-xs font-medium text-gray-700 dark:text-gray-200">{r.retailer?.name || "-"}</p>
                          <p className="text-[11px] text-gray-500">
                            {[r.retailer?.retailer_code, r.retailer?.itop_number].filter(Boolean).join(" | ") || ""}
                          </p>
                        </div>
                        <div>
                          <p className="text-[10px] font-bold text-gray-400 uppercase mb-0.5">Amount</p>
                          <p className="text-xs font-semibold text-gray-900 dark:text-gray-100">{r.daily_value.toLocaleString()}</p>
                        </div>
                        <div>
                          <p className="text-[10px] font-bold text-gray-400 uppercase mb-0.5">Type</p>
                          <span className="px-1.5 py-0.5 bg-primary-100 dark:bg-primary-500/20 text-primary-700 dark:text-primary-300 rounded text-[10px] font-bold">{r.report_type}</span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );})}
            </div>

            {/* Pagination */}
            {pagination && (
              <div className="p-4 border-t border-gray-50 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2">
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Showing {(pagination.page - 1) * pagination.per_page + 1} to {Math.min(pagination.page * pagination.per_page, pagination.total)} of {pagination.total}
                </p>
                <div className="flex items-center gap-2">
                  <button onClick={() => handlePageChange(page - 1)} disabled={!pagination.has_prev}
                    className="p-2 border border-gray-200 dark:border-slate-700 rounded-lg hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors">
                    <ChevronLeft className="w-4 h-4 text-gray-600 dark:text-gray-400" />
                  </button>
                  <span className="text-xs font-bold text-gray-500 dark:text-gray-400 px-2 min-w-[40px] text-center">
                    {pagination.page} / {pagination.total_pages}
                  </span>
                  <button onClick={() => handlePageChange(page + 1)} disabled={!pagination.has_next}
                    className="p-2 border border-gray-200 dark:border-slate-700 rounded-lg hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors">
                    <ChevronRight className="w-4 h-4 text-gray-600 dark:text-gray-400" />
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
      {showTruncateConfirm && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-300">
          <div className="bg-white dark:bg-slate-900 w-full max-w-sm rounded-3xl shadow-2xl border border-gray-100 dark:border-slate-800 overflow-hidden">
            <div className="p-8 flex flex-col items-center text-center">
              <div className="w-20 h-20 rounded-full flex items-center justify-center mb-6 bg-red-100 dark:bg-red-500/20">
                <Trash2 className="w-10 h-10 text-red-600 dark:text-red-400" />
              </div>
              <h3 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-2">Delete Data</h3>
              <p className="text-sm text-gray-500 dark:text-gray-400 leading-relaxed mb-5">
                {truncateHouseId
                  ? `Are you sure you want to delete all iTopUp data for "${houses.find(h => String(h.id) === truncateHouseId)?.name || "selected house"}"?`
                  : "Are you sure you want to delete ALL iTopUp detail records for all houses?"}
              </p>
              <select
                value={truncateHouseId}
                onChange={e => setTruncateHouseId(e.target.value)}
                className="w-full p-3 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-sm dark:text-gray-200 outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all appearance-none"
              >
                <option value="">All Houses</option>
                {houses.map(h => (
                  <option key={h.id} value={h.id}>{h.display_name || h.name}</option>
                ))}
              </select>
            </div>
            <div className="p-6 pt-0 flex flex-col gap-3">
              <button onClick={handleTruncate} disabled={truncating}
                className="w-full py-4 rounded-2xl text-white font-bold transition-all shadow-lg active:scale-[0.98] disabled:opacity-50 bg-red-600 hover:bg-red-700">
                {truncating ? "Deleting..." : "Delete"}
              </button>
              <button onClick={() => { setShowTruncateConfirm(false); setTruncateHouseId(""); }} disabled={truncating}
                className="w-full py-4 rounded-2xl text-gray-500 dark:text-gray-400 font-bold hover:bg-gray-50 dark:hover:bg-slate-800 transition-all">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
