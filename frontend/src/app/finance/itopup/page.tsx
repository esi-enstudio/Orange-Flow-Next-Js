"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRightLeft,
  BadgeCheck,
  Loader2,
  Plus,
  RefreshCw,
  Smartphone,
  Wallet,
} from "lucide-react";
import { toast } from "react-hot-toast";

import apiClient from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/i18n/useLanguage";
import { AccessDenied } from "@/components/ui/AccessDenied";
import PageGuideModal from "@/components/PageGuideModal";
import {
  EmptyState,
  Field,
  FieldError,
  Modal,
  Pagination,
  StatusPill,
  SummaryCard,
  TableSkeleton,
  apiError,
  btnIcon,
  btnPrimary,
  btnSecondary,
  cardClass,
  formatDate,
  formatDateTime,
  inputClass,
  money,
  selectClass,
  todayISO,
  type PaginationMeta,
} from "@/components/finance/ui";

interface BalanceRow {
  employee_id: number | null;
  employee_name: string;
  balance: number;
}

interface HolderRow {
  employee_id: number | null;
  employee_name: string;
  opening_balance: number;
  received: number;
  used: number;
  returned: number;
  adjustment: number;
  closing_balance: number;
  expected_closing: number;
}

interface EntryRow {
  id: number;
  employee_id: number | null;
  employee_name: string;
  entry_type: string;
  amount: number;
  reference: string | null;
  report_source: string;
  is_verified: boolean;
  verified_amount: number | null;
  discrepancy: number;
  notes: string | null;
}

interface Reconciliation {
  business_date: string;
  holders: HolderRow[];
  entries: EntryRow[];
}

interface TransferRow {
  id: number;
  from_employee_id: number | null;
  from_employee_name: string;
  to_employee_id: number | null;
  to_employee_name: string;
  amount: number;
  movement: string;
  notes: string | null;
  created_at: string | null;
}

interface EmployeeOption {
  id: number;
  employee_name: string | null;
  employee_id: string | null;
  employee_type: string | null;
}

interface CycleHolder {
  employee_id: number;
  employee_name: string | null;
  employee_type: string | null;
  issued: number;
  sold: number;
  returned: number;
  shortage: number;
  settlements: number;
  balance: number | null;
  last_settlement_at: string | null;
}

interface CycleSettlement {
  id: number;
  sale_id: number;
  sale_no: string | null;
  employee_id: number;
  employee_name: string | null;
  business_date: string;
  sold: number;
  returned: number;
  balance_before_return: number;
  shortage: number;
  recovered: number;
  remaining: number;
  status: string;
  settled_at: string | null;
  can_void: boolean;
}

interface CyclePayload {
  business_date: string;
  is_today: boolean;
  mother_sim_balance: number | null;
  summary: { issued: number; sold: number; returned: number; shortage: number };
  holders: CycleHolder[];
  settlements: CycleSettlement[];
}

interface ShortageItem {
  id: number;
  business_date: string;
  employee_id: number;
  employee_name: string | null;
  shortage: number;
  recovered: number;
  remaining: number;
  status: string;
  settled_at: string | null;
}

interface ShortagePayload {
  items: ShortageItem[];
  totals: { shortage: number; recovered: number; remaining: number };
}

interface LiftingRow {
  id: number;
  lifting_date: string | null;
  status: string;
  total_bank_deposit: number;
  total_lifting_amount: number;
  itopup_amount: number;
  credited_amount: number;
  pending_amount: number;
}

const EMPTY_ENTRY = {
  employee_id: "mother",
  business_date: todayISO(),
  entry_type: "usage",
  amount: "",
  reference: "",
  report_source: "manual",
  notes: "",
};

const EMPTY_TRANSFER = {
  from: "mother",
  to: "",
  amount: "",
  movement: "other",
  notes: "",
};

type Tab = "balances" | "reconciliation" | "cycle" | "transfers" | "lifting";

