import type { ElementType, ReactNode } from "react";
import Link from "next/link";
import { ChevronRight, Home } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Shared visual primitives for the V1.2 design language:
 * white rounded-2xl surfaces, slate borders, small primary-tinted icon tiles,
 * tabular figures and one consistent page header.
 */

/** White card surface used by every panel and table container. */
export function Surface({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm transition-colors duration-300 dark:border-slate-800 dark:bg-slate-900",
        className
      )}
    >
      {children}
    </div>
  );
}

/** Small rounded icon tile: primary tint by default, other tones on request. */
const TILE_TONES: Record<string, string> = {
  primary:
    "bg-primary-50 text-primary-600 dark:bg-primary-500/10 dark:text-primary-400",
  emerald:
    "bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400",
  amber: "bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400",
  rose: "bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-400",
  slate: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
};

export function IconTile({
  icon: Icon,
  tone = "primary",
  size = "md",
  className,
}: {
  icon: ElementType;
  tone?: keyof typeof TILE_TONES;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const sizeClass =
    size === "sm" ? "h-7 w-7 rounded-lg" : size === "lg" ? "h-11 w-11 rounded-xl" : "h-9 w-9 rounded-xl";
  const iconClass = size === "sm" ? "h-4 w-4" : size === "lg" ? "h-5 w-5" : "h-4.5 w-4.5";
  return (
    <div className={cn("flex shrink-0 items-center justify-center", sizeClass, TILE_TONES[tone], className)}>
      <Icon className={iconClass} aria-hidden="true" />
    </div>
  );
}

/** Panel header: icon tile + bold title + optional description and action. */
export function SectionHeader({
  icon,
  tone = "primary",
  title,
  description,
  action,
  className,
}: {
  icon?: ElementType;
  tone?: keyof typeof TILE_TONES;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-3 border-b border-slate-100 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6 dark:border-slate-800",
        className
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {icon ? <IconTile icon={icon} tone={tone} size="sm" /> : null}
        <div className="min-w-0">
          <h2 className="truncate text-base font-bold text-slate-900 dark:text-slate-100">{title}</h2>
          {description ? (
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{description}</p>
          ) : null}
        </div>
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

/** Stat card: label, tabular value, soft icon tile and optional footnote/trend. */
export function StatCard({
  label,
  value,
  icon,
  tone = "primary",
  trend,
  footer,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  icon: ElementType;
  tone?: keyof typeof TILE_TONES;
  trend?: { label: ReactNode; positive?: boolean };
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "min-w-0 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition-colors duration-300 dark:border-slate-800 dark:bg-slate-900",
        className
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <IconTile icon={icon} tone={tone} size="md" />
        {trend ? (
          <span
            className={cn(
              "inline-flex items-center rounded-full px-2 py-1 text-[11px] font-semibold",
              trend.positive
                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400"
                : "bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400"
            )}
          >
            {trend.label}
          </span>
        ) : null}
      </div>
      <p className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {label}
      </p>
      <p className="num mt-1 text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">{value}</p>
      {footer ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-slate-100 pt-2.5 dark:border-slate-800">
          {footer}
        </div>
      ) : null}
    </div>
  );
}

export interface Crumb {
  label: string;
  href?: string;
}

/** Standard page header: breadcrumb, icon tile + title + guide, subtitle, divider. */
export function PageHeader({
  title,
  subtitle,
  icon,
  tone = "primary",
  breadcrumbLabel,
  breadcrumbs,
  guide,
  actions,
  titleBadge,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon: ElementType;
  tone?: keyof typeof TILE_TONES;
  breadcrumbLabel?: string;
  breadcrumbs?: Crumb[];
  guide?: ReactNode;
  actions?: ReactNode;
  titleBadge?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("border-b border-slate-200 pb-4 dark:border-slate-800", className)}>
      {breadcrumbs && breadcrumbs.length > 0 ? (
        <nav
          aria-label={breadcrumbLabel ?? "Breadcrumb"}
          className="-mt-1 mb-3 text-[13px] text-slate-500 dark:text-slate-400"
        >
          <ol className="flex flex-wrap items-center gap-1.5">
            <li>
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 transition-colors hover:text-slate-800 dark:hover:text-slate-200"
              >
                <Home aria-hidden="true" className="h-4 w-4" />
                {breadcrumbLabel ?? "Home"}
              </Link>
            </li>
            {breadcrumbs.map((crumb, index) => (
              <li key={`${crumb.label}-${index}`} className="flex items-center gap-1.5">
                <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
                {crumb.href ? (
                  <Link
                    href={crumb.href}
                    className="transition-colors hover:text-slate-800 dark:hover:text-slate-200"
                  >
                    {crumb.label}
                  </Link>
                ) : index === breadcrumbs.length - 1 ? (
                  <span aria-current="page" className="font-medium text-slate-700 dark:text-slate-300">
                    {crumb.label}
                  </span>
                ) : (
                  <span>{crumb.label}</span>
                )}
              </li>
            ))}
          </ol>
        </nav>
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <IconTile icon={icon} tone={tone} size="lg" className="mt-0.5" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl dark:text-slate-100">
                {title}
              </h1>
              {titleBadge}
              {guide}
            </div>
            {subtitle ? (
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{subtitle}</p>
            ) : null}
          </div>
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2 sm:shrink-0">{actions}</div> : null}
      </div>
    </header>
  );
}
