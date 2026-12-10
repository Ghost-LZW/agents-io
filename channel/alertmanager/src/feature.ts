import type { KernelContext, ModuleManifest } from "@agents-io/protocol";
import { AlertmanagerChannel, type AlertNotification } from "./adapter.js";

export const ALERTMANAGER_MODULE_ID = "alertmanager-delivery";

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : fallback;
}

/**
 * Feature half of the alertmanager package: once the channel is running, install a
 * deliverer that sends each rendered group straight to the channel's configured target
 * (`targetChannel` / `targetAccount` / `targetConversation`, e.g. a lark-bot direct chat)
 * through the durable outbox. No LLM turn.
 *
 * The alertmanager channel account it serves is `ALERTMANAGER_CHANNEL_ACCOUNT` (default "ops").
 * Without a complete target in the channel config it logs a warning and delivers nothing
 * (the channel then answers Alertmanager 503, so Alertmanager keeps retrying).
 */
export function createAlertmanagerModule(): ModuleManifest {
  return {
    id: ALERTMANAGER_MODULE_ID,
    kind: "feature",
    // Kernel logic only (channelFor + send to the kernel's own channels): it binds and spawns nothing.
    tenantSafe: true,
    needs: ["kernel:channelFor", "kernel:send"],
    setup: (kernel: KernelContext) => alertmanagerInstance(kernel),
  };
}

export const alertmanagerModule: ModuleManifest = createAlertmanagerModule();

function alertmanagerInstance(kernel: KernelContext) {
  let installed = false;
  return {
    start: async () => {
      if (installed) return;
      const channelAccount = env("ALERTMANAGER_CHANNEL_ACCOUNT", "ops")!;

      const ch = kernel.channelFor({ channel: "alertmanager", account: channelAccount });
      if (!(ch instanceof AlertmanagerChannel)) {
        kernel.log("info", `alertmanager-delivery: no alertmanager channel account "${channelAccount}" here; not delivering`);
        return;
      }
      const { channel: targetChannel, account: targetAccount, conversation: conversationId } = ch.target;
      if (!targetChannel || !targetAccount || !conversationId) {
        kernel.log("warn", "alertmanager-delivery: the alertmanager channel config needs targetChannel, targetAccount and targetConversation; not delivering");
        return;
      }

      ch.setNotificationHandler(async (n: AlertNotification) => {
        const route = { channel: targetChannel, account: targetAccount, conversationId };
        const result = await kernel.send(
          route,
          { text: n.text, channelData: n.card },
          { operationId: n.operationId, sessionKey: "owner:feed" },
        );
        if (result === undefined) {
          throw new Error(`no running ${targetChannel}/${targetAccount} channel to deliver alert`);
        }
      });
      installed = true;
      kernel.log("info", `alertmanager-delivery: alerts -> ${targetChannel}/${targetAccount} ${conversationId.slice(0, 6)}…`);
    },
  };
}
