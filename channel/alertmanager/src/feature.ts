import type { KernelContext, ModuleManifest } from "@agents-io/protocol";
import { AlertmanagerChannel, type AlertNotification } from "./adapter.js";

export const ALERTMANAGER_MODULE_ID = "alertmanager-delivery";

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : fallback;
}

/**
 * Feature half of the alertmanager package: once the channel is running, install a
 * deliverer that sends each rendered group straight to the owner's Feishu bot
 * (`lark-bot/porygon` → owner open id) through the durable outbox. No LLM turn.
 *
 * Targets are environment-driven so the same build works in other deployments:
 *   ALERTMANAGER_CHANNEL_ACCOUNT        alertmanager channel account (default "ops")
 *   ALERTMANAGER_TARGET_CHANNEL          outbound channel type (default "lark-bot")
 *   ALERTMANAGER_TARGET_ACCOUNT          outbound channel account (default "porygon")
 *   ALERTMANAGER_TARGET_CONVERSATION     conversation id (default $LARK_PORYGON_OWNER_OPEN_ID)
 */
export function createAlertmanagerModule(): ModuleManifest {
  return {
    id: ALERTMANAGER_MODULE_ID,
    kind: "feature",
    tenantSafe: false,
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
      // Prefer env-substituted channel config (the keeper loads .env.live for config
      // substitution but does not necessarily export it into module process.env).
      const targetChannel = ch.target.channel || env("ALERTMANAGER_TARGET_CHANNEL", "lark-bot")!;
      const targetAccount = ch.target.account || env("ALERTMANAGER_TARGET_ACCOUNT", "porygon")!;
      const conversationId =
        ch.target.conversation ||
        env("ALERTMANAGER_TARGET_CONVERSATION") ||
        env("LARK_PORYGON_OWNER_OPEN_ID");

      if (!conversationId) {
        kernel.log("warn", "alertmanager-delivery: no target conversation id (set targetConversation or ALERTMANAGER_TARGET_CONVERSATION)");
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
