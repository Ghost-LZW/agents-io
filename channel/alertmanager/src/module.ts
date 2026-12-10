import { Type } from "@sinclair/typebox";
import type { ChannelModule } from "@agents-io/protocol";
import { AlertmanagerChannel, type AlertmanagerConfig } from "./adapter.js";

/** An `alertmanager` channel entry: `{ type: "alertmanager", account, config }`. */
export type AlertmanagerChannelEntry = {
  type: "alertmanager";
  account: string;
  config: Record<string, unknown>;
};

export const AlertmanagerConfigSchema = Type.Object({
  /** `host:port` / `:port` / `host`. Default `0.0.0.0:7470`. */
  listen: Type.Optional(Type.String()),
  host: Type.Optional(Type.String()),
  port: Type.Optional(Type.Integer({ minimum: 0, maximum: 65_535 })),
  /** URL path accepting webhooks. Default `/alertmanager`. */
  path: Type.Optional(Type.String()),
  /** Static bearer token (`env:NAME`). Empty disables auth (trusted network only). */
  token: Type.Optional(Type.String({ "x-credential": true })),
  maxBodyBytes: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Deterministic delivery target (env-substituted). Defaults lark-bot/porygon + owner. */
  targetChannel: Type.Optional(Type.String()),
  targetAccount: Type.Optional(Type.String()),
  targetConversation: Type.Optional(Type.String()),
});

export const alertmanagerChannelModule: ChannelModule<AlertmanagerChannelEntry> = {
  type: "alertmanager",
  ids: ["alertmanager"],
  // It opens an inbound HTTP port but only on the host/pod; not safe for untrusted tenants.
  tenantSafe: false,
  entry: {
    config: AlertmanagerConfigSchema,
  },
  isCredential: (path) => path[0] === "config" && path[1] === "token",
  resolve: (entry, ctx) => ({
    ...entry,
    config: ctx.substitute(entry.config, "alertmanager.config") as Record<string, unknown>,
  }),
  create: (entry) => {
    const config = entry.config as Partial<AlertmanagerConfig>;
    return {
      adapter: new AlertmanagerChannel({ ...config, account: entry.account }),
    };
  },
};
