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
