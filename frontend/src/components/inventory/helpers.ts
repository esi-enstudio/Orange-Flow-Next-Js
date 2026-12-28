export function formatDate(value?: string | null): string {
  if (!value) return "-";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function formatTime(value?: string | null): string {
  if (!value) return "-";
  const normalized =
    /^[0-9T:\-.]+$/.test(value) && !/[zZ]|[+-]\d{2}:\d{2}$/.test(value)
      ? `${value}+06:00`
      : value;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return "-";
  return parsed.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Dhaka",
  });
}

export interface EmployeeLabelSource {
  id: number;
  employee_name?: string | null;
  dms_code?: string | null;
  employee_type?: string | null;
  itop_number?: string | null;
  pool_number?: string | null;
}

export type EmployeeGroupKey = "rso" | "bp" | "other";

/** RSOs are identified by their iTop number, BPs by their pool number. */
export function employeeNumber(
  employee: EmployeeLabelSource
): string | null {
  const type = (employee.employee_type || "").trim().toLowerCase();
  if (type === "rso") return employee.itop_number || null;
  if (type === "bp") return employee.pool_number || null;
  return null;
}

/** Native select option text: "Rso · Name · 123" / "Bp · Name · 123". */
export function employeeOptionLabel(employee: EmployeeLabelSource): string {
  const type = (employee.employee_type || "").trim().toLowerCase();
  const typeLabel =
    type && type !== "unknown"
      ? type.charAt(0).toUpperCase() + type.slice(1)
      : "";
  const name =
    employee.employee_name || employee.dms_code || `#${employee.id}`;
  const digits = (employeeNumber(employee) || "").replace(/\D/g, "");
  const last3 = digits ? digits.slice(-3) : "";
  return [typeLabel, name, last3].filter(Boolean).join(" · ");
}

/** Split employees into RSO / BP / Other groups for a native select. */
export function groupEmployeesByType<T extends EmployeeLabelSource>(
  employees: T[]
): { key: EmployeeGroupKey; items: T[] }[] {
  const buckets: Record<EmployeeGroupKey, T[]> = { rso: [], bp: [], other: [] };
  for (const employee of employees) {
    const type = (employee.employee_type || "").trim().toLowerCase();
    if (type === "rso") buckets.rso.push(employee);
    else if (type === "bp") buckets.bp.push(employee);
    else buckets.other.push(employee);
  }
  return (["rso", "bp", "other"] as const)
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, items: buckets[key] }));
}

export function houseHeaders(houseId?: number): Record<string, string> {
  return houseId ? { "X-House-ID": String(houseId) } : {};
}

export function apiError(err: unknown, fallback: string) {
  const response = (err as { response?: { data?: any } })?.response?.data;
  const errorMessage = (err as { message?: unknown })?.message;
  const detail = response?.detail;
  let message = typeof errorMessage === "string" && errorMessage ? errorMessage : fallback;

  if (typeof detail === "string") {
    message = detail;
  } else if (detail && typeof detail === "object") {
    message = detail.message || fallback;
  } else if (response?.error?.message) {
    message = response.error.message;
  }

  const fields =
    response?._fieldErrors ||
    (detail && typeof detail === "object" ? detail.fields : undefined) ||
    (response?.error?.fields as Record<string, string> | undefined);

  return { message, fields: fields as Record<string, string> | undefined };
}
