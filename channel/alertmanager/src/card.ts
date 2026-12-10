import type { AlertmanagerPayload } from "./types.js";
import { fmtCst } from "./render.js";
import { alertTitle, severityOf } from "./render.js";

const MAX_ALERTS = 10;
const MAX_TEXT = 1200;

function clip(s: string, n = MAX_TEXT): string {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

const LABEL_KEYS = ["service", "namespace", "job", "node", "instance", "sensor", "disk", "device", "router", "view", "hostname", "path", "controller"];

function labelLine(labels: Record<string, string>): string {
  return LABEL_KEYS.filter((k) => labels[k]).map((k) => `${k}=${labels[k]}`).join("  ");
}

/**
 * Build the legacy Feishu interactive card shape that @agents-io/channel-lark-bot
 * accepts verbatim as RenderedMessage.channelData (isLarkCard). Ported from the
 * proven alertmanager-feishu converter (chart/files/alertmanager-feishu.py).
 */
export function buildFeishuCard(payload: AlertmanagerPayload): Record<string, unknown> {
  const status = payload.status;
  const firing = payload.alerts.filter((a) => a.status === "firing");
  const resolved = payload.alerts.filter((a) => a.status === "resolved");
  const sev = severityOf(payload);

  let title = alertTitle(payload).replace(/^[🔴🟠🟢]\s*/, "");
  let template = "orange";
  if (status === "resolved" || (firing.length === 0 && resolved.length > 0)) {
    title = `【恢复】${payload.commonLabels?.alertname || payload.groupLabels?.alertname || "Alertmanager"}`;
    template = "green";
  } else if (sev === "critical") {
    template = "red";
  }
  if (payload.alerts.length > 1) {
    title += `（${firing.length} 条触发、${resolved.length} 条恢复）`;
  }

  const elements: Record<string, unknown>[] = [];
  const shown = payload.alerts.slice(0, MAX_ALERTS);
  for (const a of shown) {
    const ann = a.annotations ?? {};
    const head = ann.summary?.trim() || a.labels?.alertname || "alert";
    const mark = a.status === "firing" ? "● " : "○ 已恢复 ";
    const blocks: string[] = [clip(mark + head, 200)];
    const desc = ann.description?.trim() || ann.message?.trim();
    if (desc && desc !== head) blocks.push(clip(desc));
    const labels = labelLine(a.labels ?? {});
    if (labels) blocks.push(`\`${clip(labels, 300)}\``);
    const start = fmtCst(a.startsAt);
    if (a.status === "resolved") blocks.push(`开始 ${start} · 恢复 ${fmtCst(a.endsAt)}`);
    else if (start) blocks.push(`开始 ${start}`);
    elements.push({ tag: "div", text: { tag: "lark_md", content: blocks.join("\n") } });
  }
  if (payload.alerts.length > MAX_ALERTS) {
    elements.push({ tag: "div", text: { tag: "lark_md", content: `…另有 ${payload.alerts.length - MAX_ALERTS} 条未展开` } });
  }
  elements.push({ tag: "hr" });
  const footer = [
    payload.externalURL ? `Alertmanager: ${payload.externalURL}` : "",
    `接收组 ${payload.receiver ?? "?"}`,
    "agents-io alertmanager 通道",
  ]
    .filter(Boolean)
    .join(" · ");
  elements.push({ tag: "note", elements: [{ tag: "plain_text", content: clip(footer, 300) }] });

  return {
    config: { wide_screen_mode: true },
    header: { template, title: { tag: "plain_text", content: clip(title, 120) } },
    elements,
  };
}
