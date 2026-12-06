"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Info,
  Loader2,
  Package,
  PackagePlus,
  Trash2,
} from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { apiError, houseHeaders } from "@/components/inventory/helpers";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";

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
}

interface DraftLine {
  product: ProductOption;
  quantity: string;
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
          parsedQuantity(line.quantity) * Number(line.product.mrp ?? 0),
        0
      ),
    [lines]
  );

  const addProduct = (id: number) => {
    const product = products.find((item) => item.id === id);
    if (!product) return;
    setLines((current) => {
      if (current.some((line) => line.product.id === id)) return current;
      return [...current, { product, quantity: "" }];
    });
    setFieldErrors((current) => ({ ...current, lines: "" }));
  };

  const removeLine = (productId: number) => {
    setLines((current) =>
      current.filter((line) => line.product.id !== productId)
    );
    setFieldErrors((current) => ({ ...current, [`qty_${productId}`]: "" }));
  };

  const changeQuantity = (productId: number, value: string) => {
    setLines((current) =>
      current.map((line) =>
        line.product.id === productId ? { ...line, quantity: value } : line
      )
    );
    setFieldErrors((current) => ({ ...current, [`qty_${productId}`]: "" }));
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
    if (lines.length === 0) {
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
        try {
          await setSelectedHouse(Number(houseId));
        } catch {
          toast.error(t("inventory.issues.house_switch_failed"));
        }
      }
      setIdempotencyKey(createIdempotencyKey());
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
      if (Object.keys(mapped).length > 0) setFieldErrors(mapped);
    } finally {
      setSaving(false);
    }
  };

  if (!authLoading && !canIssue) return <AccessDenied />;

  const bodyLoading = authLoading || loading;

  return (
    <div className="sm:p-4 md:p-6 space-y-3 sm:space-y-4 max-w-5xl mx-auto">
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
        <section className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5">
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

              <div className="md:col-span-2">
                <label
                  htmlFor="issue-notes"
                  className="block text-sm font-bold text-gray-700 dark:text-gray-300 mb-1.5"
                >
                  {t("inventory.common.notes")}
                </label>
                <textarea
                  id="issue-notes"
                  rows={2}
                  maxLength={2000}
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  disabled={saving}
                  className="w-full rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
                />
              </div>
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5">
          <div className="flex items-center gap-2 mb-3">
            <div className="w-8 h-8 rounded-lg bg-gray-100 dark:bg-slate-800 flex items-center justify-center shrink-0">
              <Package className="w-4 h-4 text-gray-500 dark:text-gray-400" />
            </div>
            <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
              {t("inventory.issues.products_label")}
            </h2>
          </div>

          <EntitySelector
            key={lines.length}
            label={t("inventory.issues.add_product")}
            items={productItems}
            selectedIds={[]}
            onChange={(ids) => {
              if (ids[0] != null) addProduct(Number(ids[0]));
            }}
            placeholder={
              houseId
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
            disabled={saving || !houseId || formLoading}
            required
            single
            portal
          />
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
              <div className="space-y-2 sm:space-y-3">
                {lines.map((line, index) => {
                  const errorKey = `qty_${line.product.id}`;
                  const quantity = parsedQuantity(line.quantity);
                  const hasMrp = Number(line.product.mrp ?? 0) > 0;
                  const lineAmount =
                    quantity * Number(line.product.mrp ?? 0);

                  return (
                    <div
                      key={line.product.id}
                      className="rounded-xl border border-gray-200 dark:border-slate-800 bg-gray-50/40 dark:bg-slate-800/20 p-3 sm:p-4"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center justify-center min-w-5 h-5 px-1 rounded-md bg-primary-100 dark:bg-primary-900/30 text-[11px] font-bold text-primary-700 dark:text-primary-300">
                              {index + 1}
                            </span>
                            <p className="font-semibold text-sm text-gray-900 dark:text-gray-100 truncate">
                              {line.product.product_name}
                            </p>
                            <span className="shrink-0 px-1.5 py-0.5 text-[10px] font-medium bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-500 dark:text-gray-400 rounded-md">
                              {line.product.category}
                            </span>
                            <span className="shrink-0 px-1.5 py-0.5 text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300 rounded-md">
                              {t("inventory.issues.stock_available", {
                                qty: line.product.available_qty ?? 0,
                              })}
                            </span>
                          </div>
                          {line.product.product_code ? (
                            <p className="text-[11px] font-mono text-gray-500 dark:text-gray-400 mt-0.5">
                              {line.product.product_code}
                            </p>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeLine(line.product.id)}
                          disabled={saving}
                          title={t("inventory.issues.remove_product")}
                          aria-label={t("inventory.issues.remove_product")}
                          className="min-h-11 min-w-11 inline-flex items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3">
                        <div className="col-span-2 sm:col-span-1">
                          <label
                            htmlFor={`issue-qty-${line.product.id}`}
                            className="block text-[11px] font-medium text-gray-600 dark:text-gray-300 mb-1"
                          >
                            {t("inventory.common.quantity")}
                          </label>
                          <input
                            id={`issue-qty-${line.product.id}`}
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            value={line.quantity}
                            onChange={(event) =>
                              changeQuantity(
                                line.product.id,
                                event.target.value
                              )
                            }
                            disabled={saving}
                            placeholder={t("inventory.common.quantity")}
                            className="w-full h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-sm cursor-text outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
                          />
                          {fieldErrors[errorKey] ? (
                            <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                              {fieldErrors[errorKey]}
                            </p>
                          ) : null}
                        </div>

                        <div>
                          <p className="text-[11px] font-medium text-gray-600 dark:text-gray-300 mb-1">
                            {t("inventory.issues.unit_price")}
                          </p>
                          <p className="h-11 flex items-center text-sm font-semibold text-gray-900 dark:text-gray-100">
                            {hasMrp ? (
                              formatAmount(Number(line.product.mrp))
                            ) : (
                              <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
                                {t("inventory.issues.mrp_not_set")}
                              </span>
                            )}
                          </p>
                        </div>

                        <div>
                          <p className="text-[11px] font-medium text-gray-600 dark:text-gray-300 mb-1">
                            {t("inventory.issues.line_amount")}
                          </p>
                          <p className="h-11 flex items-center text-sm font-bold text-primary-700 dark:text-primary-300">
                            {hasMrp ? formatAmount(lineAmount) : "—"}
                          </p>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        <section className="rounded-2xl border border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5">
          <h2 className="text-base font-bold text-gray-900 dark:text-gray-100 mb-3">
            {t("inventory.issues.summary_title")}
          </h2>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-3">
            <div className="rounded-xl border border-gray-100 dark:border-slate-800 bg-gray-50/50 dark:bg-slate-800/30 px-3 py-2.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("inventory.issues.products_label")}
              </p>
              <p className="text-lg font-bold text-gray-900 dark:text-gray-100">
                {lines.length}
              </p>
            </div>
            <div className="rounded-xl border border-gray-100 dark:border-slate-800 bg-gray-50/50 dark:bg-slate-800/30 px-3 py-2.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("inventory.issues.total_quantity")}
              </p>
              <p className="text-lg font-bold text-gray-900 dark:text-gray-100">
                {totalQuantity.toLocaleString()}
              </p>
            </div>
            <div className="rounded-xl border border-primary-100 dark:border-primary-500/30 bg-primary-50/60 dark:bg-primary-500/10 px-3 py-2.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-primary-700 dark:text-primary-300">
                {t("inventory.issues.total_amount")}
              </p>
              <p className="text-lg font-bold text-primary-800 dark:text-primary-200">
                {formatAmount(totalAmount)}
              </p>
            </div>
          </div>

          <p className="mt-2 text-[11px] text-gray-500 dark:text-gray-400">
            {t("inventory.issues.amount_note")}
          </p>

          {formError ? (
            <div
              role="alert"
              className="mt-3 rounded-xl border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-3 py-2.5 text-sm text-red-700 dark:text-red-300"
            >
              {formError}
            </div>
          ) : null}

          <div className="mt-4 flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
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
        </section>
      </form>
    </div>
  );
}
