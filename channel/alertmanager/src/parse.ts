import type { AlertmanagerPayload } from "./types.js";

/**
 * Parse and minimally validate an Alertmanager webhook body.
 * Throws an Error with a safe message on malformed input.
 */
export function parseAlertmanager(raw: string | Buffer): AlertmanagerPayload {
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("body is not valid JSON");
  }
  if (typeof data !== "object" || data === null) {
    throw new Error("payload is not a JSON object");
  }
  const p = data as Partial<AlertmanagerPayload>;
  if (!Array.isArray(p.alerts)) {
    throw new Error("payload.alerts must be an array");
  }
  return p as AlertmanagerPayload;
}

/** Stable dedup key for an Alertmanager notification group. */
export function groupKeyOf(p: AlertmanagerPayload): string {
  if (p.groupKey) return p.groupKey;
  const labels = p.groupLabels ?? p.commonLabels ?? {};
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

/** Number of firing alerts in the group. */
export function firingCount(p: AlertmanagerPayload): number {
  return p.alerts.filter((a) => a.status === "firing").length;
}
