"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  ChevronRight,
  ClipboardList,
  Home,
  Loader2,
  PackageCheck,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
import { DatePicker } from "@/components/date-picker";
import {
  FieldError,
  inputClass,
  labelClass,
  money,
  selectClass,
} from "@/components/finance/ui";
import { apiError, houseHeaders } from "@/components/inventory/helpers";

const TODAY = new Date().toISOString().slice(0, 10);

interface RouteOption {
  id: number;
  code: string;
  name: string | null;
  visit_days: string[];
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
  routes: RouteOption[];
}

interface ProductOption {
  id: number;
  product_name: string;
  product_code?: string | null;
  category: string;
  mrp?: number;
  ret_lifting_price?: number;
  available_quantity?: number;
}

function employeeIdentifier(employee: EmployeeOption): string | null {
  const type = (employee.employee_type || "").toLowerCase();
  if (type === "rso") return employee.itop_number || employee.pool_number || null;
  if (type === "bp") return employee.pool_number || employee.itop_number || null;
  return employee.pool_number || employee.itop_number || null;
}

function employeeTypeLabel(type: string): string {
  const normalized = type.trim().toLowerCase();
  return normalized ? normalized.toUpperCase() : "";
}

function weekdayForDate(value: string): string | null {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
}

interface SaleLineDraft {
  key: string;
  product_id: string;
  quantity: string;
  unit_price: string;
  payment_status: string;
  /** Kept only so an edited line still renders if the product is no longer in
   * the employee's sellable list. */
  product_name?: string | null;
  product_code?: string | null;
}

