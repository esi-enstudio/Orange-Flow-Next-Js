"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Check,
  Info,
  Loader2,
  Package,
  PackagePlus,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { apiError, houseHeaders } from "@/components/inventory/helpers";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
import { FieldError, inputClass, money } from "@/components/finance/ui";

const TODAY = new Date().toISOString().slice(0, 10);

interface HouseOption {
  id: number;
  name: string;
  code: string;
  display_name?: string;
}

interface EmployeeOption {
  id: number;
  employee_name?: string | null;
  employee_id?: string | null;
  dms_code?: string | null;
  itop_number?: string | null;
  pool_number?: string | null;
  employee_type?: string | null;
  assigned_count: number;
}

interface ProductOption {
  id: number;
  product_code?: string | null;
  product_name: string;
  category: string;
  available_qty?: number;
  mrp?: number | null;
  /** Reference price shown in the issue line table. */
  dd_lifting_price?: number | null;
}

interface DraftLine {
  product: ProductOption;
  quantity: string;
}

interface ITopUpBalanceRow {
  employee_id: number | null;
  balance: number;
}

interface EmployeeStockProduct {
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  good: number;
  damaged: number;
  replacement: number;
  total: number;
  mrp?: number | null;
  dd_lifting_price?: number | null;
}

interface EmployeeStockSummary {
  employee_id: number;
  employee_name?: string | null;
  products: EmployeeStockProduct[];
}

type FieldErrors = Record<string, string>;

/** RSOs are identified by their iTop number, BPs by their pool number. */
function employeeNumber(employee: EmployeeOption): string | null {
  const type = (employee.employee_type || "").toLowerCase();
  if (type === "rso") return employee.itop_number || null;
  if (type === "bp") return employee.pool_number || null;
  return null;
}

/** Type chip shown next to the employee name (RSO / BP / Supervisor). */
function employeeTypeLabel(employee: EmployeeOption): string | undefined {
  const type = (employee.employee_type || "").trim().toLowerCase();
  if (!type || type === "unknown") return undefined;
  if (type === "rso" || type === "bp") return type.toUpperCase();
  return type.charAt(0).toUpperCase() + type.slice(1);
}

/** Whole units only; anything else previews as zero until the user fixes it. */
function parsedQuantity(raw: string): number {
  const quantity = Number(raw);
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 0;
}

