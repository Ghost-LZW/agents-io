import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import type {
  ChannelAdapter,
  ChannelCaps,
  ChannelContext,
  ContentBlock,
  SendResult,
} from "@agents-io/protocol";
import { PROTOCOL_VERSION } from "@agents-io/protocol";
import { parseAlertmanager } from "./parse.js";
import { renderAlertmanager } from "./render.js";
import type { AlertmanagerPayload } from "./types.js";

export const CHANNEL_ID = "alertmanager" as const;
export const DEFAULT_PATH = "/alertmanager";
export const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB

export interface AlertmanagerConfig {
  account: string;
  /** `host:port` / `:port` / `host`; default `:7470` so in-cluster callers can reach it. */
  listen?: string;
  host?: string;
  port?: number;
  /** URL path to accept, default `/alertmanager`. */
  path?: string;
  /** Static bearer token (resolved from env:NAME). Empty disables auth (only safe on a trusted network). */
  token?: string;
  maxBodyBytes?: number;
}

function parseListen(listen: string | undefined, host: string | undefined, port: number | undefined) {
  if (listen) {
    if (listen.startsWith(":")) return { host: "0.0.0.0", port: Number(listen.slice(1)) };
    const idx = listen.lastIndexOf(":");
    if (idx >= 0) return { host: listen.slice(0, idx), port: Number(listen.slice(idx + 1)) };
    return { host: listen, port: port ?? 7470 };
  }
  return { host: host ?? "0.0.0.0", port: port ?? 7470 };
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers["authorization"];
  if (typeof h === "string" && h.startsWith("Bearer ")) return h.slice("Bearer ".length).trim();
  return undefined;
}

function stableId(account: string, p: AlertmanagerPayload): string {
  const alerts = [...p.alerts]
    .map((a) => `${a.fingerprint ?? ""}:${a.status}:${a.startsAt}`)
    .sort()
    .join("|");
  const basis = `${p.groupKey ?? ""}|${p.status}|${alerts}`;
  const hash = createHash("sha256").update(basis).digest("hex").slice(0, 24);
  return `alertmanager:${account}:${hash}`;
}

function latestSentAt(p: AlertmanagerPayload): number {
  let max = Date.now();
  for (const a of p.alerts) {
    const t = Date.parse(a.startsAt || a.endsAt || "");
    if (!Number.isNaN(t)) max = Math.max(max, t);
  }
  return max;
}

export class AlertmanagerChannel implements ChannelAdapter {
  readonly id = CHANNEL_ID;
  private server: Server | undefined;
  /** Actual bound port after `start()` listens (useful for ephemeral test ports). */
  boundPort = 0;

  constructor(private readonly cfg: AlertmanagerConfig) {}

  caps(_account: string): ChannelCaps {
    return {
      text: { maxChars: 100_000, markdown: "none" },
      edit: false,
      buttons: false,
      media: { in: [], out: [] },
      voiceOut: "none",
      threads: false,
      approvals: "none",
      defaultTier: "final",
      evidence: ["none"],
      declaresSender: false,
    };
  }

  async start(ctx: ChannelContext): Promise<void> {
    const addr = parseListen(this.cfg.listen, this.cfg.host, this.cfg.port);
    const path = this.cfg.path || DEFAULT_PATH;
    const maxBytes = this.cfg.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const token = this.cfg.token;

    this.server = createServer((req, res) => {
      void this.handle(req, res, ctx, path, maxBytes, token);
    });
    const server = this.server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(addr.port, addr.host, () => {
        const a = server.address();
        if (a && typeof a === "object") this.boundPort = a.port;
        ctx.log("info", `alertmanager listening on ${addr.host}:${this.boundPort} path ${path}`);
        resolve();
      });
    });

    await new Promise<void>((resolve) => {
      ctx.signal.addEventListener(
        "abort",
        () => {
          server.close(() => resolve());
        },
        { once: true },
      );
      if (ctx.signal.aborted) server.close(() => resolve());
    });
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: ChannelContext,
    path: string,
    maxBytes: number,
    token: string | undefined,
  ): Promise<void> {
    const send = (code: number, obj: unknown) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "content-type": "application/json" });
      res.end(body);
    };
    if (req.method !== "POST" || (req.url?.split("?")[0] ?? "") !== path) {
      send(404, { error: "not found" });
      return;
    }
    if (token) {
      const got = bearer(req);
      if (!got || got !== token) {
        send(401, { error: "invalid token" });
        return;
      }
    }
    let size = 0;
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += b.length;
        if (size > maxBytes) {
          send(413, { error: "body too large" });
          return;
        }
        chunks.push(b);
      }
    } catch {
      send(400, { error: "read failed" });
      return;
    }
    let payload: AlertmanagerPayload;
    try {
      payload = parseAlertmanager(Buffer.concat(chunks));
    } catch (e) {
      ctx.log("warn", `alertmanager bad payload: ${e instanceof Error ? e.message : String(e)}`);
      send(400, { error: "invalid payload" });
      return;
    }

    const text = renderAlertmanager(payload);
    const content: ContentBlock[] = [{ type: "text", text }];
    const env = {
      v: PROTOCOL_VERSION,
      id: stableId(this.cfg.account, payload),
      channel: CHANNEL_ID,
      account: this.cfg.account,
      conversation: { id: "alertmanager", kind: "other" as const },
      sender: { channelUserId: "alertmanager", evidence: "none" as const },
      content,
      context: {
        source: "alertmanager",
        status: payload.status,
        receiver: payload.receiver ?? "",
        groupKey: payload.groupKey ?? "",
        alertCount: payload.alerts.length,
      },
      replyRoute: null,
      sentAt: latestSentAt(payload),
      source: { kind: "webhook" as const, webhook: "alertmanager", channel: { id: CHANNEL_ID, kind: "webhook" as const, name: "alertmanager" } },
      raw: payload,
    };

    try {
      const r = await ctx.emit(env);
      if (!r.accepted) {
        if (r.permanent) {
          ctx.log("error", `alertmanager host refused permanently: ${r.error ?? ""}`);
          send(200, { ok: true, refused: true }); // don't make AM retry forever
        } else {
          send(503, { error: r.error ?? "not accepted" });
        }
        return;
      }
      send(200, { ok: true });
    } catch (e) {
      ctx.log("error", `alertmanager emit failed: ${e instanceof Error ? e.message : String(e)}`);
      send(500, { error: "emit failed" });
    }
  }

  async send(): Promise<SendResult> {
    // Receive-only channel: alerts are inbound notifications.
    throw new Error("alertmanager channel is receive-only");
  }
}
