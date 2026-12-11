import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertmanagerChannel, type AlertNotification } from "../src/adapter.js";

function post(port: number, path: string, body: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const amPayload = JSON.stringify({
  version: "4",
  status: "firing",
  receiver: "feishu-ops",
  groupLabels: { alertname: "HostBMCUnresponsive" },
  commonLabels: { severity: "warning" },
  alerts: [
    {
      status: "firing",
      labels: { alertname: "HostBMCUnresponsive", severity: "warning", service: "hardware" },
      annotations: { summary: "BMC 无响应", description: "需要断电" },
      startsAt: "2026-12-08T10:49:16Z",
      endsAt: "0001-01-01T00:00:00Z",
    },
  ],
});

describe("AlertmanagerChannel HTTP", () => {
  const controllers: AbortController[] = [];
  afterEach(() => {
    for (const c of controllers) c.abort();
  });

  async function start(token?: string) {
    const ac = new AbortController();
    controllers.push(ac);
    const channel = new AlertmanagerChannel({
      account: "ops",
      listen: "127.0.0.1:0",
      path: "/alertmanager",
      ...(token ? { token } : {}),
    });
    const ctx = { signal: ac.signal, log: vi.fn() };
    void channel.start(ctx as never);
    await vi.waitFor(() => expect(channel.boundPort).toBeGreaterThan(0));
    return { channel, port: channel.boundPort };
  }

  it("returns 503 before a deliverer is installed", async () => {
    const { port } = await start();
    const r = await post(port, "/alertmanager", amPayload);
    expect(r.status).toBe(503);
  });

  it("accepts a webhook and hands a rendered notification to the handler", async () => {
    const { channel, port } = await start();
    const handler = vi.fn(async (_n: AlertNotification) => {});
    channel.setNotificationHandler(handler);
    const r = await post(port, "/alertmanager", amPayload);
    expect(r.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    const n = handler.mock.calls[0]![0];
    expect(n.text).toContain("BMC 无响应");
    expect(n.text).toContain("18:49:16");
    expect(n.card.header.title.content).toContain("HostBMCUnresponsive");
    expect(n.operationId).toMatch(/^am-ops-[0-9a-f]{24}$/);
  });

  it("delivers a repeated identical webhook POST again (Alertmanager repeat_interval)", async () => {
    const { channel, port } = await start();
    // Deliver once per operation id, as the durable outbox does.
    const seen = new Set<string>();
    const delivered: AlertNotification[] = [];
    channel.setNotificationHandler(async (n) => {
      if (seen.has(n.operationId)) return;
      seen.add(n.operationId);
      delivered.push(n);
    });
    expect((await post(port, "/alertmanager", amPayload)).status).toBe(200);
    expect((await post(port, "/alertmanager", amPayload)).status).toBe(200);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.operationId).not.toBe(delivered[1]!.operationId);
  });

  it("rejects bad token with 401", async () => {
    const { channel, port } = await start("secret");
    channel.setNotificationHandler(async () => {});
    const r = await post(port, "/alertmanager", amPayload, { authorization: "Bearer wrong" });
    expect(r.status).toBe(401);
  });

  it("accepts correct bearer token", async () => {
    const { channel, port } = await start("secret");
    channel.setNotificationHandler(async () => {});
    const r = await post(port, "/alertmanager", amPayload, { authorization: "Bearer secret" });
    expect(r.status).toBe(200);
  });

  it("404s other paths and 400s invalid JSON", async () => {
    const { channel, port } = await start();
    channel.setNotificationHandler(async () => {});
    expect((await post(port, "/nope", amPayload)).status).toBe(404);
    expect((await post(port, "/alertmanager", "{not json")).status).toBe(400);
  });

  it("returns 500 when the deliverer throws", async () => {
    const { channel, port } = await start();
    channel.setNotificationHandler(async () => {
      throw new Error("downstream");
    });
    const r = await post(port, "/alertmanager", amPayload);
    expect(r.status).toBe(500);
  });
});
