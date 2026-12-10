import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertmanagerChannel } from "../src/adapter.js";
import type { InboundEnvelope } from "@agents-io/protocol";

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
  groupLabels: { alertname: "HomelabBMCUnresponsive" },
  commonLabels: { severity: "warning" },
  alerts: [
    {
      status: "firing",
      labels: { alertname: "HomelabBMCUnresponsive", severity: "warning", service: "pve-hardware" },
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
    const emit = vi.fn(async (_env: InboundEnvelope) => ({ accepted: true }));
    const channel = new AlertmanagerChannel({
      account: "ops",
      listen: "127.0.0.1:0",
      path: "/alertmanager",
      ...(token ? { token } : {}),
    });
    const ctx = { signal: ac.signal, emit, log: vi.fn(), blobs: undefined };
    void channel.start(ctx as never);
    await vi.waitFor(() => expect(channel.boundPort).toBeGreaterThan(0));
    return { channel, emit, port: channel.boundPort };
  }

  it("accepts a webhook and emits a rendered envelope", async () => {
    const { emit, port } = await start();
    const r = await post(port, "/alertmanager", amPayload);
    expect(r.status).toBe(200);
    expect(emit).toHaveBeenCalledTimes(1);
    const env = emit.mock.calls[0]![0] as InboundEnvelope;
    expect(env.channel).toBe("alertmanager");
    expect(env.account).toBe("ops");
    const text = env.content.find((c) => c.type === "text") as { text: string };
    expect(text.text).toContain("BMC 无响应");
    expect(text.text).toContain("18:49:16");
  });

  it("rejects bad token with 401", async () => {
    const { port } = await start("secret");
    const r = await post(port, "/alertmanager", amPayload, { authorization: "Bearer wrong" });
    expect(r.status).toBe(401);
  });

  it("accepts correct bearer token", async () => {
    const { port } = await start("secret");
    const r = await post(port, "/alertmanager", amPayload, { authorization: "Bearer secret" });
    expect(r.status).toBe(200);
  });

  it("404s other paths and 400s invalid JSON", async () => {
    const { port } = await start();
    expect((await post(port, "/nope", amPayload)).status).toBe(404);
    const bad = await post(port, "/alertmanager", "{not json");
    expect(bad.status).toBe(400);
  });
});
