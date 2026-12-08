"use client";

import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import Link from "next/link";
import apiClient from "@/lib/api";
import { toast } from "react-hot-toast";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import { ConfirmationModal } from "@/components/ui/ConfirmationModal";
import PageGuideModal from "@/components/PageGuideModal";
import { Loader2, Plus, Package, Search, Trash2, Pencil, Save, X, Upload, Download, FileDown, ChevronDown, ChevronRight, Home } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatPrice } from "@/lib/price";

type ProductCategory = "SIM" | "Scratch Card" | "Device" | "Other";
type ProductStatus = "Active" | "Inactive";

type Product = {
    id: number;
    product_code: string;
    category: ProductCategory | string;
    subcategory?: string | null;
    product_name: string;
    mrp: number;
    dd_lifting_price: number;
    ret_lifting_price: number;
    status: ProductStatus | string;
};

const emptyForm = {
    product_code: "",
    category: "SIM" as ProductCategory,
    subcategory: "",
    product_name: "",
    mrp: "0",
    dd_lifting_price: "0",
    ret_lifting_price: "0",
    status: "Active" as ProductStatus,
};

const CATEGORY_KEYS: Record<string, string> = {
    SIM: "sim",
    "Scratch Card": "scratch_card",
    Device: "device",
    Other: "other",
};

const STATUS_KEYS: Record<string, string> = {
    Active: "active",
    Inactive: "inactive",
};

