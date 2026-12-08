"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Boxes,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { DateRangePicker } from "@/components/date-picker/DateRangePicker";
import PageGuideModal from "@/components/PageGuideModal";
import { InventoryStatusBadge } from "@/components/inventory/InventoryStatusBadge";
import { apiError, formatDate, houseHeaders } from "@/components/inventory/helpers";
import { formatLiftingAmount, formatPrice } from "@/lib/price";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";

const PER_PAGE = 10;
const TODAY = new Date().toISOString().slice(0, 10);
const COMPLETED_JOB_VISIBLE_SECONDS = 5;

interface ProductOption {
  id: number;
  product_code: string;
  product_name: string;
  category: string;
  dd_lifting_price?: number | null;
}

interface ReceiptFormRow {
  key: string;
  product_id: string;
  quantity: string;
}

let receiptRowCounter = 0;

function createFormRow(): ReceiptFormRow {
  receiptRowCounter += 1;
  return { key: `row-${receiptRowCounter}`, product_id: "", quantity: "" };
}

interface ReceiptLine {
  id: number;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  dd_lifting_price?: number | null;
  quantity: number;
}

interface ReceiptRow {
  id: number;
  document_no: string | null;
  status: string;
  business_date?: string | null;
  product_name?: string | null;
  product_code?: string | null;
  product_count?: number;
  supplier?: string | null;
  invoice_number?: string | null;
  batch_number?: string | null;
  expected_quantity: number;
  total_quantity: number;
  discrepancy: number;
  created_at?: string | null;
}

interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

interface ReceiptJob {
  job_id: string;
  operation: "create" | "delete";
  status: "queued" | "running" | "completed" | "failed";
  record_id?: number | null;
  document_no?: string | null;
  quantity?: number | null;
  error?: string | null;
  created_at: number;
  completed_at?: number | null;
}

interface ReceiptDetail extends ReceiptRow {
  purchase_reference?: string | null;
  notes?: string | null;
  lines: ReceiptLine[];
}

interface ReceiptFilters {
  status: string;
  productId: string;
  dateFrom: string;
  dateTo: string;
}

const EMPTY_RECEIPT_FILTERS: ReceiptFilters = {
  status: "",
  productId: "",
  dateFrom: "",
  dateTo: "",
};

const emptyForm = {
  supplier: "Banglalink",
  purchase_reference: "",
  invoice_number: "",
  business_date: TODAY,
  notes: "",
};

