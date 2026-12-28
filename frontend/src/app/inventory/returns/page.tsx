"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  PackageSearch,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { DateRangePicker } from "@/components/date-picker";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
import { InventoryStatusBadge } from "@/components/inventory/InventoryStatusBadge";
import {
  apiError,
  employeeOptionLabel,
  formatDate,
  groupEmployeesByType,
  houseHeaders,
} from "@/components/inventory/helpers";

const PER_PAGE = 20;
const TODAY = new Date().toISOString().slice(0, 10);

interface HouseOption {
  id: number;
  name: string;
  code: string;
  display_name?: string;
}

interface EmployeeReturnProduct {
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  good: number;
  damaged: number;
  replacement: number;
  total: number;
}

interface EmployeeReturnStock {
  employee_id: number;
  products: EmployeeReturnProduct[];
}

// Known categories keep a stable, business-first order; anything else follows
// in alphabetical order after them.
const CATEGORY_ORDER = ["sim", "scratch card", "device", "other"];

function categoryLabelKey(category: string): string {
  return category
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function parsedQuantity(raw: string): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

interface EmployeeOption {
  id: number;
  employee_name?: string | null;
  dms_code?: string | null;
  employee_type?: string | null;
  itop_number?: string | null;
  pool_number?: string | null;
  house_id?: number | null;
  assigned_count?: number;
}

interface ProductOption {
  id: number;
  product_code?: string | null;
  product_name?: string | null;
  category?: string | null;
}

interface ReturnFilters {
  employeeId: string;
  status: string;
  productId: string;
  dateFrom: string;
  dateTo: string;
}

const EMPTY_FILTERS: ReturnFilters = {
  employeeId: "",
  status: "",
  productId: "",
  dateFrom: "",
  dateTo: "",
};

const FILTER_STATUS_VALUES = ["submitted", "verified", "rejected"] as const;

interface ReturnLine {
  id: number;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  quantity: number;
}

interface ReturnRow {
  id: number;
  document_no: string | null;
  status: string;
  business_date?: string | null;
  product_id?: number | null;
  product_name?: string | null;
  employee_id?: number | null;
  employee_name?: string | null;
  dms_code?: string | null;
  total_quantity: number;
  verified_by?: number | null;
  verified_by_name?: string | null;
  verified_at?: string | null;
  rejected_by?: number | null;
  rejected_by_name?: string | null;
  rejected_at?: string | null;
  reject_reason?: string | null;
  created_at?: string | null;
}

interface ReturnDetail extends ReturnRow {
  reason?: string | null;
  notes?: string | null;
  lines: ReturnLine[];
}

interface VerifySplit {
  accepted: string;
  damaged: string;
  rejected: string;
}

interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

function splitTotal(split: VerifySplit | undefined): number {
  if (!split) return 0;
  return (
    (Number.parseInt(split.accepted || "0", 10) || 0) +
    (Number.parseInt(split.damaged || "0", 10) || 0) +
    (Number.parseInt(split.rejected || "0", 10) || 0)
  );
}

export default function StockReturnsPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<ReturnFilters>(EMPTY_FILTERS);
  const [draftFilters, setDraftFilters] = useState<ReturnFilters>(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);

  const filterEmployeeItems = useMemo(
    () =>
      employees.map((employee) => ({
        id: employee.id,
        label: employee.employee_name || employee.dms_code || `#${employee.id}`,
        sublabel: [employee.dms_code, employee.itop_number]
          .filter(Boolean)
          .join(" • "),
        badge: employee.employee_type
          ? employee.employee_type.toUpperCase()
          : undefined,
      })),
    [employees]
  );
  const filterProductItems = useMemo(
    () =>
      products.map((product) => ({
        id: product.id,
        label: product.product_name || product.product_code || `#${product.id}`,
        sublabel: product.product_code || undefined,
      })),
    [products]
  );
  const filterStatusItems = useMemo(
    () =>
      FILTER_STATUS_VALUES.map((value) => ({
        id: value,
        label: t(`inventory.status.${value}`),
      })),
    [t]
  );
  const activeFilterCount =
    Number(Boolean(filters.employeeId)) +
    Number(Boolean(filters.status)) +
    Number(Boolean(filters.productId)) +
    Number(Boolean(filters.dateFrom || filters.dateTo));

  const applyFilters = () => {
    setFilters(draftFilters);
    setPage(1);
    setFiltersOpen(false);
  };

  // House picker inside the create-return modal.
  const [houses, setHouses] = useState<HouseOption[]>([]);
  const [selfEmployee, setSelfEmployee] = useState<EmployeeOption | null>(null);
  const [formEmployees, setFormEmployees] = useState<EmployeeOption[]>([]);
  const [formListsLoading, setFormListsLoading] = useState(false);
  const [employeeStock, setEmployeeStock] = useState<EmployeeReturnStock | null>(null);
  const [employeeStockLoading, setEmployeeStockLoading] = useState(false);
  const [returnQty, setReturnQty] = useState<Record<number, string>>({});
  const formEmployeeGroups = useMemo(
    () =>
      groupEmployeesByType(formEmployees).map((group) => ({
        ...group,
        label: t(`inventory.common.employee_groups.${group.key}`),
      })),
    [formEmployees, t]
  );
  const [showCreate, setShowCreate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    house_id: "",
    employee_id: "",
    business_date: TODAY,
    reason: "",
    notes: "",
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const [verifyDoc, setVerifyDoc] = useState<ReturnDetail | null>(null);
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [splits, setSplits] = useState<Record<number, VerifySplit>>({});
  const [verifyNotes, setVerifyNotes] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [showRejectBox, setShowRejectBox] = useState(false);
  const [rejectReason, setRejectReason] = useState("");

  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canReturn = hasPermission("inventory.return");
  const canVerify = hasPermission("inventory.verify");
  // RSO/BP users are locked to their own employee record for returns.
  const lockedSelfEmployee = useMemo(() => {
    const type = (selfEmployee?.employee_type || "").trim().toLowerCase();
    return selfEmployee && (type === "rso" || type === "bp")
      ? selfEmployee
      : null;
  }, [selfEmployee]);
  const isOwnReturn = useCallback(
    (doc: { employee_id?: number | null }) =>
      Boolean(selfEmployee && doc.employee_id === selfEmployee.id),
    [selfEmployee]
  );

  const fetchReturns = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = { page, per_page: PER_PAGE };
      if (search) params.search = search;
      if (filters.status) params.status = filters.status;
      if (filters.employeeId) params.employee_id = Number(filters.employeeId);
      if (filters.productId) params.product_id = Number(filters.productId);
      if (filters.dateFrom) params.date_from = filters.dateFrom;
      if (filters.dateTo) params.date_to = filters.dateTo;
      const res = await axios.get("/v1/inventory/returns", {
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
  }, [houseId, page, search, filters, t]);

  useEffect(() => {
    fetchReturns();
  }, [fetchReturns]);

  useEffect(() => {
    if (!houseId) return;
    let cancelled = false;
    Promise.all([
      axios.get("/v1/inventory/employees", { headers: houseHeaders(houseId) }),
      axios.get("/v1/inventory/products", { headers: houseHeaders(houseId) }),
    ])
      .then(([empRes, prodRes]) => {
        if (cancelled) return;
        setEmployees(empRes.data.data || []);
        setProducts(prodRes.data.data || []);
      })
      .catch(() => {
        if (cancelled) return;
        setEmployees([]);
        setProducts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [houseId]);

  // Accessible houses for the create modal picker.
  useEffect(() => {
    if (!canReturn) return;
    let cancelled = false;
    axios
      .get("/houses/accessible")
      .then((res) => {
        if (!cancelled) setHouses(Array.isArray(res.data) ? res.data : []);
      })
      .catch(() => {
        if (!cancelled) setHouses([]);
      });
    return () => {
      cancelled = true;
    };
  }, [canReturn]);

  // When the logged-in user is linked to an employee, pre-select that employee.
  useEffect(() => {
    if (!canReturn) return;
    let cancelled = false;
    axios
      .get("/employees/me")
      .then((res) => {
        if (!cancelled && res.data?.id) setSelfEmployee(res.data);
      })
      .catch(() => {
        if (!cancelled) setSelfEmployee(null);
      });
    return () => {
      cancelled = true;
    };
  }, [canReturn]);

  // Employees follow the house picked inside the modal.
  useEffect(() => {
    if (!showCreate || !form.house_id) {
      setFormEmployees([]);
      setFormListsLoading(false);
      return;
    }
    let cancelled = false;
    const headers = houseHeaders(Number(form.house_id));
    setFormListsLoading(true);
    axios
      .get("/v1/inventory/employees", { headers })
      .then((res) => {
        if (cancelled) return;
        setFormEmployees(res.data.data || []);
      })
      .catch(() => {
        if (cancelled) return;
        setFormEmployees([]);
      })
      .finally(() => {
        if (!cancelled) setFormListsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showCreate, form.house_id]);

  // Selected employee's current stock (good units) for the return grid.
  useEffect(() => {
    if (!showCreate || !form.house_id || !form.employee_id) {
      setEmployeeStock(null);
      setEmployeeStockLoading(false);
      return;
    }
    let cancelled = false;
    setEmployeeStockLoading(true);
    axios
      .get("/v1/inventory/summary", {
        headers: {
          ...houseHeaders(Number(form.house_id)),
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
        params: {
          employee_id: Number(form.employee_id),
          _ts: Date.now(),
        },
      })
      .then((res) => {
        if (cancelled) return;
        const rows: EmployeeReturnStock[] = res.data?.data?.by_employee ?? [];
        setEmployeeStock(
          rows.find((row) => row.employee_id === Number(form.employee_id)) ?? null
        );
      })
      .catch(() => {
        if (cancelled) return;
        setEmployeeStock(null);
      })
      .finally(() => {
        if (!cancelled) setEmployeeStockLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showCreate, form.house_id, form.employee_id]);

  const resetForm = () => {
    const defaultHouse = selfEmployee?.house_id
      ? String(selfEmployee.house_id)
      : selectedHouse?.id
        ? String(selectedHouse.id)
        : "";
    setForm({
      house_id: defaultHouse,
      employee_id: selfEmployee ? String(selfEmployee.id) : "",
      business_date: TODAY,
      reason: "",
      notes: "",
    });
    setReturnQty({});
    setEmployeeStock(null);
    setFormError(null);
    setFieldErrors({});
  };

  // If the employee profile finishes loading after the modal opens, fill it.
  useEffect(() => {
    if (!showCreate || !selfEmployee) return;
    setForm((current) => {
      if (current.employee_id) return current;
      return {
        ...current,
        house_id: selfEmployee.house_id
          ? String(selfEmployee.house_id)
          : current.house_id,
        employee_id: String(selfEmployee.id),
      };
    });
  }, [showCreate, selfEmployee]);

  const returnProducts = useMemo(
    () =>
      (employeeStock?.products ?? []).filter(
        (product) => Number(product.good || 0) > 0
      ),
    [employeeStock]
  );

  const returnProductGroups = useMemo(() => {
    const groups = new Map<string, EmployeeReturnProduct[]>();
    for (const product of returnProducts) {
      const category = (product.category || "other").trim() || "other";
      const list = groups.get(category);
      if (list) list.push(product);
      else groups.set(category, [product]);
    }
    const orderIndex = (category: string) => {
      const index = CATEGORY_ORDER.indexOf(category.toLowerCase());
      return index === -1 ? CATEGORY_ORDER.length : index;
    };
    return Array.from(groups.entries())
      .sort(([a], [b]) => {
        const diff = orderIndex(a) - orderIndex(b);
        return diff !== 0 ? diff : a.localeCompare(b);
      })
      .map(([category, items]) => ({
        category,
        products: [...items].sort((a, b) =>
          (a.product_name || "").localeCompare(b.product_name || "")
        ),
      }));
  }, [returnProducts]);

  const categoryLabel = (category: string) => {
    const key = `inventory.common.product_categories.${categoryLabelKey(category)}`;
    const label = t(key);
    return label === key ? category : label;
  };

  const selectedReturnLines = useMemo(
    () =>
      returnProducts
        .map((product) => ({
          product,
          raw: (returnQty[product.product_id] ?? "").trim(),
        }))
        .filter((item) => item.raw !== ""),
    [returnProducts, returnQty]
  );

  const totalReturnQuantity = useMemo(
    () =>
      selectedReturnLines.reduce(
        (sum, item) => sum + parsedQuantity(item.raw),
        0
      ),
    [selectedReturnLines]
  );

  const submitReturn = async () => {
    setFormError(null);
    const errors: Record<string, string> = {};
    if (!form.house_id) {
      errors.house_id = t("inventory.common.required_house");
    }
    if (!form.employee_id) {
      errors.employee_id = t("inventory.common.required_return_employee");
    }
    if (selectedReturnLines.length === 0) {
      errors.lines = t("inventory.common.required_return_product");
    }
    for (const { product, raw } of selectedReturnLines) {
      const quantity = Number(raw);
      const available = Number(product.good || 0);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        errors[`qty_${product.product_id}`] = t("inventory.common.invalid_quantity");
      } else if (quantity > available) {
        errors[`qty_${product.product_id}`] = t(
          "inventory.common.insufficient_quantity",
          { available }
        );
      }
    }
    if (Object.keys(errors).length) {
      setFieldErrors(errors);
      return;
    }

    setSaving(true);
    try {
      await axios.post(
        "/v1/inventory/returns",
        {
          employee_id: Number(form.employee_id),
          lines: selectedReturnLines.map(({ product, raw }) => ({
            product_id: product.product_id,
            quantity: Number(raw),
          })),
          business_date: form.business_date || null,
          reason: form.reason || null,
          notes: form.notes || null,
        },
        { headers: houseHeaders(Number(form.house_id)) }
      );
      toast.success(t("inventory.returns.created_toast"));
      setShowCreate(false);
      resetForm();
      await fetchReturns();
    } catch (err) {
      const { message, fields } = apiError(err, t("inventory.common.error_generic"));
      setFormError(message);
      if (fields) setFieldErrors(fields);
    } finally {
      setSaving(false);
    }
  };

  const openVerify = async (id: number) => {
    setVerifyLoading(true);
    setVerifyDoc(null);
    try {
      const res = await axios.get(`/v1/inventory/returns/${id}`, {
        headers: houseHeaders(houseId),
      });
      const data: ReturnDetail = res.data.data;
      setVerifyDoc(data);
      setVerifyNotes(data.notes || "");
      setRejectReason("");
      setShowRejectBox(false);
      setSplits(
        Object.fromEntries(
          (data.lines || []).map((line) => [
            line.id,
            {
              accepted: String(line.quantity ?? 0),
              damaged: "0",
              rejected: "0",
            } satisfies VerifySplit,
          ])
        )
      );
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setVerifyLoading(false);
    }
  };

  const verifyLines = useMemo(() => verifyDoc?.lines ?? [], [verifyDoc]);

  const invalidSplitLine = useMemo(
    () =>
      verifyLines.find((line) => splitTotal(splits[line.id]) !== Number(line.quantity || 0)) ??
      null,
    [verifyLines, splits]
  );

  const submitVerify = async () => {
    if (!verifyDoc) return;
    if (invalidSplitLine) {
      toast.error(
        t("inventory.returns.quantity_mismatch", {
          product: invalidSplitLine.product_name || "",
          quantity: invalidSplitLine.quantity,
        })
      );
      return;
    }
    setVerifying(true);
    try {
      await axios.post(
        `/v1/inventory/returns/${verifyDoc.id}/verify`,
        {
          lines: verifyLines.map((line) => ({
            line_id: line.id,
            accepted_quantity: Number.parseInt(splits[line.id]?.accepted || "0", 10) || 0,
            damaged_quantity: Number.parseInt(splits[line.id]?.damaged || "0", 10) || 0,
            rejected_quantity: Number.parseInt(splits[line.id]?.rejected || "0", 10) || 0,
          })),
          notes: verifyNotes || null,
        },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.returns.verified_toast"));
      setVerifyDoc(null);
      await fetchReturns();
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setVerifying(false);
    }
  };

  const submitReject = async () => {
    if (!verifyDoc) return;
    setRejecting(true);
    try {
      await axios.post(
        `/v1/inventory/returns/${verifyDoc.id}/reject`,
        { reason: rejectReason.trim() || null },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.returns.rejected_toast"));
      setVerifyDoc(null);
      setShowRejectBox(false);
      await fetchReturns();
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setRejecting(false);
    }
  };

  const setSplitField = (lineId: number, field: keyof VerifySplit, value: string) => {
    setSplits((current) => ({
      ...current,
      [lineId]: {
        accepted: current[lineId]?.accepted || "0",
        damaged: current[lineId]?.damaged || "0",
        rejected: current[lineId]?.rejected || "0",
        [field]: value,
      },
    }));
  };

  const handleSearch = (value: string) => {
    setSearch(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => setPage(1), 400);
  };

  if (!hasPermission("inventory.view")) return <AccessDenied />;

  return (
    <div className="w-full min-w-0 space-y-5 pb-12">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="p-2.5 bg-amber-100 dark:bg-amber-500/20 rounded-xl">
          <PackageSearch className="w-5 h-5 text-amber-600" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">
              {t("inventory.returns.title")}
            </h1>
            <PageGuideModal pageKey="inventory.returns" />
          </div>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {t("inventory.returns.description")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={fetchReturns}
            className="p-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
            title={t("inventory.common.refresh")}
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          {canReturn ? (
            <button
              onClick={() => {
                resetForm();
                setShowCreate(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              {t("inventory.common.new_return")}
            </button>
          ) : null}
        </div>
      </div>

      {!houseId ? (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2 sm:justify-end">
            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                value={search}
                onChange={(event) => handleSearch(event.target.value)}
                placeholder={t("inventory.common.search_placeholder")}
                className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-9 pr-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setDraftFilters(filters);
                setFiltersOpen(true);
              }}
              title={t("inventory.returns.filters.open")}
              aria-label={t("inventory.returns.filters.open")}
              className="relative shrink-0 inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-gray-600 dark:text-gray-300 hover:border-primary-400 hover:bg-primary-50 dark:hover:bg-primary-500/10 hover:text-primary-600 dark:hover:text-primary-400 cursor-pointer"
            >
              <SlidersHorizontal className="w-4 h-4" />
              {activeFilterCount > 0 ? (
                <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-primary-600 text-white text-[10px] font-semibold flex items-center justify-center">
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
          </div>

          <div className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            {loading ? (
              <div className="divide-y divide-gray-50 dark:divide-slate-800">
                {Array.from({ length: 5 }).map((_, index) => (
                  <div key={index} className="flex items-center gap-4 px-4 py-4 animate-pulse">
                    <div className="space-y-2 flex-1">
                      <div className="h-3 w-32 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="h-2.5 w-24 bg-gray-100 dark:bg-slate-800 rounded-md" />
                    </div>
                    <div className="h-5 w-16 bg-gray-100 dark:bg-slate-800 rounded-full" />
                  </div>
                ))}
              </div>
            ) : rows.length === 0 ? (
              <div className="p-10 text-center">
                <PackageSearch className="w-10 h-10 mx-auto text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.returns.empty")}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {activeFilterCount > 0
                    ? t("inventory.common.no_data_desc")
                    : t("inventory.returns.empty_desc")}
                </p>
              </div>
            ) : (
              <>
                <div className="hidden lg:block overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      <tr>
                        <th className="px-2 py-2">{t("inventory.common.document_no")}</th>
                        <th className="px-2 py-2">{t("inventory.common.employee")}</th>
                        <th className="px-2 py-2">{t("inventory.common.product")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.quantity")}</th>
                        <th className="px-2 py-2">{t("inventory.common.status")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.details")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                      {rows.map((row) => (
                        <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                          <td className="px-2 py-1">
                            <p className="font-semibold">{row.document_no}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {formatDate(row.business_date)}
                            </p>
                          </td>
                          <td className="px-2 py-1">
                            <p className="font-medium">{row.employee_name}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">{row.dms_code}</p>
                          </td>
                          <td className="px-2 py-1">{row.product_name}</td>
                          <td className="px-2 py-1 text-right font-semibold">{row.total_quantity}</td>
                          <td className="px-2 py-1">
                            <InventoryStatusBadge status={row.status} />
                            {row.status === "rejected" && row.rejected_by_name ? (
                              <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">
                                {t("inventory.returns.rejected_by")}: {row.rejected_by_name}
                              </p>
                            ) : row.verified_by_name ? (
                              <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">
                                {t("inventory.returns.approved_by")}: {row.verified_by_name}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-2 py-1 text-right">
                            {row.status === "submitted" && canVerify && !isOwnReturn(row) ? (
                              <button
                                onClick={() => openVerify(row.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-primary-600 hover:bg-primary-700 text-white text-xs font-semibold cursor-pointer"
                              >
                                <ShieldCheck className="w-3.5 h-3.5" />
                                {t("inventory.returns.verify")}
                              </button>
                            ) : (
                              <button
                                onClick={() => openVerify(row.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                {t("inventory.common.view")}
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                  {rows.map((row) => {
                    const open = expandedId === row.id;
                    return (
                      <div key={row.id}>
                        <button
                          onClick={() => setExpandedId(open ? null : row.id)}
                          className="w-full flex items-center gap-3 px-4 py-3 text-left cursor-pointer"
                        >
                          <div className="flex-1 min-w-0">
                            <p className="font-semibold text-sm truncate">{row.document_no}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                              {row.employee_name} • {row.total_quantity}
                            </p>
                          </div>
                          <InventoryStatusBadge status={row.status} />
                          {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                        </button>
                        {open ? (
                          <div className="px-4 pb-4 space-y-2">
                            <p className="text-xs text-gray-500 dark:text-gray-400">{row.product_name}</p>
                            {row.status === "rejected" && row.rejected_by_name ? (
                              <p className="text-xs text-gray-500 dark:text-gray-400">
                                {t("inventory.returns.rejected_by")}: {row.rejected_by_name}
                              </p>
                            ) : row.verified_by_name ? (
                              <p className="text-xs text-gray-500 dark:text-gray-400">
                                {t("inventory.returns.approved_by")}: {row.verified_by_name}
                              </p>
                            ) : null}
                            <button
                              onClick={() => openVerify(row.id)}
                              className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
                            >
                              <ShieldCheck className="w-3.5 h-3.5" />
                              {row.status === "submitted" && canVerify && !isOwnReturn(row)
                                ? t("inventory.returns.verify")
                                : t("inventory.common.view")}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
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
                  className="px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {t("inventory.common.previous")}
                </button>
                <button
                  onClick={() => setPage((value) => value + 1)}
                  disabled={!pagination.has_next}
                  className="px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {t("inventory.common.next")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}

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
              aria-label={t("inventory.returns.filters.title")}
              className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
            >
              <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-4 py-4 dark:border-slate-800 sm:px-5">
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.returns.filters.title")}
                </h2>
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  aria-label={t("inventory.common.close")}
                  className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-slate-800 dark:hover:text-gray-300"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
                <EntitySelector
                  label={t("inventory.common.employee")}
                  items={filterEmployeeItems}
                  selectedIds={draftFilters.employeeId ? [Number(draftFilters.employeeId)] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      employeeId: ids[0] != null ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.common.all_employees")}
                  searchPlaceholder={t("inventory.common.employee_search")}
                  emptyMessage={t("inventory.returns.filters.no_employees")}
                  noResultsMessage={t("inventory.returns.filters.no_employees_search")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                  closeOnSelect
                  showSelectAll={false}
                />
                <EntitySelector
                  label={t("inventory.common.status")}
                  items={filterStatusItems}
                  selectedIds={draftFilters.status ? [draftFilters.status] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      status: ids[0] != null ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.common.all_status")}
                  searchPlaceholder={t("inventory.common.search")}
                  emptyMessage={t("inventory.common.no_data")}
                  noResultsMessage={t("inventory.common.no_data")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                  showSelectAll={false}
                />
                <EntitySelector
                  label={t("inventory.common.product")}
                  items={filterProductItems}
                  selectedIds={draftFilters.productId ? [Number(draftFilters.productId)] : []}
                  onChange={(ids) =>
                    setDraftFilters((current) => ({
                      ...current,
                      productId: ids[0] != null ? String(ids[0]) : "",
                    }))
                  }
                  placeholder={t("inventory.common.all_products")}
                  searchPlaceholder={t("inventory.common.search")}
                  emptyMessage={t("inventory.returns.filters.no_products")}
                  noResultsMessage={t("inventory.returns.filters.no_products_search")}
                  clearLabel={t("inventory.common.clear")}
                  selectedLabel={t("inventory.common.selected")}
                  single
                  closeOnSelect
                  showSelectAll={false}
                />
                <DateRangePicker
                  label={t("common.date_range.label")}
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
              </div>

              <div className="flex items-center gap-2 border-t border-gray-100 px-4 py-4 dark:border-slate-800 sm:px-5">
                <button
                  type="button"
                  onClick={() => setDraftFilters(EMPTY_FILTERS)}
                  className="min-h-11 shrink-0 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
                >
                  {t("inventory.common.clear")}
                </button>
                <button
                  type="button"
                  onClick={applyFilters}
                  className="min-h-11 flex-1 cursor-pointer rounded-lg bg-primary-600 px-6 text-sm font-semibold text-white hover:bg-primary-700"
                >
                  {t("inventory.returns.filters.apply")}
                </button>
              </div>
            </motion.aside>
          </>
        ) : null}
      </AnimatePresence>

      {showCreate ? (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
          <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={() => !saving && setShowCreate(false)} />
          <div className="relative w-full sm:max-w-2xl max-h-[92vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 p-4 sm:p-6">
            <div className="flex items-start justify-between gap-3 mb-4">
              <div>
                <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.returns.create_title")}
                </h2>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.returns.create_desc")}
                </p>
              </div>
              <button
                onClick={() => !saving && setShowCreate(false)}
                className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label={t("inventory.common.close")}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5">
                  {t("inventory.common.house")} <span className="text-red-500">*</span>
                </label>
                <select
                  value={form.house_id}
                  onChange={(event) => {
                    setForm({
                      ...form,
                      house_id: event.target.value,
                      employee_id: "",
                    });
                    setReturnQty({});
                    setEmployeeStock(null);
                    setFieldErrors((current) => ({
                      ...current,
                      house_id: "",
                      employee_id: "",
                      lines: "",
                    }));
                  }}
                  disabled={saving || Boolean(lockedSelfEmployee)}
                  className="w-full min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value="">{t("inventory.common.select_house")}</option>
                  {houses.map((house) => (
                    <option key={house.id} value={house.id}>
                      {house.display_name || house.name}
                      {house.code ? ` (${house.code})` : ""}
                    </option>
                  ))}
                </select>
                {fieldErrors.house_id ? (
                  <p className="text-xs text-red-600 mt-1">{fieldErrors.house_id}</p>
                ) : null}
              </div>

              <div>
                <label className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5">
                  {t("inventory.common.employee")} <span className="text-red-500">*</span>
                </label>
                <select
                  value={form.employee_id}
                  onChange={(event) => {
                    setForm({ ...form, employee_id: event.target.value });
                    setReturnQty({});
                    setFieldErrors((current) => ({
                      ...current,
                      employee_id: "",
                      lines: "",
                    }));
                  }}
                  disabled={saving || !form.house_id || formListsLoading || Boolean(lockedSelfEmployee)}
                  className="w-full min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value="">
                    {!form.house_id
                      ? t("inventory.common.select_house")
                      : formListsLoading
                        ? t("inventory.common.loading")
                        : t("inventory.common.select_employee")}
                  </option>
                  {formEmployeeGroups.map((group) => (
                    <optgroup key={group.key} label={group.label}>
                      {group.items.map((employee) => (
                        <option key={employee.id} value={employee.id}>
                          {employeeOptionLabel(employee)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                {fieldErrors.employee_id ? (
                  <p className="text-xs text-red-600 mt-1">{fieldErrors.employee_id}</p>
                ) : null}
              </div>

              <div>
                <label className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5">
                  {t("inventory.common.business_date")}
                </label>
                <input
                  type="date"
                  value={form.business_date}
                  max={TODAY}
                  onChange={(event) => setForm({ ...form, business_date: event.target.value })}
                  className="w-full min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500"
                />
              </div>

              <div>
                <label className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5">
                  {t("inventory.common.reason")}
                </label>
                <input
                  value={form.reason}
                  onChange={(event) => setForm({ ...form, reason: event.target.value })}
                  className="w-full min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5">
                  {t("inventory.common.notes")}
                </label>
                <textarea
                  rows={2}
                  value={form.notes}
                  onChange={(event) => setForm({ ...form, notes: event.target.value })}
                  className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
                />
                <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-1">
                  {t("inventory.returns.pending_notice")}
                </p>
              </div>
            </div>

            {form.employee_id ? (
              <div className="mt-4">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("inventory.returns.employee_stock_title")}
                  </h3>
                  <span className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("inventory.returns.product_qty_help")}
                  </span>
                </div>

                {fieldErrors.lines ? (
                  <p className="mb-2 text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.lines}
                  </p>
                ) : null}

                {employeeStockLoading ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 animate-pulse">
                    {Array.from({ length: 4 }).map((_, index) => (
                      <div
                        key={index}
                        className="rounded-xl border border-gray-100 dark:border-slate-800 p-3 space-y-2"
                      >
                        <div className="h-3 w-32 bg-gray-200 dark:bg-slate-700 rounded-md" />
                        <div className="h-11 bg-gray-100 dark:bg-slate-800 rounded-xl" />
                      </div>
                    ))}
                  </div>
                ) : returnProducts.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-gray-200 dark:border-slate-700 p-4 text-center">
                    <p className="text-sm font-semibold text-gray-700 dark:text-gray-200">
                      {t("inventory.returns.employee_stock_empty")}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {returnProductGroups.map((group) => (
                      <div key={group.category}>
                        <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-gray-600 dark:text-gray-300">
                          {categoryLabel(group.category)}
                        </h4>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          {group.products.map((product) => {
                            const errorKey = `qty_${product.product_id}`;
                            const available = Number(product.good || 0);
                            const inputId = `return-qty-${product.product_id}`;
                            const value = returnQty[product.product_id] ?? "";
                            return (
                              <div
                                key={product.product_id}
                                className={`rounded-xl border p-3 bg-white dark:bg-slate-900 ${
                                  fieldErrors[errorKey]
                                    ? "border-red-300 dark:border-red-500/40"
                                    : value.trim() !== ""
                                      ? "border-primary-300 dark:border-primary-500/40"
                                      : "border-gray-200 dark:border-slate-700"
                                }`}
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                                      {product.product_name || `#${product.product_id}`}
                                    </p>
                                    <p className="mt-0.5 text-[11px] font-mono text-gray-500 dark:text-gray-400">
                                      {product.product_code || "—"}
                                    </p>
                                  </div>
                                  <div className="shrink-0 text-right">
                                    <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                                      {t("inventory.returns.current_qty")}
                                    </p>
                                    <p className="text-sm font-bold tabular-nums text-gray-900 dark:text-gray-100">
                                      {available.toLocaleString()}
                                    </p>
                                  </div>
                                </div>
                                <div className="mt-2">
                                  <label htmlFor={inputId} className="sr-only">
                                    {t("inventory.common.quantity")}
                                  </label>
                                  <input
                                    id={inputId}
                                    type="number"
                                    min={1}
                                    max={available}
                                    step={1}
                                    inputMode="numeric"
                                    value={value}
                                    onChange={(event) => {
                                      const next = event.target.value;
                                      setReturnQty((current) => ({
                                        ...current,
                                        [product.product_id]: next,
                                      }));
                                      setFieldErrors((current) => ({
                                        ...current,
                                        [errorKey]: "",
                                        lines: "",
                                      }));
                                    }}
                                    disabled={saving}
                                    placeholder={t("inventory.common.quantity")}
                                    className="w-full min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-sm tabular-nums cursor-text outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
                                  />
                                </div>
                                {fieldErrors[errorKey] ? (
                                  <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                                    {fieldErrors[errorKey]}
                                  </p>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {formError ? (
              <p className="mt-3 text-sm text-red-600 dark:text-red-400">{formError}</p>
            ) : null}

            <div className="flex items-center justify-between gap-2 mt-5 flex-wrap">
              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                {t("inventory.common.quantity")}: {totalReturnQuantity}
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => setShowCreate(false)}
                  disabled={saving}
                  className="min-h-11 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {t("inventory.common.cancel")}
                </button>
                <button
                  onClick={submitReturn}
                  disabled={saving}
                  className="min-h-11 inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer"
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                  {saving ? t("inventory.common.saving") : t("inventory.common.submit")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {verifyDoc || verifyLoading ? (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
          <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={() => !verifying && !rejecting && setVerifyDoc(null)} />
          <div className="relative w-full sm:max-w-xl max-h-[92vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 p-4 sm:p-6">
            {verifyLoading || !verifyDoc ? (
              <div className="space-y-3 animate-pulse">
                <div className="h-4 w-40 bg-gray-200 dark:bg-slate-700 rounded" />
                <div className="h-24 bg-gray-100 dark:bg-slate-800 rounded-xl" />
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-3 mb-3">
                  <div>
                    <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
                      {verifyDoc.status === "submitted" && canVerify && !isOwnReturn(verifyDoc)
                        ? t("inventory.returns.verify_title")
                        : verifyDoc.document_no}
                    </h2>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {verifyDoc.employee_name} • {verifyDoc.product_name} • {verifyDoc.total_quantity}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <InventoryStatusBadge status={verifyDoc.status} />
                    <button
                      onClick={() => setVerifyDoc(null)}
                      className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
                      aria-label={t("inventory.common.close")}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {verifyDoc.reason ? (
                  <div className="mb-3 rounded-xl bg-gray-50 dark:bg-slate-800/50 px-3 py-2 text-xs text-gray-600 dark:text-gray-300">
                    <span className="font-semibold">
                      {t("inventory.common.reason")}:
                    </span>{" "}
                    {verifyDoc.reason}
                  </div>
                ) : null}

                {verifyDoc.status === "submitted" && canVerify && !isOwnReturn(verifyDoc) ? (
                  <>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                      {t("inventory.returns.verify_desc")}
                    </p>
                    <div className="space-y-2">
                      {verifyLines.map((line) => {
                        const split = splits[line.id];
                        const total = splitTotal(split);
                        const matches = total === Number(line.quantity || 0);
                        return (
                          <div
                            key={line.id}
                            className="rounded-xl border border-gray-100 dark:border-slate-800 p-3"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                                  {line.product_name}
                                </p>
                                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                  {line.product_code}
                                </p>
                              </div>
                              <span className="text-sm font-semibold text-gray-900 dark:text-gray-100 shrink-0">
                                {t("inventory.common.quantity")}: {line.quantity}
                              </span>
                            </div>
                            <div className="grid grid-cols-3 gap-2 mt-2">
                              {(
                                [
                                  ["accepted", t("inventory.returns.accept")],
                                  ["damaged", t("inventory.returns.damaged")],
                                  ["rejected", t("inventory.returns.reject")],
                                ] as [keyof VerifySplit, string][]
                              ).map(([field, label]) => (
                                <label key={field} className="block">
                                  <span className="block text-[11px] font-medium text-gray-600 dark:text-gray-300 mb-1 truncate">
                                    {label}
                                  </span>
                                  <input
                                    type="number"
                                    min={0}
                                    step={1}
                                    inputMode="numeric"
                                    value={split?.[field] ?? "0"}
                                    onChange={(event) =>
                                      setSplitField(line.id, field, event.target.value)
                                    }
                                    className="w-full min-h-11 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 text-sm outline-none focus:ring-2 focus:ring-primary-500"
                                  />
                                </label>
                              ))}
                            </div>
                            {!matches ? (
                              <p className="mt-1.5 text-[11px] text-red-600 dark:text-red-400">
                                {t("inventory.returns.quantity_mismatch", {
                                  product: line.product_name || "",
                                  quantity: line.quantity,
                                })}
                              </p>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>

                    <textarea
                      rows={2}
                      value={verifyNotes}
                      onChange={(event) => setVerifyNotes(event.target.value)}
                      placeholder={t("inventory.common.notes")}
                      className="w-full mt-3 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
                    />

                    {showRejectBox ? (
                      <div className="mt-4 rounded-xl border border-red-200 dark:border-red-500/30 p-3 space-y-2">
                        <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300">
                          {t("inventory.returns.reject_reason_label")}
                        </label>
                        <textarea
                          rows={2}
                          value={rejectReason}
                          onChange={(event) => setRejectReason(event.target.value)}
                          placeholder={t("inventory.returns.reject_reason_placeholder")}
                          disabled={rejecting}
                          className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
                        />
                        <div className="flex gap-2">
                          <button
                            onClick={() => setShowRejectBox(false)}
                            disabled={rejecting}
                            className="flex-1 min-h-11 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            {t("inventory.common.cancel")}
                          </button>
                          <button
                            onClick={submitReject}
                            disabled={rejecting}
                            className="flex-1 min-h-11 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            {rejecting ? <Loader2 className="w-4 h-4 animate-spin" /> : <X className="w-4 h-4" />}
                            {t("inventory.returns.reject_confirm")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-4 space-y-2">
                        <div className="flex gap-2">
                          <button
                            onClick={() => setVerifyDoc(null)}
                            disabled={verifying}
                            className="flex-1 min-h-11 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-semibold cursor-pointer"
                          >
                            {t("inventory.common.cancel")}
                          </button>
                          <button
                            onClick={submitVerify}
                            disabled={verifying || Boolean(invalidSplitLine)}
                            className="flex-1 min-h-11 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-green-600 hover:bg-green-700 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            {verifying ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                            {t("inventory.returns.verify")}
                          </button>
                        </div>
                        <button
                          onClick={() => setShowRejectBox(true)}
                          disabled={verifying}
                          className="w-full min-h-11 px-4 py-2.5 rounded-xl border border-red-200 dark:border-red-500/30 text-red-600 dark:text-red-400 text-sm font-semibold hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-50 cursor-pointer"
                        >
                          {t("inventory.returns.reject_button")}
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="space-y-1.5">
                    {verifyLines.map((line) => (
                      <div
                        key={line.id}
                        className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs rounded-lg border border-gray-100 dark:border-slate-800"
                      >
                        <span className="min-w-0 truncate">
                          {line.product_name} • {line.product_code}
                        </span>
                        <span className="font-semibold">{line.quantity}</span>
                      </div>
                    ))}
                    {verifyDoc.notes ? (
                      <p className="text-xs text-gray-500 dark:text-gray-400 pt-2">{verifyDoc.notes}</p>
                    ) : null}
                    {verifyDoc.verified_by_name ? (
                      <p className="text-xs text-gray-500 dark:text-gray-400 pt-2">
                        {t("inventory.returns.approved_by")}: {verifyDoc.verified_by_name}
                        {verifyDoc.verified_at ? ` • ${formatDate(verifyDoc.verified_at)}` : ""}
                      </p>
                    ) : null}
                    {verifyDoc.rejected_by_name ? (
                      <p className="text-xs text-gray-500 dark:text-gray-400 pt-2">
                        {t("inventory.returns.rejected_by")}: {verifyDoc.rejected_by_name}
                        {verifyDoc.rejected_at ? ` • ${formatDate(verifyDoc.rejected_at)}` : ""}
                      </p>
                    ) : null}
                    {verifyDoc.reject_reason ? (
                      <p className="text-xs text-gray-500 dark:text-gray-400 pt-1">
                        {t("inventory.returns.reject_reason_label")}: {verifyDoc.reject_reason}
                      </p>
                    ) : null}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
