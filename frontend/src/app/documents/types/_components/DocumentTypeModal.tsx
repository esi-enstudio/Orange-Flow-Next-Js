"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { FilePlus2, Loader2, X } from "lucide-react";
import EntitySelector from "@/app/zoom-in/_components/EntitySelector";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";
import { getDocumentFieldErrors } from "@/lib/documents";

export interface DocumentTypeRow {
  id: number;
  code: string;
  name: string;
  name_bn: string | null;
  number_prefix: string;
  description: string | null;
  is_active: boolean;
  is_override?: boolean;
  base_type_id?: number | null;
  house_id?: number | null;
}

export interface GlobalTypeOption {
  id: number;
  code: string;
  name: string;
  name_bn: string | null;
  number_prefix?: string;
  description?: string | null;
}

interface DocumentTypeModalProps {
  open: boolean;
  onClose: () => void;
  item: DocumentTypeRow | null;
  globalTypes: GlobalTypeOption[];
  overriddenBaseIds: Set<number>;
  selectedHouseId?: number;
  canCreateGlobal: boolean;
  onSaved: () => void | Promise<void>;
}

type Scope = "global" | "house";

interface FormState {
  scope: Scope;
  baseTypeId: string;
  code: string;
  name: string;
  nameBn: string;
  prefix: string;
  description: string;
  isActive: boolean;
}

type FieldErrors = Partial<Record<keyof FormState, string>>;

const fieldClass =
  "min-h-11 w-full cursor-text rounded-xl border border-gray-200 bg-white px-3 text-sm text-gray-900 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100";

const labelClass = "block text-sm font-medium text-gray-700 dark:text-gray-300";

function getErrorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("response" in error)) return "";
  const response = (error as { response?: unknown }).response;
  if (typeof response !== "object" || response === null || !("data" in response)) return "";
  const data = (response as { data?: unknown }).data;
  if (typeof data !== "object" || data === null || !("error_code" in data)) return "";
  const code = (data as { error_code?: unknown }).error_code;
  return typeof code === "string" ? code : "";
}

