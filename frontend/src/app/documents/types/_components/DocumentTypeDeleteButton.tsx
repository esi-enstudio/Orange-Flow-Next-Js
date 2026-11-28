"use client";

import { useState } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "react-hot-toast";
import { ConfirmationModal } from "@/components/ui/ConfirmationModal";
import { useLanguage } from "@/i18n/useLanguage";
import apiClient from "@/lib/api";

interface DocumentTypeDeleteButtonProps {
  typeId: number;
  typeName: string;
  scope: "global" | "house";
  canManage: boolean;
  isSuperAdmin: boolean;
  headers: Record<string, string>;
  onDeleted: () => void | Promise<void>;
  variant?: "icon" | "full";
}

function getErrorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("response" in error)) return "";
  const response = (error as { response?: unknown }).response;
  if (typeof response !== "object" || response === null || !("data" in response)) return "";
  const data = (response as { data?: unknown }).data;
  if (typeof data !== "object" || data === null || !("error_code" in data)) return "";
  const code = (data as { error_code?: unknown }).error_code;
  return typeof code === "string" ? code : "";
}

export default function DocumentTypeDeleteButton({
  typeId,
  typeName,
  scope,
  canManage,
  isSuperAdmin,
  headers,
  onDeleted,
  variant = "icon",
}: DocumentTypeDeleteButtonProps) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const canDelete = canManage && (scope !== "global" || isSuperAdmin);
  if (!canDelete) return null;

  const confirmDelete = async () => {
    setDeleting(true);
    try {
      await apiClient.delete(`v1/documents/types/${typeId}`, { headers });
    } catch (error: unknown) {
      setOpen(false);
      const code = getErrorCode(error);
      const key = code ? `document_types.errors.${code}` : "";
      const translated = key ? t(key) : key;
      const message = translated && translated !== key
        ? translated
        : t("document_types.messages.delete_error");
      toast.error(message);
      return;
    } finally {
      setDeleting(false);
    }

    setOpen(false);
    toast.success(t("document_types.messages.delete_success"));
    await onDeleted();
  };

  const label = t("document_types.messages.delete_title");

  return (
    <>
      {variant === "icon" ? (
        <button
          type="button"
          title={label}
          aria-label={label}
          disabled={deleting}
          onClick={() => setOpen(true)}
          className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-red-200 text-red-600 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900/50 dark:hover:bg-red-950/30"
        >
          <Trash2 aria-hidden="true" className="size-4" />
        </button>
      ) : (
        <button
          type="button"
          disabled={deleting}
          onClick={() => setOpen(true)}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-red-200 px-4 text-sm font-semibold text-red-600 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900/50 dark:hover:bg-red-950/30"
        >
          <Trash2 aria-hidden="true" className="size-4" />
          {t("document_types.messages.delete_confirm")}
        </button>
      )}

      <ConfirmationModal
        isOpen={open}
        onClose={() => setOpen(false)}
        onConfirm={() => void confirmDelete()}
        title={label}
        message={t("document_types.messages.delete_message", { name: typeName })}
        confirmText={t("document_types.messages.delete_confirm")}
        type="danger"
        loading={deleting}
      />
    </>
  );
}