export default function ITopUpPage() {
  const { t } = useLanguage();
  const { hasPermission, selectedHouse } = useAuth();
  const houseId = selectedHouse?.id;

  const [tab, setTab] = useState<Tab>("balances");

  const [balances, setBalances] = useState<BalanceRow[]>([]);
  const [balancesLoading, setBalancesLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [reconDate, setReconDate] = useState(todayISO());
  const [recon, setRecon] = useState<Reconciliation | null>(null);
  const [reconLoading, setReconLoading] = useState(false);

  const [cycleDate, setCycleDate] = useState(todayISO());
  const [cycle, setCycle] = useState<CyclePayload | null>(null);
  const [cycleLoading, setCycleLoading] = useState(false);
  const [shortages, setShortages] = useState<ShortagePayload | null>(null);
  const [shortagesLoading, setShortagesLoading] = useState(false);
  const cycleRequestId = useRef(0);
  const shortageRequestId = useRef(0);

  const [transfers, setTransfers] = useState<TransferRow[]>([]);
  const [transferPage, setTransferPage] = useState(1);
  const [transferPagination, setTransferPagination] = useState<PaginationMeta | null>(null);
  const [transfersLoading, setTransfersLoading] = useState(false);

  const [lifting, setLifting] = useState<LiftingRow[]>([]);
  const [liftingPage, setLiftingPage] = useState(1);
  const [liftingPagination, setLiftingPagination] = useState<PaginationMeta | null>(null);
  const [liftingLoading, setLiftingLoading] = useState(false);
  const [selectedLifting, setSelectedLifting] = useState<number[]>([]);
  const [crediting, setCrediting] = useState(false);

  const [employees, setEmployees] = useState<EmployeeOption[]>([]);

  const [showEntry, setShowEntry] = useState(false);
  const [entryForm, setEntryForm] = useState({ ...EMPTY_ENTRY });
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({});
  const [entryError, setEntryError] = useState<string | null>(null);
  const [savingEntry, setSavingEntry] = useState(false);

  const [showTransfer, setShowTransfer] = useState(false);
  const [transferForm, setTransferForm] = useState({ ...EMPTY_TRANSFER });
  const [transferErrors, setTransferErrors] = useState<Record<string, string>>({});
  const [transferError, setTransferError] = useState<string | null>(null);
  const [savingTransfer, setSavingTransfer] = useState(false);

  const [verifyTarget, setVerifyTarget] = useState<EntryRow | null>(null);
  const [verifyAmount, setVerifyAmount] = useState("");
  const [verifyNotes, setVerifyNotes] = useState("");
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

  const [voidTarget, setVoidTarget] = useState<CycleSettlement | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voidError, setVoidError] = useState<string | null>(null);
  const [voiding, setVoiding] = useState(false);
  const [resettleTarget, setResettleTarget] = useState<CycleSettlement | null>(null);
  const [resettleSold, setResettleSold] = useState("");
  const [resettleReturned, setResettleReturned] = useState("");
  const [resettleError, setResettleError] = useState<string | null>(null);
  const [resettling, setResettling] = useState(false);
  const [recoverTarget, setRecoverTarget] = useState<ShortageItem | null>(null);
  const [recoverAmount, setRecoverAmount] = useState("");
  const [recoverNote, setRecoverNote] = useState("");
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);

  const canCreate = hasPermission("itopup_balance.create");
  const canVerify = hasPermission("itopup_balance.verify");

  const headers = houseId ? { "X-House-ID": String(houseId) } : {};

  const fetchBalances = useCallback(
    async (silent = false) => {
      if (!houseId) {
        setBalancesLoading(false);
        return;
      }
      if (silent) setRefreshing(true);
      else setBalancesLoading(true);
      try {
        const res = await apiClient.get("/v1/finance/itopup/balances", { headers });
        setBalances(res.data?.data || []);
      } catch (err) {
        toast.error(apiError(err, t("finance.common.error_generic")).message);
      } finally {
        setBalancesLoading(false);
        setRefreshing(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [houseId, t]
  );

  const fetchReconciliation = useCallback(async () => {
    if (!houseId) return;
    setReconLoading(true);
    try {
      const res = await apiClient.get("/v1/finance/itopup/reconciliation", {
        params: { date: reconDate },
        headers,
      });
      setRecon(res.data?.data || null);
    } catch (err) {
      toast.error(apiError(err, t("finance.common.error_generic")).message);
      setRecon(null);
    } finally {
      setReconLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId, reconDate, t]);

  const fetchCycle = useCallback(async () => {
    if (!houseId) return;
    const requestId = ++cycleRequestId.current;
    setCycle(null);
    setCycleLoading(true);
    try {
      const res = await apiClient.get("/v1/finance/itopup/cycle", {
        params: { date: cycleDate },
        headers,
      });
      if (requestId !== cycleRequestId.current) return;
      setCycle(res.data?.data || null);
    } catch (err) {
      if (requestId !== cycleRequestId.current) return;
      toast.error(apiError(err, t("finance.common.error_generic")).message);
      setCycle(null);
    } finally {
      if (requestId === cycleRequestId.current) setCycleLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId, cycleDate, t]);

  const fetchShortages = useCallback(async () => {
    if (!houseId) return;
    const requestId = ++shortageRequestId.current;
    setShortages(null);
    setShortagesLoading(true);
    try {
      const res = await apiClient.get("/v1/finance/itopup/shortages", {
        params: { status: "all" },
        headers,
      });
      if (requestId !== shortageRequestId.current) return;
      setShortages(res.data?.data || null);
    } catch (err) {
      if (requestId !== shortageRequestId.current) return;
      toast.error(apiError(err, t("finance.common.error_generic")).message);
      setShortages(null);
    } finally {
      if (requestId === shortageRequestId.current) setShortagesLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId, t]);

  const fetchTransfers = useCallback(async () => {
    if (!houseId) return;
    setTransfersLoading(true);
    try {
      const res = await apiClient.get("/v1/finance/itopup/transfers", {
        params: { page: transferPage, per_page: 20 },
        headers,
      });
      setTransfers(res.data?.data || []);
      setTransferPagination(res.data?.pagination || null);
    } catch (err) {
      toast.error(apiError(err, t("finance.common.error_generic")).message);
    } finally {
      setTransfersLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId, transferPage, t]);

  const fetchLifting = useCallback(async () => {
    if (!houseId) return;
    setLiftingLoading(true);
    try {
      const res = await apiClient.get("/v1/finance/itopup/lifting", {
        params: { page: liftingPage, per_page: 20 },
        headers,
      });
      setLifting(res.data?.data || []);
      setLiftingPagination(res.data?.pagination || null);
      setSelectedLifting([]);
    } catch (err) {
      toast.error(apiError(err, t("finance.common.error_generic")).message);
    } finally {
      setLiftingLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId, liftingPage, t]);

  useEffect(() => {
    fetchBalances();
  }, [fetchBalances]);

  useEffect(() => {
    if (!houseId) return;
    apiClient
      .get("/v1/finance/employees", { headers })
      .then((res) => setEmployees(res.data?.data || []))
      .catch(() => setEmployees([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId]);

  useEffect(() => {
    if (tab === "reconciliation") fetchReconciliation();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, reconDate, houseId]);

  useEffect(() => {
    cycleRequestId.current += 1;
    shortageRequestId.current += 1;
  }, [houseId, cycleDate]);

  useEffect(() => {
    if (tab === "cycle") {
      fetchCycle();
      fetchShortages();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, cycleDate, houseId]);

  useEffect(() => {
    if (tab === "transfers") fetchTransfers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, transferPage, houseId]);

  useEffect(() => {
    if (tab === "lifting") fetchLifting();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, liftingPage, houseId]);

  const refreshAll = async () => {
    await fetchBalances(true);
    if (tab === "reconciliation") await fetchReconciliation();
    if (tab === "cycle") {
      await fetchCycle();
      await fetchShortages();
    }
    if (tab === "transfers") await fetchTransfers();
    if (tab === "lifting") await fetchLifting();
  };

  const openEntry = () => {
    setEntryForm({ ...EMPTY_ENTRY, business_date: reconDate || todayISO() });
    setEntryErrors({});
    setEntryError(null);
    setShowEntry(true);
  };

  const submitEntry = async () => {
    const errors: Record<string, string> = {};
    const amount = Number(entryForm.amount);
    if (!entryForm.amount || Number.isNaN(amount) || amount <= 0) {
      errors.amount = t("finance.itopup.validation.amount");
    }
    if (!entryForm.entry_type) errors.entry_type = t("finance.common.required_field");
    if (Object.keys(errors).length) {
      setEntryErrors(errors);
      return;
    }

    setSavingEntry(true);
    setEntryError(null);
    try {
      await apiClient.post(
        "/v1/finance/itopup/entries",
        {
          employee_id: entryForm.employee_id === "mother" ? null : Number(entryForm.employee_id),
          business_date: entryForm.business_date || null,
          entry_type: entryForm.entry_type,
          amount,
          reference: entryForm.reference.trim() || null,
          report_source: entryForm.report_source,
          notes: entryForm.notes.trim() || null,
        },
        { headers }
      );
      toast.success(t("finance.itopup.entry_created"));
      setShowEntry(false);
      await fetchBalances(true);
      await fetchReconciliation();
      setTab("reconciliation");
    } catch (err) {
      const { message, fields } = apiError(err, t("finance.common.error_generic"));
      setEntryError(message);
      if (fields) setEntryErrors(fields);
    } finally {
      setSavingEntry(false);
    }
  };

  const creditLifting = async (ids: number[]) => {
    if (!ids.length || crediting) return;
    setCrediting(true);
    try {
      const res = await apiClient.post(
        "/v1/finance/itopup/lifting/credit",
        { lifting_ids: ids },
        { headers }
      );
      const credited = Number(res.data?.data?.credited_total || 0);
      toast.success(
        t("finance.itopup.lifting.credit_success", { amount: money(credited) })
      );
      setSelectedLifting([]);
      await Promise.all([fetchBalances(true), fetchLifting()]);
    } catch (err) {
      toast.error(apiError(err, t("finance.common.error_generic")).message);
    } finally {
      setCrediting(false);
    }
  };

  const toggleLifting = (id: number) => {
    setSelectedLifting((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id]
    );
  };

  const openTransfer = () => {
    setTransferForm({ ...EMPTY_TRANSFER });
    setTransferErrors({});
    setTransferError(null);
    setShowTransfer(true);
  };  const submitTransfer = async () => {
    const errors: Record<string, string> = {};
    if (transferForm.from === "" && transferForm.to === "") {
      errors.to = t("finance.itopup.validation.transfer_party");
    }
    if (transferForm.from !== "" && transferForm.from === transferForm.to) {
      errors.to = t("finance.itopup.validation.same_party");
    }
    const amount = Number(transferForm.amount);
    if (!transferForm.amount || Number.isNaN(amount) || amount <= 0) {
      errors.amount = t("finance.itopup.validation.amount");
    }
    if (Object.keys(errors).length) {
      setTransferErrors(errors);
      return;
    }

    setSavingTransfer(true);
    setTransferError(null);
    try {
      await apiClient.post(
        "/v1/finance/itopup/transfers",
        {
          from_employee_id:
            transferForm.from === "mother" || transferForm.from === ""
              ? null
              : Number(transferForm.from),
          to_employee_id:
            transferForm.to === "mother" || transferForm.to === ""
              ? null
              : Number(transferForm.to),
          amount,
          movement: transferForm.movement,
          notes: transferForm.notes.trim() || null,
        },
        { headers }
      );
      toast.success(t("finance.itopup.transfer_created"));
      setShowTransfer(false);
      await fetchBalances(true);
      if (tab === "transfers") await fetchTransfers();
    } catch (err) {
      const { message, fields } = apiError(err, t("finance.common.error_generic"));
      setTransferError(message);
      if (fields) setTransferErrors(fields);
    } finally {
      setSavingTransfer(false);
    }
  };

  const openVerify = (entry: EntryRow) => {
    setVerifyTarget(entry);
    setVerifyAmount(entry.verified_amount !== null ? String(entry.verified_amount) : String(entry.amount));
    setVerifyNotes("");
    setVerifyError(null);
  };

  const submitVerify = async () => {
    if (!verifyTarget) return;
    const amount = Number(verifyAmount);
    if (verifyAmount === "" || Number.isNaN(amount) || amount < 0) {
      setVerifyError(t("finance.itopup.validation.verified_amount"));
      return;
    }
    setVerifying(true);
    setVerifyError(null);
    try {
      await apiClient.post(
        `/v1/finance/itopup/entries/${verifyTarget.id}/verify`,
        { verified_amount: amount, notes: verifyNotes.trim() || null },
        { headers }
      );
      toast.success(t("finance.itopup.verified_toast"));
      setVerifyTarget(null);
      await fetchReconciliation();
    } catch (err) {
      const { message } = apiError(err, t("finance.common.error_generic"));
      setVerifyError(message);
    } finally {
      setVerifying(false);
    }
  };

  const submitVoid = async () => {
    if (!voidTarget) return;
    const reason = voidReason.trim();
    if (reason.length < 3) {
      setVoidError(t("finance.itopup.cycle.validation_reason"));
      return;
    }
    setVoiding(true);
    setVoidError(null);
    try {
      await apiClient.post(
        `/v1/finance/itopup/settlements/${voidTarget.id}/void`,
        { reason },
        { headers }
      );
      toast.success(t("finance.itopup.cycle.void_success"));
      setVoidTarget(null);
      await Promise.all([fetchCycle(), fetchShortages()]);
    } catch (err) {
      setVoidError(apiError(err, t("finance.common.error_generic")).message);
    } finally {
      setVoiding(false);
    }
  };

  const openResettle = (settlement: CycleSettlement) => {
    setResettleTarget(settlement);
    setResettleSold(String(settlement.sold));
    setResettleReturned(String(settlement.returned));
    setResettleError(null);
  };

  const submitResettle = async () => {
    if (!resettleTarget) return;
    const sold = Number(resettleSold);
    const returned = Number(resettleReturned);
    if (
      resettleSold === "" ||
      resettleReturned === "" ||
      !Number.isFinite(sold) ||
      !Number.isFinite(returned) ||
      sold < 0 ||
      returned < 0
    ) {
      setResettleError(t("finance.itopup.validation.amount"));
      return;
    }
    setResettling(true);
    setResettleError(null);
    try {
      await apiClient.post(
        "/v1/finance/itopup/settlements",
        {
          sale_id: resettleTarget.sale_id,
          itopup_sold: sold,
          itopup_returned: returned,
        },
        { headers }
      );
      toast.success(t("finance.itopup.cycle.settle_again_success"));
      setResettleTarget(null);
      await Promise.all([fetchCycle(), fetchShortages()]);
    } catch (err) {
      const { message, fields } = apiError(err, t("finance.common.error_generic"));
      setResettleError(fields ? Object.values(fields).join("; ") : message);
    } finally {
      setResettling(false);
    }
  };

  const openRecover = (shortage: ShortageItem) => {
    setRecoverTarget(shortage);
    setRecoverAmount(String(shortage.remaining));
    setRecoverNote("");
    setRecoverError(null);
  };

  const submitRecover = async () => {
    if (!recoverTarget) return;
    const amount = Number(recoverAmount);
    if (
      recoverAmount === "" ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > recoverTarget.remaining
    ) {
      setRecoverError(t("finance.itopup.cycle.validation_amount"));
      return;
    }
    setRecovering(true);
    setRecoverError(null);
    try {
      await apiClient.post(
        `/v1/finance/itopup/shortages/${recoverTarget.id}/recover`,
        { amount, note: recoverNote.trim() || null },
        { headers }
      );
      toast.success(t("finance.itopup.cycle.recover_success"));
      setRecoverTarget(null);
      await Promise.all([fetchCycle(), fetchShortages()]);
    } catch (err) {
      setRecoverError(apiError(err, t("finance.common.error_generic")).message);
    } finally {
      setRecovering(false);
    }
  };

  const motherBalance = balances.find((row) => row.employee_id === null)?.balance ?? 0;
  const holderBalances = balances.filter((row) => row.employee_id !== null);
  const pendingLiftingIds = lifting
    .filter((row) => Number(row.pending_amount) > 0)
    .map((row) => row.id);
  const allPendingSelected =
    pendingLiftingIds.length > 0 &&
    pendingLiftingIds.every((id) => selectedLifting.includes(id));
  const totalHolderBalance = holderBalances.reduce((sum, row) => sum + Number(row.balance || 0), 0);
  const totalUsed = (recon?.holders || []).reduce((sum, row) => sum + Number(row.used || 0), 0);
  const totalReturned = (recon?.holders || []).reduce((sum, row) => sum + Number(row.returned || 0), 0);
  const totalAdjustment = (recon?.holders || []).reduce((sum, row) => sum + Number(row.adjustment || 0), 0);
  const totalClosing = (recon?.holders || []).reduce((sum, row) => sum + Number(row.closing_balance || 0), 0);

  const employeeLabel = (employee: EmployeeOption) =>
    `${employee.employee_name || employee.employee_id || `#${employee.id}`}${
      employee.employee_type ? ` (${employee.employee_type})` : ""
    }`;

  if (!hasPermission("itopup_balance.view")) return <AccessDenied />;

  const tabs: { key: Tab; label: string }[] = [
    { key: "balances", label: t("finance.itopup.tabs.balances") },
    { key: "reconciliation", label: t("finance.itopup.tabs.reconciliation") },
    { key: "cycle", label: t("finance.itopup.tabs.cycle") },
    { key: "transfers", label: t("finance.itopup.tabs.transfers") },
    { key: "lifting", label: t("finance.itopup.tabs.lifting") },
  ];

  return (
    <div className="w-full min-w-0 space-y-5 pb-12">
      <div className="flex items-start gap-3 flex-wrap">
        <div className="p-2.5 bg-violet-100 dark:bg-violet-500/20 rounded-xl">
          <Smartphone className="w-5 h-5 text-violet-600 dark:text-violet-300" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">
              {t("finance.itopup.title")}
            </h1>
            <PageGuideModal pageKey="finance.itopup" />
          </div>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {t("finance.itopup.description")}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={refreshAll}
            className={`${btnIcon} min-h-11 min-w-11`}
            title={t("finance.common.refresh")}
            aria-label={t("finance.common.refresh")}
          >
            <RefreshCw className={`w-4 h-4 ${refreshing ? "animate-spin" : ""}`} />
          </button>
          {canCreate ? (
            <>
              <button type="button" onClick={openTransfer} className={`${btnSecondary} min-h-11`}>
                <ArrowRightLeft className="w-4 h-4" />
                {t("finance.itopup.new_transfer")}
              </button>
              <button type="button" onClick={openEntry} className={`${btnPrimary} min-h-11`}>
                <Plus className="w-4 h-4" />
                {t("finance.itopup.new_entry")}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {!houseId ? (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-200">
          {t("finance.common.require_house")}
        </div>
      ) : (
        <>
          <div className="flex gap-1 overflow-x-auto border-b border-gray-100 dark:border-slate-800">
            {tabs.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                className={`min-h-11 shrink-0 px-3.5 py-2.5 text-sm font-semibold whitespace-nowrap cursor-pointer border-b-2 -mb-px transition-colors ${
                  tab === item.key
                    ? "border-primary-500 text-primary-600 dark:text-primary-400"
                    : "border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {tab === "balances" ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <SummaryCard
                  label={t("finance.itopup.mother_sim")}
                  value={money(motherBalance)}
                  tone="violet"
                />
                <SummaryCard
                  label={t("finance.itopup.total_holder_balance")}
                  value={money(totalHolderBalance)}
                  tone="emerald"
                />
                <SummaryCard
                  label={t("finance.itopup.holders")}
                  value={String(holderBalances.length)}
                  tone="slate"
                />
              </div>

              <div className={cardClass}>
                <div className="px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                  <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("finance.itopup.balances_title")}
                  </p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("finance.itopup.balances_desc")}
                  </p>
                </div>
                {balancesLoading ? (
                  <TableSkeleton rows={5} />
                ) : balances.length === 0 ? (
                  <EmptyState
                    title={t("finance.itopup.empty_balances")}
                    description={t("finance.itopup.empty_balances_desc")}
                  />
                ) : (
                  <>
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                          <tr>
                            <th className="px-2 py-2">{t("finance.itopup.holder")}</th>
                            <th className="px-2 py-2">{t("finance.itopup.holder_type")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.itopup.balance")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                          {balances.map((row) => (
                            <tr
                              key={row.employee_id ?? "mother"}
                              className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40"
                            >
                              <td className="px-2 py-1 font-medium">{row.employee_name}</td>
                              <td className="px-2 py-1 text-xs text-gray-500 dark:text-gray-400">
                                {row.employee_id === null
                                  ? t("finance.itopup.mother_sim")
                                  : t("finance.itopup.rso")}
                              </td>
                              <td className="px-2 py-1 text-right font-semibold whitespace-nowrap">
                                {money(row.balance)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                      {balances.map((row) => (
                        <div
                          key={row.employee_id ?? "mother"}
                          className="flex items-center justify-between gap-3 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold text-sm truncate">{row.employee_name}</p>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400">
                              {row.employee_id === null
                                ? t("finance.itopup.mother_sim")
                                : t("finance.itopup.rso")}
                            </p>
                          </div>
                          <p className="text-sm font-bold shrink-0">{money(row.balance)}</p>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </>
          ) : null}

          {tab === "cycle" ? (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <label
                  htmlFor="itopup-cycle-date"
                  className="text-xs font-semibold text-gray-500 dark:text-gray-400"
                >
                  {t("finance.common.business_date")}
                </label>
                <input
                  id="itopup-cycle-date"
                  type="date"
                  value={cycleDate}
                  max={todayISO()}
                  onChange={(event) => setCycleDate(event.target.value || todayISO())}
                  className="min-h-11 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500"
                />
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <SummaryCard
                  label={t("finance.itopup.cycle.issued")}
                  value={money(cycle?.summary.issued)}
                  tone="violet"
                />
                <SummaryCard
                  label={t("finance.itopup.cycle.sold")}
                  value={money(cycle?.summary.sold)}
                  tone="blue"
                />
                <SummaryCard
                  label={t("finance.itopup.cycle.returned")}
                  value={money(cycle?.summary.returned)}
                  tone="emerald"
                />
                <SummaryCard
                  label={t("finance.itopup.cycle.shortage")}
                  value={money(cycle?.summary.shortage)}
                  tone="amber"
                />
              </div>

              {cycle ? (
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t("finance.itopup.cycle.mother_sim_available")}:{" "}
                  <span className="font-semibold text-gray-800 dark:text-gray-200">
                    {money(cycle?.mother_sim_balance)}
                  </span>
                </p>
              ) : null}

              <div className={cardClass}>
                <div className="px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                  <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("finance.itopup.cycle.title")}
                  </p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("finance.itopup.cycle.desc")}
                  </p>
                </div>
                {cycleLoading ? (
                  <TableSkeleton rows={4} />
                ) : !cycle || cycle.holders.length === 0 ? (
                  <EmptyState
                    title={t("finance.itopup.cycle.empty")}
                    description={t("finance.itopup.cycle.empty_desc")}
                  />
                ) : (
                  <>
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                          <tr>
                            <th className="px-3 py-2">{t("finance.itopup.holder")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.issued")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.sold")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.returned")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.shortage")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.balance")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.settlements")}</th>
                            <th className="px-3 py-2">{t("finance.itopup.cycle.status")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                          {cycle.holders.map((holder) => (
                            <tr key={holder.employee_id}>
                              <td className="px-3 py-2">
                                <span className="font-medium">{holder.employee_name || "—"}</span>
                                {holder.employee_type ? (
                                  <span className="ml-1 text-[11px] text-gray-500 dark:text-gray-400">
                                    ({holder.employee_type})
                                  </span>
                                ) : null}
                              </td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">{money(holder.issued)}</td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">{money(holder.sold)}</td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">{money(holder.returned)}</td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">{money(holder.shortage)}</td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">
                                {holder.balance === null ? "—" : money(holder.balance)}
                              </td>
                              <td className="px-3 py-2 text-right">{holder.settlements}</td>
                              <td className="px-3 py-2">
                                {holder.shortage > 0 ? (
                                  <StatusPill
                                    status="unverified"
                                    label={t("finance.itopup.cycle.status_shortage")}
                                  />
                                ) : holder.settlements > 0 ? (
                                  <StatusPill
                                    status="verified"
                                    label={t("finance.itopup.cycle.status_settled")}
                                  />
                                ) : (
                                  "—"
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                      {cycle.holders.map((holder) => (
                        <div key={holder.employee_id} className="px-4 py-3 space-y-2">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <p className="font-semibold text-sm truncate">
                                {holder.employee_name || "—"}
                              </p>
                              {holder.employee_type ? (
                                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                  {holder.employee_type}
                                </p>
                              ) : null}
                            </div>
                            {holder.shortage > 0 ? (
                              <StatusPill
                                status="unverified"
                                label={t("finance.itopup.cycle.status_shortage")}
                              />
                            ) : holder.settlements > 0 ? (
                              <StatusPill
                                status="verified"
                                label={t("finance.itopup.cycle.status_settled")}
                              />
                            ) : null}
                          </div>
                          <div className="grid grid-cols-2 gap-1 text-xs text-gray-600 dark:text-gray-300">
                            <span>{t("finance.itopup.cycle.issued")}: {money(holder.issued)}</span>
                            <span>{t("finance.itopup.cycle.sold")}: {money(holder.sold)}</span>
                            <span>{t("finance.itopup.cycle.returned")}: {money(holder.returned)}</span>
                            <span>{t("finance.itopup.cycle.shortage")}: {money(holder.shortage)}</span>
                            <span>
                              {t("finance.itopup.cycle.balance")}:{" "}
                              {holder.balance === null ? "—" : money(holder.balance)}
                            </span>
                            <span>
                              {t("finance.itopup.cycle.settlements")}: {holder.settlements}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <div className={cardClass}>
                <div className="px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                  <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("finance.itopup.cycle.settlements_title")}
                  </p>
                </div>
                {cycleLoading ? (
                  <TableSkeleton rows={4} />
                ) : !cycle || cycle.settlements.length === 0 ? (
                  <EmptyState
                    title={t("finance.itopup.cycle.empty")}
                    description={t("finance.itopup.cycle.empty_desc")}
                  />
                ) : (
                  <div className="divide-y divide-gray-100 dark:divide-slate-800">
                    {cycle.settlements.map((settlement) => (
                      <div
                        key={settlement.id}
                        className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-sm">
                              {settlement.sale_no || `#${settlement.sale_id}`}
                            </span>
                            <StatusPill
                              status={
                                settlement.status === "voided"
                                  ? "neutral"
                                  : settlement.status === "shortage"
                                    ? "unverified"
                                    : "verified"
                              }
                              label={t(`finance.itopup.cycle.status_${settlement.status}`)}
                            />
                          </div>
                          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                            {settlement.employee_name || "—"}
                            {settlement.settled_at
                              ? ` • ${formatDateTime(settlement.settled_at)}`
                              : ""}
                          </p>
                          <div className="grid grid-cols-2 sm:grid-cols-3 lg:flex gap-x-4 gap-y-1 mt-2 text-xs text-gray-600 dark:text-gray-300">
                            <span>{t("finance.itopup.cycle.sold")}: {money(settlement.sold)}</span>
                            <span>{t("finance.itopup.cycle.returned")}: {money(settlement.returned)}</span>
                            <span>{t("finance.itopup.cycle.shortage")}: {money(settlement.shortage)}</span>
                            <span>{t("finance.itopup.cycle.recovered")}: {money(settlement.recovered)}</span>
                            <span>{t("finance.itopup.cycle.remaining")}: {money(settlement.remaining)}</span>
                          </div>
                        </div>
                        {canVerify ? (
                          <div className="flex flex-col sm:flex-row gap-2">
                            {settlement.status === "voided" ? (
                              <button
                                type="button"
                                onClick={() => openResettle(settlement)}
                                className={`${btnSecondary} min-h-11`}
                              >
                                {t("finance.itopup.cycle.settle_again")}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setVoidTarget(settlement);
                                  setVoidReason("");
                                  setVoidError(null);
                                }}
                                disabled={!settlement.can_void}
                                className={`${btnSecondary} min-h-11`}
                              >
                                {t("finance.itopup.cycle.void")}
                              </button>
                            )}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className={cardClass}>
                <div className="px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                  <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("finance.itopup.cycle.outstanding_title")}
                  </p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("finance.itopup.cycle.outstanding_desc")}
                  </p>
                </div>
                {shortagesLoading ? (
                  <TableSkeleton rows={4} />
                ) : !shortages || shortages.items.length === 0 ? (
                  <EmptyState
                    title={t("finance.itopup.cycle.empty_debts")}
                    description={t("finance.itopup.cycle.outstanding_desc")}
                  />
                ) : (
                  <>
                    <div className="px-4 py-3 grid grid-cols-1 sm:grid-cols-3 gap-2 border-b border-gray-50 dark:border-slate-800 text-xs">
                      <span>
                        {t("finance.itopup.cycle.shortage")}:{" "}
                        <strong>{money(shortages.totals.shortage)}</strong>
                      </span>
                      <span>
                        {t("finance.itopup.cycle.recovered")}:{" "}
                        <strong>{money(shortages.totals.recovered)}</strong>
                      </span>
                      <span>
                        {t("finance.itopup.cycle.remaining")}:{" "}
                        <strong>{money(shortages.totals.remaining)}</strong>
                      </span>
                    </div>
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                          <tr>
                            <th className="px-3 py-2">{t("finance.common.business_date")}</th>
                            <th className="px-3 py-2">{t("finance.itopup.holder")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.shortage")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.recovered")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.itopup.cycle.remaining")}</th>
                            <th className="px-3 py-2">{t("finance.itopup.cycle.status")}</th>
                            <th className="px-3 py-2 text-right">{t("finance.common.actions")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                          {shortages.items.map((shortage) => (
                            <tr key={shortage.id}>
                              <td className="px-3 py-2">{formatDate(shortage.business_date)}</td>
                              <td className="px-3 py-2">{shortage.employee_name || "—"}</td>
                              <td className="px-3 py-2 text-right">{money(shortage.shortage)}</td>
                              <td className="px-3 py-2 text-right">{money(shortage.recovered)}</td>
                              <td className="px-3 py-2 text-right font-semibold">{money(shortage.remaining)}</td>
                              <td className="px-3 py-2">
                                <StatusPill
                                  status={shortage.status === "recovered" ? "verified" : "unverified"}
                                  label={t(`finance.itopup.cycle.status_${shortage.status}`)}
                                />
                              </td>
                              <td className="px-3 py-2 text-right">
                                {canVerify ? (
                                  <button
                                    type="button"
                                    onClick={() => openRecover(shortage)}
                                    disabled={shortage.remaining <= 0}
                                    className={`${btnSecondary} min-h-11`}
                                  >
                                    {t("finance.itopup.cycle.recover")}
                                  </button>
                                ) : "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                      {shortages.items.map((shortage) => (
                        <div key={shortage.id} className="px-4 py-3 space-y-2">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <p className="font-semibold text-sm">{shortage.employee_name || "—"}</p>
                              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                {formatDate(shortage.business_date)}
                              </p>
                            </div>
                            <StatusPill
                              status={shortage.status === "recovered" ? "verified" : "unverified"}
                              label={t(`finance.itopup.cycle.status_${shortage.status}`)}
                            />
                          </div>
                          <div className="grid grid-cols-3 gap-1 text-[11px] text-gray-600 dark:text-gray-300">
                            <span>{t("finance.itopup.cycle.shortage")}: {money(shortage.shortage)}</span>
                            <span>{t("finance.itopup.cycle.recovered")}: {money(shortage.recovered)}</span>
                            <span>{t("finance.itopup.cycle.remaining")}: {money(shortage.remaining)}</span>
                          </div>
                          {canVerify ? (
                            <button
                              type="button"
                              onClick={() => openRecover(shortage)}
                              disabled={shortage.remaining <= 0}
                              className={`${btnSecondary} min-h-11 w-full`}
                            >
                              {t("finance.itopup.cycle.recover")}
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : null}

          {tab === "reconciliation" ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-xs font-semibold text-gray-500 dark:text-gray-400">
                  {t("finance.common.business_date")}
                </label>
                <input
                  type="date"
                  value={reconDate}
                  max={todayISO()}
                  onChange={(event) => setReconDate(event.target.value || todayISO())}
                  className="rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-sm cursor-pointer outline-none focus:ring-2 focus:ring-primary-500"
                />
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <SummaryCard label={t("finance.itopup.used")} value={money(totalUsed)} tone="rose" />
                <SummaryCard
                  label={t("finance.itopup.returned")}
                  value={money(totalReturned)}
                  tone="amber"
                />
                <SummaryCard
                  label={t("finance.itopup.adjustment")}
                  value={money(totalAdjustment)}
                  tone="blue"
                />
                <SummaryCard
                  label={t("finance.itopup.closing_balance")}
                  value={money(totalClosing)}
                  tone="violet"
                />
              </div>

              <div className={cardClass}>
                <div className="px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                  <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("finance.itopup.holders_title")}
                  </p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("finance.itopup.holders_desc")}
                  </p>
                </div>
                {reconLoading ? (
                  <TableSkeleton rows={4} />
                ) : !recon || recon.holders.length === 0 ? (
                  <EmptyState
                    title={t("finance.itopup.empty_recon")}
                    description={t("finance.itopup.empty_recon_desc")}
                  />
                ) : (
                  <>
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                          <tr>
                            <th className="px-2 py-2">{t("finance.itopup.holder")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.itopup.opening")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.itopup.used")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.itopup.returned")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.itopup.adjustment")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.itopup.closing_balance")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                          {recon.holders.map((row) => (
                            <tr key={row.employee_id ?? "mother"}>
                              <td className="px-2 py-1 font-medium">{row.employee_name}</td>
                              <td className="px-2 py-1 text-right whitespace-nowrap">
                                {money(row.opening_balance)}
                              </td>
                              <td className="px-2 py-1 text-right whitespace-nowrap text-rose-600 dark:text-rose-400">
                                {money(row.used)}
                              </td>
                              <td className="px-2 py-1 text-right whitespace-nowrap text-amber-600 dark:text-amber-400">
                                {money(row.returned)}
                              </td>
                              <td className="px-2 py-1 text-right whitespace-nowrap">
                                {money(row.adjustment)}
                              </td>
                              <td className="px-2 py-1 text-right font-semibold whitespace-nowrap">
                                {money(row.closing_balance)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                      {recon.holders.map((row) => (
                        <div key={row.employee_id ?? "mother"} className="px-4 py-3 space-y-1.5">
                          <div className="flex items-center justify-between gap-3">
                            <p className="font-semibold text-sm">{row.employee_name}</p>
                            <p className="text-sm font-bold">{money(row.closing_balance)}</p>
                          </div>
                          <div className="grid grid-cols-2 gap-1 text-[11px] text-gray-500 dark:text-gray-400">
                            <span>
                              {t("finance.itopup.opening")}: {money(row.opening_balance)}
                            </span>
                            <span>
                              {t("finance.itopup.used")}: {money(row.used)}
                            </span>
                            <span>
                              {t("finance.itopup.returned")}: {money(row.returned)}
                            </span>
                            <span>
                              {t("finance.itopup.adjustment")}: {money(row.adjustment)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <div className={cardClass}>
                <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                  <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("finance.itopup.entries_title")}
                  </p>
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    {recon?.entries.length ?? 0} {t("finance.common.records")}
                  </span>
                </div>
                {reconLoading ? (
                  <TableSkeleton rows={4} />
                ) : !recon || recon.entries.length === 0 ? (
                  <EmptyState
                    title={t("finance.itopup.empty_entries")}
                    description={t("finance.itopup.empty_entries_desc")}
                  />
                ) : (
                  <>
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                          <tr>
                            <th className="px-2 py-2">{t("finance.itopup.holder")}</th>
                            <th className="px-2 py-2">{t("finance.itopup.entry_type")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.common.amount")}</th>
                            <th className="px-2 py-2">{t("finance.common.reference")}</th>
                            <th className="px-2 py-2">{t("finance.itopup.source")}</th>
                            <th className="px-2 py-2">{t("finance.common.status")}</th>
                            <th className="px-2 py-2 text-right">{t("finance.common.actions")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                          {recon.entries.map((entry) => (
                            <tr key={entry.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                              <td className="px-2 py-1 font-medium">{entry.employee_name}</td>
                              <td className="px-2 py-1 text-xs capitalize">
                                {t(`finance.common.entry_types.${entry.entry_type}`)}
                              </td>
                              <td className="px-2 py-1 text-right font-semibold whitespace-nowrap">
                                {money(entry.amount)}
                              </td>
                              <td className="px-2 py-1 text-xs text-gray-500 dark:text-gray-400">
                                {entry.reference || "—"}
                              </td>
                              <td className="px-2 py-1 text-xs text-gray-500 dark:text-gray-400">
                                {entry.report_source === "dms_report"
                                  ? t("finance.itopup.from_report")
                                  : t("finance.itopup.manual")}
                              </td>
                              <td className="px-2 py-1">
                                <StatusPill status={entry.is_verified ? "verified" : "unverified"} />
                                {entry.is_verified && entry.discrepancy !== 0 ? (
                                  <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-0.5">
                                    {money(entry.verified_amount)} ({money(entry.discrepancy)})
                                  </p>
                                ) : null}
                              </td>
                              <td className="px-2 py-1 text-right">
                                {canVerify ? (
                                  <button
                                    type="button"
                                    onClick={() => openVerify(entry)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                                  >
                                    <BadgeCheck className="w-3.5 h-3.5" />
                                    {t("finance.itopup.verify")}
                                  </button>
                                ) : (
                                  <span className="text-[11px] text-gray-400">—</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                      {recon.entries.map((entry) => (
                        <div key={entry.id} className="px-4 py-3 space-y-1.5">
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <p className="font-semibold text-sm truncate">{entry.employee_name}</p>
                              <p className="text-[11px] text-gray-500 dark:text-gray-400 capitalize">
                                {t(`finance.common.entry_types.${entry.entry_type}`)} •{" "}
                                {entry.report_source === "dms_report"
                                  ? t("finance.itopup.from_report")
                                  : t("finance.itopup.manual")}
                              </p>
                            </div>
                            <p className="text-sm font-bold shrink-0">{money(entry.amount)}</p>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <StatusPill status={entry.is_verified ? "verified" : "unverified"} />
                            {canVerify ? (
                              <button
                                type="button"
                                onClick={() => openVerify(entry)}
                                className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-slate-700 px-3 py-1.5 text-xs font-semibold cursor-pointer"
                              >
                                <BadgeCheck className="w-3.5 h-3.5" />
                                {t("finance.itopup.verify")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </>
          ) : null}

          {tab === "transfers" ? (
            <div className={cardClass}>
              <div className="px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                  {t("finance.itopup.transfers_title")}
                </p>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t("finance.itopup.transfers_desc")}
                </p>
              </div>
              {transfersLoading ? (
                <TableSkeleton rows={5} />
              ) : transfers.length === 0 ? (
                <EmptyState
                  title={t("finance.itopup.empty_transfers")}
                  description={t("finance.itopup.empty_transfers_desc")}
                />
              ) : (
                <>
                  <div className="hidden lg:block overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        <tr>
                          <th className="px-2 py-2">{t("finance.common.date")}</th>
                          <th className="px-2 py-2">{t("finance.itopup.from")}</th>
                          <th className="px-2 py-2">{t("finance.itopup.to")}</th>
                          <th className="px-2 py-2 text-right">{t("finance.common.amount")}</th>
                          <th className="px-2 py-2">{t("finance.itopup.movement")}</th>
                          <th className="px-2 py-2">{t("finance.common.notes")}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                        {transfers.map((row) => (
                          <tr key={row.id}>
                            <td className="px-2 py-1 text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
                              {formatDateTime(row.created_at)}
                            </td>
                            <td className="px-2 py-1 font-medium">
                              {row.from_employee_name || t("finance.itopup.mother_sim")}
                            </td>
                            <td className="px-2 py-1 font-medium">
                              {row.to_employee_name || t("finance.itopup.mother_sim")}
                            </td>
                            <td className="px-2 py-1 text-right font-semibold whitespace-nowrap">
                              {money(row.amount)}
                            </td>
                            <td className="px-2 py-1 text-xs capitalize">
                              {t(`finance.itopup.movements.${row.movement}`)}
                            </td>
                            <td className="px-2 py-1 text-xs text-gray-500 dark:text-gray-400">
                              {row.notes || "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                    {transfers.map((row) => (
                      <div key={row.id} className="px-4 py-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-3">
                          <p className="text-xs text-gray-500 dark:text-gray-400">
                            {formatDateTime(row.created_at)}
                          </p>
                          <p className="text-sm font-bold">{money(row.amount)}</p>
                        </div>
                        <p className="text-sm font-medium">
                          {row.from_employee_name || t("finance.itopup.mother_sim")} →{" "}
                          {row.to_employee_name || t("finance.itopup.mother_sim")}
                        </p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400 capitalize">
                          {t(`finance.itopup.movements.${row.movement}`)}
                          {row.notes ? ` • ${row.notes}` : ""}
                        </p>
                      </div>
                    ))}
                  </div>
                </>
              )}
              <div className="px-4 py-3">
                <Pagination meta={transferPagination} onPage={setTransferPage} />
              </div>
            </div>
          ) : null}

          {tab === "lifting" ? (
            <div className={cardClass}>
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 px-4 py-3 border-b border-gray-50 dark:border-slate-800">
                <div>
                  <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    {t("finance.itopup.lifting.title")}
                  </p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("finance.itopup.lifting.desc")}
                  </p>
                </div>
                {canCreate ? (
                  <button
                    type="button"
                    onClick={() => creditLifting(selectedLifting)}
                    disabled={!selectedLifting.length || crediting}
                    className={`${btnPrimary} min-h-11`}
                  >
                    {crediting ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Wallet className="w-4 h-4" />
                    )}
                    {t("finance.itopup.lifting.credit_selected")}
                    {selectedLifting.length ? ` (${selectedLifting.length})` : ""}
                  </button>
                ) : null}
              </div>
              {liftingLoading ? (
                <TableSkeleton rows={5} />
              ) : lifting.length === 0 ? (
                <EmptyState
                  title={t("finance.itopup.lifting.empty")}
                  description={t("finance.itopup.lifting.empty_desc")}
                />
              ) : (
                <>
                  <div className="hidden lg:block overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        <tr>
                          <th className="px-2 py-2 w-10">
                            {canCreate ? (
                              <input
                                type="checkbox"
                                className="h-4 w-4 cursor-pointer"
                                aria-label={t("finance.itopup.lifting.select_all")}
                                checked={allPendingSelected}
                                disabled={pendingLiftingIds.length === 0}
                                onChange={(event) =>
                                  setSelectedLifting(
                                    event.target.checked ? pendingLiftingIds : []
                                  )
                                }
                              />
                            ) : null}
                          </th>
                          <th className="px-2 py-2">{t("finance.itopup.lifting.date")}</th>
                          <th className="px-2 py-2">{t("finance.itopup.lifting.status")}</th>
                          <th className="px-2 py-2 text-right">
                            {t("finance.itopup.lifting.deposit")}
                          </th>
                          <th className="px-2 py-2 text-right">
                            {t("finance.itopup.lifting.lifting_amount")}
                          </th>
                          <th className="px-2 py-2 text-right">
                            {t("finance.itopup.lifting.itopup_amount")}
                          </th>
                          <th className="px-2 py-2 text-right">
                            {t("finance.itopup.lifting.credited")}
                          </th>
                          <th className="px-2 py-2 text-right">
                            {t("finance.itopup.lifting.pending")}
                          </th>
                          <th className="px-2 py-2" />
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50 dark:divide-slate-800">
                        {lifting.map((row) => {
                          const pending = Number(row.pending_amount) > 0;
                          return (
                            <tr key={row.id}>
                              <td className="px-2 py-1">
                                {canCreate ? (
                                  <input
                                    type="checkbox"
                                    className="h-4 w-4 cursor-pointer"
                                    aria-label={t("finance.itopup.lifting.select_row")}
                                    checked={selectedLifting.includes(row.id)}
                                    disabled={!pending}
                                    onChange={() => toggleLifting(row.id)}
                                  />
                                ) : null}
                              </td>
                              <td className="px-2 py-1 whitespace-nowrap">
                                {formatDate(row.lifting_date)}
                              </td>
                              <td className="px-2 py-1 text-xs capitalize">
                                {row.status}
                              </td>
                              <td className="px-2 py-1 text-right whitespace-nowrap">
                                {money(row.total_bank_deposit)}
                              </td>
                              <td className="px-2 py-1 text-right whitespace-nowrap">
                                {money(row.total_lifting_amount)}
                              </td>
                              <td className="px-2 py-1 text-right font-semibold whitespace-nowrap">
                                {money(row.itopup_amount)}
                              </td>
                              <td className="px-2 py-1 text-right whitespace-nowrap text-gray-500 dark:text-gray-400">
                                {money(row.credited_amount)}
                              </td>
                              <td className="px-2 py-1 text-right font-semibold whitespace-nowrap">
                                {money(row.pending_amount)}
                              </td>
                              <td className="px-2 py-1 text-right">
                                {pending ? (
                                  canCreate ? (
                                    <button
                                      type="button"
                                      onClick={() => creditLifting([row.id])}
                                      disabled={crediting}
                                      className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-gray-200 dark:border-slate-700 px-3 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                    >
                                      <Wallet className="w-3.5 h-3.5" />
                                      {t("finance.itopup.lifting.credit")}
                                    </button>
                                  ) : (
                                    <span className="text-xs text-gray-400">
                                      {t("finance.itopup.lifting.pending")}
                                    </span>
                                  )
                                ) : (
                                  <span className="text-xs text-emerald-600 dark:text-emerald-400">
                                    {Number(row.itopup_amount) > 0
                                      ? t("finance.itopup.lifting.credited_badge")
                                      : "—"}
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div className="lg:hidden divide-y divide-gray-100 dark:divide-slate-800">
                    {lifting.map((row) => {
                      const pending = Number(row.pending_amount) > 0;
                      return (
                        <div key={row.id} className="px-4 py-3 space-y-2">
                          <div className="flex items-start justify-between gap-3">
                            {canCreate && pending ? (
                              <input
                                type="checkbox"
                                className="mt-1 h-4 w-4 shrink-0 cursor-pointer"
                                aria-label={t("finance.itopup.lifting.select_row")}
                                checked={selectedLifting.includes(row.id)}
                                onChange={() => toggleLifting(row.id)}
                              />
                            ) : null}
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                                {formatDate(row.lifting_date)}
                                <span className="ml-2 text-[11px] font-medium text-gray-500 dark:text-gray-400 capitalize">
                                  {row.status}
                                </span>
                              </p>
                              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                {t("finance.itopup.lifting.itopup_amount")}:{" "}
                                {money(row.itopup_amount)}
                              </p>
                            </div>
                            {pending ? (
                              canCreate ? (
                                <button
                                  type="button"
                                  onClick={() => creditLifting([row.id])}
                                  disabled={crediting}
                                  className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg border border-gray-200 dark:border-slate-700 px-3 text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                >
                                  {t("finance.itopup.lifting.credit")}
                                </button>
                              ) : null
                            ) : (
                              <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
                                {Number(row.itopup_amount) > 0
                                  ? t("finance.itopup.lifting.credited_badge")
                                  : "—"}
                              </span>
                            )}
                          </div>
                          <div className="grid grid-cols-2 gap-1 text-[11px] text-gray-500 dark:text-gray-400">
                            <span>
                              {t("finance.itopup.lifting.credited")}:{" "}
                              {money(row.credited_amount)}
                            </span>
                            <span className="text-right">
                              {t("finance.itopup.lifting.pending")}:{" "}
                              <span className="font-semibold text-gray-900 dark:text-gray-100">
                                {money(row.pending_amount)}
                              </span>
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
              <div className="px-4 py-3">
                <Pagination meta={liftingPagination} onPage={setLiftingPage} />
              </div>
            </div>
          ) : null}
        </>
      )}

      <Modal
        open={showEntry}
        onClose={() => setShowEntry(false)}
        title={t("finance.itopup.entry_title")}
        subtitle={t("finance.itopup.entry_desc")}
        busy={savingEntry}
        maxWidth="sm:max-w-2xl"
        footer={
          <>
            <button type="button" onClick={() => setShowEntry(false)} className={btnSecondary}>
              {t("finance.common.cancel")}
            </button>
            <button type="button" onClick={submitEntry} disabled={savingEntry} className={btnPrimary}>
              {savingEntry ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              {savingEntry ? t("finance.common.saving") : t("finance.common.save")}
            </button>
          </>
        }
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <Field label={t("finance.itopup.holder")} required>
            <select
              value={entryForm.employee_id}
              onChange={(event) => setEntryForm({ ...entryForm, employee_id: event.target.value })}
              className={selectClass}
            >
              <option value="mother">{t("finance.itopup.mother_sim")}</option>
              {employees.map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employeeLabel(employee)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("finance.common.business_date")}>
            <input
              type="date"
              value={entryForm.business_date}
              max={todayISO()}
              onChange={(event) => setEntryForm({ ...entryForm, business_date: event.target.value })}
              className={`${inputClass} cursor-pointer`}
            />
          </Field>
          <Field label={t("finance.itopup.entry_type")} required error={entryErrors.entry_type}>
            <select
              value={entryForm.entry_type}
              onChange={(event) => setEntryForm({ ...entryForm, entry_type: event.target.value })}
              className={selectClass}
            >
              <option value="usage">{t("finance.common.entry_types.usage")}</option>
              <option value="return">{t("finance.common.entry_types.return")}</option>
              <option value="adjustment">{t("finance.common.entry_types.adjustment")}</option>
            </select>
          </Field>
          <Field label={t("finance.common.amount")} required error={entryErrors.amount}>
            <input
              type="number"
              inputMode="decimal"
              min="0.01"
              step="0.01"
              value={entryForm.amount}
              onChange={(event) => setEntryForm({ ...entryForm, amount: event.target.value })}
              placeholder="0.00"
              className={inputClass}
            />
          </Field>
          <Field label={t("finance.common.reference")}>
            <input
              value={entryForm.reference}
              onChange={(event) => setEntryForm({ ...entryForm, reference: event.target.value })}
              maxLength={120}
              className={inputClass}
            />
          </Field>
          <Field label={t("finance.itopup.source")}>
            <select
              value={entryForm.report_source}
              onChange={(event) => setEntryForm({ ...entryForm, report_source: event.target.value })}
              className={selectClass}
            >
              <option value="manual">{t("finance.itopup.manual")}</option>
              <option value="dms_report">{t("finance.itopup.from_report")}</option>
            </select>
          </Field>
          <div className="md:col-span-2">
            <Field label={t("finance.common.notes")}>
              <textarea
                value={entryForm.notes}
                onChange={(event) => setEntryForm({ ...entryForm, notes: event.target.value })}
                rows={2}
                maxLength={2000}
                className={inputClass}
              />
            </Field>
          </div>
          <p className="md:col-span-2 text-[11px] text-gray-500 dark:text-gray-400">
            {t("finance.itopup.entry_hint")}
          </p>
        </div>
        <FieldError error={entryError || undefined} />
      </Modal>

      <Modal
        open={showTransfer}
        onClose={() => setShowTransfer(false)}
        title={t("finance.itopup.transfer_title")}
        subtitle={t("finance.itopup.transfer_desc")}
        busy={savingTransfer}
        footer={
          <>
            <button type="button" onClick={() => setShowTransfer(false)} className={btnSecondary}>
              {t("finance.common.cancel")}
            </button>
            <button
              type="button"
              onClick={submitTransfer}
              disabled={savingTransfer}
              className={btnPrimary}
            >
              {savingTransfer ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowRightLeft className="w-4 h-4" />}
              {savingTransfer ? t("finance.common.saving") : t("finance.itopup.transfer")}
            </button>
          </>
        }
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <Field label={t("finance.itopup.from")} required error={transferErrors.from}>
            <select
              value={transferForm.from}
              onChange={(event) => setTransferForm({ ...transferForm, from: event.target.value })}
              className={selectClass}
            >
              <option value="">{t("finance.common.select")}</option>
              <option value="mother">{t("finance.itopup.mother_sim")}</option>
              {employees.map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employeeLabel(employee)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("finance.itopup.to")} required error={transferErrors.to}>
            <select
              value={transferForm.to}
              onChange={(event) => setTransferForm({ ...transferForm, to: event.target.value })}
              className={selectClass}
            >
              <option value="">{t("finance.common.select")}</option>
              <option value="mother">{t("finance.itopup.mother_sim")}</option>
              {employees.map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employeeLabel(employee)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("finance.common.amount")} required error={transferErrors.amount}>
            <input
              type="number"
              inputMode="decimal"
              min="0.01"
              step="0.01"
              value={transferForm.amount}
              onChange={(event) => setTransferForm({ ...transferForm, amount: event.target.value })}
              placeholder="0.00"
              className={inputClass}
            />
          </Field>
          <Field label={t("finance.itopup.movement")}>
            <select
              value={transferForm.movement}
              onChange={(event) => setTransferForm({ ...transferForm, movement: event.target.value })}
              className={selectClass}
            >
              <option value="morning">{t("finance.itopup.movements.morning")}</option>
              <option value="evening">{t("finance.itopup.movements.evening")}</option>
              <option value="other">{t("finance.itopup.movements.other")}</option>
            </select>
          </Field>
          <div className="md:col-span-2">
            <Field label={t("finance.common.notes")}>
              <input
                value={transferForm.notes}
                onChange={(event) => setTransferForm({ ...transferForm, notes: event.target.value })}
                maxLength={255}
                className={inputClass}
              />
            </Field>
          </div>
          <p className="md:col-span-2 text-[11px] text-gray-500 dark:text-gray-400">
            {t("finance.itopup.transfer_hint")}
          </p>
        </div>
        <FieldError error={transferError || undefined} />
      </Modal>

      <Modal
        open={Boolean(verifyTarget)}
        onClose={() => setVerifyTarget(null)}
        title={t("finance.itopup.verify_title")}
        subtitle={
          verifyTarget
            ? `${verifyTarget.employee_name} • ${t(`finance.common.entry_types.${verifyTarget.entry_type}`)} • ${money(verifyTarget.amount)}`
            : undefined
        }
        busy={verifying}
        footer={
          <>
            <button type="button" onClick={() => setVerifyTarget(null)} className={btnSecondary}>
              {t("finance.common.cancel")}
            </button>
            <button type="button" onClick={submitVerify} disabled={verifying} className={btnPrimary}>
              {verifying ? <Loader2 className="w-4 h-4 animate-spin" /> : <BadgeCheck className="w-4 h-4" />}
              {t("finance.itopup.verify")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label={t("finance.itopup.verified_amount")} required error={verifyError || undefined}>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={verifyAmount}
              onChange={(event) => {
                setVerifyAmount(event.target.value);
                setVerifyError(null);
              }}
              className={inputClass}
            />
          </Field>
          <Field label={t("finance.common.notes")}>
            <textarea
              value={verifyNotes}
              onChange={(event) => setVerifyNotes(event.target.value)}
              rows={2}
              maxLength={2000}
              className={inputClass}
            />
          </Field>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t("finance.itopup.verify_hint")}
          </p>
        </div>
      </Modal>

      <Modal
        open={Boolean(voidTarget)}
        onClose={() => setVoidTarget(null)}
        title={t("finance.itopup.cycle.void_title")}
        subtitle={t("finance.itopup.cycle.void_desc")}
        busy={voiding}
        footer={
          <>
            <button type="button" onClick={() => setVoidTarget(null)} className={`${btnSecondary} min-h-11`}>
              {t("finance.common.cancel")}
            </button>
            <button type="button" onClick={submitVoid} disabled={voiding} className={`${btnPrimary} min-h-11`}>
              {voiding ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              {voiding ? t("finance.common.saving") : t("finance.itopup.cycle.void")}
            </button>
          </>
        }
      >
        <Field label={t("finance.itopup.cycle.void_reason")} required error={voidError || undefined}>
          <textarea
            value={voidReason}
            onChange={(event) => {
              setVoidReason(event.target.value);
              setVoidError(null);
            }}
            rows={3}
            maxLength={500}
            placeholder={t("finance.itopup.cycle.void_reason_placeholder")}
            className={inputClass}
          />
        </Field>
      </Modal>

      <Modal
        open={Boolean(resettleTarget)}
        onClose={() => setResettleTarget(null)}
        title={t("finance.itopup.cycle.settle_again_title")}
        subtitle={t("finance.itopup.cycle.settle_again_desc")}
        busy={resettling}
        footer={
          <>
            <button type="button" onClick={() => setResettleTarget(null)} className={`${btnSecondary} min-h-11`}>
              {t("finance.common.cancel")}
            </button>
            <button
              type="button"
              onClick={submitResettle}
              disabled={resettling}
              className={`${btnPrimary} min-h-11`}
            >
              {resettling ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              {resettling ? t("finance.common.saving") : t("finance.itopup.cycle.settle_again")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label={t("finance.itopup.cycle.sold")} required>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={resettleSold}
              onChange={(event) => {
                setResettleSold(event.target.value);
                setResettleError(null);
              }}
              className={`${inputClass} min-h-11`}
            />
          </Field>
          <Field label={t("finance.itopup.cycle.returned")} required>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={resettleReturned}
              onChange={(event) => {
                setResettleReturned(event.target.value);
                setResettleError(null);
              }}
              className={`${inputClass} min-h-11`}
            />
          </Field>
          <FieldError error={resettleError || undefined} />
        </div>
      </Modal>

      <Modal
        open={Boolean(recoverTarget)}
        onClose={() => setRecoverTarget(null)}
        title={t("finance.itopup.cycle.recover_title")}
        subtitle={
          recoverTarget
            ? `${recoverTarget.employee_name || "—"} • ${t("finance.itopup.cycle.remaining")}: ${money(recoverTarget.remaining)}`
            : undefined
        }
        busy={recovering}
        footer={
          <>
            <button type="button" onClick={() => setRecoverTarget(null)} className={`${btnSecondary} min-h-11`}>
              {t("finance.common.cancel")}
            </button>
            <button
              type="button"
              onClick={submitRecover}
              disabled={recovering}
              className={`${btnPrimary} min-h-11`}
            >
              {recovering ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              {recovering ? t("finance.common.saving") : t("finance.itopup.cycle.recover")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <Field
            label={t("finance.itopup.cycle.recover_amount")}
            required
            error={recoverError || undefined}
          >
            <input
              type="number"
              inputMode="decimal"
              min="0.01"
              max={recoverTarget?.remaining}
              step="0.01"
              value={recoverAmount}
              onChange={(event) => {
                setRecoverAmount(event.target.value);
                setRecoverError(null);
              }}
              className={`${inputClass} min-h-11`}
            />
          </Field>
          <Field label={t("finance.itopup.cycle.recover_note")}>
            <textarea
              value={recoverNote}
              onChange={(event) => setRecoverNote(event.target.value)}
              rows={2}
              maxLength={255}
              className={inputClass}
            />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
