import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { ChannelAdapter, ChannelCaps, ChannelContext, SendResult } from "@agents-io/protocol";
import { buildFeishuCard } from "./card.js";
import { parseAlertmanager } from "./parse.js";
import { renderAlertmanager } from "./render.js";
import type { AlertmanagerPayload } from "./types.js";

export const CHANNEL_ID = "alertmanager" as const;
export const DEFAULT_PATH = "/alertmanager";
export const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB

export interface AlertmanagerConfig {
  account: string;
  /** `host:port` / `:port` / `host`; default `0.0.0.0:7470`. */
  listen?: string;
  host?: string;
  port?: number;
  /** URL path accepting webhooks. Default `/alertmanager`. */
  path?: string;
  /** Static bearer token (resolved from env:NAME). Empty disables auth (trusted network only). */
  token?: string;
  maxBodyBytes?: number;
  /** Deterministic delivery target (resolved via env: in module.resolve). */
  targetChannel?: string;
  targetAccount?: string;
  targetConversation?: string;
}

/** A rendered notification handed to the feature module for deterministic delivery. */
export interface AlertNotification {
  /** Deterministic outbox/operation id for dedup across Alertmanager retries. */
  operationId: string;
  /** Plain/markdown fallback text. */
  text: string;
  /** Feishu legacy interactive card (RenderedMessage.channelData). */
  card: Record<string, unknown>;
  payload: AlertmanagerPayload;
}

export type NotificationHandler = (n: AlertNotification) => Promise<void>;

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

/** Stable id per group + status + alert set, so unchanged repeats collapse and recovery differs. */
export function operationIdFor(account: string, p: AlertmanagerPayload): string {
  const alerts = [...p.alerts]
    .map((a) => `${a.fingerprint ?? ""}:${a.status}:${a.startsAt}`)
    .sort()
    .join("|");
  const basis = `${p.groupKey ?? ""}|${p.status}|${alerts}`;
  const hash = createHash("sha256").update(basis).digest("hex").slice(0, 24);
  return `am-${account}-${hash}`;
}

/**
 * Per-webhook-delivery id. Alertmanager schedules repeat notifications as NEW
 * POSTs with identical content, so a content-hash id would be deduped by the
 * durable outbox and suppress reminders. A fresh id per POST lets repeats through;
 * the outbox still retries the SAME id internally, and Alertmanager only retries a
 * POST on non-2xx. At-least-once duplicates are preferable to missing reminders.
 */
export function newOperationId(account: string): string {
  return `am-${account}-${randomBytes(12).toString("hex")}`;
}

export class AlertmanagerChannel implements ChannelAdapter {
  readonly id = CHANNEL_ID;
  private server: Server | undefined;
  private handler: NotificationHandler | undefined;
  /** Actual bound port after `start()` listens (useful for ephemeral test ports). */
  boundPort = 0;

  constructor(private readonly cfg: AlertmanagerConfig) {}

  /** Resolved deterministic delivery target (env-substituted by module.resolve). */
  get target(): { channel?: string; account?: string; conversation?: string } {
    return {
      channel: this.cfg.targetChannel,
      account: this.cfg.targetAccount,
      conversation: this.cfg.targetConversation,
    };
  }

  /** Install the deterministic deliverer (the feature module calls this after kernel is ready). */
  setNotificationHandler(h: NotificationHandler): void {
    this.handler = h;
  }

  caps(_account: string): ChannelCaps {
    return {
      text: { maxChars: 100_000, markdown: "basic" },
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

    if (!this.handler) {
      // Feature module starts immediately after channels; ask AM to retry during the gap.
      send(503, { error: "deliverer not ready" });
      return;
    }

    const notification: AlertNotification = {
      operationId: newOperationId(this.cfg.account),
      text: renderAlertmanager(payload),
      card: buildFeishuCard(payload),
      payload,
    };
    try {
      await this.handler(notification);
      send(200, { ok: true });
    } catch (e) {
      ctx.log("error", `alertmanager deliver failed: ${e instanceof Error ? e.message : String(e)}`);
      send(500, { error: "delivery failed" });
    }
  }

  async send(): Promise<SendResult> {
    // Receive-only channel: alerts are inbound notifications delivered by the feature module.
    throw new Error("alertmanager channel is receive-only");
  }
}
