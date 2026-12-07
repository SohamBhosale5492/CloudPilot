export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function formatJson(value: unknown): string {
  if (value === undefined || value === null) return "No evidence details returned.";
  try { return JSON.stringify(value, null, 2); } catch { return "Evidence details are not displayable."; }
}

/** Normalizes locally discovered http://localhost:<port> URLs to http://127.0.0.1:<port> for local telemetry allowlist compatibility. */
export function normalizeDiscoveredLocalUrl(url: string | undefined | null): string {
  if (!url) return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" && parsed.hostname.toLowerCase() === "localhost") {
      parsed.hostname = "127.0.0.1";
      return parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    return trimmed;
  }
  return trimmed;
}
