"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ClipboardList, Loader2 } from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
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

export default function NewFieldSalePage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const editingId = searchParams.get("id");
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;
  const canCreate = hasPermission("field_sales.create");
  const canEdit = hasPermission("field_sales.edit");
  const canSubmit = hasPermission("field_sales.submit");
  const canViewITopUp = hasPermission("itopup_balance.view");
  const canCreateITopUp = hasPermission("itopup_balance.create");

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [saleType, setSaleType] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [businessDate, setBusinessDate] = useState(TODAY);
  const [routeCode, setRouteCode] = useState("");
  const [routeName, setRouteName] = useState("");
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unitPrice, setUnitPrice] = useState("");
  const [paidAmount, setPaidAmount] = useState("");
  const [paymentStatus, setPaymentStatus] = useState("cash");
  const [notes, setNotes] = useState("");
  const [itopupSold, setItopupSold] = useState("");
  const [itopupReturned, setItopupReturned] = useState("");
  const [holderITopUp, setHolderITopUp] = useState<number | null>(null);

  useEffect(() => {
    if (!houseId) {
      setLoading(false);
      setEmployees([]);
      setProducts([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    Promise.all([
      axios.get("/v1/sales/employees", { headers: houseHeaders(houseId) }),
      axios.get("/v1/sales/products", { headers: houseHeaders(houseId) }),
    ])
      .then(([employeeRes, productRes]) => {
        if (cancelled) return;
        setEmployees(employeeRes.data?.data || []);
        setProducts(productRes.data?.data || []);
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(apiError(err, t("field_sales.common.error_generic")).message);
        setEmployees([]);
        setProducts([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [houseId, t]);

  useEffect(() => {
    if (!houseId || !canViewITopUp || !employeeId) {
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
  }, [houseId, canViewITopUp, employeeId]);

  useEffect(() => {
    if (!editingId || !houseId) return;
    let cancelled = false;
    axios
      .get(`/v1/sales/${editingId}`, { headers: houseHeaders(houseId) })
      .then((res) => {
        if (cancelled) return;
        const sale = res.data?.data;
        if (!sale) return;
        const line = sale.lines?.[0];
        setEmployeeId(String(sale.employee_id));
        setSaleType((sale.employee_type || "other").toLowerCase());
        setBusinessDate(sale.business_date || TODAY);
        setRouteCode(sale.route || "");
        setProductId(line ? String(line.product_id) : "");
        setQuantity(line ? String(line.quantity) : "");
        setUnitPrice(line ? String(line.unit_price) : "");
        setPaidAmount(String(sale.paid_amount ?? ""));
        setPaymentStatus(sale.payment_status || "cash");
        setNotes(sale.notes || "");
        setItopupSold(String(sale.itopup_sold || ""));
        setItopupReturned(String(sale.itopup_returned || ""));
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

  useEffect(() => {
    if (!selectedEmployee) {
      setRouteCode("");
      setRouteName("");
      return;
    }
    const weekday = weekdayForDate(businessDate);
    const matching = weekday
      ? selectedEmployee.routes.find((route) =>
          (route.visit_days || []).some((day) => day.toLowerCase() === weekday)
        )
      : null;
    setRouteCode(matching?.code || "");
    setRouteName(matching?.name || "");
  }, [selectedEmployee, businessDate]);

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
        sublabel: [product.product_code, product.category].filter(Boolean).join(" · "),
      })),
    [products]
  );

  const quantityValue = Number(quantity || 0);
  if (!editingId && !canCreate) return <AccessDenied />;
  if (editingId && !canEdit) return <AccessDenied />;

  const submitForm = async (submit: boolean) => {
    setFormError(null);
    const errors: Record<string, string> = {};
    if (!saleType) errors.sale_type = t("field_sales.common.required_field");
    if (!employeeId) errors.employee_id = t("field_sales.common.required_field");
    if (!businessDate) errors.business_date = t("field_sales.common.required_field");
    if ((saleType === "rso" || saleType === "bp") && !routeCode) {
      errors.route = t("field_sales.common.route_not_found");
    }
    if (!productId && !(canCreateITopUp && (Number(itopupSold || 0) > 0 || Number(itopupReturned || 0) > 0))) {
      errors.product_id = t("field_sales.common.itopup_item_required");
    }
    if (productId && (!quantity.trim() || !Number.isInteger(quantityValue) || quantityValue <= 0)) {
      errors.quantity = t("inventory.common.invalid_quantity");
    }
    if (Object.keys(errors).length) {
      setFieldErrors(errors);
      return;
    }

    setSaving(true);
    try {
      const payload = {
        employee_id: Number(employeeId),
        route: routeCode || null,
        business_date: businessDate,
        payment_status: paymentStatus,
        paid_amount: paidAmount === "" ? null : Number(paidAmount),
        notes: notes.trim() || null,
        itopup_sold: Number(itopupSold || 0),
        itopup_returned: Number(itopupReturned || 0),
        submit,
        items: productId
          ? [{
              product_id: Number(productId),
              quantity: quantityValue,
              unit_price: Number(unitPrice || 0),
            }]
          : [],
      };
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
      if (fields) setFieldErrors(fields);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full min-w-0 space-y-5">
      <header className="border-b border-gray-100 pb-3 dark:border-slate-800">
        <div className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
          <Link href="/sales" className="inline-flex min-h-11 items-center gap-1.5 cursor-pointer">
            <ArrowLeft className="h-4 w-4" />
            {t("field_sales.common.title")}
          </Link>
        </div>
        <div className="mt-2 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-100 text-emerald-600 dark:bg-emerald-500/20">
            <ClipboardList className="h-5 w-5" />
          </div>
          <h1 className="text-xl font-bold text-gray-900 sm:text-2xl dark:text-gray-100">
            {editingId
              ? t("field_sales.daily.edit_title")
              : t("field_sales.daily.create_title")}
          </h1>
          <PageGuideModal pageKey="field_sales.daily" />
        </div>
      </header>

      {!houseId ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
          {t("field_sales.common.require_house")}
        </div>
      ) : (
        <div className="rounded-2xl border border-gray-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
          {loading ? (
            <div className="space-y-4 animate-pulse" aria-hidden="true">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {Array.from({ length: 10 }).map((_, index) => (
                  <div
                    key={index}
                    className={
                      index === 2 || index === 3 || index === 9
                        ? "space-y-2 md:col-span-2"
                        : "space-y-2"
                    }
                  >
                    <div className="h-3 w-24 rounded-md bg-gray-200 dark:bg-slate-700" />
                    <div className="h-11 rounded-xl bg-gray-100 dark:bg-slate-800" />
                  </div>
                ))}
              </div>
              {canCreateITopUp ? (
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
              label={t("field_sales.common.employee_type")}
              items={typeItems}
              selectedIds={saleType ? [saleType] : []}
              onChange={(ids) => {
                setSaleType(ids[0] != null ? String(ids[0]) : "");
                setEmployeeId("");
                setRouteCode("");
                setRouteName("");
                setFieldErrors((current) => ({
                  ...current,
                  sale_type: "",
                  employee_id: "",
                  route: "",
                }));
              }}
              placeholder={t("field_sales.common.select_employee_type")}
              searchPlaceholder={t("field_sales.common.select_employee_type")}
              emptyMessage={t("field_sales.common.no_employee_types")}
              noResultsMessage={t("field_sales.common.no_employee_types")}
              selectAllLabel={t("common.select_all")}
              clearLabel={t("common.clear")}
              selectedLabel={t("common.selected")}
              single
              required
              error={fieldErrors.sale_type}
              disabled={loading || saving}
            />

            <div>
              <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                {t("field_sales.common.business_date")}
              </label>
              <input
                type="date"
                value={businessDate}
                max={TODAY}
                onChange={(event) => {
                  setBusinessDate(event.target.value);
                  setFieldErrors((current) => ({ ...current, business_date: "" }));
                }}
                className="min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
              />
              {fieldErrors.business_date ? (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                  {fieldErrors.business_date}
                </p>
              ) : null}
            </div>

            <div className="md:col-span-2">
              <EntitySelector
                label={t("field_sales.common.employee")}
                items={employeeItems}
                selectedIds={employeeId ? [Number(employeeId)] : []}
                onChange={(ids) => {
                  setEmployeeId(ids[0] != null ? String(ids[0]) : "");
                  setFieldErrors((current) => ({
                    ...current,
                    employee_id: "",
                    route: "",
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
                selectAllLabel={t("common.select_all")}
                clearLabel={t("common.clear")}
                selectedLabel={t("common.selected")}
                single
                required
                error={fieldErrors.employee_id}
                disabled={loading || saving || !saleType}
              />
            </div>

            <div className="md:col-span-2">
              <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                {t("field_sales.common.route")}
              </label>
              <input
                value={
                  routeCode
                    ? [routeCode, routeName].filter(Boolean).join(" · ")
                    : ""
                }
                readOnly
                placeholder={t("field_sales.common.route_auto_placeholder")}
                className="min-h-11 w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2.5 text-sm text-gray-700 outline-none dark:border-slate-800 dark:bg-slate-800/40 dark:text-gray-200"
              />
              {fieldErrors.route ? (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                  {fieldErrors.route}
                </p>
              ) : null}
            </div>

            <div>
              <EntitySelector
                label={t("field_sales.common.product")}
                items={productItems}
                selectedIds={productId ? [Number(productId)] : []}
                onChange={(ids) => {
                  const nextId = ids[0] != null ? String(ids[0]) : "";
                  setProductId(nextId);
                  const product = products.find((item) => item.id === Number(nextId));
                  setUnitPrice(product?.mrp != null ? String(product.mrp) : "");
                  setFieldErrors((current) => ({ ...current, product_id: "" }));
                }}
                placeholder={t("field_sales.common.select_product")}
                searchPlaceholder={t("field_sales.common.select_product")}
                emptyMessage={t("field_sales.common.no_products")}
                noResultsMessage={t("field_sales.common.no_products")}
                selectAllLabel={t("common.select_all")}
                clearLabel={t("common.clear")}
                selectedLabel={t("common.selected")}
                single
                error={fieldErrors.product_id}
                disabled={loading || saving}
              />
            </div>

            <div>
              <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                {t("field_sales.common.quantity")}
              </label>
              <input
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={quantity}
                onChange={(event) => {
                  setQuantity(event.target.value);
                  setFieldErrors((current) => ({ ...current, quantity: "" }));
                }}
                className="min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
              />
              {fieldErrors.quantity ? (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                  {fieldErrors.quantity}
                </p>
              ) : null}
            </div>

            <div>
              <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                {t("field_sales.common.unit_price")}
              </label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={unitPrice}
                onChange={(event) => setUnitPrice(event.target.value)}
                className="min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                {t("field_sales.common.paid_amount")}
              </label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={paidAmount}
                onChange={(event) => setPaidAmount(event.target.value)}
                className="min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                {t("field_sales.common.payment_status")}
              </label>
              <select
                value={paymentStatus}
                onChange={(event) => setPaymentStatus(event.target.value)}
                className="min-h-11 w-full cursor-pointer rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
              >
                {["cash", "due", "partial", "other"].map((status) => (
                  <option key={status} value={status}>
                    {t(`field_sales.payment.${status}`)}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-2">
              <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                {t("field_sales.common.notes")}
              </label>
              <textarea
                rows={3}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
              />
            </div>
          </div>

          {canCreateITopUp ? (
            <section className="mt-4 rounded-2xl border border-gray-100 bg-gray-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/30">
              <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                {t("field_sales.common.itopup_title")}
              </h2>
              {canViewITopUp ? (
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {t("field_sales.common.itopup_balance")}: {holderITopUp == null ? "—" : holderITopUp}
                </p>
              ) : null}
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                    {t("field_sales.common.itopup_sold")}
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={itopupSold}
                    onChange={(event) => setItopupSold(event.target.value)}
                    className="min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                    {t("field_sales.common.itopup_returned")}
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={itopupReturned}
                    onChange={(event) => setItopupReturned(event.target.value)}
                    className="min-h-11 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900"
                  />
                </div>
              </div>
            </section>
          ) : null}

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
      )}
    </div>
  );
}