function formatAmount(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `issue-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default function NewStockIssuePage() {
  const router = useRouter();
  const { t } = useLanguage();
  const {
    hasPermission,
    loading: authLoading,
    selectedHouse,
    setSelectedHouse,
    user,
  } = useAuth();

  const canIssue = hasPermission("inventory.issue");
  const canITopUp = hasPermission("itopup_balance.create");
  const canViewITopUp = hasPermission("itopup_balance.view");

  const [houses, setHouses] = useState<HouseOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [houseId, setHouseId] = useState("");

  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [formLoading, setFormLoading] = useState(false);

  const [employeeId, setEmployeeId] = useState("");
  const [businessDate, setBusinessDate] = useState(TODAY);
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [itopupAmount, setItopupAmount] = useState("");
  const [motherBalance, setMotherBalance] = useState<number | null>(null);
  const [holderBalance, setHolderBalance] = useState<number | null>(null);
  const [employeeStock, setEmployeeStock] =
    useState<EmployeeStockSummary | null>(null);
  const [employeeStockLoading, setEmployeeStockLoading] = useState(false);
  const [employeeStockError, setEmployeeStockError] = useState(false);
  const [employeeStockRetry, setEmployeeStockRetry] = useState(0);

  // Staged product entry: the product and quantity live here until the user
  // presses Add, which appends a row to the product table below.
  const [draftProductId, setDraftProductId] = useState<number | "">("");
  const [draftQuantity, setDraftQuantity] = useState("");

  // Inline row edit: only one added product's quantity can be edited at a time.
  const [editingProductId, setEditingProductId] = useState<number | null>(null);
  const [editQuantity, setEditQuantity] = useState("");

  // Focus flow: selecting a product moves focus to the quantity field, and a
  // successful Add sends focus back to the product selector for the next row.
  const addProductRef = useRef<HTMLDivElement>(null);
  const draftQtyRef = useRef<HTMLInputElement>(null);

  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);

  // Accessible houses for the picker. Falls back to the houses already loaded
  // with the signed-in user so the page still works if the endpoint is slow.
  useEffect(() => {
    if (authLoading || !canIssue) return;
    let cancelled = false;
    setLoading(true);
    axios
      .get("/houses/accessible")
      .then((res) => {
        if (cancelled) return;
        setHouses(Array.isArray(res.data) ? res.data : []);
      })
      .catch(() => {
        if (cancelled) return;
        setHouses(
          (user?.houses ?? []).map((house) => ({
            id: house.id,
            name: house.name,
            code: house.code,
          }))
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authLoading, canIssue, user]);

  // Default to the globally selected house when it is accessible, otherwise
  // the only accessible house. Never default to a house the user cannot open.
  useEffect(() => {
    if (houseId || houses.length === 0) return;
    const preferred =
      selectedHouse?.id && houses.some((house) => house.id === selectedHouse.id)
        ? String(selectedHouse.id)
        : houses.length === 1
          ? String(houses[0].id)
          : "";
    if (preferred) setHouseId(preferred);
  }, [houseId, houses, selectedHouse]);

  // Switching house invalidates the employee and every product line, because
  // both are scoped to the previous house.
  useEffect(() => {
    setEmployeeId("");
    setLines([]);
    setDraftProductId("");
    setDraftQuantity("");
    setEditingProductId(null);
    setEditQuantity("");
    setItopupAmount("");
    setFieldErrors({});
    setFormError(null);
  }, [houseId]);

  useEffect(() => {
    if (authLoading || !canIssue || !houseId) {
      setEmployees([]);
      setProducts([]);
      setFormLoading(false);
      return;
    }
    let cancelled = false;
    const headers = houseHeaders(Number(houseId));
    setFormLoading(true);
    Promise.all([
      axios.get("/v1/inventory/employees", { headers }),
      axios.get("/v1/inventory/products", {
        headers,
        params: { in_stock_only: true },
      }),
    ])
      .then(([employeeRes, productRes]) => {
        if (cancelled) return;
        setEmployees(employeeRes.data.data || []);
        setProducts(productRes.data.data || []);
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(apiError(err, t("inventory.common.error_generic")).message);
        setEmployees([]);
        setProducts([]);
      })
      .finally(() => {
        if (!cancelled) setFormLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authLoading, canIssue, houseId, t]);

  useEffect(() => {
    if (!houseId || !canViewITopUp) {
      setMotherBalance(null);
      setHolderBalance(null);
      return;
    }

    let cancelled = false;
    setMotherBalance(null);
    setHolderBalance(null);
    axios
      .get("/v1/finance/itopup/balances", {
        headers: houseHeaders(Number(houseId)),
      })
      .then((res) => {
        if (cancelled) return;
        const rows: ITopUpBalanceRow[] = res.data?.data || [];
        const mother = rows.find((row) => row.employee_id === null);
        const holder = employeeId
          ? rows.find((row) => row.employee_id === Number(employeeId))
          : undefined;
        setMotherBalance(mother ? Number(mother.balance) : 0);
        setHolderBalance(holder ? Number(holder.balance) : 0);
      })
      .catch((err) => {
        if (cancelled) return;
        setMotherBalance(null);
        setHolderBalance(null);
        toast.error(
          apiError(err, t("inventory.common.error_generic")).message
        );
      });

    return () => {
      cancelled = true;
    };
  }, [houseId, employeeId, canViewITopUp, t]);

  useEffect(() => {
    if (!houseId || !employeeId) {
      setEmployeeStock(null);
      setEmployeeStockLoading(false);
      setEmployeeStockError(false);
      return;
    }

    let cancelled = false;
    setEmployeeStockLoading(true);
    setEmployeeStockError(false);
    axios
      .get("/v1/inventory/summary", {
        headers: {
          ...houseHeaders(Number(houseId)),
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
        params: {
          employee_id: Number(employeeId),
          _ts: Date.now(),
        },
      })
      .then((res) => {
        if (cancelled) return;
        const rows: EmployeeStockSummary[] =
          res.data?.data?.by_employee ?? [];
        setEmployeeStock(
          rows.find((row) => row.employee_id === Number(employeeId)) ?? null
        );
      })
      .catch(() => {
        if (cancelled) return;
        setEmployeeStock(null);
        setEmployeeStockError(true);
      })
      .finally(() => {
        if (!cancelled) setEmployeeStockLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [houseId, employeeId, employeeStockRetry]);

  const employeeStockTotalQuantity =
    employeeStock?.products.reduce(
      (sum, product) => sum + Number(product.good || 0),
      0
    ) ?? 0;

  const employeeStockTotalAmount =
    employeeStock?.products.reduce(
      (sum, product) =>
        sum +
        Number(product.good || 0) *
          (product.dd_lifting_price != null
            ? Number(product.dd_lifting_price)
            : 0),
      0
    ) ?? 0;

  const houseItems = useMemo(
    () =>
      houses.map((house) => ({
        id: house.id,
        label: house.display_name || house.name,
        sublabel: house.code,
      })),
    [houses]
  );

  const employeeItems = useMemo(
    () =>
      employees.map((employee) => ({
        id: employee.id,
        label: employee.employee_name || employee.dms_code || `#${employee.id}`,
        sublabel: [employee.dms_code, employeeNumber(employee)]
          .filter(Boolean)
          .join(" • "),
        badge: employeeTypeLabel(employee),
      })),
    [employees]
  );

  const productItems = useMemo(() => {
    const selected = new Set(lines.map((line) => line.product.id));
    return products
      .filter((product) => !selected.has(product.id))
      .map((product) => ({
        id: product.id,
        label: product.product_name,
        sublabel: product.product_code || undefined,
        badge: t("inventory.issues.stock_badge", {
          qty: product.available_qty ?? 0,
        }),
        group: product.category,
      }));
  }, [lines, products, t]);

  const totalQuantity = useMemo(
    () =>
      lines.reduce((sum, line) => sum + parsedQuantity(line.quantity), 0),
    [lines]
  );

  const totalAmount = useMemo(
    () =>
      lines.reduce(
        (sum, line) =>
          sum +
          parsedQuantity(line.quantity) *
            Number(line.product.dd_lifting_price ?? 0),
        0
      ),
    [lines]
  );

  // Append the staged product to the table. Validation happens here so an
  // invalid row can never reach the list or the submitted payload. Returns true
  // only when a row was actually added, which drives the focus hand-off.
  const addDraftLine = (): boolean => {
    if (!draftProductId) {
      setFieldErrors((current) => ({
        ...current,
        lines: t("inventory.issues.select_product_required"),
      }));
      return false;
    }
    const product = products.find((item) => item.id === draftProductId);
    if (!product) return false;
    if (lines.some((line) => line.product.id === product.id)) {
      setFieldErrors((current) => ({
        ...current,
        lines: t("inventory.issues.product_already_added"),
      }));
      return false;
    }

    const raw = draftQuantity.trim();
    const quantity = Number(raw);
    const available = product.available_qty ?? 0;
    if (!raw || !Number.isInteger(quantity) || quantity <= 0) {
      setFieldErrors((current) => ({
        ...current,
        draft_qty: t("inventory.common.invalid_quantity"),
      }));
      return false;
    }
    if (quantity > available) {
      setFieldErrors((current) => ({
        ...current,
        draft_qty: t("inventory.common.insufficient_quantity", { available }),
      }));
      return false;
    }

    setLines((current) => [
      ...current,
      { product, quantity: String(quantity) },
    ]);
    setDraftProductId("");
    setDraftQuantity("");
    setFieldErrors((current) => ({
      ...current,
      lines: "",
      draft_qty: "",
    }));
    return true;
  };

  // The selector remounts after each Add (keyed by row count), so focus is
  // queued for the next tick when the fresh trigger exists in the DOM.
  const focusAddProduct = () => {
    window.setTimeout(() => {
      addProductRef.current
        ?.querySelector<HTMLButtonElement>("button")
        ?.focus();
    }, 0);
  };

  const removeLine = (productId: number) => {
    setLines((current) =>
      current.filter((line) => line.product.id !== productId)
    );

    if (editingProductId === productId) {
      setEditingProductId(null);
      setEditQuantity("");
    }
    setFieldErrors((current) => ({ ...current, [`qty_${productId}`]: "" }));
  };

  const startEditLine = (line: DraftLine) => {
    setEditingProductId(line.product.id);
    setEditQuantity(line.quantity);
    setFieldErrors((current) => ({
      ...current,
      [`qty_${line.product.id}`]: "",
    }));
  };

  const cancelEditLine = (productId: number) => {
    setEditingProductId(null);
    setEditQuantity("");
    setFieldErrors((current) => ({ ...current, [`qty_${productId}`]: "" }));
  };

  // Saving an inline edit re-runs the same quantity validation as Add, so an
  // invalid edited quantity can never reach the submitted payload.
  const saveEditLine = (line: DraftLine) => {
    const raw = editQuantity.trim();
    const quantity = Number(raw);
    const available = line.product.available_qty ?? 0;
    if (!raw || !Number.isInteger(quantity) || quantity <= 0) {
      setFieldErrors((current) => ({
        ...current,
        [`qty_${line.product.id}`]: t("inventory.common.invalid_quantity"),
      }));
      return;
    }
    if (quantity > available) {
      setFieldErrors((current) => ({
        ...current,
        [`qty_${line.product.id}`]: t(
          "inventory.common.insufficient_quantity",
          { available }
        ),
      }));
      return;
    }

    setLines((current) =>
      current.map((item) =>
        item.product.id === line.product.id
          ? { ...item, quantity: String(quantity) }
          : item
      )
    );
    setEditingProductId(null);
    setEditQuantity("");
    setFieldErrors((current) => ({
      ...current,
      [`qty_${line.product.id}`]: "",
    }));
  };

  const validate = () => {
    const errors: FieldErrors = {};
    if (!houseId) errors.house = t("inventory.common.required_house");
    if (!employeeId) {
      errors.employee_id = t("inventory.common.required_employee");
    }
    if (!businessDate) {
      errors.business_date = t("inventory.issues.required_date");
    } else if (businessDate > TODAY) {
      errors.business_date = t("inventory.issues.future_date");
    }
    const itopupValue = itopupAmount.trim() === "" ? 0 : Number(itopupAmount);
    if (!Number.isFinite(itopupValue) || itopupValue < 0) {
      errors.itopup_amount = t("inventory.issues.itopup_invalid");
    } else if (
      canViewITopUp &&
      motherBalance !== null &&
      itopupValue > motherBalance
    ) {
      errors.itopup_amount = t("inventory.issues.itopup_exceeds", {
        available: money(motherBalance),
      });
    }
    if (lines.length === 0 && itopupValue <= 0) {
      errors.lines = t("inventory.common.required_product");
    }

    for (const line of lines) {
      const raw = line.quantity.trim();
      const quantity = Number(raw);
      const available = line.product.available_qty ?? 0;
      if (!raw || !Number.isInteger(quantity) || quantity <= 0) {
        errors[`qty_${line.product.id}`] = t(
          "inventory.common.invalid_quantity"
        );
      } else if (quantity > available) {
        errors[`qty_${line.product.id}`] = t(
          "inventory.common.insufficient_quantity",
          { available }
        );
      }
    }

    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    if (!validate()) return;

    setSaving(true);
    try {
      await axios.post(
        "/v1/inventory/issues",
        {
          employee_id: Number(employeeId),
          business_date: businessDate || null,
          notes: notes.trim() || null,
          itopup_amount:
            itopupAmount.trim() === "" ? 0 : Number(itopupAmount),
          lines: lines.map((line) => ({
            product_id: line.product.id,
            quantity: Number(line.quantity),
          })),
          idempotency_key: idempotencyKey,
        },
        {
          headers: houseHeaders(Number(houseId)),
          timeout: 300000,
        }
      );
      toast.success(t("inventory.issues.issued_toast"));
      // Follow the stock into the house it was issued from, otherwise the new
      // voucher would not be visible in the list workspace.
      if (selectedHouse?.id !== Number(houseId)) {
        void setSelectedHouse(Number(houseId)).catch(() => {
          toast.error(t("inventory.issues.house_switch_failed"));
        });
      }
      setIdempotencyKey(createIdempotencyKey());
      setItopupAmount("");
      router.push("/inventory/issues");
    } catch (err) {
      const { message, fields } = apiError(
        err,
        t("inventory.common.error_generic")
      );
      setFormError(message);
      const mapped: FieldErrors = {};
      if (fields?.employee_id) mapped.employee_id = fields.employee_id;
      if (fields?.business_date) mapped.business_date = fields.business_date;
      if (fields?.product_id) mapped.lines = fields.product_id;
      if (fields?.lines) mapped.lines = fields.lines;
      if (fields?.itopup_amount) mapped.itopup_amount = fields.itopup_amount;
      if (Object.keys(mapped).length > 0) setFieldErrors(mapped);
    } finally {
      setSaving(false);
    }
  };

  if (!authLoading && !canIssue) return <AccessDenied />;

  const bodyLoading = authLoading || loading;

  return (
    <div className="w-full min-w-0 space-y-3 sm:space-y-4">
      <div className="space-y-3 pb-3 border-b border-gray-100 dark:border-slate-800">
        <nav
          aria-label={t("inventory.common.breadcrumb_label")}
          className="text-xs text-gray-500 dark:text-gray-400"
        >
          <ol className="flex flex-wrap items-center gap-1.5">
            <li>
              <Link
                href="/"
                className="hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
              >
                {t("inventory.common.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li>{t("nav.inventory")}</li>
            <li aria-hidden="true">/</li>
            <li>
              <Link
                href="/inventory/issues"
                className="hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
              >
                {t("inventory.issues.title")}
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li
              aria-current="page"
              className="font-medium text-gray-700 dark:text-gray-200"
            >
              {t("inventory.issues.new_page_title")}
            </li>
          </ol>
        </nav>

        <div className="flex items-start gap-2 sm:gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-indigo-100 dark:bg-indigo-500/20 flex items-center justify-center shrink-0">
            <PackagePlus className="w-5 h-5 text-indigo-600" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100 truncate">
                {t("inventory.issues.new_page_title")}
              </h1>
              <PageGuideModal pageKey="inventory.issues" />
            </div>
            <p className="text-xs sm:text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              {t("inventory.issues.new_page_description")}
            </p>
          </div>
        </div>

        <Link
          href="/inventory/issues"
          className="inline-flex items-center gap-1.5 min-h-11 text-xs font-semibold text-gray-600 dark:text-gray-300 hover:text-primary-600 dark:hover:text-primary-400 transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          {t("inventory.issues.back_to_issues")}
        </Link>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3 sm:space-y-4">
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-3 xl:grid-rows-[auto_1fr] xl:items-start">
        <section className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 xl:col-span-2 xl:row-start-1">
          <div className="flex items-center gap-2 mb-3">
            <div className="w-8 h-8 rounded-lg bg-gray-100 dark:bg-slate-800 flex items-center justify-center shrink-0">
              <Info className="w-4 h-4 text-gray-500 dark:text-gray-400" />
            </div>
            <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
              {t("inventory.issues.details_title")}
            </h2>
          </div>

          {bodyLoading ? (
            <div className="space-y-3 animate-pulse">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {Array.from({ length: 4 }).map((_, index) => (
                  <div key={index} className="space-y-2">
                    <div className="h-3 w-24 bg-gray-200 dark:bg-slate-700 rounded-md" />
                    <div className="h-11 bg-gray-100 dark:bg-slate-800 rounded-xl" />
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4">
              <EntitySelector
                label={t("inventory.common.house")}
                items={houseItems}
                selectedIds={houseId ? [Number(houseId)] : []}
                onChange={(ids) =>
                  setHouseId(ids[0] != null ? String(ids[0]) : "")
                }
                placeholder={t("inventory.common.select_house")}
                searchPlaceholder={t("inventory.common.house_search")}
                emptyMessage={t("inventory.issues.no_houses")}
                noResultsMessage={t("inventory.issues.no_houses_search")}
                clearLabel={t("inventory.common.clear")}
                error={fieldErrors.house}
                disabled={saving}
                required
                single
                portal
              />

              <EntitySelector
                label={t("inventory.common.employee")}
                items={employeeItems}
                selectedIds={employeeId ? [Number(employeeId)] : []}
                onChange={(ids) => {
                  setEmployeeId(ids[0] != null ? String(ids[0]) : "");
                  setLines([]);
                  setDraftProductId("");
                  setDraftQuantity("");
                  setEditingProductId(null);
                  setEditQuantity("");
                  setItopupAmount("");
                  setFieldErrors((current) => ({
                    ...current,
                    employee_id: "",
                  }));
                }}
                placeholder={
                  houseId
                    ? t("inventory.common.select_employee")
                    : t("inventory.issues.select_house_first")
                }
                searchPlaceholder={t("inventory.common.employee_search")}
                emptyMessage={
                  formLoading
                    ? t("inventory.common.loading")
                    : t("inventory.issues.no_employees")
                }
                noResultsMessage={t("inventory.issues.no_employees_search")}
                clearLabel={t("inventory.common.clear")}
                error={fieldErrors.employee_id}
                disabled={saving || !houseId || formLoading}
                required
                single
                portal
              />

              <div>
                <label
                  htmlFor="issue-business-date"
                  className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5"
                >
                  {t("inventory.common.business_date")}
                  <span className="text-red-500"> *</span>
                </label>
                <input
                  id="issue-business-date"
                  type="date"
                  value={businessDate}
                  max={TODAY}
                  onChange={(event) => {
                    setBusinessDate(event.target.value);
                    setFieldErrors((current) => ({
                      ...current,
                      business_date: "",
                    }));
                  }}
                  disabled={saving}
                  className="w-full h-11 lg:h-9 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
                />
                {fieldErrors.business_date ? (
                  <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.business_date}
                  </p>
                ) : null}
              </div>

            </div>
          )}
        </section>

          <section className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 xl:col-start-3 xl:row-start-1 xl:row-span-2">
            <div className="mb-3">
              <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                {t("inventory.issues.employee_stock_title")}
              </h2>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {t("inventory.issues.employee_stock_desc")}
              </p>
            </div>

            {!employeeId ? (
              <div className="rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center dark:border-slate-700">
                <p className="text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.common.select_employee")}
                </p>
              </div>
            ) : employeeStockLoading ? (
              <div className="space-y-2 animate-pulse">
                {Array.from({ length: 3 }).map((_, index) => (
                  <div
                    key={index}
                    className="h-11 rounded-xl bg-gray-100 dark:bg-slate-800"
                  />
                ))}
              </div>
            ) : employeeStockError ? (
              <div className="rounded-xl border border-red-100 px-4 py-5 text-center dark:border-red-500/20">
                <p className="text-xs text-red-600 dark:text-red-400">
                  {t("inventory.issues.employee_stock_error")}
                </p>
                <button
                  type="button"
                  onClick={() => setEmployeeStockRetry((current) => current + 1)}
                  className="mt-2 min-h-11 cursor-pointer rounded-xl px-3 text-sm font-semibold text-primary-600 hover:bg-primary-50 dark:hover:bg-primary-500/10"
                >
                  {t("inventory.issues.employee_stock_retry")}
                </button>
              </div>
            ) : !employeeStock ||
              employeeStock.products.length === 0 ? (
              <div className="rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center dark:border-slate-700">
                <Package className="mx-auto h-8 w-8 text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.issues.employee_stock_empty")}
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
                <table className="w-full border-collapse text-sm">
                  <thead className="bg-gray-50 dark:bg-slate-800/60">
                    <tr>
                      <th className="border border-gray-200 px-2 py-2 text-left font-semibold text-gray-600 dark:border-slate-700 dark:text-gray-300">
                        {t("inventory.issues.employee_stock_product")}
                      </th>
                      <th className="border border-gray-200 px-2 py-2 text-right font-semibold text-gray-600 dark:border-slate-700 dark:text-gray-300">
                        {t("inventory.issues.employee_stock_qty")}
                      </th>
                      <th className="border border-gray-200 px-2 py-2 text-right font-semibold text-gray-600 dark:border-slate-700 dark:text-gray-300">
                        {t("inventory.issues.employee_stock_amount")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {employeeStock.products.map((product) => (
                      <tr key={product.product_id}>
                        <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                          <p className="font-medium text-gray-900 dark:text-gray-100">
                            {product.product_name || `#${product.product_id}`}
                          </p>
                          {product.product_code ? (
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {product.product_code}
                            </p>
                          ) : null}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right font-semibold tabular-nums text-gray-900 dark:border-slate-700 dark:text-gray-100">
                          {Number(product.good || 0).toLocaleString()}
                        </td>
                        <td className="border border-gray-200 px-2 py-1 text-right font-semibold tabular-nums text-gray-900 dark:border-slate-700 dark:text-gray-100">
                          {product.dd_lifting_price != null &&
                          Number(product.dd_lifting_price) > 0
                            ? formatAmount(
                                Number(product.good || 0) *
                                  Number(product.dd_lifting_price)
                              )
                            : t("inventory.issues.employee_stock_amount_unavailable")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50 dark:bg-slate-800/60">
                      <td className="border border-gray-200 px-2 py-2 font-bold text-gray-900 dark:border-slate-700 dark:text-gray-100">
                        {t("inventory.issues.employee_stock_total")}
                      </td>
                      <td className="border border-gray-200 px-2 py-2 text-right font-bold tabular-nums text-gray-900 dark:border-slate-700 dark:text-gray-100">
                        {employeeStockTotalQuantity.toLocaleString()}
                      </td>
                      <td className="border border-gray-200 px-2 py-2 text-right font-bold tabular-nums text-primary-700 dark:border-slate-700 dark:text-primary-300">
                        {formatAmount(employeeStockTotalAmount)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
            {employeeId && canViewITopUp ? (
              <div className="mt-3 grid grid-cols-1 gap-2">
                <div className="rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-slate-800/50">
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {t("inventory.issues.itopup_rso_balance")}
                  </p>
                  <p className="mt-0.5 text-sm font-bold text-gray-900 dark:text-gray-100">
                    {money(holderBalance)}
                  </p>
                </div>
              </div>
            ) : null}
          </section>

          {employeeId ? (
          <section className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 xl:col-span-2 xl:row-start-2">
            <div className="flex items-center gap-2 mb-3">
              <div className="w-8 h-8 rounded-lg bg-gray-100 dark:bg-slate-800 flex items-center justify-center shrink-0">
                <Package className="w-4 h-4 text-gray-500 dark:text-gray-400" />
              </div>
              <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                {t("inventory.issues.products_label")}
              </h2>
            </div>

          {/* One row: product, quantity, Add */}
          <div className="grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,1fr)_9rem_auto] md:items-start md:gap-3">
            <div ref={addProductRef}>
              <EntitySelector
                key={lines.length}
                label={t("inventory.issues.add_product")}
                items={productItems}
                selectedIds={draftProductId ? [draftProductId] : []}
                onChange={(ids) => {
                  setDraftProductId(ids[0] != null ? Number(ids[0]) : "");
                  setFieldErrors((current) => ({ ...current, lines: "" }));
                  if (ids[0] != null) {
                    // Let the selector finish closing, then move the caret to the
                    // quantity field so the next keystroke types the quantity.
                    window.setTimeout(() => draftQtyRef.current?.focus(), 0);
                  }
                }}
                placeholder={
                  !employeeId
                    ? t("inventory.common.select_employee")
                    : houseId
                      ? t("inventory.issues.products_placeholder")
                      : t("inventory.issues.select_house_first")
                }
                searchPlaceholder={t("inventory.issues.product_search")}
                emptyMessage={
                  formLoading
                    ? t("inventory.common.loading")
                    : t("inventory.issues.no_products")
                }
                noResultsMessage={t("inventory.issues.no_products_search")}
                clearLabel={t("inventory.common.clear")}
                error={fieldErrors.lines}
                disabled={saving || !houseId || !employeeId || formLoading}
                required
                single
                portal
              />
            </div>

            <div>
              <label
                htmlFor="issue-draft-qty"
                className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5"
              >
                {t("inventory.common.quantity")}
              </label>
              <input
                id="issue-draft-qty"
                ref={draftQtyRef}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={draftQuantity}
                onChange={(event) => {
                  setDraftQuantity(event.target.value);
                  setFieldErrors((current) => ({ ...current, draft_qty: "" }));
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    if (addDraftLine()) focusAddProduct();
                  }
                }}
                disabled={saving || !houseId || !employeeId || formLoading}
                placeholder={t("inventory.common.quantity")}
                className="w-full h-11 lg:h-9 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
              />
              {fieldErrors.draft_qty ? (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                  {fieldErrors.draft_qty}
                </p>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => {
                if (addDraftLine()) focusAddProduct();
              }}
              disabled={saving || !houseId || !employeeId || formLoading}
              className="inline-flex h-11 lg:h-9 w-full md:w-auto md:mt-[26px] items-center justify-center gap-1.5 rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              <Plus className="w-4 h-4" />
              {t("inventory.issues.add_button")}
            </button>
          </div>
          <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1.5">
            {t("inventory.issues.products_help")}
          </p>

          <div className="mt-3">
            {formLoading ? (
              <div className="space-y-2 animate-pulse">
                {Array.from({ length: 3 }).map((_, index) => (
                  <div
                    key={index}
                    className="rounded-xl border border-gray-100 dark:border-slate-800 p-3 space-y-2"
                  >
                    <div className="h-3 w-40 bg-gray-200 dark:bg-slate-700 rounded-md" />
                    <div className="h-11 bg-gray-100 dark:bg-slate-800 rounded-xl" />
                  </div>
                ))}
              </div>
            ) : lines.length === 0 ? (
              <div className="rounded-xl border border-dashed border-gray-200 dark:border-slate-700 p-5 sm:p-6 text-center">
                <Package className="w-8 h-8 mx-auto text-gray-300 dark:text-slate-600" />
                <p className="mt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {t("inventory.issues.products_empty")}
                </p>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.issues.products_empty_desc")}
                </p>
              </div>
            ) : (
              <>
                {/* Line-item table: shown at every width, scrolls inside the card on small screens */}
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] border-collapse text-sm">
                    <thead>
                      <tr className="bg-gray-50 dark:bg-slate-800/60">
                        <th
                          scope="col"
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-left font-semibold text-gray-600 dark:text-gray-300"
                        >
                          {t("inventory.common.product")}
                        </th>
                        <th
                          scope="col"
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-left font-semibold text-gray-600 dark:text-gray-300"
                        >
                          {t("inventory.issues.product_code")}
                        </th>
                        <th
                          scope="col"
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-semibold text-gray-600 dark:text-gray-300"
                        >
                          {t("inventory.issues.dd_lifting_price")}
                        </th>
                        <th
                          scope="col"
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-semibold text-gray-600 dark:text-gray-300"
                        >
                          {t("inventory.issues.current_stock")}
                        </th>
                        <th
                          scope="col"
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-semibold text-gray-600 dark:text-gray-300"
                        >
                          {t("inventory.common.quantity")}
                        </th>
                        <th
                          scope="col"
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-semibold text-gray-600 dark:text-gray-300"
                        >
                          {t("inventory.issues.amount")}
                        </th>
                        <th
                          scope="col"
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2"
                        >
                          <span className="sr-only">
                            {t("inventory.issues.row_actions")}
                          </span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map((line) => {
                        const errorKey = `qty_${line.product.id}`;
                        const quantity = parsedQuantity(line.quantity);
                        const ddPrice = Number(
                          line.product.dd_lifting_price ?? 0
                        );
                        const hasDdPrice = ddPrice > 0;
                        const lineAmount = quantity * ddPrice;

                        return (
                          <tr key={line.product.id}>
                            <td className="border border-gray-200 dark:border-slate-700 px-2 py-1">
                              <p className="font-medium text-gray-900 dark:text-gray-100">
                                {line.product.product_name}
                              </p>
                            </td>
                            <td className="border border-gray-200 dark:border-slate-700 px-2 py-1">
                              <span className="text-[11px] font-mono text-gray-500 dark:text-gray-400">
                                {line.product.product_code || "—"}
                              </span>
                            </td>
                            <td className="border border-gray-200 dark:border-slate-700 px-2 py-1 text-right tabular-nums text-gray-700 dark:text-gray-200">
                              {hasDdPrice ? (
                                formatAmount(ddPrice)
                              ) : (
                                <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                                  {t("inventory.issues.dd_price_not_set")}
                                </span>
                              )}
                            </td>
                            <td className="border border-gray-200 dark:border-slate-700 px-2 py-1 text-right tabular-nums text-gray-700 dark:text-gray-200">
                              {(line.product.available_qty ?? 0).toLocaleString()}
                            </td>
                            <td className="border border-gray-200 dark:border-slate-700 px-2 py-1 text-right tabular-nums text-gray-900 dark:text-gray-100">
                              {editingProductId === line.product.id ? (
                                <div className="flex items-center justify-end gap-1">
                                  <input
                                    type="number"
                                    min={1}
                                    step={1}
                                    inputMode="numeric"
                                    value={editQuantity}
                                    onChange={(event) => {
                                      setEditQuantity(event.target.value);
                                      setFieldErrors((current) => ({
                                        ...current,
                                        [errorKey]: "",
                                      }));
                                    }}
                                    onKeyDown={(event) => {
                                      if (event.key === "Enter") {
                                        event.preventDefault();
                                        saveEditLine(line);
                                      } else if (event.key === "Escape") {
                                        event.preventDefault();
                                        cancelEditLine(line.product.id);
                                      }
                                    }}
                                    disabled={saving}
                                    aria-label={t(
                                      "inventory.issues.edit_quantity"
                                    )}
                                    className="h-9 w-20 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 text-right text-sm tabular-nums outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => saveEditLine(line)}
                                    disabled={saving}
                                    title={t("inventory.common.save")}
                                    aria-label={t("inventory.common.save")}
                                    className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-500/10 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                                  >
                                    <Check className="w-4 h-4" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => cancelEditLine(line.product.id)}
                                    disabled={saving}
                                    title={t("inventory.common.cancel")}
                                    aria-label={t("inventory.common.cancel")}
                                    className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                                  >
                                    <X className="w-4 h-4" />
                                  </button>
                                </div>
                              ) : (
                                quantity.toLocaleString()
                              )}
                              {fieldErrors[errorKey] ? (
                                <p className="text-[11px] text-red-600 dark:text-red-400">
                                  {fieldErrors[errorKey]}
                                </p>
                              ) : null}
                            </td>
                            <td className="border border-gray-200 dark:border-slate-700 px-2 py-1 text-right font-semibold tabular-nums text-primary-700 dark:text-primary-300">
                              {hasDdPrice ? formatAmount(lineAmount) : "—"}
                            </td>
                            <td className="border border-gray-200 dark:border-slate-700 px-2 py-1 text-center">
                              <div className="flex items-center justify-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => startEditLine(line)}
                                  disabled={saving || editingProductId !== null}
                                  title={t("inventory.issues.edit_quantity")}
                                  aria-label={t("inventory.issues.edit_quantity")}
                                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                                >
                                  <Pencil className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => removeLine(line.product.id)}
                                  disabled={saving}
                                  title={t("inventory.issues.remove_product")}
                                  aria-label={t("inventory.issues.remove_product")}
                                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-gray-50 dark:bg-slate-800/60">
                        <td
                          colSpan={2}
                          className="border border-gray-200 dark:border-slate-700 px-2 py-2 font-bold text-gray-900 dark:text-gray-100"
                        >
                          {t("inventory.issues.total_row")}
                        </td>
                        <td className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-bold tabular-nums text-gray-900 dark:text-gray-100">
                          —
                        </td>
                        <td className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-bold tabular-nums text-gray-900 dark:text-gray-100">
                          —
                        </td>
                        <td className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-bold tabular-nums text-gray-900 dark:text-gray-100">
                          {totalQuantity.toLocaleString()}
                        </td>
                        <td className="border border-gray-200 dark:border-slate-700 px-2 py-2 text-right font-bold tabular-nums text-primary-700 dark:text-primary-300">
                          {formatAmount(totalAmount)}
                        </td>
                        <td className="border border-gray-200 dark:border-slate-700 px-2 py-2" />
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </>
            )}
          </div>

          {canITopUp ? (
            <div className="mt-4 border-t border-gray-100 pt-4 dark:border-slate-800">
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:items-start">
                {canViewITopUp ? (
                  <div className="rounded-xl border border-gray-200 p-3 dark:border-slate-700">
                    <div className="grid grid-cols-1 gap-3">
                      <div className="rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-slate-800/50">
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {t("inventory.issues.itopup_mother_available")}
                        </p>
                        <p className="mt-0.5 text-sm font-bold text-gray-900 dark:text-gray-100">
                          {money(motherBalance)}
                        </p>
                      </div>
                      <div className="rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-slate-800/50">
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {t("inventory.issues.itopup_rso_balance")}
                        </p>
                        <p className="mt-0.5 text-sm font-bold text-gray-900 dark:text-gray-100">
                          {money(holderBalance)}
                        </p>
                      </div>
                    </div>
                  </div>
                ) : null}

                <div
                  className={`rounded-xl border border-gray-200 p-3 dark:border-slate-700 ${
                    canViewITopUp ? "" : "lg:col-span-2"
                  }`}
                >
                  <label
                    htmlFor="issue-itopup-amount"
                    className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5"
                  >
                    {t("inventory.issues.itopup_amount")}
                  </label>
                  <input
                    id="issue-itopup-amount"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="0.01"
                    value={itopupAmount}
                    onChange={(event) => {
                      setItopupAmount(event.target.value);
                      setFieldErrors((current) => ({
                        ...current,
                        itopup_amount: "",
                      }));
                    }}
                    disabled={saving}
                    className={`${inputClass} h-11 cursor-text disabled:opacity-50`}
                  />
                  <FieldError error={fieldErrors.itopup_amount} />
                </div>
              </div>
            </div>
          ) : null}
        </section>
          ) : null}
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-3">
          <section className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 xl:col-span-2">
            <label
              htmlFor="issue-notes"
              className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5"
            >
              {t("inventory.common.notes")}
            </label>
            <textarea
              id="issue-notes"
              rows={3}
              maxLength={2000}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              disabled={saving}
              className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
            />
          </section>
        </div>

        <div className="flex flex-col gap-3">
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t("inventory.issues.amount_note")}
          </p>

          {formError ? (
            <div
              role="alert"
              className="rounded-xl border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-3 py-2.5 text-sm text-red-700 dark:text-red-300"
            >
              {formError}
            </div>
          ) : null}

          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
            <button
              type="button"
              onClick={() => router.push("/inventory/issues")}
              disabled={saving}
              className="min-h-11 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-semibold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              {t("inventory.common.cancel")}
            </button>
            <button
              type="submit"
              disabled={saving || bodyLoading || formLoading}
              className="min-h-11 inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              {saving
                ? t("inventory.common.saving")
                : t("inventory.common.submit")}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
