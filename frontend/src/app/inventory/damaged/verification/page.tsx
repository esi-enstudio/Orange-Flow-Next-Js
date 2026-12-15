"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, ChevronUp, Home, RefreshCw, ShieldCheck, X } from "lucide-react";
import { toast } from "react-hot-toast";

import axios from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import { InventoryStatusBadge } from "@/components/inventory/InventoryStatusBadge";
import { apiError, formatDate, houseHeaders } from "@/components/inventory/helpers";

interface ReturnLine {
  id: number;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  quantity: number;
}

interface ReturnRow {
  id: number;
  document_no?: string | null;
  status: string;
  business_date?: string | null;
  employee_name?: string | null;
  dms_code?: string | null;
  product_name?: string | null;
  product_code?: string | null;
  total_quantity: number;
  notes?: string | null;
  lines: ReturnLine[];
}

interface ReplacementRow {
  id: number;
  request_no?: string | null;
  status: string;
  employee_name?: string | null;
  dms_code?: string | null;
  retailer_name?: string | null;
  retailer_code?: string | null;
  product_name?: string | null;
  product_code?: string | null;
  requested_quantity: number;
  approved_quantity: number;
  delivered_quantity: number;
  damage_reason: string;
  reason_details?: string | null;
  reported_date?: string | null;
  notes?: string | null;
}

interface SplitValue {
  approved: string;
  rejected: string;
}

