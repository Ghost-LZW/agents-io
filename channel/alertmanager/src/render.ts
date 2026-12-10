import type { AlertmanagerAlert, AlertmanagerPayload, Severity } from "./types.js";

const SEVERITY_ORDER: Record<string, number> = { critical: 3, warning: 2, info: 1 };

/** Format an ISO timestamp as UTC+8 `MM-DD HH:mm:ss` (Alertmanager times are UTC). */
export function fmtCst(iso: string | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const d = new Date(t + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function severityOf(payload: AlertmanagerPayload): Severity {
  const fromCommon = payload.commonLabels?.severity;
  if (fromCommon) return fromCommon;
  let best = "warning";
  let bestRank = 0;
  for (const a of payload.alerts) {
    const s = a.labels?.severity ?? "warning";
    const rank = SEVERITY_ORDER[s] ?? 1;
    if (rank > bestRank) {
      bestRank = rank;
      best = s;
    }
  }
  return best;
}

function isResolved(payload: AlertmanagerPayload): boolean {
  if (payload.status === "resolved") return true;
  return payload.alerts.length > 0 && payload.alerts.every((a) => a.status === "resolved");
}

function alertName(a: AlertmanagerAlert, payload: AlertmanagerPayload): string {
  return (
    a.labels?.alertname ||
    payload.commonLabels?.alertname ||
    payload.groupLabels?.alertname ||
    "Alertmanager"
  );
}

const USEFUL_LABELS = [
  "service",
  "namespace",
  "job",
  "node",
  "instance",
  "sensor",
  "disk",
  "device",
  "router",
  "view",
  "hostname",
  "path",
  "controller",
  "container",
  "pod",
];

function labelLine(a: AlertmanagerAlert): string {
  const parts: string[] = [];
  for (const k of USEFUL_LABELS) {
    const v = a.labels?.[k];
    if (v !== undefined && v !== "") parts.push(`${k}=${v}`);
  }
  return parts.join("  ");
}

function oneAlert(a: AlertmanagerAlert, payload: AlertmanagerPayload): string {
  const name = alertName(a, payload);
  const head = a.annotations?.summary?.trim() || name;
  const mark = a.status === "firing" ? "🔴" : "🟢";
  const lines: string[] = [`${mark} **${head}**`];
  const desc = a.annotations?.description?.trim() || a.annotations?.message?.trim();
  if (desc && desc !== head) lines.push(desc);
  const labels = labelLine(a);
  if (labels) lines.push(`\`${labels}\``);
  const start = fmtCst(a.startsAt);
  if (a.status === "resolved") {
    const end = fmtCst(a.endsAt);
    lines.push(`开始 ${start} · 恢复 ${end}`);
  } else if (start) {
    lines.push(`开始 ${start}`);
  }
  const runbook = a.annotations?.runbook_url?.trim();
  if (runbook) lines.push(`处置文档：${runbook}`);
  return lines.join("\n");
}

/** One-line title suitable for notifications / envelopes. */
export function alertTitle(payload: AlertmanagerPayload): string {
  const resolved = isResolved(payload);
  const sev = severityOf(payload);
  const name =
    payload.commonLabels?.alertname ||
    payload.groupLabels?.alertname ||
    payload.alerts[0]?.labels?.alertname ||
    "Alertmanager";
  const firing = payload.alerts.filter((a) => a.status === "firing").length;
  const total = payload.alerts.length;
  if (resolved) return `🟢【恢复】${name}`;
  const tag = sev === "critical" ? "紧急" : sev === "warning" ? "警告" : "提示";
  const count = total > 1 ? `（${firing}/${total} 条）` : "";
  return `${sev === "critical" ? "🔴" : "🟠"}【${tag}】${name}${count}`;
}

/** Render the full Alertmanager webhook group as deterministic Chinese markdown. */
export function renderAlertmanager(payload: AlertmanagerPayload): string {
  if (!payload || !Array.isArray(payload.alerts) || payload.alerts.length === 0) {
    return "收到一条空的 Alertmanager 通知。";
  }
  const resolved = isResolved(payload);
  const title = alertTitle(payload);
  const blocks: string[] = [title, ""];
  const ordered = [...payload.alerts].sort((a, b) => {
    // firing before resolved, critical first
    const sa = a.status === "firing" ? 0 : 1;
    const sb = b.status === "firing" ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return (SEVERITY_ORDER[b.labels?.severity ?? "warning"] ?? 0) -
      (SEVERITY_ORDER[a.labels?.severity ?? "warning"] ?? 0);
  });
  blocks.push(ordered.map((a) => oneAlert(a, payload)).join("\n\n"));
  const footer: string[] = [];
  if (payload.externalURL) footer.push(`Alertmanager：${payload.externalURL}`);
  footer.push(`接收组：${payload.receiver ?? "?"}`);
  blocks.push("---", footer.join(" · "));
  return blocks.join("\n");
}
