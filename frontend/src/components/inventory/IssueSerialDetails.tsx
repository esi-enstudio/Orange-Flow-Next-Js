"use client";

import { useMemo, useState } from "react";
import { Copy, Search } from "lucide-react";
import { toast } from "react-hot-toast";

import { useLanguage } from "@/i18n/useLanguage";

export interface IssueSerialLine {
  id: number;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  quantity: number;
}

export interface IssueSerialEntry {
  serial_number: string;
  product_id?: number | null;
  serial_unit_id?: number | null;
  status_before?: string | null;
  status_after?: string | null;
  action?: string | null;
}

export interface IssueSerialDetailsProps {
  lines: IssueSerialLine[];
  serials: IssueSerialEntry[];
}

interface SerialGroup {
  key: string;
  label: string;
  code: string | null;
  category: string | null;
  quantity: number | null;
  serials: IssueSerialEntry[];
  total: number;
}

function buildSerialGroups(
  lines: IssueSerialLine[],
  serials: IssueSerialEntry[],
  query: string,
  unknownLabel: string
): SerialGroup[] {
  const needle = query.trim().toLowerCase();
  const allByIndex: IssueSerialEntry[][] = lines.map(() => []);
  const lineIndexByProduct = new Map<number, number>();

  lines.forEach((line, index) => {
    if (!lineIndexByProduct.has(line.product_id)) {
      lineIndexByProduct.set(line.product_id, index);
    }
  });

  const unlisted: IssueSerialEntry[] = [];
  for (const entry of serials) {
    const index = entry.product_id == null ? undefined : lineIndexByProduct.get(entry.product_id);
    if (index === undefined) {
      unlisted.push(entry);
    } else {
      allByIndex[index].push(entry);
    }
  }

  const filterGroup = (
    base: Omit<SerialGroup, "serials" | "total">,
    all: IssueSerialEntry[]
  ): SerialGroup => {
    const matchesGroup =
      needle.length > 0 &&
      (base.label.toLowerCase().includes(needle) ||
        (base.code ?? "").toLowerCase().includes(needle));
    const visible =
      !needle || matchesGroup
        ? all
        : all.filter((entry) => entry.serial_number.toLowerCase().includes(needle));
    return { ...base, serials: visible, total: all.length };
  };

  const groups: SerialGroup[] = lines.map((line, index) =>
    filterGroup(
      {
        key: `line-${line.id}`,
        label: line.product_name?.trim() || unknownLabel,
        code: line.product_code?.trim() || null,
        category: line.category?.trim() || null,
        quantity: line.quantity,
      },
      allByIndex[index]
    )
  );

  if (unlisted.length > 0) {
    groups.push(
      filterGroup(
        {
          key: "unlisted",
          label: unknownLabel,
          code: null,
          category: null,
          quantity: null,
        },
        unlisted
      )
    );
  }

  return groups;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea fallback.
  }

  if (typeof document === "undefined") return false;

  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    if (textarea?.parentNode) textarea.parentNode.removeChild(textarea);
  }
}

export default function IssueSerialDetails({ lines, serials }: IssueSerialDetailsProps) {
  const { t } = useLanguage();
  const [query, setQuery] = useState("");

  const searchPlaceholder = t("inventory.issues.detail_serials_search");
  const unknownLabel = t("inventory.issues.detail_serials_unknown_product");

  const groups = useMemo(
    () => buildSerialGroups(lines, serials, query, unknownLabel),
    [lines, serials, query, unknownLabel]
  );

  const visibleGroups = groups.filter((group) => group.serials.length > 0);
  const visibleCount = visibleGroups.reduce((sum, group) => sum + group.serials.length, 0);
  const hasQuery = query.trim().length > 0;

  const handleCopy = async (values: string[]) => {
    if (values.length === 0) return;
    const copied = await copyText(values.join("\n"));
    if (copied) {
      toast.success(t("inventory.issues.detail_serials_copied"));
    } else {
      toast.error(t("inventory.issues.detail_serials_copy_error"));
    }
  };

  return (
    <section className="mt-4 border-t border-gray-100 pt-3 dark:border-slate-800">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[11px] font-bold uppercase text-gray-500 dark:text-gray-400">
            {t("inventory.issues.detail_serials_title")}
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t("inventory.issues.detail_serials_count", {
              shown: visibleCount,
              total: serials.length,
            })}
          </p>
        </div>
        <button
          type="button"
          onClick={() => handleCopy(visibleGroups.flatMap((group) => group.serials.map((entry) => entry.serial_number)))}
          disabled={visibleCount === 0}
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 px-3 text-xs font-semibold text-gray-700 hover:bg-gray-50 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Copy className="h-4 w-4" />
          {t("inventory.issues.detail_serials_copy_all")}
        </button>
      </div>

      <div className="relative mb-3">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className="min-h-11 w-full rounded-lg border border-gray-200 bg-white pl-9 pr-3 text-sm text-gray-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100"
        />
      </div>

      {serials.length === 0 ? (
        <p className="rounded-lg border border-dashed border-gray-200 p-3 text-xs text-gray-500 dark:border-slate-700 dark:text-gray-400">
          {t("inventory.issues.detail_serials_empty")}
        </p>
      ) : visibleGroups.length === 0 ? (
        <p className="rounded-lg border border-dashed border-gray-200 p-3 text-xs text-gray-500 dark:border-slate-700 dark:text-gray-400">
          {t("inventory.issues.detail_serials_no_match")}
        </p>
      ) : (
        <div className="space-y-3">
          {visibleGroups.map((group) => (
            <div
              key={group.key}
              className="rounded-xl border border-gray-100 dark:border-slate-800 overflow-hidden"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 bg-gray-50 px-3 py-2 dark:bg-slate-800/60">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                    {group.label}
                  </p>
                  <p className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                    {[group.code, group.category].filter(Boolean).join(" • ")}
                    {group.quantity === null ? "" : ` • ${group.quantity}`}
                  </p>
                  {hasQuery ? (
                    <p className="text-[11px] text-blue-600 dark:text-blue-400">
                      {t("inventory.issues.detail_serials_count", {
                        shown: group.serials.length,
                        total: group.total,
                      })}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => handleCopy(group.serials.map((entry) => entry.serial_number))}
                  className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 text-xs font-semibold text-gray-700 hover:bg-gray-50 dark:border-slate-600 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <Copy className="h-4 w-4" />
                  {t("inventory.issues.detail_serials_copy")}
                </button>
              </div>
              <ul className="max-h-40 divide-y divide-gray-50 overflow-y-auto overflow-x-hidden dark:divide-slate-800">
                {group.serials.map((entry, index) => (
                  <li
                    key={`${group.key}-${index}`}
                    className="break-all px-3 py-1.5 font-mono text-xs text-gray-700 dark:text-gray-300"
                  >
                    {entry.serial_number}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