export default function DamagedVerificationPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const canVerifyDamaged = hasPermission("inventory.damaged.verify");
  const canVerifyReplacement = hasPermission("inventory.replacement.verify");

  const [loading, setLoading] = useState(true);
  const [returns, setReturns] = useState<ReturnRow[]>([]);
  const [replacements, setReplacements] = useState<ReplacementRow[]>([]);
  const [expandedReturn, setExpandedReturn] = useState<number | null>(null);
  const [expandedReplacement, setExpandedReplacement] = useState<number | null>(null);

  const [verifyReturn, setVerifyReturn] = useState<ReturnRow | null>(null);
  const [splits, setSplits] = useState<Record<number, SplitValue>>({});
  const [returnNotes, setReturnNotes] = useState("");
  const [returnError, setReturnError] = useState<string | null>(null);
  const [savingReturn, setSavingReturn] = useState(false);

  const [verifyReplacement, setVerifyReplacement] = useState<ReplacementRow | null>(null);
  const [approvedQty, setApprovedQty] = useState("");
  const [verificationNotes, setVerificationNotes] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [replacementError, setReplacementError] = useState<string | null>(null);
  const [savingReplacement, setSavingReplacement] = useState(false);

  const fetchQueue = useCallback(async () => {
    if (!houseId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [returnRes, submittedRes, receivedRes] = await Promise.all([
        axios.get("/v1/inventory/damaged/returns", {
          params: { status: "submitted", page: 1, per_page: 100 },
          headers: houseHeaders(houseId),
        }),
        axios.get("/v1/inventory/replacements", {
          params: { status: "submitted", page: 1, per_page: 100 },
          headers: houseHeaders(houseId),
        }),
        axios.get("/v1/inventory/replacements", {
          params: { status: "received", page: 1, per_page: 100 },
          headers: houseHeaders(houseId),
        }),
      ]);
      setReturns(returnRes.data.data || []);
      const combined = [
        ...(submittedRes.data.data || []),
        ...(receivedRes.data.data || []),
      ];
      combined.sort((a: ReplacementRow, b: ReplacementRow) => b.id - a.id);
      setReplacements(combined);
    } catch (err) {
      toast.error(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setLoading(false);
    }
  }, [houseId, t]);

  useEffect(() => {
    fetchQueue();
  }, [fetchQueue]);

  if (!canVerifyDamaged && !canVerifyReplacement) return <AccessDenied />;

  if (!houseId) {
    return (
      <div className="w-full min-w-0 space-y-3">
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
          {t("inventory.common.require_house")}
        </div>
      </div>
    );
  }

  const openReturnModal = (row: ReturnRow) => {
    const initial: Record<number, SplitValue> = {};
    for (const line of row.lines || []) {
      initial[line.id] = { approved: String(line.quantity), rejected: "0" };
    }
    setSplits(initial);
    setReturnNotes("");
    setReturnError(null);
    setVerifyReturn(row);
  };

  const submitReturnVerify = async () => {
    if (!verifyReturn) return;
    setReturnError(null);
    const lines: { line_id: number; approved_quantity: number; rejected_quantity: number }[] = [];
    for (const line of verifyReturn.lines || []) {
      const split = splits[line.id] || { approved: "0", rejected: "0" };
      const approved = Number.parseInt(split.approved || "0", 10);
      const rejected = Number.parseInt(split.rejected || "0", 10);
      if (!Number.isFinite(approved) || !Number.isFinite(rejected) || approved < 0 || rejected < 0) {
        setReturnError(t("inventory.common.invalid_quantity"));
        return;
      }
      if (approved + rejected !== line.quantity) {
        setReturnError(
          t("inventory.damaged_verification.quantity_mismatch", {
            product: line.product_name || line.product_code || `#${line.product_id}`,
            quantity: line.quantity,
          })
        );
        return;
      }
      lines.push({
        line_id: line.id,
        approved_quantity: approved,
        rejected_quantity: rejected,
      });
    }
    setSavingReturn(true);
    try {
      await axios.post(
        `/v1/inventory/damaged/returns/${verifyReturn.id}/verify`,
        { lines, notes: returnNotes.trim() || undefined },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.damaged_verification.verify_success"));
      setVerifyReturn(null);
      fetchQueue();
    } catch (err) {
      setReturnError(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setSavingReturn(false);
    }
  };

  const openReplacementModal = (row: ReplacementRow) => {
    setApprovedQty(String(row.requested_quantity));
    setVerificationNotes("");
    setRejectReason("");
    setReplacementError(null);
    setVerifyReplacement(row);
  };

  const submitApprove = async () => {
    if (!verifyReplacement) return;
    setReplacementError(null);
    const quantity = Number.parseInt(approvedQty, 10);
    if (
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      quantity > verifyReplacement.requested_quantity
    ) {
      setReplacementError(t("inventory.common.invalid_quantity"));
      return;
    }
    setSavingReplacement(true);
    try {
      await axios.post(
        `/v1/inventory/replacements/${verifyReplacement.id}/approve`,
        {
          approved_quantity: quantity,
          verification_notes: verificationNotes.trim() || undefined,
        },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.damaged_verification.approve_success"));
      setVerifyReplacement(null);
      fetchQueue();
    } catch (err) {
      setReplacementError(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setSavingReplacement(false);
    }
  };

  const submitReject = async () => {
    if (!verifyReplacement) return;
    setReplacementError(null);
    if (!rejectReason.trim()) {
      setReplacementError(t("inventory.damaged_verification.reject_required"));
      return;
    }
    setSavingReplacement(true);
    try {
      await axios.post(
        `/v1/inventory/replacements/${verifyReplacement.id}/reject`,
        { reject_reason: rejectReason.trim() },
        { headers: houseHeaders(houseId) }
      );
      toast.success(t("inventory.damaged_verification.reject_success"));
      setVerifyReplacement(null);
      fetchQueue();
    } catch (err) {
      setReplacementError(apiError(err, t("inventory.common.error_generic")).message);
    } finally {
      setSavingReplacement(false);
    }
  };

  return (
    <div className="w-full min-w-0 space-y-3 sm:space-y-5">
      <header className="space-y-3 border-b border-gray-100 pb-3 dark:border-slate-800">
        <nav
          aria-label={t("inventory.common.breadcrumb_label")}
          className="text-xs text-gray-500 dark:text-gray-400"
        >
          <ol className="flex flex-wrap items-center gap-1.5">
            <li>
              <Link
                href="/"
                className="inline-flex items-center gap-1 transition-colors hover:text-gray-700 dark:hover:text-gray-200"
              >
                <Home aria-hidden="true" className="h-3.5 w-3.5" />
                {t("inventory.common.breadcrumb_home")}
              </Link>
            </li>
            <li aria-hidden="true">
              <ChevronRight className="h-3.5 w-3.5" />
            </li>
            <li>{t("nav.inventory")}</li>
            <li aria-hidden="true">
              <ChevronRight className="h-3.5 w-3.5" />
            </li>
            <li aria-current="page" className="font-medium text-gray-700 dark:text-gray-200">
              {t("inventory.damaged_verification.title")}
            </li>
          </ol>
        </nav>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2 sm:gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-100 dark:bg-sky-500/20">
              <ShieldCheck className="h-5 w-5 text-sky-600 dark:text-sky-400" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-xl font-bold text-gray-900 dark:text-gray-100 sm:text-2xl">
                  {t("inventory.damaged_verification.title")}
                </h1>
                <PageGuideModal pageKey="inventory.damaged_verification" />
              </div>
              <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 sm:text-sm">
                {t("inventory.damaged_verification.description")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={fetchQueue}
            className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-4 w-4" />
            {t("inventory.common.refresh")}
          </button>
        </div>
      </header>

      <section className="overflow-hidden rounded-xl border border-gray-100 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-slate-800">
          <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
            {t("inventory.damaged_verification.returns_title")}
          </h2>
          <span className="rounded-full bg-primary-50 px-2 py-0.5 text-xs font-semibold text-primary-700 dark:bg-primary-500/10 dark:text-primary-300">
            {returns.length}
          </span>
        </div>
        {loading ? (
          <div className="space-y-3 p-4">
            {Array.from({ length: 3 }).map((_, index) => (
              <div key={index} className="animate-pulse space-y-2">
                <div className="h-3 w-32 rounded bg-gray-200 dark:bg-slate-700" />
                <div className="h-2.5 w-48 rounded bg-gray-100 dark:bg-slate-800" />
              </div>
            ))}
          </div>
        ) : returns.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-sm font-medium text-gray-600 dark:text-gray-300">
              {t("inventory.damaged_verification.returns_empty")}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t("inventory.damaged_verification.returns_empty_desc")}
            </p>
          </div>
        ) : (
          <>
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                  <tr>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.document_no")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.employee")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.product")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.common.quantity")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.business_date")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_verification.actions")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {returns.map((row) => (
                    <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                      <td className="border border-gray-200 px-2 py-1 font-medium dark:border-slate-700">
                        {row.document_no || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        {row.employee_name || row.dms_code || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        {row.product_name || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                        {row.total_quantity}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 whitespace-nowrap dark:border-slate-700">
                        {formatDate(row.business_date)}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {canVerifyDamaged ? (
                          <button
                            type="button"
                            onClick={() => openReturnModal(row)}
                            className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-3 text-xs font-medium text-white hover:bg-primary-700"
                          >
                            {t("inventory.damaged_verification.verify_button")}
                          </button>
                        ) : (
                          <span className="text-xs text-gray-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="space-y-2 p-3 lg:hidden">
              {returns.map((row) => {
                const expanded = expandedReturn === row.id;
                return (
                  <div key={row.id} className="rounded-xl border border-gray-200 dark:border-slate-700">
                    <button
                      type="button"
                      onClick={() => setExpandedReturn(expanded ? null : row.id)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 p-3 text-left"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold">{row.document_no || "—"}</p>
                        <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                          {row.employee_name || "—"} · {row.product_name || "—"} · {row.total_quantity}
                        </p>
                      </div>
                      {expanded ? <ChevronUp className="h-4 w-4 text-gray-400" /> : <ChevronDown className="h-4 w-4 text-gray-400" />}
                    </button>
                    {expanded ? (
                      <div className="space-y-2 border-t border-gray-100 p-3 dark:border-slate-800">
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {t("inventory.common.business_date")}: {formatDate(row.business_date)}
                        </p>
                        {canVerifyDamaged ? (
                          <button
                            type="button"
                            onClick={() => openReturnModal(row)}
                            className="min-h-11 w-full cursor-pointer rounded-lg bg-primary-600 px-3 text-xs font-medium text-white"
                          >
                            {t("inventory.damaged_verification.verify_button")}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      <section className="overflow-hidden rounded-xl border border-gray-100 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-slate-800">
          <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
            {t("inventory.damaged_verification.replacements_title")}
          </h2>
          <span className="rounded-full bg-primary-50 px-2 py-0.5 text-xs font-semibold text-primary-700 dark:bg-primary-500/10 dark:text-primary-300">
            {replacements.length}
          </span>
        </div>
        {loading ? (
          <div className="space-y-3 p-4">
            {Array.from({ length: 3 }).map((_, index) => (
              <div key={index} className="animate-pulse space-y-2">
                <div className="h-3 w-32 rounded bg-gray-200 dark:bg-slate-700" />
                <div className="h-2.5 w-48 rounded bg-gray-100 dark:bg-slate-800" />
              </div>
            ))}
          </div>
        ) : replacements.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-sm font-medium text-gray-600 dark:text-gray-300">
              {t("inventory.damaged_verification.replacements_empty")}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t("inventory.damaged_verification.replacements_empty_desc")}
            </p>
          </div>
        ) : (
          <>
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
                  <tr>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.document_no")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.damaged_verification.retailer")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.employee")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.product")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.common.quantity")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">
                      {t("inventory.common.status")}
                    </th>
                    <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                      {t("inventory.damaged_verification.actions")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {replacements.map((row) => (
                    <tr key={row.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                      <td className="border border-gray-200 px-2 py-1 font-medium dark:border-slate-700">
                        {row.request_no || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <p>{row.retailer_name || "—"}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          {row.retailer_code || ""}
                        </p>
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        {row.employee_name || row.dms_code || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        {row.product_name || "—"}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right font-semibold dark:border-slate-700">
                        {row.requested_quantity}
                      </td>
                      <td className="border border-gray-200 px-2 py-1 dark:border-slate-700">
                        <InventoryStatusBadge status={row.status} />
                      </td>
                      <td className="border border-gray-200 px-2 py-1 text-right dark:border-slate-700">
                        {canVerifyReplacement ? (
                          <button
                            type="button"
                            onClick={() => openReplacementModal(row)}
                            className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-3 text-xs font-medium text-white hover:bg-primary-700"
                          >
                            {t("inventory.damaged_verification.verify_button")}
                          </button>
                        ) : (
                          <span className="text-xs text-gray-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="space-y-2 p-3 lg:hidden">
              {replacements.map((row) => {
                const expanded = expandedReplacement === row.id;
                return (
                  <div key={row.id} className="rounded-xl border border-gray-200 dark:border-slate-700">
                    <button
                      type="button"
                      onClick={() => setExpandedReplacement(expanded ? null : row.id)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 p-3 text-left"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold">{row.request_no || "—"}</p>
                        <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                          {row.retailer_name || "—"} · {row.product_name || "—"} · {row.requested_quantity}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <InventoryStatusBadge status={row.status} />
                        {expanded ? <ChevronUp className="h-4 w-4 text-gray-400" /> : <ChevronDown className="h-4 w-4 text-gray-400" />}
                      </div>
                    </button>
                    {expanded ? (
                      <div className="space-y-2 border-t border-gray-100 p-3 dark:border-slate-800">
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {t("inventory.common.employee")}: {row.employee_name || "—"}
                        </p>
                        {canVerifyReplacement ? (
                          <button
                            type="button"
                            onClick={() => openReplacementModal(row)}
                            className="min-h-11 w-full cursor-pointer rounded-lg bg-primary-600 px-3 text-xs font-medium text-white"
                          >
                            {t("inventory.damaged_verification.verify_button")}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {verifyReturn ? (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.damaged_verification.verify_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {t("inventory.damaged_verification.verify_desc")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setVerifyReturn(null)}
                aria-label={t("inventory.common.close")}
                className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3">
              {(verifyReturn.lines || []).map((line) => {
                const split = splits[line.id] || { approved: "0", rejected: "0" };
                return (
                  <div
                    key={line.id}
                    className="rounded-xl border border-gray-200 p-3 dark:border-slate-700"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <p className="text-sm font-medium">
                        {line.product_name || "—"}{" "}
                        <span className="text-[11px] text-gray-500">
                          {line.product_code || ""}
                        </span>
                      </p>
                      <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">
                        {t("inventory.common.quantity")}: {line.quantity}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300">
                          {t("inventory.damaged_verification.approved_quantity")}
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={line.quantity}
                          value={split.approved}
                          onChange={(event) =>
                            setSplits((current) => ({
                              ...current,
                              [line.id]: { ...split, approved: event.target.value },
                            }))
                          }
                          className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300">
                          {t("inventory.damaged_verification.rejected_quantity")}
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={line.quantity}
                          value={split.rejected}
                          onChange={(event) =>
                            setSplits((current) => ({
                              ...current,
                              [line.id]: { ...split, rejected: event.target.value },
                            }))
                          }
                          className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.common.notes")}
                </label>
                <textarea
                  value={returnNotes}
                  onChange={(event) => setReturnNotes(event.target.value)}
                  rows={3}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
              </div>
              {returnError ? (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-500/10 dark:text-red-300">
                  {returnError}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setVerifyReturn(null)}
                  className="min-h-11 cursor-pointer rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 dark:border-slate-700 dark:text-gray-300"
                >
                  {t("inventory.common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={savingReturn}
                  onClick={submitReturnVerify}
                  className="min-h-11 cursor-pointer rounded-lg bg-primary-600 px-5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {savingReturn ? t("inventory.common.saving") : t("inventory.damaged_verification.verify_button")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {verifyReplacement ? (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  {t("inventory.damaged_verification.replacement_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {verifyReplacement.request_no} · {verifyReplacement.retailer_name} ·{" "}
                  {verifyReplacement.product_name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setVerifyReplacement(null)}
                aria-label={t("inventory.common.close")}
                className="cursor-pointer rounded-lg p-2 text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.damaged_verification.approved_quantity")}
                </label>
                <input
                  type="number"
                  min={1}
                  max={verifyReplacement.requested_quantity}
                  value={approvedQty}
                  onChange={(event) => setApprovedQty(event.target.value)}
                  className="h-11 w-full rounded-xl border border-gray-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
                <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                  {t("inventory.damaged_verification.requested_hint", {
                    quantity: verifyReplacement.requested_quantity,
                  })}
                </p>
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.damaged_verification.verification_notes")}
                </label>
                <textarea
                  value={verificationNotes}
                  onChange={(event) => setVerificationNotes(event.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
              </div>
              <button
                type="button"
                disabled={savingReplacement}
                onClick={submitApprove}
                className="min-h-11 w-full cursor-pointer rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {savingReplacement
                  ? t("inventory.common.saving")
                  : t("inventory.damaged_verification.approve_button")}
              </button>
              <div className="border-t border-gray-100 pt-4 dark:border-slate-800">
                <label className="mb-1.5 block text-sm font-bold text-gray-700 dark:text-gray-300">
                  {t("inventory.damaged_verification.reject_reason")}
                </label>
                <textarea
                  value={rejectReason}
                  onChange={(event) => setRejectReason(event.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-slate-800 dark:bg-slate-900"
                />
                <button
                  type="button"
                  disabled={savingReplacement}
                  onClick={submitReject}
                  className="mt-2 min-h-11 w-full cursor-pointer rounded-lg border border-red-200 bg-red-50 px-4 text-sm font-medium text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-800 dark:bg-red-500/10 dark:text-red-300"
                >
                  {savingReplacement
                    ? t("inventory.common.saving")
                    : t("inventory.damaged_verification.reject_button")}
                </button>
              </div>
              {replacementError ? (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-500/10 dark:text-red-300">
                  {replacementError}
                </p>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