/** Stable row identity so React and per-line errors survive reordering. */
function createLineKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `line-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function newLineDraft(): SaleLineDraft {
  return {
    key: createLineKey(),
    product_id: "",
    quantity: "",
    unit_price: "",
    payment_status: "cash",
  };
}

/** Whole units only; anything else previews as zero until the user fixes it. */
function parsedQuantity(raw: string): number {
  const quantity = Number(raw);
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 0;
}

/**
 * Money rounding must match backend `_money()` (Decimal ROUND_HALF_UP, 2dp).
 * We round the parsed number with a sign-aware epsilon to avoid binary float
 * artifacts (e.g. 149.95*3) while keeping half-up behavior for .005.
 */
function roundMoney(value: number | string): number {
  const n = typeof value === "number" ? value : Number(value || 0);
  if (!Number.isFinite(n)) return 0;
  const factor = 100;
  const sign = n < 0 ? -1 : 1;
  return (Math.round(Math.abs(n) * factor + 1e-8) / factor) * sign;
}

function lineAmount(line: SaleLineDraft): number {
  return parsedQuantity(line.quantity) * Number(line.unit_price || 0);
}

/**
 * Every sale line is priced at the retailer lifting price, never MRP. A
 * product imported without one falls back to MRP so a sale can never become
 * zero-valued silently.
 */
function retailerLiftingPrice(product: ProductOption | undefined): string {
  if (!product) return "";
  const lifting = Number(product.ret_lifting_price ?? 0);
  if (Number.isFinite(lifting) && lifting > 0) return String(lifting);
  const mrp = Number(product.mrp ?? 0);
  if (Number.isFinite(mrp) && mrp > 0) return String(mrp);
  return "";
}

/* Sale line-item table: shared cell styling so every row lines up exactly. */
const SALE_TABLE_HEAD_CLASS =
  "border border-gray-200 px-2 py-2 font-semibold text-gray-600 dark:border-slate-700 dark:text-gray-300";
const SALE_TABLE_CELL_CLASS =
  "border border-gray-200 px-2 py-1 align-middle dark:border-slate-700";
const SALE_TABLE_INPUT_CLASS =
  "h-11 w-full rounded-lg border border-gray-200 bg-white px-2 text-sm text-gray-900 outline-none focus:ring-2 focus:ring-primary-500 lg:h-9 dark:border-slate-800 dark:bg-slate-900 dark:text-gray-100";

export default function NewFieldSalePage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const editingId = searchParams.get("id");
  const { t } = useLanguage();
  const { hasPermission, selectedHouse, setSelectedHouse, user } = useAuth();
  const houseId = selectedHouse?.id;
  const canCreate = hasPermission("field_sales.create");
  const canEdit = hasPermission("field_sales.edit");
  const canSubmit = hasPermission("field_sales.submit");
  const canViewITopUp = hasPermission("itopup_balance.view");
  const canCreateITopUp = hasPermission("itopup_balance.create");

  const [loading, setLoading] = useState(true);
  const [productsLoading, setProductsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [saleType, setSaleType] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  // A counter sale has no employee: it draws from the house's own stock.
  const isCounterSale = saleType === "counter";
  const [businessDate, setBusinessDate] = useState(TODAY);
  const [routeCode, setRouteCode] = useState("");
  const [routeName, setRouteName] = useState("");
  const [lines, setLines] = useState<SaleLineDraft[]>([newLineDraft()]);
  const [lineErrors, setLineErrors] = useState<
    Record<string, Record<string, string>>
  >({});
  const [editingHasLines, setEditingHasLines] = useState(false);
  const [pendingHouseId, setPendingHouseId] = useState<number | null>(null);
  const [notes, setNotes] = useState("");
  const [itopupSold, setItopupSold] = useState("");
  const [holderITopUp, setHolderITopUp] = useState<number | null>(null);
  // Server-owned money rule; 2.75% is only the fallback before it loads.
  const [serviceChargeRate, setServiceChargeRate] = useState(0.0275);
  const hydratedSaleRef = useRef<string | null>(null);

  useEffect(() => {
    if (!houseId) {
      setLoading(false);
      setEmployees([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    axios
      .get("/v1/sales/employees", { headers: houseHeaders(houseId) })
      .then((employeeRes) => {
        if (cancelled) return;
        setEmployees(employeeRes.data?.data || []);
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(apiError(err, t("field_sales.common.error_generic")).message);
        setEmployees([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [houseId, t]);

  // The product picker only offers what the selected stock bucket can still
  // sell: an employee's bag, or the house's counter stock. The same data feeds
  // the database-backed current stock panel.
  const [stockRefreshTick, setStockRefreshTick] = useState(0);
  const [stockError, setStockError] = useState(false);
  const fetchProducts = useCallback(() => {
    if (!houseId || (!isCounterSale && !employeeId)) {
      setProducts([]);
      setProductsLoading(false);
      setStockError(false);
      return;
    }
    let cancelled = false;
    setProductsLoading(true);
    setStockError(false);
    axios
      .get("/v1/sales/products", {
        params: isCounterSale
          ? { stock_location: "house" }
          : { employee_id: Number(employeeId) },
        headers: houseHeaders(houseId),
      })
      .then((res) => {
        if (!cancelled) setProducts(res.data?.data || []);
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(apiError(err, t("field_sales.common.error_generic")).message);
        setProducts([]);
        setStockError(true);
      })
      .finally(() => {
        if (!cancelled) setProductsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [houseId, employeeId, isCounterSale, t]);

  useEffect(() => {
    return fetchProducts();
  }, [fetchProducts, stockRefreshTick]);

  // A sale line is always priced at the retailer lifting price, so a draft
  // hydrated with an older price is re-priced once the catalog arrives.
  useEffect(() => {
    if (!products.length) return;
    setLines((current) => {
      let changed = false;
      const next = current.map((line) => {
        if (!line.product_id) return line;
        const product = products.find(
          (item) => item.id === Number(line.product_id)
        );
        const price = retailerLiftingPrice(product);
        if (!price || price === line.unit_price) return line;
        changed = true;
        return { ...line, unit_price: price };
      });
      return changed ? next : current;
    });
  }, [products, lines]);

  useEffect(() => {
    if (!houseId || !canViewITopUp || isCounterSale || !employeeId) {
      setHolderITopUp(null);
      return;
    }
    let cancelled = false;
    axios
      .get("/v1/finance/itopup/balances", { headers: houseHeaders(houseId) })
      .then((res) => {
        if (cancelled) return;
        const holder = (res.data?.data || []).find(
          (row: { employee_id: number | null }) => row.employee_id === Number(employeeId)
        );
        setHolderITopUp(holder ? Number(holder.balance) : 0);
      })
      .catch(() => {
        if (!cancelled) setHolderITopUp(null);
      });
    return () => {
      cancelled = true;
    };
  }, [houseId, canViewITopUp, isCounterSale, employeeId]);

  useEffect(() => {
    if (!houseId) return;
    let cancelled = false;
    axios
      .get("/v1/sales/settings", { headers: houseHeaders(houseId) })
      .then((res) => {
        if (cancelled) return;
        const rate = Number(res.data?.data?.itopup_service_charge_rate);
        if (Number.isFinite(rate)) setServiceChargeRate(rate);
      })
      .catch(() => {
        if (!cancelled) setServiceChargeRate(0.0275);
      });
    return () => {
      cancelled = true;
    };
  }, [houseId]);

  useEffect(() => {
    if (!editingId || !houseId) return;
    // Re-running this effect (it depends on `t`) would overwrite whatever the
    // user has already typed, so hydrate each sale only once.
    const hydrateKey = `${editingId}:${houseId}`;
    if (hydratedSaleRef.current === hydrateKey) return;
    let cancelled = false;
    axios
      .get(`/v1/sales/${editingId}`, { headers: houseHeaders(houseId) })
      .then((res) => {
        if (cancelled) return;
        const sale = res.data?.data;
        if (!sale) return;
        const saleLines: SaleLineDraft[] = (sale.lines || []).map(
          (line: {
            product_id: number;
            product_name?: string | null;
            product_code?: string | null;
            quantity: number;
            unit_price: number;
            payment_status?: string;
          }) => ({
            key: createLineKey(),
            product_id: String(line.product_id),
            product_name: line.product_name ?? null,
            product_code: line.product_code ?? null,
            quantity: String(line.quantity),
            unit_price: String(line.unit_price),
            payment_status: line.payment_status || "cash",
          })
        );
        setEmployeeId(sale.employee_id ? String(sale.employee_id) : "");
        setSaleType(
          sale.employee_id
            ? (sale.employee_type || "other").toLowerCase()
            : "counter"
        );
        setBusinessDate(sale.business_date || TODAY);
        setRouteCode(sale.route || "");
        setEditingHasLines(saleLines.length > 0);
        setLines(saleLines.length ? saleLines : [newLineDraft()]);
        setLineErrors({});
        setNotes(sale.notes || "");
        setItopupSold(sale.itopup_sold ? String(sale.itopup_sold) : "");
        hydratedSaleRef.current = hydrateKey;
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(apiError(err, t("field_sales.common.error_generic")).message);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [editingId, houseId, t]);

  const typeOptions = useMemo(() => {
    const known = ["rso", "bp", "counter"];
    const discovered = Array.from(
      new Set(
        employees
          .map((employee) => (employee.employee_type || "").trim().toLowerCase())
          .filter((type) => type && type !== "unknown")
      )
    );
    return Array.from(new Set([...known, ...discovered]));
  }, [employees]);

  const filteredEmployees = useMemo(
    () =>
      saleType
        ? employees.filter(
            (employee) =>
              (employee.employee_type || "").trim().toLowerCase() === saleType
          )
        : [],
    [employees, saleType]
  );

  const selectedEmployee = useMemo(
    () =>
      filteredEmployees.find((employee) => employee.id === Number(employeeId)) ||
      null,
    [filteredEmployees, employeeId]
  );
  const isRsoEmployee =
    (selectedEmployee?.employee_type || "").trim().toLowerCase() === "rso";

  useEffect(() => {
    if (!selectedEmployee || !isRsoEmployee) {
      setRouteCode("");
      setRouteName("");
      return;
    }
    const weekday = weekdayForDate(businessDate);
    const routes = selectedEmployee.routes || [];
    const matching = weekday
      ? routes.find((route) =>
          (route.visit_days || []).some((day) => day.toLowerCase() === weekday)
        )
      : null;
    const route =
      matching ||
      (routes.length === 1 ? routes[0] : null);
    setRouteCode(route?.code || "");
    setRouteName(route?.name || "");
  }, [selectedEmployee, isRsoEmployee, businessDate]);

  const typeItems = useMemo(
    () =>
      typeOptions.map((type) => ({
        id: type,
        label: type === "counter" ? t("field_sales.common.counter") : employeeTypeLabel(type),
      })),
    [typeOptions, t]
  );

  const employeeItems = useMemo(
    () =>
      filteredEmployees.map((employee) => ({
        id: employee.id,
        label: employee.employee_name || employee.dms_code || `#${employee.id}`,
        sublabel: [employee.dms_code, employeeIdentifier(employee)]
          .filter(Boolean)
          .join(" · "),
      })),
    [filteredEmployees]
  );

  const productItems = useMemo(
    () =>
      products.map((product) => ({
        id: product.id,
        label: product.product_name,
        sublabel: [
          product.product_code,
          product.category,
          product.available_quantity != null
            ? t("field_sales.common.available_quantity", {
                count: product.available_quantity,
              })
            : null,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    [products, t]
  );

  // Amount uses the same retailer lifting price as the sale lines, so the
  // panel's stock value matches what the selected bucket can actually sell for.
  const stockSummary = useMemo(() => {
    let totalUnits = 0;
    let totalAmount = 0;
    const amountByProduct: Record<number, number | null> = {};
    products.forEach((product) => {
      const quantity = Number(product.available_quantity ?? 0);
      totalUnits += quantity;
      const price = retailerLiftingPrice(product);
      const amount = price
        ? roundMoney(quantity * Number(price))
        : null;
      amountByProduct[product.id] = amount;
      if (amount != null) totalAmount += amount;
    });
    return {
      totalUnits,
      totalAmount: roundMoney(totalAmount),
      amountByProduct,
    };
  }, [products]);

  const draftQtyByProduct = useMemo(() => {
    const quantities: Record<number, number> = {};
    lines.forEach((line) => {
      const productId = Number(line.product_id);
      const quantity = parsedQuantity(line.quantity);
      if (!productId || quantity <= 0) return;
      quantities[productId] = (quantities[productId] || 0) + quantity;
    });
    return quantities;
  }, [lines]);

  const houseItems = useMemo(
    () =>
      [...(user?.houses ?? [])]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((house) => ({
          id: house.id,
          label: house.name,
          sublabel: house.code,
        })),
    [user?.houses]
  );

  const paymentItems = useMemo(
    () =>
      ["cash", "due", "partial", "other"].map((status) => ({
        id: status,
        label: t(`field_sales.payment.${status}`),
      })),
    [t]
  );

  const totalQuantity = useMemo(
    () => lines.reduce((sum, line) => sum + parsedQuantity(line.quantity), 0),
    [lines]
  );

  const totalAmount = useMemo(
    () => lines.reduce((sum, line) => sum + lineAmount(line), 0),
    [lines]
  );

  /**
   * The backend settles iTopUp as `balance - sold`, so the returned amount is
   * derived. It stays empty until an iTopUp sold amount is entered: a
   * product-only sale must never settle the holder's whole balance back to the
   * mother SIM.
   */
  const itopupSoldValue = isCounterSale ? 0 : Number(itopupSold || 0);
  const itopupSoldMoney = roundMoney(itopupSoldValue);
  const derivedItopupReturned =
    holderITopUp == null || itopupSoldMoney <= 0
      ? ""
      : Math.max(roundMoney(holderITopUp) - itopupSoldMoney, 0).toFixed(2);
  const itopupBalanceExhausted =
    canCreateITopUp && !isCounterSale && holderITopUp != null && holderITopUp <= 0;

  // A holder can run out of balance while the form is open (employee switch,
  // house switch or an edit of an older sale). Never keep a stale amount that
  // the backend would have to refuse.
  useEffect(() => {
    if (!itopupBalanceExhausted) return;
    setItopupSold("");
    setFieldErrors((current) => ({ ...current, itopup_sold: "" }));
  }, [itopupBalanceExhausted]);

  /**
   * The collected cash follows the business rule:
   * products total + iTopUp sold after the service charge.
   * The service charge applies to iTopUp sold only; product lines already use
   * the retailer lifting price and are never charged again.
   * Rounding mirrors backend `_money()` / `_itopup_net()` (ROUND_HALF_UP, 2dp)
   * so the submitted paid amount matches the server-side collectable limit.
   */
  const derivedPaidAmount = useMemo(() => {
    const roundedSold = roundMoney(itopupSoldValue);
    const itopupNet = roundedSold > 0 ? roundMoney(roundedSold * (1 - serviceChargeRate)) : 0;
    return roundMoney(roundMoney(totalAmount) + itopupNet);
  }, [totalAmount, itopupSoldValue, serviceChargeRate]);

  // Switching house invalidates the employee, every product line and the iTopUp
  // holder, because all of them are scoped to the previous house.
  const handleHouseChange = async (ids: (string | number)[]) => {
    const nextId = ids[0] != null ? Number(ids[0]) : null;
    if (!nextId || nextId === houseId || editingId) return;
    setPendingHouseId(nextId);
    try {
      await setSelectedHouse(nextId);
      setSaleType("");
      setEmployeeId("");
      setLines([newLineDraft()]);
      setLineErrors({});
      setFieldErrors({});
      setFormError(null);
      setItopupSold("");
      setHolderITopUp(null);
    } catch (err) {
      toast.error(apiError(err, t("common.house_switcher_error")).message);
    } finally {
      setPendingHouseId(null);
    }
  };

  const updateLine = (lineKey: string, patch: Partial<SaleLineDraft>) => {
    setLines((current) =>
      current.map((line) => (line.key === lineKey ? { ...line, ...patch } : line))
    );
    setLineErrors((current) => {
      if (!current[lineKey]) return current;
      const next = { ...current };
      delete next[lineKey];
      return next;
    });
    setFieldErrors((current) =>
      current.items ? { ...current, items: "" } : current
    );
  };

  const addLine = () => {
    setLines((current) => [...current, newLineDraft()]);
    setFieldErrors((current) =>
      current.items ? { ...current, items: "" } : current
    );
  };

  const removeLine = (lineKey: string) => {
    setLines((current) =>
      current.length === 1
        ? current
        : current.filter((line) => line.key !== lineKey)
    );
    setLineErrors((current) => {
      if (!current[lineKey]) return current;
      const next = { ...current };
      delete next[lineKey];
      return next;
    });
    setFieldErrors((current) =>
      current.items ? { ...current, items: "" } : current
    );
  };

  if (!editingId && !canCreate) return <AccessDenied />;
  if (editingId && !canEdit) return <AccessDenied />;

  const submitForm = async (submit: boolean) => {
    setFormError(null);
    const errors: Record<string, string> = {};
    if (!saleType) errors.sale_type = t("field_sales.common.required_field");
    if (!isCounterSale && !employeeId) {
      errors.employee_id = t("field_sales.common.required_field");
    }
    if (!businessDate) errors.business_date = t("field_sales.common.required_field");
    if (isRsoEmployee && !routeCode) {
      errors.route = t("field_sales.common.route_not_found");
    }

    // Validate every filled line on its own so the message lands under the
    // exact row that needs fixing.
    const filledLines = lines.filter((line) => line.product_id);
    const nextLineErrors: Record<string, Record<string, string>> = {};
    filledLines.forEach((line) => {
      const lineError: Record<string, string> = {};
      if (parsedQuantity(line.quantity) <= 0) {
        lineError.quantity = t("inventory.common.invalid_quantity");
      }
      const available = products.find(
        (product) => product.id === Number(line.product_id)
      )?.available_quantity;
      if (
        parsedQuantity(line.quantity) > 0 &&
        available != null &&
        parsedQuantity(line.quantity) > available
      ) {
        lineError.quantity = t("field_sales.common.insufficient_stock", {
          available,
        });
      }
      if (!line.unit_price || Number(line.unit_price) <= 0) {
        lineError.unit_price = t("field_sales.common.required_field");
      }
      if (Object.keys(lineError).length) nextLineErrors[line.key] = lineError;
    });

    if (
      canCreateITopUp &&
      !isCounterSale &&
      holderITopUp != null &&
      itopupSoldValue > holderITopUp
    ) {
      errors.itopup_sold = t("field_sales.common.itopup_exceeds", {
        available: money(holderITopUp),
      });
    }

    const hasItopup =
      canCreateITopUp &&
      !isCounterSale &&
      (itopupSoldValue > 0 || Number(derivedItopupReturned || 0) > 0);
    if (!filledLines.length) {
      if (editingHasLines) {
        errors.items = t("field_sales.common.line_required_edit");
      } else if (!hasItopup) {
        errors.items = t("field_sales.common.line_required");
      }
    }

    if (Object.keys(errors).length || Object.keys(nextLineErrors).length) {
      setFieldErrors(errors);
      setLineErrors(nextLineErrors);
      return;
    }

    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        employee_id: isCounterSale ? null : Number(employeeId),
        route: isRsoEmployee ? routeCode || null : null,
        business_date: businessDate,
        paid_amount: derivedPaidAmount,
        notes: notes.trim() || null,
        submit,
      };
      // Only send the iTopUp block when the user may settle iTopUp; otherwise an
      // unrelated edit (e.g. a note) would zero a value they cannot see.
      // Counter sales have no iTopUp holder.
      if (canCreateITopUp && !isCounterSale) {
        payload.itopup_sold = roundMoney(itopupSoldValue);
        payload.itopup_returned = Number(derivedItopupReturned || 0);
      }
      // `items` is omitted when no line is filled: creation then relies on the
      // iTopUp amount, and an update keeps the existing lines instead of
      // tripping the API's min_length=1 rule.
      if (filledLines.length) {
        payload.items = filledLines.map((line) => ({
          product_id: Number(line.product_id),
          quantity: parsedQuantity(line.quantity),
          unit_price: Number(line.unit_price || 0),
          payment_status: line.payment_status,
        }));
      }
      if (editingId) {
        await axios.patch(`/v1/sales/${editingId}`, payload, {
          headers: houseHeaders(houseId),
        });
      } else {
        await axios.post("/v1/sales", payload, {
          headers: houseHeaders(houseId),
        });
      }
      toast.success(
        submit
          ? t("field_sales.common.submitted_toast")
          : t("field_sales.common.created_toast")
      );
      router.push("/sales");
    } catch (err) {
      const { message, fields } = apiError(
        err,
        t("field_sales.common.error_generic")
      );
      setFormError(message);
      // Line-level API errors stay in the banner: the response cannot say which
      // row failed, so guessing would point the user at the wrong field.
      if (fields) {
        const topLevel = Object.fromEntries(
          Object.entries(fields).filter(
            ([key]) =>
              !key.startsWith("items") &&
              !["product_id", "quantity", "unit_price"].includes(key)
          )
        );
        setFieldErrors(topLevel);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full min-w-0 space-y-3 pb-12 sm:space-y-6">
      <header className="border-b border-gray-200 pb-4 dark:border-slate-800">
        <nav
          aria-label={t("field_sales.common.breadcrumb_label")}
          className="-mt-2 mb-4 text-[13px]"
        >
          <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
            <li>
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 transition-colors hover:text-gray-700 dark:hover:text-gray-200"
              >
                <Home aria-hidden="true" className="size-4" />
                {t("field_sales.common.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </li>
            <li>{t("nav.field_sales")}</li>
            <li aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </li>
            <li>
              <Link
                href="/sales"
                className="transition-colors hover:text-gray-700 dark:hover:text-gray-200"
              >
                {t("field_sales.daily.title")}
              </Link>
            </li>
            <li aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
              {editingId
                ? t("field_sales.daily.edit_title")
                : t("field_sales.daily.create_title")}
            </li>
          </ol>
        </nav>

        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              <ClipboardList aria-hidden="true" className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 sm:text-2xl">
                  {editingId
                    ? t("field_sales.daily.edit_title")
                    : t("field_sales.daily.create_title")}
                </h1>
                <PageGuideModal pageKey="field_sales.daily" />
              </div>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {editingId
                  ? t("field_sales.daily.edit_desc")
                  : t("field_sales.daily.create_desc")}
              </p>
            </div>
          </div>

          <Link
            href="/sales"
            title={t("field_sales.common.back_to_sales")}
            aria-label={t("field_sales.common.back_to_sales")}
            className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-gray-200 px-3 py-2 text-sm font-semibold text-gray-600 transition-colors hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800 cursor-pointer"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">
              {t("field_sales.common.back_to_sales")}
            </span>
          </Link>
        </div>
      </header>

      {!houseId ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
          {t("field_sales.common.require_house")}
        </div>
      ) : (
        <div
          className={
            isCounterSale
              ? "grid grid-cols-1"
              : "grid grid-cols-1 items-start gap-4 xl:grid-cols-3"
          }
        >
          <div
            className={`min-w-0 rounded-2xl border border-gray-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-slate-900${
              isCounterSale ? "" : " xl:col-span-2"
            }`}
          >
            {loading ? (
              <div className="space-y-4 animate-pulse" aria-hidden="true">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {Array.from({ length: 2 }).map((_, index) => (
                  <div key={index} className="space-y-2">
                    <div className="h-3 w-24 rounded-md bg-gray-200 dark:bg-slate-700" />
                    <div className="h-11 rounded-xl bg-gray-100 dark:bg-slate-800" />
                  </div>
                ))}
                <div className="space-y-2 md:col-span-2">
                  <div className="h-3 w-24 rounded-md bg-gray-200 dark:bg-slate-700" />
                  <div className="h-11 rounded-xl bg-gray-100 dark:bg-slate-800" />
                </div>
              </div>
              <div className="space-y-2 rounded-2xl border border-gray-100 p-3 dark:border-slate-800 sm:p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="h-4 w-24 rounded-md bg-gray-200 dark:bg-slate-700" />
                  <div className="h-9 w-28 rounded-xl bg-gray-100 dark:bg-slate-800" />
                </div>
                <div className="h-9 rounded-lg bg-gray-100 dark:bg-slate-800" />
                {Array.from({ length: 2 }).map((_, index) => (
                  <div key={index} className="grid grid-cols-12 gap-2">
                    <div className="col-span-4 h-11 rounded-lg bg-gray-100 dark:bg-slate-800 lg:h-9" />
                    <div className="col-span-2 h-11 rounded-lg bg-gray-100 dark:bg-slate-800 lg:h-9" />
                    <div className="col-span-2 h-11 rounded-lg bg-gray-100 dark:bg-slate-800 lg:h-9" />
                    <div className="col-span-2 h-11 rounded-lg bg-gray-100 dark:bg-slate-800 lg:h-9" />
                    <div className="col-span-1 h-11 rounded-lg bg-gray-100 dark:bg-slate-800 lg:h-9" />
                    <div className="col-span-1 h-11 rounded-lg bg-gray-100 dark:bg-slate-800 lg:h-9" />
                  </div>
                ))}
                <div className="h-9 rounded-lg bg-gray-200 dark:bg-slate-700" />
                <div className="h-16 w-full rounded-xl bg-gray-100 dark:bg-slate-800 sm:max-w-64" />
              </div>
              {canCreateITopUp && !isCounterSale ? (
                <div className="space-y-3 rounded-2xl border border-gray-100 p-4 dark:border-slate-800">
                  <div className="h-4 w-32 rounded-md bg-gray-200 dark:bg-slate-700" />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="h-16 rounded-xl bg-gray-100 dark:bg-slate-800" />
                    <div className="h-16 rounded-xl bg-gray-100 dark:bg-slate-800" />
                  </div>
                </div>
              ) : null}
              <div className="flex justify-end gap-2">
                <div className="h-11 w-28 rounded-xl bg-gray-100 dark:bg-slate-800" />
                <div className="h-11 w-32 rounded-xl bg-gray-200 dark:bg-slate-700" />
              </div>
            </div>
          ) : (
            <>
              {formError ? (
                <p className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-400">
                  {formError}
                </p>
              ) : null}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <EntitySelector
              label={t("field_sales.common.house")}
              items={houseItems}
              selectedIds={houseId ? [houseId] : []}
              onChange={handleHouseChange}
              placeholder={t("field_sales.common.select_house")}
              searchPlaceholder={t("field_sales.common.search_houses")}
              emptyMessage={t("field_sales.common.no_houses")}
              noResultsMessage={t("field_sales.common.no_houses")}
              clearLabel={t("common.clear")}
              selectedLabel={t("common.selected")}
              single
              required
              error={fieldErrors.house}
              disabled={
                Boolean(editingId) || pendingHouseId !== null || loading || saving
              }
            />

            <div>
              <DatePicker
                label={t("field_sales.common.business_date")}
                value={businessDate || null}
                onChange={(value) => {
                  setBusinessDate(value ?? "");
                  setFieldErrors((current) => ({
                    ...current,
                    business_date: "",
                    route: "",
                  }));
                }}
                max={TODAY}
                disabled={saving}
              />
              <FieldError error={fieldErrors.business_date} />
            </div>

            <div>
              <label className={labelClass} htmlFor="sale-type">
                {t("field_sales.common.employee_type")}
              </label>
              <select
                id="sale-type"
                value={saleType}
                onChange={(event) => {
                  setSaleType(event.target.value);
                  setEmployeeId("");
                  setRouteCode("");
                  setRouteName("");
                  setItopupSold("");
                  // Every stock bucket holds different quantities, so the
                  // previous product lines cannot carry over.
                  setLines([newLineDraft()]);
                  setLineErrors({});
                  setFieldErrors((current) => ({
                    ...current,
                    sale_type: "",
                    employee_id: "",
                    route: "",
                  }));
                }}
                required
                disabled={loading || saving}
                className={selectClass}
              >
                <option value="">
                  {t("field_sales.common.select_employee_type")}
                </option>
                {typeItems.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              <FieldError error={fieldErrors.sale_type} />
            </div>

            {!isCounterSale ? (
              <EntitySelector
                label={t("field_sales.common.employee")}
                items={employeeItems}
                selectedIds={employeeId ? [Number(employeeId)] : []}
                onChange={(ids) => {
                  setEmployeeId(ids[0] != null ? String(ids[0]) : "");
                  setRouteCode("");
                  setRouteName("");
                  // The iTopUp balance belongs to one holder, so a different
                  // employee must not inherit the previous sold amount.
                  setItopupSold("");
                  // Product availability is per employee; old lines would point
                  // at products this employee may not hold.
                  setLines([newLineDraft()]);
                  setLineErrors({});
                  setFieldErrors((current) => ({
                    ...current,
                    employee_id: "",
                    route: "",
                    itopup_sold: "",
                  }));
                }}
                placeholder={
                  saleType
                    ? t("field_sales.common.select_employee")
                    : t("field_sales.common.select_employee_type_first")
                }
                searchPlaceholder={t("field_sales.common.select_employee")}
                emptyMessage={t("field_sales.common.no_employees")}
                noResultsMessage={t("field_sales.common.no_employees")}
                clearLabel={t("common.clear")}
                selectedLabel={t("common.selected")}
                single
                required
                error={fieldErrors.employee_id}
                disabled={loading || saving || !saleType}
              />
            ) : null}

            {isRsoEmployee ? (
              <div className="md:col-span-2">
                <label className={labelClass} htmlFor="sale-route">
                  {t("field_sales.common.route")}
                </label>
                <input
                  id="sale-route"
                  value={
                    routeCode
                      ? [routeCode, routeName].filter(Boolean).join(" · ")
                      : ""
                  }
                  readOnly
                  aria-readonly="true"
                  aria-required="true"
                  placeholder={t("field_sales.common.route_auto_placeholder")}
                  className={`${inputClass} min-h-11 cursor-not-allowed bg-gray-50 text-gray-700 dark:bg-slate-800/40 dark:text-gray-200`}
                />
                <FieldError error={fieldErrors.route} />
              </div>
            ) : null}

            <section className="rounded-2xl border border-gray-100 p-3 md:col-span-2 sm:p-4 dark:border-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                  {t("field_sales.common.products_title")}
                </h2>
                <button
                  type="button"
                  onClick={addLine}
                  disabled={loading || saving}
                  className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-gray-200 px-3 py-2 text-sm font-semibold text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800"
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {t("field_sales.common.add_product")}
                </button>
              </div>

              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[760px] border-collapse text-sm">
                  <thead>
                    <tr className="bg-gray-50 dark:bg-slate-800/60">
                      <th
                        scope="col"
                        className={`${SALE_TABLE_HEAD_CLASS} text-left`}
                      >
                        {t("field_sales.common.product")}
                      </th>
                      <th
                        scope="col"
                        className={`${SALE_TABLE_HEAD_CLASS} w-24 text-right`}
                      >
                        {t("field_sales.common.quantity")}
                      </th>
                      <th
                        scope="col"
                        className={`${SALE_TABLE_HEAD_CLASS} w-32 text-right`}
                      >
                        {t("field_sales.common.unit_price")}
                      </th>
                      <th
                        scope="col"
                        className={`${SALE_TABLE_HEAD_CLASS} w-32 text-right`}
                      >
                        {t("field_sales.common.amount")}
                      </th>
                      <th
                        scope="col"
                        className={`${SALE_TABLE_HEAD_CLASS} w-36 text-left`}
                      >
                        {t("field_sales.common.payment_status")}
                      </th>
                      <th scope="col" className={`${SALE_TABLE_HEAD_CLASS} w-16`}>
                        <span className="sr-only">
                          {t("field_sales.common.remove_product")}
                        </span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line) => {
                      // A product can only be sold once per sale, so every row
                      // hides the products already picked by the other rows.
                      const takenByOtherLines = lines
                        .filter(
                          (item) => item.key !== line.key && item.product_id
                        )
                        .map((item) => String(item.product_id));
                      const lineProductItems = productItems.filter(
                        (item) => !takenByOtherLines.includes(String(item.id))
                      );
                      // An edited line can reference a product this employee
                      // no longer holds; keep it visible so the sale is not
                      // silently emptied.
                      if (line.product_id) {
                        const selectedId = Number(line.product_id);
                        if (
                          !lineProductItems.some((item) => item.id === selectedId)
                        ) {
                          lineProductItems.unshift({
                            id: selectedId,
                            label: line.product_name || `#${selectedId}`,
                            sublabel: line.product_code || "",
                          });
                        }
                      }
                      const availableQuantity = products.find(
                        (product) => product.id === Number(line.product_id)
                      )?.available_quantity;
                      const lineError = lineErrors[line.key] || {};
                      return (
                        <tr key={line.key}>
                          <td className={SALE_TABLE_CELL_CLASS}>
                            <EntitySelector
                              label={t("field_sales.common.product")}
                              items={lineProductItems}
                              selectedIds={
                                line.product_id ? [Number(line.product_id)] : []
                              }
                              onChange={(ids) => {
                                const nextId =
                                  ids[0] != null ? String(ids[0]) : "";
                                const product = products.find(
                                  (item) => item.id === Number(nextId)
                                );
                                updateLine(line.key, {
                                  product_id: nextId,
                                  product_name: null,
                                  product_code: null,
                                  unit_price: retailerLiftingPrice(product),
                                });
                              }}
                              placeholder={
                                isCounterSale || employeeId
                                  ? t("field_sales.common.select_product")
                                  : t("field_sales.common.select_employee_first")
                              }
                              searchPlaceholder={t(
                                "field_sales.common.select_product"
                              )}
                              emptyMessage={
                                isCounterSale || employeeId
                                  ? t("field_sales.common.no_products")
                                  : t("field_sales.common.select_employee_first")
                              }
                              noResultsMessage={t(
                                "field_sales.common.no_products"
                              )}
                              clearLabel={t("common.clear")}
                              selectedLabel={t("common.selected")}
                              single
                              error={lineError.product_id}
                              disabled={
                                loading ||
                                saving ||
                                productsLoading ||
                                (!isCounterSale && !employeeId)
                              }
                              hideLabel
                              portal
                            />
                          </td>

                          <td className={SALE_TABLE_CELL_CLASS}>
                            <input
                              type="number"
                              min={1}
                              max={
                                availableQuantity != null &&
                                availableQuantity > 0
                                  ? availableQuantity
                                  : undefined
                              }
                              step={1}
                              inputMode="numeric"
                              aria-label={t("field_sales.common.quantity")}
                              value={line.quantity}
                              onChange={(event) =>
                                updateLine(line.key, {
                                  quantity: event.target.value,
                                })
                              }
                              className={`${SALE_TABLE_INPUT_CLASS} text-right`}
                            />
                            <FieldError error={lineError.quantity} />
                          </td>

                          <td className={SALE_TABLE_CELL_CLASS}>
                            <input
                              type="number"
                              aria-label={t("field_sales.common.unit_price")}
                              value={line.unit_price}
                              readOnly
                              aria-readonly="true"
                              tabIndex={-1}
                              placeholder="—"
                              className={`${SALE_TABLE_INPUT_CLASS} cursor-not-allowed bg-gray-100 text-right font-semibold dark:bg-slate-800/60`}
                            />
                            <FieldError error={lineError.unit_price} />
                          </td>

                          <td className={SALE_TABLE_CELL_CLASS}>
                            <p className="flex h-11 items-center justify-end rounded-lg bg-gray-100 px-2 font-semibold text-gray-900 lg:h-9 dark:bg-slate-800/60 dark:text-gray-100">
                              {money(lineAmount(line))}
                            </p>
                          </td>

                          <td className={SALE_TABLE_CELL_CLASS}>
                            <select
                              aria-label={t("field_sales.common.payment_status")}
                              value={line.payment_status}
                              onChange={(event) =>
                                updateLine(line.key, {
                                  payment_status: event.target.value,
                                })
                              }
                              disabled={loading || saving}
                              className={`${SALE_TABLE_INPUT_CLASS} cursor-pointer disabled:cursor-not-allowed`}
                            >
                              {paymentItems.map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.label}
                                </option>
                              ))}
                            </select>
                          </td>

                          <td className={`${SALE_TABLE_CELL_CLASS} text-center`}>
                            <button
                              type="button"
                              onClick={() => removeLine(line.key)}
                              disabled={saving || lines.length === 1}
                              title={t("field_sales.common.remove_product")}
                              aria-label={t("field_sales.common.remove_product")}
                              className="inline-flex size-11 cursor-pointer items-center justify-center rounded-lg border border-gray-200 text-gray-500 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 lg:size-9 dark:border-slate-700 dark:text-gray-400 dark:hover:bg-slate-800"
                            >
                              <Trash2 className="size-4" aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50 font-semibold dark:bg-slate-800/60">
                      <td className={`${SALE_TABLE_CELL_CLASS} text-left`}>
                        {t("field_sales.common.total")}
                      </td>
                      <td className={`${SALE_TABLE_CELL_CLASS} text-right`}>
                        {totalQuantity}
                      </td>
                      <td className={SALE_TABLE_CELL_CLASS} />
                      <td className={`${SALE_TABLE_CELL_CLASS} text-right`}>
                        {money(totalAmount)}
                      </td>
                      <td className={SALE_TABLE_CELL_CLASS} />
                      <td className={SALE_TABLE_CELL_CLASS} />
                    </tr>
                  </tfoot>
                </table>
              </div>
              <FieldError error={fieldErrors.items} />

              {/* Money flow below the table: the iTopUp sold for the holder,
                  its current balance, the amount going back to the mother
                  SIM, then the cash the house collects. */}
              <div className="mt-4 grid grid-cols-1 gap-3 border-t border-gray-100 pt-3 sm:max-w-sm dark:border-slate-800">
                {canCreateITopUp && !isCounterSale ? (
                  <div>
                    <label className={labelClass} htmlFor="sale-itopup-sold">
                      {t("field_sales.common.itopup_sold")}
                    </label>
                    <input
                      id="sale-itopup-sold"
                      type="number"
                      min={0}
                      step="0.01"
                      value={itopupSold}
                      onChange={(event) => {
                        setItopupSold(event.target.value);
                        setFieldErrors((current) => ({
                          ...current,
                          itopup_sold: "",
                        }));
                      }}
                      disabled={itopupBalanceExhausted || saving}
                      aria-describedby={
                        canViewITopUp ? "sale-itopup-sold-hint" : undefined
                      }
                      className={`${inputClass} min-h-11 disabled:cursor-not-allowed disabled:bg-gray-100 dark:disabled:bg-slate-800/60`}
                    />
                    <FieldError error={fieldErrors.itopup_sold} />
                    {canViewITopUp ? (
                      <p
                        id="sale-itopup-sold-hint"
                        className="mt-1 text-xs text-gray-500 dark:text-gray-400"
                      >
                        {t("field_sales.common.itopup_balance")}:{" "}
                        <span className="font-semibold text-gray-700 dark:text-gray-200">
                          {holderITopUp == null ? "—" : money(holderITopUp)}
                        </span>
                        {itopupBalanceExhausted ? (
                          <span className="block text-red-600 dark:text-red-400">
                            {t("field_sales.common.itopup_no_balance")}
                          </span>
                        ) : null}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {canCreateITopUp && !isCounterSale ? (
                  <div>
                    <label className={labelClass} htmlFor="sale-itopup-returned">
                      {t("field_sales.common.itopup_returned")}
                    </label>
                    <input
                      id="sale-itopup-returned"
                      value={derivedItopupReturned}
                      readOnly
                      aria-readonly="true"
                      tabIndex={-1}
                      placeholder="—"
                      className={`${inputClass} min-h-11 cursor-not-allowed bg-gray-100 text-right font-semibold dark:bg-slate-800/60`}
                    />
                    <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                      {t("field_sales.common.itopup_auto_hint")}
                    </p>
                  </div>
                ) : null}

                <div>
                  <label className={labelClass} htmlFor="sale-paid-amount">
                    {t("field_sales.common.paid_amount")}
                  </label>
                  <input
                    id="sale-paid-amount"
                    value={derivedPaidAmount.toFixed(2)}
                    readOnly
                    aria-readonly="true"
                    tabIndex={-1}
                    className={`${inputClass} min-h-11 cursor-not-allowed bg-gray-100 text-right font-semibold dark:bg-slate-800/60`}
                  />
                  <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                    {t("field_sales.common.paid_amount_hint", {
                      rate: serviceChargeRate * 100,
                    })}
                  </p>
                  <FieldError error={fieldErrors.paid_amount} />
                </div>
              </div>
            </section>

            <div className="md:col-span-2">
              <label className={labelClass} htmlFor="sale-notes">
                {t("field_sales.common.notes")}
              </label>
              <textarea
                id="sale-notes"
                rows={3}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                className={inputClass}
              />
            </div>
          </div>

          <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Link
              href="/sales"
              className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-xl border border-gray-200 px-4 py-2 text-sm font-semibold dark:border-slate-700"
            >
              {t("field_sales.common.cancel")}
            </Link>
            <button
              type="button"
              disabled={saving}
              onClick={() => submitForm(false)}
              className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-xl border border-gray-200 px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700"
            >
              {t("field_sales.common.save_draft")}
            </button>
            {canSubmit ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => submitForm(true)}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 py-2 text-sm font-bold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {t("field_sales.common.submit_now")}
              </button>
            ) : null}
          </div>
            </>
          )}
          </div>

          {!isCounterSale ? (
            <aside
              aria-label={t("field_sales.common.employee_stock_title")}
              className="flex min-w-0 flex-col rounded-2xl border border-gray-200 bg-white p-4 sm:p-6 xl:sticky xl:top-20 xl:max-h-[calc(100vh-6rem)] dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-start gap-2.5">
                  <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
                    <PackageCheck aria-hidden="true" className="size-5" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                      {t("field_sales.common.employee_stock_title")}
                    </h2>
                    <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">
                      {selectedEmployee
                        ? [
                            selectedEmployee.employee_name ||
                              selectedEmployee.dms_code,
                            employeeIdentifier(selectedEmployee),
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : t("field_sales.common.employee_stock_desc")}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setStockRefreshTick((tick) => tick + 1)}
                  disabled={!employeeId || productsLoading || saving}
                  title={t("field_sales.common.refresh")}
                  aria-label={t("field_sales.common.refresh")}
                  className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-gray-200 text-gray-600 transition-colors hover:bg-gray-50 focus-visible:ring-2 focus-visible:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`size-4 ${productsLoading ? "animate-spin" : ""}`}
                  />
                </button>
              </div>

              {loading || (employeeId && productsLoading) ? (
                <div className="mt-4 flex-1 space-y-3 animate-pulse" aria-hidden="true">
                  <div className="grid grid-cols-2 gap-2">
                    <div className="h-14 rounded-xl bg-gray-100 dark:bg-slate-800" />
                    <div className="h-14 rounded-xl bg-gray-100 dark:bg-slate-800" />
                    <div className="col-span-2 h-14 rounded-xl bg-gray-100 dark:bg-slate-800" />
                  </div>
                  <div className="h-3 w-full rounded-md bg-gray-100 dark:bg-slate-800" />
                  {Array.from({ length: 5 }).map((_, index) => (
                    <div
                      key={index}
                      className="grid grid-cols-[minmax(0,1fr)_3rem_5.25rem] items-center gap-2"
                    >
                      <div className="space-y-1.5">
                        <div className="h-3.5 w-3/4 rounded-md bg-gray-200 dark:bg-slate-700" />
                        <div className="h-2.5 w-1/2 rounded-md bg-gray-100 dark:bg-slate-800" />
                      </div>
                      <div className="h-4 w-8 justify-self-end rounded-md bg-gray-200 dark:bg-slate-700" />
                      <div className="h-4 w-14 justify-self-end rounded-md bg-gray-200 dark:bg-slate-700" />
                    </div>
                  ))}
                </div>
              ) : !employeeId ? (
                <div className="mt-4 flex flex-1 items-center justify-center rounded-xl border border-dashed border-gray-200 px-4 py-8 text-center dark:border-slate-700">
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {t("field_sales.common.select_employee_for_stock")}
                  </p>
                </div>
              ) : stockError ? (
                <div className="mt-4 flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-red-100 px-4 py-8 text-center dark:border-red-500/20">
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {t("field_sales.common.stock_load_error")}
                  </p>
                  <button
                    type="button"
                    onClick={() => setStockRefreshTick((tick) => tick + 1)}
                    className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-xl px-3 text-xs font-semibold text-primary-600 hover:bg-primary-50 focus-visible:ring-2 focus-visible:ring-primary-500 dark:hover:bg-primary-500/10"
                  >
                    {t("field_sales.common.stock_retry")}
                  </button>
                </div>
              ) : !products.length ? (
                <div className="mt-4 flex flex-1 items-center justify-center rounded-xl border border-dashed border-gray-200 px-4 py-8 text-center dark:border-slate-700">
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {t("field_sales.common.employee_stock_empty")}
                  </p>
                </div>
              ) : (
                <>
                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <div className="rounded-xl bg-gray-50 px-3 py-2 dark:bg-slate-800/60">
                      <p className="text-[11px] text-gray-500 dark:text-gray-400">
                        {t("field_sales.common.stock_products_count")}
                      </p>
                      <p className="text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
                        {products.length}
                      </p>
                    </div>
                    <div className="rounded-xl bg-gray-50 px-3 py-2 dark:bg-slate-800/60">
                      <p className="text-[11px] text-gray-500 dark:text-gray-400">
                        {t("field_sales.common.stock_units_count")}
                      </p>
                      <p className="text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
                        {stockSummary.totalUnits}
                      </p>
                    </div>
                    <div className="col-span-2 rounded-xl bg-primary-50 px-3 py-2 dark:bg-primary-500/10">
                      <p className="text-[11px] text-gray-500 dark:text-gray-400">
                        {t("field_sales.common.total_amount")}
                      </p>
                      <p className="text-lg font-bold tabular-nums text-primary-700 dark:text-primary-300">
                        {money(stockSummary.totalAmount)}
                      </p>
                    </div>
                  </div>

                  <div className="mt-3 flex-1 overflow-y-auto">
                    <div className="grid grid-cols-[minmax(0,1fr)_3rem_5.25rem] gap-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      <span>{t("field_sales.common.product")}</span>
                      <span className="text-right">
                        {t("field_sales.common.quantity")}
                      </span>
                      <span className="text-right">
                        {t("field_sales.common.amount")}
                      </span>
                    </div>
                    <div className="divide-y divide-gray-100 dark:divide-slate-800">
                      {products.map((product) => {
                        const draftQty = draftQtyByProduct[product.id] || 0;
                        const amount = stockSummary.amountByProduct[product.id];
                        return (
                          <div
                            key={product.id}
                            className="grid grid-cols-[minmax(0,1fr)_3rem_5.25rem] items-center gap-2 py-2.5"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">
                                {product.product_name}
                              </p>
                              <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                                {[product.product_code, product.category]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </p>
                              {draftQty > 0 ? (
                                <p className="mt-0.5 text-[11px] font-medium text-primary-600 dark:text-primary-400">
                                  {t("field_sales.common.in_this_sale", {
                                    count: draftQty,
                                  })}
                                </p>
                              ) : null}
                            </div>
                            <p
                              aria-label={t("field_sales.common.stock_available")}
                              className="text-right text-xs font-semibold tabular-nums text-gray-900 dark:text-gray-100"
                            >
                              {product.available_quantity ?? 0}
                            </p>
                            <p
                              aria-label={t("field_sales.common.amount")}
                              className="text-right text-xs font-semibold tabular-nums text-gray-900 dark:text-gray-100"
                            >
                              {amount == null ? "—" : money(amount)}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
          </aside>
          ) : null}
        </div>
      )}
    </div>
  );
}