export default function StockReceivingPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse, setSelectedHouse, user } = useAuth();
  const houseId = selectedHouse?.id;

  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<ReceiptRow[]>([]);
  const [receiptJobs, setReceiptJobs] = useState<ReceiptJob[]>([]);
  const [jobsSectionDismissed, setJobsSectionDismissed] = useState(false);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [appliedFilters, setAppliedFilters] = useState<ReceiptFilters>({
    ...EMPTY_RECEIPT_FILTERS,
  });
  const [draftFilters, setDraftFilters] = useState<ReceiptFilters>({
    ...EMPTY_RECEIPT_FILTERS,
  });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterProductsById, setFilterProductsById] = useState<Record<number, ProductOption>>({});
  const [filterProductResultIds, setFilterProductResultIds] = useState<number[]>([]);
  const [filterProductsLoading, setFilterProductsLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const [productsById, setProductsById] = useState<Record<number, ProductOption>>({});
  const [productResultIds, setProductResultIds] = useState<number[]>([]);
  const productSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const productSearchRequest = useRef(0);
  const [form, setForm] = useState({ ...emptyForm });
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [showCreate, setShowCreate] = useState(false);
  const [createHouseId, setCreateHouseId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [formRows, setFormRows] = useState<ReceiptFormRow[]>([createFormRow()]);

  const [detail, setDetail] = useState<ReceiptDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [confirmPost, setConfirmPost] = useState(false);
  const [posting, setPosting] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<ReceiptRow | null>(null);
  const [deletingReceiptId, setDeletingReceiptId] = useState<number | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterProductSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterProductSearchRequest = useRef(0);
  const knownJobStatuses = useRef<Record<string, ReceiptJob["status"]>>({});
  const jobsErrorShown = useRef(false);

  const canReceive = hasPermission("inventory.receive");
  const isAdminUser = Boolean(user?.roles?.some((role) =>
    ["admin", "super admin", "super_admin", "manager", "house manager", "house_manager"].includes(
      role.name.toLowerCase()
    )
  ));
  const canDeleteDraft = hasPermission("inventory.delete.permanent") && isAdminUser;

  const productItems = useMemo(() => {
    // Keep already-chosen products in the list so a search in another row does
    // not blank out this row's selected label.
    const ids = [...productResultIds];
    for (const row of formRows) {
      const id = Number(row.product_id);
      if (id && productsById[id] && !ids.includes(id)) ids.push(id);
    }
    return ids
      .map((id) => productsById[id])
      .filter((product): product is ProductOption => Boolean(product))
      .map((product) => ({
        id: product.id,
        label: product.product_name,
        sublabel: product.product_code,
        badge: product.category,
        group: product.category,
      }));
  }, [formRows, productResultIds, productsById]);

  const filterProductItems = useMemo(() => {
    const ids = [...filterProductResultIds];
    const selectedProductId = Number(draftFilters.productId);
    if (selectedProductId && filterProductsById[selectedProductId] && !ids.includes(selectedProductId)) {
      ids.push(selectedProductId);
    }
    return ids
      .map((id) => filterProductsById[id])
      .filter((product): product is ProductOption => Boolean(product))
      .map((product) => ({
        id: product.id,
        label: product.product_name,
        sublabel: product.product_code,
        badge: product.category,
      }));
  }, [draftFilters.productId, filterProductResultIds, filterProductsById]);

  const activeFilterCount =
    Number(Boolean(appliedFilters.status)) +
    Number(Boolean(appliedFilters.productId)) +
    Number(Boolean(appliedFilters.dateFrom || appliedFilters.dateTo));

  // The receiving voucher belongs to the house picked inside the modal, not
  // necessarily the globally active house.
  const targetHouseId = createHouseId ?? houseId ?? null;

  const rowProductCount = formRows.filter((row) => row.product_id).length;

  const houseItems = useMemo(
    () =>
      (user?.houses ?? []).map((house) => ({
        id: house.id,
        label: house.name,
        sublabel: house.code,
      })),
    [user?.houses]
  );

  const totalQuantity = useMemo(
    () =>
      formRows.reduce(
        (sum, row) => sum + (Number.parseInt(row.quantity || "0", 10) || 0),
        0
      ),
    [formRows]
  );

  const totalAmount = useMemo(
    () =>
      formRows.reduce((sum, row) => {
        const product = row.product_id ? productsById[Number(row.product_id)] : undefined;
        const price = Number(product?.dd_lifting_price ?? 0);
        const quantity = Number.parseInt(row.quantity || "0", 10) || 0;
        return sum + price * quantity;
      }, 0),
    [formRows, productsById]
  );

  const fetchReceipts = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params: Record<string, string | number> = {
        page,
        per_page: PER_PAGE,
      };
      if (search) params.search = search;
      if (appliedFilters.status) params.status = appliedFilters.status;
      if (appliedFilters.productId) params.product_id = Number(appliedFilters.productId);
      if (appliedFilters.dateFrom) params.date_from = appliedFilters.dateFrom;
      if (appliedFilters.dateTo) params.date_to = appliedFilters.dateTo;
      const res = await axios.get("/v1/inventory/receipts", {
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
  }, [appliedFilters, houseId, page, search, t]);

  useEffect(() => {
    filterProductSearchRequest.current += 1;
    if (filterProductSearchTimer.current) clearTimeout(filterProductSearchTimer.current);
    setAppliedFilters({ ...EMPTY_RECEIPT_FILTERS });
    setDraftFilters({ ...EMPTY_RECEIPT_FILTERS });
    setPage(1);
    setFilterProductsById({});
    setFilterProductResultIds([]);
    setFilterProductsLoading(false);
    return () => {
      filterProductSearchRequest.current += 1;
      if (filterProductSearchTimer.current) clearTimeout(filterProductSearchTimer.current);
    };
  }, [houseId]);

  const fetchReceiptJobs = useCallback(async () => {
    if (!houseId) return;
    try {
      const res = await axios.get("/v1/inventory/receipts/jobs", {
        headers: houseHeaders(houseId),
      });
      jobsErrorShown.current = false;
      const now = Date.now() / 1000;
      const jobs = ((res.data.data || []) as ReceiptJob[]).filter(
        (job) =>
          job.status !== "completed" ||
          !job.completed_at ||
          now - job.completed_at < COMPLETED_JOB_VISIBLE_SECONDS
      );
      let completedJob = false;
      for (const job of jobs) {
        const previous = knownJobStatuses.current[job.job_id];
        if (job.status === "completed" && (previous === "queued" || previous === "running")) {
          toast.success(
            job.operation === "create"
              ? t("inventory.receiving.job_created_toast", {
                  document: job.document_no || "",
                })
              : t("inventory.receiving.job_deleted_toast", {
                  document: job.document_no || "",
                })
          );
          completedJob = true;
        } else if (job.status === "failed" && (previous === "queued" || previous === "running")) {
          toast.error(
            `${t("inventory.receiving.job_failed_toast")}: ${
              job.error || t("inventory.common.error_generic")
            }`
          );
        }
        knownJobStatuses.current[job.job_id] = job.status;
      }
      setReceiptJobs(jobs);
      if (completedJob) void fetchReceipts();
    } catch (err) {
      if (!jobsErrorShown.current) {
        toast.error(apiError(err, t("inventory.common.error_generic")).message);
        jobsErrorShown.current = true;
      }
    }
  }, [fetchReceipts, houseId, t]);

  useEffect(() => {
    fetchReceipts();
  }, [fetchReceipts]);

  useEffect(() => {
    setReceiptJobs([]);
    knownJobStatuses.current = {};
    fetchReceiptJobs();
  }, [fetchReceiptJobs]);

  const hasActiveReceiptJobs = receiptJobs.some(
    (job) => job.status === "queued" || job.status === "running"
  );
  const visibleReceiptJobs = receiptJobs;
  useEffect(() => {
    if (!hasActiveReceiptJobs) return;
    const timer = setInterval(fetchReceiptJobs, 1500);
    return () => clearInterval(timer);
  }, [fetchReceiptJobs, hasActiveReceiptJobs]);

  useEffect(() => {
    const expirations = receiptJobs.flatMap((job) =>
      job.status === "completed" && typeof job.completed_at === "number"
        ? [job.completed_at + COMPLETED_JOB_VISIBLE_SECONDS]
        : []
    );
    if (expirations.length === 0) return;

    const expiresAt = Math.min(...expirations);
    const timer = setTimeout(() => {
      const now = Date.now() / 1000;
      setReceiptJobs((current) =>
        current.filter(
          (job) =>
            job.status !== "completed" ||
            !job.completed_at ||
            now - job.completed_at < COMPLETED_JOB_VISIBLE_SECONDS
        )
      );
    }, Math.max(0, (expiresAt - Date.now() / 1000) * 1000));
    return () => clearTimeout(timer);
  }, [receiptJobs]);

  const rememberReceiptJob = (job: ReceiptJob) => {
    knownJobStatuses.current[job.job_id] = job.status;
    setJobsSectionDismissed(false);
    setReceiptJobs((current) => [
      job,
      ...current.filter((existing) => existing.job_id !== job.job_id),
    ]);
  };

  useEffect(() => {
    productSearchRequest.current += 1;
    if (productSearchTimer.current) clearTimeout(productSearchTimer.current);
    setProductsById({});
    setProductResultIds([]);
    return () => {
      productSearchRequest.current += 1;
      if (productSearchTimer.current) clearTimeout(productSearchTimer.current);
    };
  }, [targetHouseId]);

  const fetchProductOptions = useCallback(
    async (value: string) => {
      const requestId = ++productSearchRequest.current;
      const query = value.trim();
      if (!targetHouseId) return;

      try {
        // An empty query asks for the house's active products, so opening the
        // field offers a pickable list instead of an empty menu.
        const params: Record<string, string | number> = query
          ? { search: query, limit: 30 }
          : { limit: 100 };
        const res = await axios.get("/v1/inventory/products", {
          params,
          headers: houseHeaders(targetHouseId),
        });
        if (requestId !== productSearchRequest.current) return;
        const options = (res.data.data || []) as ProductOption[];
        setProductsById((current) => ({
          ...current,
          ...Object.fromEntries(options.map((product) => [product.id, product])),
        }));
        setProductResultIds(options.map((product) => product.id));
      } catch (err) {
        if (requestId === productSearchRequest.current) {
          toast.error(apiError(err, t("inventory.common.error_generic")).message);
        }
      }
    },
    [targetHouseId, t]
  );

  // Preload the active products when the create modal opens so a click on the
  // field shows the list immediately.
  useEffect(() => {
    if (!showCreate || !targetHouseId) return;
    void fetchProductOptions("");
  }, [fetchProductOptions, showCreate, targetHouseId]);

  const searchProducts = (value: string) => {
    productSearchRequest.current += 1;
    if (productSearchTimer.current) clearTimeout(productSearchTimer.current);
    // Keep the current list while a cleared search reloads the active products.
    if (value.trim()) setProductResultIds([]);
    productSearchTimer.current = setTimeout(() => {
      void fetchProductOptions(value);
    }, 250);
  };

  const fetchFilterProducts = useCallback(
    async (value: string) => {
      const requestId = ++filterProductSearchRequest.current;
      const query = value.trim();
      if (!houseId) return;

      try {
        const params: Record<string, string | number> = query
          ? { search: query, limit: 30 }
          : { limit: 100 };
        const res = await axios.get("/v1/inventory/products", {
          params,
          headers: houseHeaders(houseId),
        });
        if (requestId !== filterProductSearchRequest.current) return;
        const options = (res.data.data || []) as ProductOption[];
        setFilterProductsById((current) => ({
          ...current,
          ...Object.fromEntries(options.map((product) => [product.id, product])),
        }));
        setFilterProductResultIds(options.map((product) => product.id));
      } catch (err) {
        if (requestId === filterProductSearchRequest.current) {
          toast.error(apiError(err, t("inventory.common.error_generic")).message);
        }
      } finally {
        if (requestId === filterProductSearchRequest.current) setFilterProductsLoading(false);
      }
    },
    [houseId, t]
  );

  const searchFilterProducts = useCallback(
    (value: string) => {
      filterProductSearchRequest.current += 1;
      if (filterProductSearchTimer.current) clearTimeout(filterProductSearchTimer.current);
      if (value.trim()) setFilterProductResultIds([]);
      setFilterProductsLoading(true);
      filterProductSearchTimer.current = setTimeout(() => {
        void fetchFilterProducts(value);
      }, 250);
    },
    [fetchFilterProducts]
  );

  const openFilterDrawer = () => {
    setDraftFilters({ ...appliedFilters });
    setFiltersOpen(true);
    if (filterProductResultIds.length === 0) void fetchFilterProducts("");
  };

  const closeFilterDrawer = () => {
    setDraftFilters({ ...appliedFilters });
    setFiltersOpen(false);
  };

  const applyFilters = () => {
    setAppliedFilters({ ...draftFilters });
    setPage(1);
    setFiltersOpen(false);
  };

  const resetFilters = () => {
    setAppliedFilters({ ...EMPTY_RECEIPT_FILTERS });
    setDraftFilters({ ...EMPTY_RECEIPT_FILTERS });
    setPage(1);
    setFiltersOpen(false);
  };

  const handleSearch = (value: string) => {
    setSearch(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => setPage(1), 400);
  };

  const openDetail = async (id: number, houseOverride?: number | null) => {
    setDetailLoading(true);
    setDetail(null);
    try {
      const res = await axios.get(`/v1/inventory/receipts/${id}`, {
        headers: houseHeaders(houseOverride ?? houseId),
      });
      setDetail(res.data.data);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setDetailLoading(false);
    }
  };

  const resetCreate = () => {
    setForm({ ...emptyForm });
    setCreateHouseId(houseId ?? null);
    setFormRows([createFormRow()]);
    setFormError(null);
    setFieldErrors({});
  };

  const handleCreateHouseChange = (ids: (string | number)[]) => {
    const nextHouseId = ids.length > 0 ? Number(ids[0]) : null;
    if (nextHouseId === createHouseId) return;
    setCreateHouseId(nextHouseId);
    // Products belong to a house, so a house change invalidates every row.
    setFormRows([createFormRow()]);
    setFieldErrors((current) => ({ ...current, house: "", products: "" }));
  };

  const updateFormRow = (key: string, patch: Partial<ReceiptFormRow>) => {
    setFormRows((current) =>
      current.map((row) => (row.key === key ? { ...row, ...patch } : row))
    );
  };

  const addFormRow = () => {
    setFormRows((current) => [createFormRow(), ...current]);
  };

  const removeFormRow = (key: string) => {
    setFormRows((current) =>
      current.length <= 1 ? current : current.filter((row) => row.key !== key)
    );
  };

  const submitReceipt = async () => {
    setFieldErrors({});
    setFormError(null);

    if (!targetHouseId) {
      setFieldErrors({ house: t("inventory.receiving.house_required") });
      return;
    }

    if (rowProductCount === 0) {
      setFieldErrors({ products: t("inventory.common.required_product") });
      return;
    }

    const nextFieldErrors: Record<string, string> = {};
    const lines: { product_id: number; quantity: number }[] = [];
    for (const row of formRows) {
      if (!row.product_id) continue;
      const raw = (row.quantity || "").trim();
      const quantity = Number(raw);
      if (!raw || !Number.isInteger(quantity) || quantity <= 0) {
        nextFieldErrors[`quantity_${row.key}`] = t("inventory.common.invalid_quantity");
      } else {
        lines.push({ product_id: Number(row.product_id), quantity });
      }
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      return;
    }

    setSaving(true);
    try {
      const res = await axios.post(
        "/v1/inventory/receipts",
        {
          supplier: form.supplier || null,
          purchase_reference: form.purchase_reference || null,
          invoice_number: form.invoice_number || null,
          business_date: form.business_date || null,
          expected_quantity: lines.reduce((sum, line) => sum + line.quantity, 0),
          notes: form.notes || null,
          lines,
        },
        { headers: houseHeaders(targetHouseId), timeout: 300000 }
      );
      setShowCreate(false);
      resetCreate();
      // Follow the stock into the house it was received into, otherwise the new
      // voucher and its background job would not be visible in this workspace.
      if (targetHouseId !== houseId) {
        try {
          await setSelectedHouse(targetHouseId);
        } catch {
          toast.error(t("inventory.receiving.house_switch_failed"));
        }
      }
      if (res.data?.job) {
        rememberReceiptJob(res.data.job as ReceiptJob);
        toast.success(
          t("inventory.receiving.job_queued_toast", {
            count: res.data.job.quantity || totalQuantity,
          })
        );
        return;
      }
      toast.success(t("inventory.receiving.created_toast"));
      // Refresh the list in the background: the new voucher's detail is what
      // the user is waiting for, not the list re-read. After a house switch the
      // houseId effect already refetches for the new house.
      if (targetHouseId === houseId) void fetchReceipts();
      if (res.data?.data?.id) await openDetail(res.data.data.id, targetHouseId);
    } catch (err) {
      const { message, fields } = apiError(err, t("inventory.common.error_generic"));
      setFormError(message);
      if (fields) setFieldErrors(fields);
    } finally {
      setSaving(false);
    }
  };

  const postReceipt = async () => {
    if (!detail) return;
    setPosting(true);
    try {
      await axios.post(
        `/v1/inventory/receipts/${detail.id}/post`,
        {},
        { headers: houseHeaders(houseId), timeout: 300000 }
      );
      toast.success(t("inventory.receiving.posted"));
      setConfirmPost(false);
      await openDetail(detail.id);
      await fetchReceipts();
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setPosting(false);
    }
  };

  const permanentlyDeleteReceipt = async () => {
    if (!houseId || !deleteConfirm) return;
    const receipt = deleteConfirm;
    setDeletingReceiptId(receipt.id);
    try {
      const res = await axios.delete(`/v1/inventory/receipts/${receipt.id}`, {
        headers: houseHeaders(houseId),
      });
      if (res.status === 202 && res.data?.job) {
        rememberReceiptJob(res.data.job as ReceiptJob);
        setDeleteConfirm(null);
        toast.success(
          t("inventory.receiving.job_queued_toast", {
            count: res.data.job.quantity || receipt.total_quantity,
          })
        );
        return;
      }
      toast.success(t("inventory.receiving.deleted_toast"));
      setDeleteConfirm(null);
      if (detail?.id === receipt.id) setDetail(null);
      if (rows.length === 1 && page > 1) setPage((current) => current - 1);
      else await fetchReceipts();
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setDeletingReceiptId(null);
    }
  };

  if (!hasPermission("inventory.view")) return <AccessDenied />;

  const detailLines = detail?.lines ?? [];
  const detailTotals = detailLines.reduce(
    (acc, line) => {
      const quantity = Number(line.quantity ?? 0);
      acc.quantity += quantity;
      acc.amount += Number(line.dd_lifting_price ?? 0) * quantity;
      return acc;
    },
    { quantity: 0, amount: 0 }
  );

  const header = (
    <div className="flex items-center gap-3 flex-wrap">
      <div className="p-2.5 bg-amber-100 dark:bg-amber-500/20 rounded-xl">
        <Boxes className="w-5 h-5 text-amber-600" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">
            {t("inventory.receiving.title")}
          </h1>
          <PageGuideModal pageKey="inventory.receiving" />
        </div>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          {t("inventory.receiving.description")}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <button
          onClick={fetchReceipts}
          className="p-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
          title={t("inventory.common.refresh")}
        >
          <RefreshCw className="w-4 h-4" />
        </button>
        {canReceive ? (
          <button
            onClick={() => {
              resetCreate();
              setShowCreate(true);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            {t("inventory.common.new_receiving")}
          </button>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="p-4 sm:p-6 space-y-5">
      {header}

      {!houseId ? (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      ) : (
        <>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                value={search}
                onChange={(event) => handleSearch(event.target.value)}
                placeholder={t("inventory.common.search_placeholder")}
                className="w-full min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-9 pr-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
              />
            </div>
            <button
              type="button"
              onClick={openFilterDrawer}
              aria-haspopup="dialog"
              aria-expanded={filtersOpen}
              aria-controls="receiving-filter-drawer"
              className="relative inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <SlidersHorizontal className="w-4 h-4" />
              <span className="hidden sm:inline">{t("inventory.receiving.filters.open")}</span>
              {activeFilterCount > 0 ? (
                <span className="inline-flex min-w-5 h-5 items-center justify-center rounded-full bg-primary-600 px-1 text-[11px] font-bold text-white">
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
          </div>

          <AnimatePresence>
            {filtersOpen ? (
              <>
                <motion.button
                  type="button"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={closeFilterDrawer}
                  aria-label={t("common.close")}
                  className="fixed inset-0 z-[100] bg-black/30 backdrop-blur-sm cursor-pointer"
                />
                <motion.aside
                  id="receiving-filter-drawer"
                  initial={{ x: "100%" }}
                  animate={{ x: 0 }}
                  exit={{ x: "100%" }}
                  transition={{ type: "spring", damping: 25, stiffness: 200 }}
                  role="dialog"
                  aria-modal="true"
                  aria-label={t("inventory.receiving.filters.title")}
                  className="fixed inset-y-0 right-0 z-[101] flex w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:max-w-md"
                >
                  <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
                    <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                      {t("inventory.receiving.filters.title")}
                    </h2>
                    <button
                      type="button"
                      onClick={closeFilterDrawer}
                      aria-label={t("common.close")}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800 hover:text-gray-600 dark:hover:text-gray-300 transition-colors cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
                    <EntitySelector
                      label={t("inventory.receiving.filters.status")}
                      items={[
                        { id: "draft", label: t("inventory.status.draft") },
                        { id: "posted", label: t("inventory.status.posted") },
                      ]}
                      selectedIds={draftFilters.status ? [draftFilters.status] : []}
                      onChange={(ids) =>
                        setDraftFilters((current) => ({
                          ...current,
                          status: String(ids[0] ?? ""),
                        }))
                      }
                      placeholder={t("inventory.receiving.filters.status_placeholder")}
                      searchPlaceholder={t("inventory.receiving.filters.status")}
                      emptyMessage={t("inventory.receiving.filters.status_placeholder")}
                      noResultsMessage={t("inventory.receiving.filters.status_placeholder")}
                      single
                      portal
                      clearLabel={t("common.clear")}
                    />

                    <EntitySelector
                      label={t("inventory.receiving.filters.product")}
                      items={filterProductItems}
                      selectedIds={draftFilters.productId ? [Number(draftFilters.productId)] : []}
                      onChange={(ids) =>
                        setDraftFilters((current) => ({
                          ...current,
                          productId: ids[0] === undefined ? "" : String(ids[0]),
                        }))
                      }
                      placeholder={t("inventory.receiving.filters.product_placeholder")}
                      searchPlaceholder={t("inventory.receiving.filters.product_search")}
                      emptyMessage={
                        filterProductsLoading
                          ? t("inventory.receiving.filters.products_loading")
                          : t("inventory.receiving.filters.no_products")
                      }
                      noResultsMessage={t("inventory.receiving.filters.no_products")}
                      disabled={!houseId}
                      single
                      portal
                      remoteSearch
                      onSearchChange={searchFilterProducts}
                      clearLabel={t("common.clear")}
                    />

                    <DateRangePicker
                      label={t("inventory.receiving.filters.date_range")}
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

                  <div className="space-y-2 border-t border-gray-100 px-5 py-4 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={resetFilters}
                      className="inline-flex min-h-11 w-full items-center justify-center rounded-xl border border-gray-200 px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {t("inventory.receiving.filters.reset")}
                    </button>
                    <button
                      type="button"
                      onClick={applyFilters}
                      className="inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white hover:bg-primary-700 cursor-pointer"
                    >
                      {t("inventory.receiving.filters.apply")}
                    </button>
                  </div>
                </motion.aside>
              </>
            ) : null}
          </AnimatePresence>

          {visibleReceiptJobs.length > 0 && !jobsSectionDismissed ? (
            <section className="rounded-2xl border border-primary-100 dark:border-slate-700 bg-primary-50/60 dark:bg-slate-900 p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("inventory.receiving.background_jobs")}
                  </h2>
                  <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                    {t("inventory.receiving.background_jobs_desc")}
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  {hasActiveReceiptJobs ? (
                    <Loader2 className="w-4 h-4 text-primary-600 dark:text-primary-400 animate-spin shrink-0" />
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setJobsSectionDismissed(true)}
                    className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg text-gray-500 hover:bg-white/70 hover:text-gray-800 dark:text-gray-400 dark:hover:bg-slate-800 dark:hover:text-gray-100 cursor-pointer"
                    title={t("inventory.receiving.close_background_jobs")}
                    aria-label={t("inventory.receiving.close_background_jobs")}
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="mt-3 space-y-2">
                {visibleReceiptJobs.slice(0, 6).map((job) => (
                  <div
                    key={job.job_id}
                    className="flex items-start gap-2.5 rounded-xl border border-primary-100/80 dark:border-slate-700 bg-white/80 dark:bg-slate-800 px-3 py-2"
                  >
                    {job.status === "queued" || job.status === "running" ? (
                      <Loader2 className="mt-0.5 w-4 h-4 text-primary-600 dark:text-primary-400 animate-spin shrink-0" />
                    ) : job.status === "failed" ? (
                      <AlertCircle className="mt-0.5 w-4 h-4 text-red-500 shrink-0" />
                    ) : (
                      <CheckCircle2 className="mt-0.5 w-4 h-4 text-green-600 shrink-0" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">
                        {job.operation === "create"
                          ? t("inventory.receiving.new_receiving_job")
                          : t("inventory.receiving.delete_job")}
                        {job.document_no ? ` • ${job.document_no}` : ""}
                        {job.quantity ? ` • ${job.quantity.toLocaleString()}` : ""}
                      </p>
                      {job.status === "failed" && job.error ? (
                        <p className="mt-0.5 text-[11px] text-red-600 dark:text-red-400 break-words">
                          {job.error}
                        </p>
                      ) : null}
                    </div>
                    <span
                      className={`shrink-0 text-[11px] font-semibold ${
                        job.status === "failed"
                          ? "text-red-600 dark:text-red-400"
                          : job.status === "completed"
                            ? "text-green-700 dark:text-green-400"
                            : "text-primary-700 dark:text-primary-300"
                      }`}
                    >
                      {t(`inventory.receiving.job_status.${job.status}`)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <div className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            {loading ? (
              <div className="divide-y divide-gray-50 dark:divide-slate-800">
                {Array.from({ length: PER_PAGE }).map((_, index) => (
                  <div key={index} className="flex items-center gap-4 px-4 py-4 animate-pulse">
                    <div className="space-y-2 flex-1">
                      <div className="h-3 w-32 bg-gray-200 dark:bg-slate-700 rounded-md" />
                      <div className="h-2.5 w-24 bg-gray-100 dark:bg-slate-800 rounded-md" />
                    </div>
                    <div className="hidden sm:block h-3 w-24 bg-gray-200 dark:bg-slate-700 rounded-md" />
                    <div className="h-5 w-16 bg-gray-100 dark:bg-slate-800 rounded-full" />
                  </div>
                ))}
              </div>
            ) : rows.length === 0 ? (
              <div className="p-10 text-center">
                <Boxes className="w-10 h-10 mx-auto text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.receiving.empty")}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.receiving.empty_desc")}
                </p>
              </div>
            ) : (
              <>
                <div className="hidden lg:block overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      <tr>
                        <th className="px-2 py-2">{t("inventory.common.document_no")}</th>
                        <th className="px-2 py-2">{t("inventory.common.product")}</th>
                        <th className="px-2 py-2">{t("inventory.common.supplier")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.expected_quantity")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.accepted_quantity")}</th>
                        <th className="px-2 py-2">{t("inventory.common.status")}</th>
                        <th className="px-2 py-2 text-right">{t("inventory.common.details")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                      {rows.map((row) => {
                        const deleteQueued = receiptJobs.some(
                          (job) =>
                            job.operation === "delete" &&
                            job.record_id === row.id &&
                            (job.status === "queued" || job.status === "running")
                        );
                        return (
                          <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                          <td className="px-2 py-1">
                            <p className="font-semibold text-gray-900 dark:text-gray-100">
                              {row.document_no}
                            </p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {formatDate(row.business_date)}
                            </p>
                          </td>
                          <td className="px-2 py-1">
                            <p className="font-medium">{row.product_name}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {row.product_code}
                              {row.product_count && row.product_count > 1
                                ? ` • +${row.product_count - 1} ${t("inventory.receiving.more_products")}`
                                : ""}
                            </p>
                          </td>
                          <td className="px-2 py-1">
                            <p>{row.supplier || "-"}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {row.invoice_number || "-"}
                            </p>
                          </td>
                          <td className="px-2 py-1 text-right">{row.expected_quantity}</td>
                          <td className="px-2 py-1 text-right">
                            <p className="font-semibold">{row.total_quantity}</p>
                            {row.discrepancy ? (
                              <p className="text-[11px] text-red-500">
                                {t("inventory.common.discrepancy")}: {row.discrepancy}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-2 py-1">
                            <InventoryStatusBadge status={row.status} />
                          </td>
                          <td className="px-2 py-1 text-right">
                            <div className="flex items-center justify-end gap-1">
                              <button
                                onClick={() => openDetail(row.id)}
                                className="inline-flex min-h-11 items-center gap-1 px-2.5 rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5" />
                                {t("inventory.common.view")}
                              </button>
                              {row.status === "draft" && canDeleteDraft ? (
                                <button
                                  onClick={() => setDeleteConfirm(row)}
                                  disabled={deletingReceiptId === row.id || deleteQueued}
                                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-red-200 dark:border-red-900/60 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                  title={t("inventory.receiving.delete_draft")}
                                  aria-label={t("inventory.receiving.delete_draft")}
                                >
                                  {deleteQueued || deletingReceiptId === row.id ? (
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                  ) : (
                                    <Trash2 className="w-4 h-4" />
                                  )}
                                </button>
                              ) : null}
                            </div>
                          </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                  {rows.map((row) => {
                    const open = expandedId === row.id;
                    const deleteQueued = receiptJobs.some(
                      (job) =>
                        job.operation === "delete" &&
                        job.record_id === row.id &&
                        (job.status === "queued" || job.status === "running")
                    );
                    return (
                      <div key={row.id}>
                        <button
                          onClick={() => setExpandedId(open ? null : row.id)}
                          className="w-full flex items-center gap-3 px-4 py-3 text-left cursor-pointer"
                        >
                          <div className="flex-1 min-w-0">
                            <p className="font-semibold text-sm truncate">{row.document_no}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                              {row.product_name}
                              {row.product_count && row.product_count > 1
                                ? ` • +${row.product_count - 1} ${t("inventory.receiving.more_products")}`
                                : ""}{" "}
                              • {formatDate(row.business_date)}
                            </p>
                          </div>
                          <InventoryStatusBadge status={row.status} />
                          {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                        </button>
                        {open ? (
                          <div className="px-4 pb-4 space-y-1.5 text-sm">
                            <Row label={t("inventory.common.expected_quantity")} value={row.expected_quantity} />
                            <Row label={t("inventory.common.accepted_quantity")} value={row.total_quantity} />
                            <Row label={t("inventory.common.discrepancy")} value={row.discrepancy} />
                            <Row label={t("inventory.common.supplier")} value={row.supplier || "-"} />
                            <Row label={t("inventory.common.invoice_number")} value={row.invoice_number || "-"} />
                            <div className="flex items-center gap-2 mt-2">
                              <button
                                onClick={() => openDetail(row.id)}
                                className="inline-flex min-h-11 items-center gap-1 px-3 rounded-lg border border-gray-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5" /> {t("inventory.common.view")}
                              </button>
                              {row.status === "draft" && canDeleteDraft ? (
                                <button
                                  onClick={() => setDeleteConfirm(row)}
                                  disabled={deletingReceiptId === row.id || deleteQueued}
                                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-red-200 dark:border-red-900/60 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                  title={t("inventory.receiving.delete_draft")}
                                  aria-label={t("inventory.receiving.delete_draft")}
                                >
                                  {deleteQueued || deletingReceiptId === row.id ? (
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                  ) : (
                                    <Trash2 className="w-4 h-4" />
                                  )}
                                </button>
                              ) : null}
                            </div>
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

      {/* Create modal */}
      {showCreate ? (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
          <div className="fixed inset-0 bg-black/40" onClick={() => !saving && setShowCreate(false)} />
          <div className="relative w-full sm:max-w-3xl max-h-[92vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 p-4 sm:p-6">
            <div className="flex items-start justify-between gap-3 mb-4">
              <div>
                <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.receiving.create_title")}
                </h2>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.receiving.create_desc")}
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

            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <EntitySelector
                    label={t("inventory.receiving.house_label")}
                    items={houseItems}
                    selectedIds={createHouseId !== null ? [createHouseId] : []}
                    onChange={handleCreateHouseChange}
                    single
                    placeholder={t("inventory.receiving.house_placeholder")}
                    searchPlaceholder={t("inventory.receiving.house_search")}
                    emptyMessage={t("inventory.common.house_switcher_no_houses")}
                    noResultsMessage={t("inventory.receiving.no_house_search")}
                    clearLabel={t("inventory.common.clear")}
                    showSelectAll={false}
                    closeOnSelect
                    error={fieldErrors.house || undefined}
                    disabled={saving}
                    required
                    portal
                  />
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1.5">
                    {t("inventory.receiving.house_help")}
                  </p>
                </div>

                <Field label={t("inventory.common.business_date")}>
                  <input
                    type="date"
                    value={form.business_date}
                    max={TODAY}
                    onChange={(event) => setForm({ ...form, business_date: event.target.value })}
                    className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500"
                  />
                </Field>

                <Field label={t("inventory.common.supplier")}>
                  <input
                    value={form.supplier}
                    onChange={(event) => setForm({ ...form, supplier: event.target.value })}
                    className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
                  />
                </Field>

                <Field label={t("inventory.common.invoice_number")}>
                  <input
                    value={form.invoice_number}
                    onChange={(event) => setForm({ ...form, invoice_number: event.target.value })}
                    className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
                  />
                </Field>

                <Field label={t("inventory.common.purchase_reference")}>
                  <input
                    value={form.purchase_reference}
                    onChange={(event) => setForm({ ...form, purchase_reference: event.target.value })}
                    className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
                  />
                </Field>

                

              </div>

              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                      {t("inventory.receiving.products_label")}
                    </h3>
                    <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
                      {t("inventory.receiving.products_help")}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={addFormRow}
                    disabled={saving}
                    className="inline-flex min-h-11 items-center gap-1.5 px-3 rounded-xl border border-primary-200 dark:border-primary-900/60 bg-primary-50 dark:bg-primary-500/10 text-primary-700 dark:text-primary-300 text-xs font-semibold hover:bg-primary-100 dark:hover:bg-primary-500/20 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {t("inventory.receiving.add_more")}
                  </button>
                </div>

                {fieldErrors.products ? (
                  <p className="text-xs text-red-600 dark:text-red-400">{fieldErrors.products}</p>
                ) : null}

                <div className="overflow-hidden rounded-2xl border border-gray-200 dark:border-slate-800">
                  <div className="hidden sm:grid grid-cols-[40px_minmax(220px,1fr)_145px_95px_120px_44px] items-center gap-2 border-b border-gray-200 dark:border-slate-800 bg-gray-50 dark:bg-slate-800/60 px-3 py-2 text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                    <span>#</span>
                    <span>{t("inventory.common.product")}</span>
                    <span>{t("inventory.receiving.lifting_price")}</span>
                    <span>{t("inventory.common.quantity")}</span>
                    <span>{t("inventory.receiving.amount")}</span>
                    <span className="sr-only">{t("common.action")}</span>
                  </div>

                  {formRows.map((row, index) => {
                    const product = row.product_id
                      ? productsById[Number(row.product_id)]
                      : undefined;
                    const price = Number(product?.dd_lifting_price ?? 0);
                    const quantity = Number.parseInt(row.quantity || "0", 10) || 0;
                    return (
                      <div
                        key={row.key}
                        className="border-b border-gray-200 last:border-b-0 dark:border-slate-800"
                      >
                        <div className="hidden sm:grid grid-cols-[40px_minmax(220px,1fr)_145px_95px_120px_44px] items-start gap-2 px-3 py-3">
                          <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-primary-100 text-[11px] font-bold text-primary-700 dark:bg-primary-900/30 dark:text-primary-300">
                            {index + 1}
                          </span>

                          <EntitySelector
                            label={t("inventory.common.product")}
                            hideLabel
                            items={productItems}
                            selectedIds={row.product_id ? [Number(row.product_id)] : []}
                            onChange={(ids) => {
                              updateFormRow(row.key, {
                                product_id: ids[0] != null ? String(ids[0]) : "",
                              });
                              setFieldErrors((current) => ({
                                ...current,
                                products: "",
                                [`quantity_${row.key}`]: "",
                              }));
                            }}
                            onSearchChange={searchProducts}
                            remoteSearch
                            placeholder={t("inventory.receiving.products_placeholder")}
                            searchPlaceholder={t("inventory.receiving.product_search")}
                            emptyMessage={t("inventory.receiving.no_products")}
                            noResultsMessage={t("inventory.receiving.no_products_search")}
                            clearLabel={t("inventory.common.clear")}
                            showSelectAll={false}
                            closeOnSelect
                            single
                            disabled={saving}
                            required
                            portal
                          />

                          <input
                            value={product ? price.toFixed(2) : ""}
                            readOnly
                            disabled={saving}
                            placeholder="0.00"
                            aria-label={t("inventory.receiving.lifting_price")}
                            className="h-11 min-h-[44px] w-full rounded-xl border border-gray-200 bg-gray-50 px-3 text-sm text-gray-700 outline-none dark:border-slate-800 dark:bg-slate-800 dark:text-gray-200 cursor-default"
                          />

                          <input
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            value={row.quantity}
                            onChange={(event) => {
                              updateFormRow(row.key, { quantity: event.target.value });
                              setFieldErrors((current) => ({
                                ...current,
                                [`quantity_${row.key}`]: "",
                              }));
                            }}
                            disabled={saving}
                            placeholder="0"
                            aria-label={t("inventory.common.quantity")}
                            className="h-11 min-h-[44px] w-full rounded-xl border border-gray-200 bg-white px-3 text-sm outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900"
                          />

                          <input
                            value={product ? (price * quantity).toFixed(2) : ""}
                            readOnly
                            disabled={saving}
                            placeholder="0.00"
                            aria-label={t("inventory.receiving.amount")}
                            className="h-11 min-h-[44px] w-full rounded-xl border border-gray-200 bg-gray-50 px-3 text-sm font-semibold text-right text-gray-800 outline-none dark:border-slate-800 dark:bg-slate-800 dark:text-gray-100 cursor-default"
                          />

                          <button
                            type="button"
                            onClick={() => removeFormRow(row.key)}
                            disabled={saving || formRows.length <= 1}
                            title={t("inventory.receiving.remove_product")}
                            aria-label={t("inventory.receiving.remove_product")}
                            className="flex h-11 w-11 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer dark:hover:bg-red-500/10"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>

                          {fieldErrors[`quantity_${row.key}`] ? (
                            <p className="col-start-3 col-span-3 text-xs text-red-600 dark:text-red-400">
                              {fieldErrors[`quantity_${row.key}`]}
                            </p>
                          ) : null}
                        </div>

                        <div className="grid grid-cols-1 gap-2 p-3 sm:hidden">
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-primary-100 text-[11px] font-bold text-primary-700 dark:bg-primary-900/30 dark:text-primary-300">
                              {index + 1}
                            </span>
                            <button
                              type="button"
                              onClick={() => removeFormRow(row.key)}
                              disabled={saving || formRows.length <= 1}
                              title={t("inventory.receiving.remove_product")}
                              aria-label={t("inventory.receiving.remove_product")}
                              className="flex h-11 w-11 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer dark:hover:bg-red-500/10"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>

                          <EntitySelector
                            label={t("inventory.common.product")}
                            items={productItems}
                            selectedIds={row.product_id ? [Number(row.product_id)] : []}
                            onChange={(ids) => {
                              updateFormRow(row.key, {
                                product_id: ids[0] != null ? String(ids[0]) : "",
                              });
                              setFieldErrors((current) => ({
                                ...current,
                                products: "",
                                [`quantity_${row.key}`]: "",
                              }));
                            }}
                            onSearchChange={searchProducts}
                            remoteSearch
                            placeholder={t("inventory.receiving.products_placeholder")}
                            searchPlaceholder={t("inventory.receiving.product_search")}
                            emptyMessage={t("inventory.receiving.no_products")}
                            noResultsMessage={t("inventory.receiving.no_products_search")}
                            clearLabel={t("inventory.common.clear")}
                            showSelectAll={false}
                            closeOnSelect
                            single
                            disabled={saving}
                            required
                            portal
                          />

                          <div className="grid grid-cols-2 gap-2">
                            <Field label={t("inventory.receiving.lifting_price")}>
                              <input
                                value={product ? price.toFixed(2) : ""}
                                readOnly
                                disabled={saving}
                                placeholder="0.00"
                                aria-label={t("inventory.receiving.lifting_price")}
                                className="h-11 min-h-[44px] w-full rounded-xl border border-gray-200 bg-gray-50 px-3 text-sm text-gray-700 outline-none dark:border-slate-800 dark:bg-slate-800 dark:text-gray-200 cursor-default"
                              />
                            </Field>
                            <Field label={t("inventory.common.quantity")}>
                              <input
                                type="number"
                                min={1}
                                step={1}
                                inputMode="numeric"
                                value={row.quantity}
                                onChange={(event) => {
                                  updateFormRow(row.key, { quantity: event.target.value });
                                  setFieldErrors((current) => ({
                                    ...current,
                                    [`quantity_${row.key}`]: "",
                                  }));
                                }}
                                disabled={saving}
                                placeholder="0"
                                aria-label={t("inventory.common.quantity")}
                                className="h-11 min-h-[44px] w-full rounded-xl border border-gray-200 bg-white px-3 text-sm outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900"
                              />
                            </Field>
                          </div>

                          <Field label={t("inventory.receiving.amount")}>
                            <input
                              value={product ? (price * quantity).toFixed(2) : ""}
                              readOnly
                              disabled={saving}
                              placeholder="0.00"
                              aria-label={t("inventory.receiving.amount")}
                              className="h-11 min-h-[44px] w-full rounded-xl border border-gray-200 bg-gray-50 px-3 text-sm font-semibold text-right text-gray-800 outline-none dark:border-slate-800 dark:bg-slate-800 dark:text-gray-100 cursor-default"
                            />
                          </Field>

                          {fieldErrors[`quantity_${row.key}`] ? (
                            <p className="text-xs text-red-600 dark:text-red-400">
                              {fieldErrors[`quantity_${row.key}`]}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <Field label={t("inventory.common.notes")}>
                <textarea
                  rows={2}
                  value={form.notes}
                  onChange={(event) => setForm({ ...form, notes: event.target.value })}
                  className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500"
                />
              </Field>
            </div>

            {formError ? (
              <p className="mt-3 text-sm text-red-600 dark:text-red-400">{formError}</p>
            ) : null}

            <div className="flex items-center justify-between gap-2 mt-5 flex-wrap">
              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                {rowProductCount} {t("inventory.receiving.products_unit")} •{" "}
                {t("inventory.common.quantity")}: {totalQuantity} •{" "}
                {t("inventory.receiving.amount")}: {totalAmount.toFixed(2)}
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => setShowCreate(false)}
                  disabled={saving}
                  className="px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {t("inventory.common.cancel")}
                </button>
                <button
                  onClick={submitReceipt}
                  disabled={saving}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer"
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                  {saving ? t("inventory.common.saving") : t("inventory.common.submit")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Detail modal */}
      {detail || detailLoading ? (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
          <div className="fixed inset-0 bg-black/40" onClick={() => { setDetail(null); setConfirmPost(false); }} />
          <div className="relative w-full sm:max-w-xl max-h-[92vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 p-4 sm:p-6">
            {detailLoading || !detail ? (
              <div className="space-y-3 animate-pulse">
                <div className="h-4 w-40 bg-gray-200 dark:bg-slate-700 rounded" />
                <div className="h-3 w-24 bg-gray-100 dark:bg-slate-800 rounded" />
                <div className="h-20 bg-gray-100 dark:bg-slate-800 rounded-xl" />
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-3 mb-3">
                  <div>
                    <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
                      {detail.document_no}
                    </h2>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {t("inventory.common.business_date")}: {formatDate(detail.business_date)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <InventoryStatusBadge status={detail.status} />
                    <button
                      onClick={() => { setDetail(null); setConfirmPost(false); }}
                      className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
                      aria-label={t("inventory.common.close")}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-sm">
                  <Row label={t("inventory.common.expected_quantity")} value={detail.expected_quantity} />
                  <Row label={t("inventory.common.accepted_quantity")} value={detail.total_quantity} />
                  <Row label={t("inventory.common.discrepancy")} value={detail.discrepancy} />
                  <Row label={t("inventory.common.invoice_number")} value={detail.invoice_number || "-"} />
                  <Row label={t("inventory.common.purchase_reference")} value={detail.purchase_reference || "-"} />
                  <Row label={t("inventory.common.supplier")} value={detail.supplier || "-"} />
                </div>

                <div className="mt-4">
                  <p className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase mb-1.5">
                    {t("inventory.receiving.products_label")} ({detailLines.length})
                  </p>
                  <div className="overflow-hidden rounded-xl border border-gray-100 dark:border-slate-800">
                    <div className="hidden sm:grid grid-cols-[minmax(0,1fr)_120px_70px_120px] items-center gap-2 border-b border-gray-100 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/50 px-3 py-2 text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      <span>{t("inventory.common.product")}</span>
                      <span className="text-right">{t("inventory.receiving.lifting_price")}</span>
                      <span className="text-right">{t("inventory.common.quantity")}</span>
                      <span className="text-right">{t("inventory.receiving.amount")}</span>
                    </div>

                    <div className="divide-y divide-gray-50 dark:divide-slate-800">
                      {detailLines.map((line) => {
                        const price = Number(line.dd_lifting_price ?? 0);
                        const amount = price * Number(line.quantity ?? 0);
                        return (
                          <div
                            key={line.id}
                            className="px-3 py-2 sm:grid sm:grid-cols-[minmax(0,1fr)_120px_70px_120px] sm:items-center sm:gap-2"
                          >
                            <div className="flex min-w-0 items-start justify-between gap-3 sm:block">
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                                  {line.product_name}
                                </p>
                                <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                                  {line.product_code} • {line.category}
                                </p>
                                <p className="text-[11px] text-gray-500 dark:text-gray-400 sm:hidden">
                                  {formatPrice(price, line.category)} × {line.quantity}
                                </p>
                              </div>
                              <span className="text-sm font-semibold text-gray-900 dark:text-gray-100 sm:hidden">
                                {formatLiftingAmount(amount)}
                              </span>
                            </div>
                            <span className="hidden sm:block text-sm text-right text-gray-700 dark:text-gray-300">
                              {formatPrice(price, line.category)}
                            </span>
                            <span className="hidden sm:block text-sm text-right text-gray-700 dark:text-gray-300">
                              {line.quantity}
                            </span>
                            <span className="hidden sm:block text-sm font-semibold text-right text-gray-900 dark:text-gray-100">
                              {formatLiftingAmount(amount)}
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    <div className="flex items-center justify-between gap-3 border-t border-gray-100 dark:border-slate-800 bg-gray-50 dark:bg-slate-800/60 px-3 py-2.5 sm:grid sm:grid-cols-[minmax(0,1fr)_120px_70px_120px] sm:gap-2">
                      <span className="text-xs font-bold uppercase tracking-wide text-gray-600 dark:text-gray-300">
                        {t("inventory.common.total")}
                        <span className="sm:hidden font-medium normal-case tracking-normal text-gray-500 dark:text-gray-400">
                          {" · "}
                          {t("inventory.common.quantity")}: {detailTotals.quantity}
                        </span>
                      </span>
                      <span className="hidden sm:block" aria-hidden="true" />
                      <span className="hidden sm:block text-sm font-semibold text-right text-gray-700 dark:text-gray-300">
                        {detailTotals.quantity}
                      </span>
                      <span className="text-sm font-bold text-right text-gray-900 dark:text-gray-100">
                        {formatLiftingAmount(detailTotals.amount)}
                      </span>
                    </div>
                  </div>
                </div>

                {detail.status === "draft" && canReceive ? (
                  <div className="mt-4">
                    {!confirmPost ? (
                      <button
                        onClick={() => setConfirmPost(true)}
                        className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-green-600 hover:bg-green-700 text-white text-sm font-semibold cursor-pointer"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        {t("inventory.receiving.post")}
                      </button>
                    ) : (
                      <div className="rounded-xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-500/10 p-3">
                        <p className="text-sm font-bold text-amber-800 dark:text-amber-200">
                          {t("inventory.receiving.confirm_post_title")}
                        </p>
                        <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">
                          {t("inventory.receiving.confirm_post_desc")}
                        </p>
                        <div className="flex gap-2 mt-3">
                          <button
                            onClick={() => setConfirmPost(false)}
                            disabled={posting}
                            className="flex-1 px-3 py-2 rounded-lg border border-amber-300 dark:border-amber-600 text-xs font-semibold cursor-pointer"
                          >
                            {t("inventory.common.cancel")}
                          </button>
                          <button
                            onClick={postReceipt}
                            disabled={posting}
                            className="flex-1 inline-flex items-center justify-center gap-1 px-3 py-2 rounded-lg bg-green-600 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            {posting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                            {t("inventory.common.confirm")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}

      {deleteConfirm ? (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm p-0 sm:p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-draft-title"
            className="w-full sm:max-w-sm bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 p-5 sm:p-6"
          >
            <div className="mx-auto w-12 h-12 bg-red-100 dark:bg-red-500/10 rounded-2xl flex items-center justify-center mb-4">
              <AlertCircle className="w-6 h-6 text-red-600 dark:text-red-400" />
            </div>
            <h2
              id="delete-draft-title"
              className="text-lg font-bold text-gray-900 dark:text-gray-100 text-center mb-2"
            >
              {t("inventory.receiving.delete_draft_title")}
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 text-center mb-6">
              {t("inventory.receiving.delete_draft_desc", {
                document: deleteConfirm.document_no || "",
              })}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setDeleteConfirm(null)}
                disabled={deletingReceiptId !== null}
                className="flex-1 min-h-11 border border-gray-200 dark:border-slate-700 rounded-xl text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {t("inventory.common.cancel")}
              </button>
              <button
                onClick={permanentlyDeleteReceipt}
                disabled={deletingReceiptId !== null}
                className="flex-1 min-h-11 inline-flex items-center justify-center gap-2 bg-red-600 text-white rounded-xl text-sm font-bold hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {deletingReceiptId === deleteConfirm.id ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Trash2 className="w-4 h-4" />
                )}
                {t("inventory.receiving.delete_draft")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string | number | null | undefined }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-gray-500 dark:text-gray-400">{label}</span>
      <span className="text-sm font-medium text-gray-900 dark:text-gray-100 text-right">{value ?? "-"}</span>
    </div>
  );
}

function Field({
  label,
  required,
  children,
}: {
  label: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5">
        {label}
        {required ? <span className="text-red-500"> *</span> : null}
      </label>
      {children}
    </div>
  );
}
