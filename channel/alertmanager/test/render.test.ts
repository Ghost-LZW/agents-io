import { describe, expect, it } from "vitest";
import { alertTitle, fmtCst, renderAlertmanager, severityOf } from "../src/render.js";
import type { AlertmanagerPayload } from "../src/types.js";

const payload: AlertmanagerPayload = {
  version: "4",
  status: "firing",
  receiver: "feishu-ops",
  groupLabels: { alertname: "HomelabBMCUnresponsive", service: "pve-hardware" },
  commonLabels: { severity: "warning", service: "pve-hardware", job: "pve-host" },
  commonAnnotations: {},
  externalURL: "http://alertmanager.example",
  alerts: [
    {
      status: "firing",
      labels: { alertname: "HomelabBMCUnresponsive", severity: "warning", service: "pve-hardware", job: "pve-host" },
      annotations: {
        summary: "PVE 的 BMC 无响应，机箱风扇卡在全速",
        description: "需要整机断电一次（见 docs/homelab/parts/pve-fan-control.md）。",
      },
      startsAt: "2026-12-08T10:49:16Z",
      endsAt: "0001-01-01T00:00:00Z",
      fingerprint: "abc",
    },
  ],
};

describe("fmtCst", () => {
  it("converts UTC to UTC+8", () => {
    expect(fmtCst("2026-12-08T10:49:16Z")).toBe("12-08 18:49:16");
  });
});

describe("severityOf", () => {
  it("prefers commonLabels", () => {
    expect(severityOf(payload)).toBe("warning");
  });
  it("falls back to highest alert severity", () => {
    const p = { ...payload, commonLabels: {}, alerts: [{ ...payload.alerts[0]!, labels: { severity: "critical" } }] };
    expect(severityOf(p)).toBe("critical");
  });
});

describe("alertTitle", () => {
  it("renders a firing warning title", () => {
    expect(alertTitle(payload)).toContain("【警告】HomelabBMCUnresponsive");
  });
  it("renders a resolved title", () => {
    const p: AlertmanagerPayload = {
      ...payload,
      status: "resolved",
      alerts: payload.alerts.map((a) => ({ ...a, status: "resolved", endsAt: "2026-12-10T02:30:00Z" })),
    };
    expect(alertTitle(p)).toContain("【恢复】");
  });
});

describe("renderAlertmanager", () => {
  it("includes summary, description, labels and CST time", () => {
    const out = renderAlertmanager(payload);
    expect(out).toContain("PVE 的 BMC 无响应");
    expect(out).toContain("整机断电");
    expect(out).toContain("18:49:16");
    expect(out).toContain("service=pve-hardware");
    expect(out).toContain("http://alertmanager.example");
  });

  it("renders empty payload gracefully", () => {
    expect(renderAlertmanager({ status: "firing", alerts: [] })).toContain("空的");
  });

  it("orders critical before warning", () => {
    const p: AlertmanagerPayload = {
      status: "firing",
      alerts: [
        { status: "firing", labels: { alertname: "Warn", severity: "warning" }, annotations: { summary: "w" }, startsAt: "2026-01-01T00:00:00Z", endsAt: "" },
        { status: "firing", labels: { alertname: "Crit", severity: "critical" }, annotations: { summary: "c" }, startsAt: "2026-01-01T00:00:00Z", endsAt: "" },
      ],
    };
    const out = renderAlertmanager(p);
    expect(out.indexOf("c")).toBeLessThan(out.indexOf("w"));
  });
});