export default function ProductsPage() {
    const { hasPermission, loading: authLoading } = useAuth();
    const { t } = useLanguage();

    const [products, setProducts] = useState<Product[]>([]);
    const [loading, setLoading] = useState(true);

    const [search, setSearch] = useState("");
    const [category, setCategory] = useState<string>("");
    const [status, setStatus] = useState<string>("");

    const [categories, setCategories] = useState<string[]>([]);
    const [subcategories, setSubcategories] = useState<string[]>([]);
    const [statuses] = useState<string[]>(["Active", "Inactive"]);

    const [formMode, setFormMode] = useState<"create" | "edit">("create");
    const [editingId, setEditingId] = useState<number | null>(null);
    const [formOpen, setFormOpen] = useState(false);
    const [form, setForm] = useState({ ...emptyForm });
    const [allowCodeEdit, setAllowCodeEdit] = useState(false);

    const [submitting, setSubmitting] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState<Product | null>(null);
    const [expandedProductId, setExpandedProductId] = useState<number | null>(null);

    const [importing, setImporting] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        setImporting(true);
        try {
            const form = new FormData();
            form.append("file", file);
            const res = await apiClient.post("products/import", form);
            toast.success(res.data.message || `Imported ${res.data.count} products`);
            await fetchProducts();
        } catch (err: any) {
            toast.error(err?.response?.data?.detail || t("liftings.products.import_failed"));
        } finally {
            setImporting(false);
            if (fileInputRef.current) fileInputRef.current.value = "";
        }
    };

    const handleExport = async () => {
        try {
            const res = await apiClient.get("products/export", {
                params: {
                    search: search.trim() || undefined,
                    category: category || undefined,
                    status: status || undefined,
                },
                responseType: "blob",
            });
            const url = window.URL.createObjectURL(new Blob([res.data]));
            const a = document.createElement("a");
            a.href = url;
            a.download = "products_export.xlsx";
            a.click();
            window.URL.revokeObjectURL(url);
            toast.success(t("liftings.products.exported"));
        } catch (err: any) {
            toast.error(err?.response?.data?.detail || t("liftings.products.export_failed"));
        }
    };

    const handleDownloadSample = async () => {
        try {
            const res = await apiClient.get("products/sample", {
                responseType: "blob",
            });
            const url = window.URL.createObjectURL(new Blob([res.data]));
            const a = document.createElement("a");
            a.href = url;
            a.download = "products_sample.xlsx";
            a.click();
            window.URL.revokeObjectURL(url);
        } catch (err: any) {
            toast.error(err?.response?.data?.detail || t("liftings.products.sample_failed"));
        }
    };

    const filteredProducts = useMemo(() => {
        return products.filter((p) => {
            const matchSearch =
                !search.trim() ||
                p.product_code.toLowerCase().includes(search.toLowerCase()) ||
                p.product_name.toLowerCase().includes(search.toLowerCase()) ||
                String(p.category).toLowerCase().includes(search.toLowerCase());

            const matchCategory = !category || String(p.category) === category;
            const matchStatus = !status || String(p.status) === status;

            return matchSearch && matchCategory && matchStatus;
        });
    }, [products, search, category, status]);

    const fetchProducts = async () => {
        setLoading(true);
        try {
            const res = await apiClient.get("products", {
                params: {
                    search: search.trim() ? search.trim() : undefined,
                    category: category || undefined,
                    status: status || undefined,
                },
            });
            setProducts(res.data);
        } catch (err: any) {
            toast.error(err?.response?.data?.detail || t("common.error"));
        } finally {
            setLoading(false);
        }
    };

    const fetchFilterOptions = async () => {
        try {
            const res = await apiClient.get("products/filter-options");
            setCategories(res.data.categories || []);
            setSubcategories(res.data.subcategories || []);
        } catch (err) {
            // non-critical
        }
    };

    useEffect(() => {
        if (!authLoading && hasPermission("products.view")) {
            fetchFilterOptions();
            fetchProducts();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [authLoading, hasPermission]);

    const resetFormState = useCallback(() => {
        setForm({ ...emptyForm });
        setFormMode("create");
        setEditingId(null);
        setAllowCodeEdit(false);
    }, []);

    const closeForm = useCallback(() => {
        setFormOpen(false);
        resetFormState();
    }, [resetFormState]);

    const openCreate = () => {
        resetFormState();
        setFormOpen(true);
    };

    useEffect(() => {
        if (!formOpen) return;

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !submitting) closeForm();
        };

        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        document.addEventListener("keydown", handleKeyDown);

        return () => {
            document.body.style.overflow = previousOverflow;
            document.removeEventListener("keydown", handleKeyDown);
        };
    }, [formOpen, submitting, closeForm]);

    const startEdit = (p: Product) => {
        setFormMode("edit");
        setEditingId(p.id);
        setAllowCodeEdit(false);
        setForm({
            product_code: p.product_code,
            category: (p.category as ProductCategory) || "SIM",
            subcategory: p.subcategory ? String(p.subcategory) : "",
            product_name: p.product_name,
            mrp: String(p.mrp ?? 0),
            dd_lifting_price: String(p.dd_lifting_price ?? 0),
            ret_lifting_price: String(p.ret_lifting_price ?? 0),
            status: (p.status as ProductStatus) || "Active",
        });
        setFormOpen(true);
    };

    const handleSubmit = async () => {
        if (!form.product_code.trim() || !form.product_name.trim()) {
            toast.error(t("liftings.products.code_required"));
            return;
        }

        const payload = {
            product_code: form.product_code.trim().toUpperCase(),
            category: form.category,
            subcategory: form.subcategory.trim() || null,
            product_name: form.product_name.trim(),
            mrp: Number(form.mrp || 0),
            dd_lifting_price: Number(form.dd_lifting_price || 0),
            ret_lifting_price: Number(form.ret_lifting_price || 0),
            status: form.status,
        };

        setSubmitting(true);
        try {
            if (formMode === "create") {
                await apiClient.post("products", payload);
                toast.success(t("liftings.products.created"));
            } else {
                if (!editingId) return;
                await apiClient.put(`products/${editingId}`, payload);
                toast.success(t("liftings.products.updated"));
            }
            closeForm();
            await fetchProducts();
        } catch (err: any) {
            toast.error(err?.response?.data?.detail || t("common.error"));
        } finally {
            setSubmitting(false);
        }
    };

    const handleDelete = async () => {
        if (!deleteTarget) return;
        try {
            await apiClient.delete(`products/${deleteTarget.id}`);
            toast.success(t("liftings.products.deleted"));
            setDeleteTarget(null);
            await fetchProducts();
        } catch (err: any) {
            toast.error(err?.response?.data?.detail || t("common.error"));
        }
    };

    const categoryLabel = (value: string) => {
        const key = CATEGORY_KEYS[value];
        return key ? t(`liftings.products.categories.${key}`) : value;
    };

    const statusLabel = (value: string) => {
        const key = STATUS_KEYS[value];
        return key ? t(`liftings.products.statuses.${key}`) : value;
    };

    if (authLoading) {
        return (
            <div className="flex items-center justify-center min-h-[400px]">
                <Loader2 className="w-8 h-8 animate-spin text-primary-500" />
            </div>
        );
    }

    if (!hasPermission("products.view")) {
        return <AccessDenied />;
    }

    const canCreate = hasPermission("products.create");
    const canEdit = hasPermission("products.edit");
    const canDelete = hasPermission("products.delete");

    return (
        <div className="space-y-4 sm:space-y-6 animate-in fade-in duration-500">
            {/* Header */}
            <header className="border-b border-gray-200 dark:border-slate-800 pb-4">
                <nav aria-label={t("liftings.products.breadcrumb_label")} className="-mt-2 mb-4 text-[13px]">
                    <ol className="flex flex-wrap items-center gap-1.5 text-gray-500 dark:text-gray-400">
                        <li>
                            <Link
                                href="/"
                                className="inline-flex items-center gap-1.5 transition-colors hover:text-gray-700 dark:hover:text-gray-200 cursor-pointer"
                            >
                                <Home aria-hidden="true" className="size-4" />
                                {t("liftings.products.breadcrumb_home")}
                            </Link>
                        </li>
                        <li aria-hidden="true">
                            <ChevronRight className="size-3.5" />
                        </li>
                        <li>
                            <Link
                                href="/liftings"
                                className="transition-colors hover:text-gray-700 dark:hover:text-gray-200 cursor-pointer"
                            >
                                {t("nav.lifting")}
                            </Link>
                        </li>
                        <li aria-hidden="true">
                            <ChevronRight className="size-3.5" />
                        </li>
                        <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
                            {t("liftings.products.title")}
                        </li>
                    </ol>
                </nav>
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                        <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
                            <Package aria-hidden="true" className="size-5" />
                        </div>
                        <div className="min-w-0">
                            <div className="flex items-center gap-2">
                                <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
                                    {t("liftings.products.title")}
                                </h1>
                                <PageGuideModal pageKey="liftings.products" />
                            </div>
                            <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                                {t("liftings.products.subtitle")}
                            </p>
                        </div>
                    </div>
                    {canCreate && (
                        <button
                            type="button"
                            onClick={openCreate}
                            className="inline-flex w-full sm:w-auto items-center justify-center gap-2 px-4 py-3 bg-primary-600 text-white rounded-xl text-sm font-semibold hover:bg-primary-700 active:scale-[0.98] transition-all cursor-pointer shrink-0"
                        >
                            <Plus className="w-4 h-4" />
                            {t("liftings.products.add")}
                        </button>
                    )}
                </div>
            </header>

            {/* List */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden">
                <div className="px-3.5 py-3 sm:px-6 sm:py-4 border-b border-gray-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center gap-3">
                    <div className="flex items-center gap-2.5 flex-1 min-w-0">
                        <div className="p-2 rounded-xl bg-primary-50 text-primary-600 shadow-sm">
                            <Search className="w-4 h-4" />
                        </div>
                        <span className="font-semibold text-gray-900 dark:text-gray-100">{t("liftings.products.list_title")}</span>
                        <span
                            className={cn(
                                "text-xs font-bold px-2.5 py-0.5 rounded-full transition-colors",
                                products.length > 0
                                    ? "bg-primary-100/70 dark:bg-primary-500/15 text-primary-700 dark:text-primary-300"
                                    : "bg-gray-100 dark:bg-slate-700 text-gray-500 dark:text-gray-400"
                            )}
                        >
                            {products.length}
                        </span>

                        <input
                            type="file"
                            accept=".xlsx,.xls"
                            ref={fileInputRef}
                            onChange={handleImport}
                            className="hidden"
                        />
                        <div className="flex items-center gap-1 ml-2">
                            {hasPermission("products.import") && (
                                <button
                                    onClick={() => fileInputRef.current?.click()}
                                    disabled={importing}
                                    className="p-1.5 rounded-lg text-gray-400 hover:text-primary-500 hover:bg-primary-50 dark:hover:bg-primary-500/10 transition-all disabled:opacity-50"
                                    title={t("liftings.products.import_hint")}
                                >
                                    {importing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                                </button>
                            )}
                            {hasPermission("products.view") && (
                                <button
                                    onClick={handleExport}
                                    className="p-1.5 rounded-lg text-gray-400 hover:text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 transition-all"
                                    title={t("liftings.products.export_hint")}
                                >
                                    <Download className="w-4 h-4" />
                                </button>
                            )}
                            {hasPermission("products.import") && (
                                <button
                                    onClick={handleDownloadSample}
                                    className="p-1.5 rounded-lg text-gray-400 hover:text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-500/10 transition-all"
                                    title={t("liftings.products.sample_hint")}
                                >
                                    <FileDown className="w-4 h-4" />
                                </button>
                            )}
                        </div>
                    </div>

                    <div className="relative w-full sm:w-56">
                        <input
                            type="text"
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            placeholder={t("liftings.products.search_placeholder")}
                            className="w-full pl-9 pr-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-400 dark:focus:border-primary-500 transition-all"
                        />
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                        <select
                            value={category}
                            onChange={(e) => setCategory(e.target.value)}
                            className="w-full sm:w-auto px-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 text-sm text-gray-900 dark:text-gray-100 outline-none transition-all focus:ring-2 focus:ring-primary-500/20 focus:border-primary-400 dark:focus:border-primary-500"
                        >
                            <option value="">{t("liftings.products.all_categories")}</option>
                            {categories.map((c) => (
                                <option key={c} value={c}>
                                    {categoryLabel(c)}
                                </option>
                            ))}
                        </select>

                        <select
                            value={status}
                            onChange={(e) => setStatus(e.target.value)}
                            className="w-full sm:w-auto px-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 text-sm text-gray-900 dark:text-gray-100 outline-none transition-all focus:ring-2 focus:ring-primary-500/20 focus:border-primary-400 dark:focus:border-primary-500"
                        >
                            <option value="">{t("liftings.products.all_statuses")}</option>
                            {statuses.map((s) => (
                                <option key={s} value={s}>
                                    {statusLabel(s)}
                                </option>
                            ))}
                        </select>
                    </div>
                </div>

                {loading ? (
                    <div className="divide-y divide-gray-50 dark:divide-slate-800">
                        {Array.from({ length: 5 }).map((_, i) => (
                            <div key={i} className="flex items-center gap-4 px-3.5 py-4 sm:px-4 animate-pulse">
                                <div className="w-10 h-10 rounded-xl bg-gray-200 dark:bg-slate-700 shrink-0" />
                                <div className="space-y-2 flex-1 min-w-0">
                                    <div className="h-3 w-32 bg-gray-200 dark:bg-slate-700 rounded-md" />
                                    <div className="h-2.5 w-24 bg-gray-100 dark:bg-slate-800 rounded-md" />
                                </div>
                                <div className="hidden sm:block flex-1 space-y-2">
                                    <div className="h-3 w-20 bg-gray-200 dark:bg-slate-700 rounded-md" />
                                    <div className="h-2.5 w-16 bg-gray-100 dark:bg-slate-800 rounded-md" />
                                </div>
                                <div className="hidden sm:block w-16 h-3 bg-gray-200 dark:bg-slate-700 rounded-md" />
                            </div>
                        ))}
                    </div>
                ) : filteredProducts.length === 0 ? (
                    <div className="px-4 py-12 text-center">
                        <p className="text-gray-400 dark:text-gray-500 text-sm">{t("liftings.products.no_results")}</p>
                    </div>
                ) : (
                    <>
                        {/* Desktop Table — lg+ */}
                        <div className="hidden lg:block overflow-x-auto">
                            <table className="w-full text-sm">
                                <thead>
                                    <tr className="border-b border-gray-100 dark:border-slate-800 bg-gray-50/50 dark:bg-slate-800/30">
                                        <th className="text-left px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.code")}</th>
                                        <th className="text-left px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.name")}</th>
                                        <th className="text-left px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.category")}</th>
                                        <th className="text-right px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.mrp")}</th>
                                        <th className="text-right px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.dd_price")}</th>
                                        <th className="text-right px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.ret_price")}</th>
                                        <th className="text-center px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.status")}</th>
                                        <th className="text-right px-2 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{t("liftings.products.table.actions")}</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-50 dark:divide-slate-800/50">
                                    {filteredProducts.map((p) => (
                                        <tr key={p.id} className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30 transition-colors">
                                            <td className="px-2 py-1 font-mono text-xs text-gray-600 dark:text-gray-400">{p.product_code}</td>
                                            <td className="px-2 py-1 font-semibold text-gray-900 dark:text-gray-100">{p.product_name}</td>
                                            <td className="px-2 py-1">
                                                <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-primary-50 text-primary-700 dark:bg-primary-500/10 dark:text-primary-300">
                                                    {categoryLabel(String(p.category))}
                                                </span>
                                            </td>
                                            <td className="px-2 py-1 text-right font-mono text-sm text-gray-700 dark:text-gray-300">{formatPrice(p.mrp, p.category)}</td>
                                            <td className="px-2 py-1 text-right font-mono text-sm text-gray-700 dark:text-gray-300">{formatPrice(p.dd_lifting_price, p.category)}</td>
                                            <td className="px-2 py-1 text-right font-mono text-sm text-gray-700 dark:text-gray-300">{formatPrice(p.ret_lifting_price, p.category)}</td>
                                            <td className="px-2 py-1 text-center">
                                                <span
                                                    className={cn(
                                                        "inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold",
                                                        p.status === "Active"
                                                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300"
                                                            : "bg-gray-100 text-gray-500 dark:bg-slate-700 dark:text-gray-400"
                                                    )}
                                                >
                                                    {statusLabel(String(p.status))}
                                                </span>
                                            </td>
                                            <td className="px-2 py-1 text-right">
                                                <div className="flex items-center justify-end gap-1">
                                                    {canEdit && (
                                                        <button
                                                            onClick={() => startEdit(p)}
                                                            className="p-2 text-gray-400 hover:text-primary-500 hover:bg-primary-50 dark:hover:bg-primary-500/10 rounded-lg transition-all"
                                                            title={t("common.edit")}
                                                        >
                                                            <Pencil className="w-4 h-4" />
                                                        </button>
                                                    )}
                                                    {canDelete && (
                                                        <button
                                                            onClick={() => setDeleteTarget(p)}
                                                            className="p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-all"
                                                            title={t("common.delete")}
                                                        >
                                                            <Trash2 className="w-4 h-4" />
                                                        </button>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        {/* Mobile Accordion — below lg */}
                        <div className="lg:hidden divide-y divide-gray-50 dark:divide-slate-800">
                            {filteredProducts.map((p) => {
                                const isExpanded = expandedProductId === p.id;
                                return (
                                    <div key={p.id} className="transition-colors">
                                        <button
                                            onClick={() => setExpandedProductId(isExpanded ? null : p.id)}
                                            className="w-full flex items-center gap-3 px-3.5 py-3 hover:bg-gray-50/30 dark:hover:bg-slate-800/30 transition-colors text-left"
                                        >
                                            <div className="min-w-0 flex-1">
                                                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">{p.product_name}</p>
                                                <div className="flex items-center gap-2 mt-1">
                                                    <span className="text-[10px] font-mono text-gray-400 dark:text-gray-500">{p.product_code}</span>
                                                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary-50 text-primary-700 dark:bg-primary-500/10 dark:text-primary-300">
                                                        {categoryLabel(String(p.category))}
                                                    </span>
                                                </div>
                                            </div>
                                            <span
                                                className={cn(
                                                    "inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0",
                                                    p.status === "Active"
                                                        ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300"
                                                        : "bg-gray-100 text-gray-500 dark:bg-slate-700 dark:text-gray-400"
                                                )}
                                            >
                                                {statusLabel(String(p.status))}
                                            </span>
                                            <ChevronDown className={cn("w-4 h-4 text-gray-400 shrink-0 transition-transform duration-300", isExpanded && "rotate-180")} />
                                        </button>
                                        {isExpanded && (
                                            <div className="px-3.5 pb-3.5 space-y-2.5 animate-in slide-in-from-top-1 duration-200">
                                                <div className="h-px bg-gray-100 dark:bg-slate-800" />
                                                <div className="space-y-1.5">
                                                    {p.subcategory && (
                                                        <div className="flex items-center justify-between gap-3">
                                                            <p className="text-[11px] font-bold text-gray-400 uppercase">{t("liftings.products.subcategory")}</p>
                                                            <p className="text-xs font-medium text-gray-700 dark:text-gray-200 text-right">{p.subcategory}</p>
                                                        </div>
                                                    )}
                                                    <div className="flex items-center justify-between gap-3">
                                                        <p className="text-[11px] font-bold text-gray-400 uppercase">{t("liftings.products.mrp")}</p>
                                                        <p className="text-xs font-mono font-medium text-gray-700 dark:text-gray-200 text-right">{formatPrice(p.mrp, p.category)}</p>
                                                    </div>
                                                    <div className="flex items-center justify-between gap-3">
                                                        <p className="text-[11px] font-bold text-gray-400 uppercase">{t("liftings.products.table.dd_price")}</p>
                                                        <p className="text-xs font-mono font-medium text-gray-700 dark:text-gray-200 text-right">{formatPrice(p.dd_lifting_price, p.category)}</p>
                                                    </div>
                                                    <div className="flex items-center justify-between gap-3">
                                                        <p className="text-[11px] font-bold text-gray-400 uppercase">{t("liftings.products.table.ret_price")}</p>
                                                        <p className="text-xs font-mono font-medium text-gray-700 dark:text-gray-200 text-right">{formatPrice(p.ret_lifting_price, p.category)}</p>
                                                    </div>
                                                </div>
                                                {(canEdit || canDelete) && (
                                                    <div className="flex items-center gap-2 pt-1">
                                                        {canEdit && (
                                                            <button
                                                                onClick={() => startEdit(p)}
                                                                className="flex-1 flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-gray-300 text-xs font-bold hover:bg-gray-50 dark:hover:bg-slate-800 transition-all active:scale-[0.98]"
                                                            >
                                                                <Pencil className="w-3.5 h-3.5" />
                                                                {t("common.edit")}
                                                            </button>
                                                        )}
                                                        {canDelete && (
                                                            <button
                                                                onClick={() => setDeleteTarget(p)}
                                                                className="flex-1 flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border border-red-200 dark:border-red-500/20 text-red-500 text-xs font-bold hover:bg-red-50 dark:hover:bg-red-500/10 transition-all active:scale-[0.98]"
                                                            >
                                                                <Trash2 className="w-3.5 h-3.5" />
                                                                {t("common.delete")}
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </>
                )}
            </div>

            {/* Create / Edit Modal */}
            {formOpen && (
                <div className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center">
                    <div
                        className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
                        onClick={() => !submitting && closeForm()}
                    />
                    <div
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="product-form-title"
                        className="relative w-full sm:max-w-3xl max-h-[92dvh] flex flex-col bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 animate-in slide-in-from-bottom-4 sm:zoom-in-95 duration-200"
                    >
                        <div className="flex items-start justify-between gap-3 px-4 py-4 sm:px-6 border-b border-gray-100 dark:border-slate-800 shrink-0">
                            <div className="flex items-center gap-3 min-w-0">
                                <div className="w-10 h-10 rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/15 dark:text-primary-300 flex items-center justify-center shrink-0">
                                    <Package className="w-5 h-5" />
                                </div>
                                <div className="min-w-0">
                                    <h2
                                        id="product-form-title"
                                        className="text-base sm:text-lg font-bold text-gray-900 dark:text-gray-100 truncate"
                                    >
                                        {formMode === "create"
                                            ? t("liftings.products.create_title")
                                            : t("liftings.products.edit_title")}
                                    </h2>
                                    <p className="text-xs sm:text-sm text-gray-500 dark:text-gray-400">
                                        {t("liftings.products.form_subtitle")}
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={closeForm}
                                disabled={submitting}
                                aria-label={t("liftings.products.close")}
                                className="w-11 h-11 -mr-1 rounded-xl flex items-center justify-center text-gray-500 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.code")} *
                                    </label>
                                    <input
                                        value={form.product_code}
                                        onChange={(e) => setForm((s) => ({ ...s, product_code: e.target.value }))}
                                        placeholder={t("liftings.products.code_placeholder")}
                                        disabled={formMode === "edit" && !allowCodeEdit}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:opacity-50 disabled:cursor-not-allowed disabled:bg-gray-100 dark:disabled:bg-slate-800/50"
                                    />
                                    {formMode === "edit" && !allowCodeEdit && (
                                        <p className="text-[10px] text-gray-400 mt-1">
                                            {t("liftings.products.code_locked")}
                                        </p>
                                    )}
                                    {formMode === "edit" && (
                                        <label className="flex items-center gap-2 mt-2 cursor-pointer group">
                                            <input
                                                type="checkbox"
                                                checked={allowCodeEdit}
                                                onChange={(e) => {
                                                    setAllowCodeEdit(e.target.checked);
                                                    if (!e.target.checked) {
                                                        const original = products.find((p) => p.id === editingId);
                                                        if (original) setForm((s) => ({ ...s, product_code: original.product_code }));
                                                    }
                                                }}
                                                className="w-3.5 h-3.5 rounded border-gray-300 dark:border-slate-600 text-amber-500 focus:ring-amber-400 cursor-pointer"
                                            />
                                            <span className="text-[11px] text-amber-600 dark:text-amber-400 font-medium group-hover:text-amber-700 dark:group-hover:text-amber-300 transition-colors">
                                                {t("liftings.products.code_update")}
                                            </span>
                                        </label>
                                    )}
                                    {formMode === "edit" && allowCodeEdit && (
                                        <p className="text-[10px] text-amber-500 mt-1">
                                            {t("liftings.products.code_update_hint")}
                                        </p>
                                    )}
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.category")} *
                                    </label>
                                    <select
                                        value={form.category}
                                        onChange={(e) => setForm((s) => ({ ...s, category: e.target.value as ProductCategory }))}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm cursor-pointer"
                                    >
                                        {(["SIM", "Scratch Card", "Device", "Other"] as ProductCategory[]).map((c) => (
                                            <option key={c} value={c}>
                                                {categoryLabel(c)}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.subcategory")}
                                    </label>
                                    <input
                                        value={form.subcategory}
                                        onChange={(e) => setForm((s) => ({ ...s, subcategory: e.target.value }))}
                                        placeholder={t("liftings.products.optional")}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm"
                                        list="product-subcategories"
                                    />
                                    <datalist id="product-subcategories">
                                        {subcategories.map((s) => (
                                            <option key={s} value={s} />
                                        ))}
                                    </datalist>
                                </div>

                                <div className="md:col-span-2">
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.name")} *
                                    </label>
                                    <input
                                        value={form.product_name}
                                        onChange={(e) => setForm((s) => ({ ...s, product_name: e.target.value }))}
                                        placeholder={t("liftings.products.name_placeholder")}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm"
                                    />
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.status")} *
                                    </label>
                                    <select
                                        value={form.status}
                                        onChange={(e) => setForm((s) => ({ ...s, status: e.target.value as ProductStatus }))}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm cursor-pointer"
                                    >
                                        {statuses.map((s) => (
                                            <option key={s} value={s}>
                                                {statusLabel(s)}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.mrp")}
                                    </label>
                                    <input
                                        type="number"
                                        step="0.0001"
                                        value={form.mrp}
                                        onChange={(e) => setForm((s) => ({ ...s, mrp: e.target.value }))}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm"
                                    />
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.dd_price")}
                                    </label>
                                    <input
                                        type="number"
                                        step="0.0001"
                                        value={form.dd_lifting_price}
                                        onChange={(e) => setForm((s) => ({ ...s, dd_lifting_price: e.target.value }))}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm"
                                    />
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                                        {t("liftings.products.ret_price")}
                                    </label>
                                    <input
                                        type="number"
                                        step="0.0001"
                                        value={form.ret_lifting_price}
                                        onChange={(e) => setForm((s) => ({ ...s, ret_lifting_price: e.target.value }))}
                                        className="w-full px-4 py-3 sm:py-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-gray-100 outline-none transition-all text-sm"
                                    />
                                </div>
                            </div>
                        </div>

                        <div className="flex flex-col-reverse gap-2 px-4 py-3 sm:flex-row sm:justify-end sm:px-6 sm:py-4 border-t border-gray-100 dark:border-slate-800 shrink-0">
                            <button
                                type="button"
                                onClick={closeForm}
                                disabled={submitting}
                                className="w-full sm:w-auto justify-center px-4 py-3 rounded-lg border border-gray-200 dark:border-slate-800 text-sm font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {t("liftings.products.cancel")}
                            </button>
                            <button
                                type="button"
                                onClick={handleSubmit}
                                disabled={
                                    submitting ||
                                    (formMode === "create" ? !canCreate : !canEdit) ||
                                    !form.product_code.trim() ||
                                    !form.product_name.trim()
                                }
                                className="w-full sm:w-auto justify-center px-5 py-3 bg-primary-600 text-white rounded-lg text-sm font-semibold hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-2 cursor-pointer"
                            >
                                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                                {formMode === "create"
                                    ? t("liftings.products.create")
                                    : t("liftings.products.save")}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Delete Confirmation Modal */}
            <ConfirmationModal
                isOpen={deleteTarget !== null}
                onClose={() => setDeleteTarget(null)}
                onConfirm={handleDelete}
                title={t("liftings.products.delete_title")}
                message={t("liftings.products.delete_message", {
                    name: deleteTarget?.product_name ?? "",
                    code: deleteTarget?.product_code ?? "",
                })}
                confirmText={t("common.delete")}
                type="danger"
                zIndex="z-[110]"
            />
        </div>
    );
}