export default function DocumentTypeModal({
  open,
  onClose,
  item,
  globalTypes,
  overriddenBaseIds,
  selectedHouseId,
  canCreateGlobal,
  onSaved,
}: DocumentTypeModalProps) {
  const { t, language } = useLanguage();
  const triggerRef = useRef<HTMLElement | null>(null);
  const [form, setForm] = useState<FormState>({
    scope: !canCreateGlobal || selectedHouseId ? "house" : "global",
    baseTypeId: "",
    code: "",
    name: "",
    nameBn: "",
    prefix: "",
    description: "",
    isActive: true,
  });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState("");
  const [saving, setSaving] = useState(false);

  const isEdit = item !== null;
  const localizedName = (value: { name: string; name_bn?: string | null }) =>
    language === "bn" ? value.name_bn || value.name : value.name;

  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement as HTMLElement | null;
    const defaultScope: Scope = item
      ? item.is_override ?? Boolean(item.base_type_id)
        ? "house"
        : "global"
      : !canCreateGlobal || selectedHouseId
        ? "house"
        : "global";
    setForm({
      scope: defaultScope,
      baseTypeId: item?.base_type_id ? String(item.base_type_id) : "",
      code: item?.code ?? "",
      name: item?.name ?? "",
      nameBn: item?.name_bn ?? "",
      prefix: item?.number_prefix ?? "",
      description: item?.description ?? "",
      isActive: item?.is_active ?? true,
    });
    setErrors({});
    setSubmitError("");
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      triggerRef.current?.focus();
      triggerRef.current = null;
    };
  }, [canCreateGlobal, item, open, selectedHouseId]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, open, saving]);

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const scopeItems = [
    { id: "house" as Scope, label: t("document_types.modal.scope_house") },
    ...(canCreateGlobal
      ? [{ id: "global" as Scope, label: t("document_types.modal.scope_global") }]
      : []),
  ];

  const baseCandidates = isEdit
    ? globalTypes
    : globalTypes.filter((type) => !overriddenBaseIds.has(type.id));
  const baseItems = [...baseCandidates.map((type) => ({
    id: type.id,
    label: localizedName(type),
    sublabel: type.code,
  }))];
  if (isEdit && item?.base_type_id && !baseItems.some((entry) => entry.id === item.base_type_id)) {
    baseItems.unshift({
      id: item.base_type_id,
      label: item.name,
      sublabel: item.code,
    });
  }

  const validate = (): FieldErrors => {
    const next: FieldErrors = {};
    if (!isEdit && form.scope === "global") {
      if (!form.code.trim()) next.code = t("document_types.validation.code_required");
      else if (!/^[A-Z0-9_]+$/.test(form.code.trim())) {
        next.code = t("document_types.validation.code_invalid");
      }
    }
    if (!isEdit && form.scope === "house") {
      if (!selectedHouseId) next.baseTypeId = t("document_types.validation.house_required");
      else if (!form.baseTypeId) next.baseTypeId = t("document_types.validation.base_required");
    }
    if (!form.name.trim()) next.name = t("document_types.validation.name_required");
    else if (form.name.trim().length > 150) next.name = t("document_types.validation.name_long");
    if (form.nameBn.trim().length > 150) {
      next.nameBn = t("document_types.validation.name_bn_long");
    }
    if (!form.prefix.trim()) next.prefix = t("document_types.validation.prefix_required");
    else if (form.prefix.trim().length > 20) {
      next.prefix = t("document_types.validation.prefix_long");
    }
    if (form.description.trim().length > 2000) {
      next.description = t("document_types.validation.description_long");
    }
    return next;
  };

  const resolveError = (error: unknown, fallback: string) => {
    const code = getErrorCode(error);
    if (code) {
      const key = `document_types.errors.${code}`;
      const translated = t(key);
      if (translated !== key) return translated;
    }
    return fallback;
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const nextErrors = validate();
    setErrors(nextErrors);
    setSubmitError("");
    if (Object.keys(nextErrors).length > 0) return;

    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      name_bn: form.nameBn.trim() || null,
      number_prefix: form.prefix.trim().toUpperCase(),
      description: form.description.trim() || null,
      is_active: form.isActive,
    };
    if (!isEdit) {
      payload.scope = form.scope;
      if (form.scope === "global") payload.code = form.code.trim().toUpperCase();
      else payload.base_type_id = Number(form.baseTypeId);
    }

    setSaving(true);
    try {
      const headers = selectedHouseId ? { "X-House-ID": String(selectedHouseId) } : {};
      if (isEdit) {
        await apiClient.patch(`v1/documents/types/${item.id}`, payload, { headers });
      } else {
        await apiClient.post("v1/documents/types", payload, { headers });
      }
      await onSaved();
      onClose();
    } catch (error: unknown) {
      const errorCode = getErrorCode(error);
      const fallback = isEdit
        ? t("document_types.messages.update_error")
        : t("document_types.messages.create_error");
      setSubmitError(resolveError(error, fallback));
      // Backend field messages are English prose; only the field name and
      // error code are used here so no raw backend text reaches the UI.
      const fieldMessageKeys: Record<string, string> = {
        code: errorCode === "TYPE_CODE_TAKEN"
          ? "document_types.errors.TYPE_CODE_TAKEN"
          : "document_types.validation.code_invalid",
        name: errorCode === "TYPE_NAME_TAKEN"
          ? "document_types.errors.TYPE_NAME_TAKEN"
          : "document_types.validation.name_required",
        name_bn: "document_types.validation.name_bn_long",
        number_prefix: "document_types.validation.prefix_required",
        description: "document_types.validation.description_long",
        base_type_id: "document_types.validation.base_required",
        is_active: "document_types.errors.VALIDATION_ERROR",
      };
      const aliases: Record<string, keyof FormState> = {
        code: "code",
        name: "name",
        name_bn: "nameBn",
        number_prefix: "prefix",
        description: "description",
        base_type_id: "baseTypeId",
        is_active: "isActive",
      };
      const mapped: FieldErrors = {};
      Object.keys(getDocumentFieldErrors(error)).forEach((key) => {
        const field = aliases[key];
        const messageKey = fieldMessageKeys[key];
        if (field && messageKey) mapped[field] = t(messageKey);
      });
      setErrors(mapped);
    } finally {
      setSaving(false);
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="document-type-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !saving) onClose();
          }}
          className="fixed inset-0 z-[90] flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
        >
          <motion.div
            key="document-type-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="document-type-modal-title"
            aria-busy={saving}
            initial={{ opacity: 0, y: 24, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 24, scale: 0.98 }}
            transition={{ type: "spring", damping: 26, stiffness: 260 }}
            className="flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl border border-gray-100 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900 sm:max-w-lg sm:rounded-2xl"
          >
            <div className="flex shrink-0 items-start gap-3 border-b border-gray-100 px-5 py-4 dark:border-slate-800">
              <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
                <FilePlus2 aria-hidden="true" className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h2 id="document-type-modal-title" className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                  {t(isEdit ? "document_types.modal.edit_title" : "document_types.modal.create_title")}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  {t(isEdit ? "document_types.modal.edit_subtitle" : "document_types.modal.create_subtitle")}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                aria-label={t("common.close")}
                title={t("common.close")}
                className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-gray-500 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-400 dark:hover:bg-slate-800"
              >
                <X aria-hidden="true" className="size-5" />
              </button>
            </div>

            <form onSubmit={(event) => void submit(event)} noValidate className="flex min-h-0 flex-1 flex-col">
              <div className="flex flex-col gap-4 overflow-y-auto px-5 py-5">
                <div>
                  <EntitySelector
                    label={t("document_types.modal.scope_label")}
                    items={scopeItems}
                    selectedIds={[form.scope]}
                    onChange={(ids) => {
                      const scope = ids[0];
                      if (scope === "global" || scope === "house") setField("scope", scope);
                    }}
                    single
                    showSelectAll={false}
                    disabled={saving || isEdit}
                    portal
                    hideLabel={false}
                    placeholder={t("document_types.modal.scope_label")}
                    error={errors.scope}
                  />
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    {t(form.scope === "house" ? "document_types.modal.scope_hint_house" : "document_types.modal.scope_hint_global")}
                  </p>
                  {!canCreateGlobal && form.scope === "global" && (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                      {t("document_types.modal.global_only_hint")}
                    </p>
                  )}
                  {form.scope === "house" && !selectedHouseId && (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                      {t("document_types.modal.no_house_hint")}
                    </p>
                  )}
                </div>

                {!isEdit && form.scope === "house" && (
                  <div>
                    <EntitySelector
                      label={t("document_types.modal.base_type_label")}
                      items={baseItems}
                      selectedIds={form.baseTypeId ? [Number(form.baseTypeId)] : []}
                      onChange={(ids) => {
                        const nextId = ids[0];
                        if (nextId === undefined) {
                          setField("baseTypeId", "");
                          return;
                        }
                        const selected = baseCandidates.find((type) => type.id === nextId);
                        setForm((current) => ({
                          ...current,
                          baseTypeId: String(nextId),
                          name: selected ? localizedName(selected) : current.name,
                          nameBn: selected?.name_bn ?? "",
                          prefix: selected?.number_prefix ?? current.prefix,
                          description: selected?.description ?? current.description,
                        }));
                        setErrors((current) => ({ ...current, baseTypeId: undefined }));
                      }}
                      single
                      showSelectAll={false}
                      disabled={saving}
                      portal
                      required
                      placeholder={t("document_types.modal.base_type_placeholder")}
                      searchPlaceholder={t("document_types.modal.base_type_search")}
                      emptyMessage={t("document_types.modal.base_type_empty")}
                      noResultsMessage={t("document_types.modal.base_type_no_results")}
                      selectedLabel={t("document_types.modal.base_type_selected")}
                      error={errors.baseTypeId}
                    />
                  </div>
                )}

                {isEdit || form.scope === "global" ? (
                  <label className={labelClass}>
                    {t("document_types.modal.code_label")}
                    {!isEdit && <span className="ml-1 text-red-500">*</span>}
                    <input
                      type="text"
                      disabled={saving || isEdit}
                      maxLength={50}
                      value={form.code}
                      onChange={(event) => setField("code", event.target.value.toUpperCase())}
                      aria-invalid={Boolean(errors.code)}
                      aria-describedby={errors.code ? "document-type-code-error" : undefined}
                      className={`${fieldClass} mt-1.5`}
                    />
                    <span className="mt-1 block text-xs text-gray-500 dark:text-gray-400">
                      {t(isEdit ? "document_types.modal.code_readonly_hint" : "document_types.modal.code_hint")}
                    </span>
                    {errors.code && (
                      <span id="document-type-code-error" role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-400">
                        {errors.code}
                      </span>
                    )}
                  </label>
                ) : null}

                <label className={labelClass}>
                  {t("document_types.modal.name_en_label")}
                  <span className="ml-1 text-red-500">*</span>
                  <input
                    type="text"
                    disabled={saving}
                    maxLength={150}
                    value={form.name}
                    onChange={(event) => setField("name", event.target.value)}
                    aria-invalid={Boolean(errors.name)}
                    aria-describedby={errors.name ? "document-type-name-error" : undefined}
                    className={`${fieldClass} mt-1.5`}
                  />
                  {errors.name && (
                    <span id="document-type-name-error" role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-400">
                      {errors.name}
                    </span>
                  )}
                </label>

                <label className={labelClass}>
                  {t("document_types.modal.name_bn_label")}
                  <input
                    type="text"
                    disabled={saving}
                    maxLength={150}
                    value={form.nameBn}
                    onChange={(event) => setField("nameBn", event.target.value)}
                    aria-invalid={Boolean(errors.nameBn)}
                    aria-describedby={errors.nameBn ? "document-type-name-bn-error" : undefined}
                    className={`${fieldClass} mt-1.5`}
                  />
                  {errors.nameBn && (
                    <span id="document-type-name-bn-error" role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-400">
                      {errors.nameBn}
                    </span>
                  )}
                </label>

                <label className={labelClass}>
                  {t("document_types.modal.prefix_label")}
                  <span className="ml-1 text-red-500">*</span>
                  <input
                    type="text"
                    disabled={saving}
                    maxLength={20}
                    value={form.prefix}
                    onChange={(event) => setField("prefix", event.target.value.toUpperCase())}
                    aria-invalid={Boolean(errors.prefix)}
                    aria-describedby={errors.prefix ? "document-type-prefix-error" : undefined}
                    className={`${fieldClass} mt-1.5`}
                  />
                  <span className="mt-1 block text-xs text-gray-500 dark:text-gray-400">
                    {t("document_types.modal.prefix_hint")}
                  </span>
                  {errors.prefix && (
                    <span id="document-type-prefix-error" role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-400">
                      {errors.prefix}
                    </span>
                  )}
                </label>

                <label className={labelClass}>
                  {t("document_types.modal.description_label")}
                  <textarea
                    rows={3}
                    disabled={saving}
                    maxLength={2000}
                    value={form.description}
                    onChange={(event) => setField("description", event.target.value)}
                    aria-invalid={Boolean(errors.description)}
                    aria-describedby={errors.description ? "document-type-description-error" : undefined}
                    className={`${fieldClass} mt-1.5 resize-y py-2.5`}
                  />
                  {errors.description && (
                    <span id="document-type-description-error" role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-400">
                      {errors.description}
                    </span>
                  )}
                </label>

                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                  <input
                    type="checkbox"
                    checked={form.isActive}
                    disabled={saving}
                    onChange={(event) => setField("isActive", event.target.checked)}
                    className="size-5 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed disabled:opacity-50"
                  />
                  {t("document_types.modal.active_label")}
                </label>

                {submitError && (
                  <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">
                    {submitError}
                  </p>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2 border-t border-gray-100 px-5 py-4 dark:border-slate-800">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={saving}
                  className="min-h-11 min-w-11 cursor-pointer rounded-xl border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {saving && <Loader2 aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />}
                  {saving ? t("document_types.modal.saving") : t("document_types.modal.save")}
                </button>
              </div>
            </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}
