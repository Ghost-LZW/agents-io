import { alertmanagerChannelModule, alertmanagerModule, type AlertmanagerChannelEntry } from '@agents-io/channel-alertmanager';
import { httpWebhookChannelModule, type HttpWebhookChannelEntry, type HttpWebhookChannelSettings } from '@agents-io/channel-http-webhook';
import { bridgeChannelModule, type BridgeChannelEntry } from '@agents-io/channel-jsonl-bridge';
import { larkBotChannelModule, type LarkBotChannelEntry, type LarkBotChannelSettings } from '@agents-io/channel-lark-bot';
import { mailChannelModule, type MailChannelEntry } from '@agents-io/channel-mail';
import { mailboxChannelModule, mailboxModule, type MailboxChannelEntry, type MailboxSettings } from '@agents-io/channel-mailbox';
import { personaChannelModule, type PersonaChannelEntry, type PersonaChannelSettings } from '@agents-io/channel-persona';
import { providerChannelModule, type ProviderChannelEntry } from '@agents-io/channel-provider';
import { acpHarnessModule } from '@agents-io/harness-acp';
import { claudeCodeHarnessModule } from '@agents-io/harness-claude-code';
import { codexHarnessModule } from '@agents-io/harness-codex';
import { bridgeHarnessModule } from '@agents-io/harness-jsonl-bridge';
import { personaHarnessModule } from '@agents-io/harness-persona';
import { executorsModuleWith, remoteHarnessModule, type ExecutorsSection } from '@agents-io/harness-remote';
import { ChannelRegistry, HarnessRegistry, ModuleRegistry, moduleChannelModule, type ModuleChannelEntry, type ModuleChannelSettings } from '@agents-io/kernel';
import { nativeDispatchModule, type NativeDispatchConfig, type NativeDispatchSection } from '@agents-io/native-dispatch';
import { personaRuntimeModule, type PersonaRuntimeConfig, type PersonaRuntimeSection } from '@agents-io/persona-runtime';
import { acpServerModule, type AcpServerSection } from './acp-server.js';
import { agUiModule, type AgUiSection } from './ag-ui.js';
import { localExecutorProgram } from './exec.js';
import { externalMcpModule, type ExternalMcpSection } from './external-mcp.js';
import { ownerCommandsModule, type OwnerCommandsSection } from './owner-commands.js';
import { presetsModule, type PresetsSection } from './presets.js';
import { strangersModule, type StrangersSection } from './strangers.js';
import { triageModule, type TriageSection } from './triage.js';
import { liveToolsModule, scheduleToolsModule, timerToolsModule, topicToolsModule, watchToolsModule, type ToolModuleSection } from './tool-modules.js';
import { topicTitleModule, type TopicTitleSection } from './topic-title.js';

/*
 * The composition root (docs/design/core-slimming §6): the built-in modules register here, and
 * only here does the daemon import a module package (`scripts/boundaries.json` `bundle`). The
 * kernel (`@agents-io/kernel`) depends on none; `defaults.ts` gives these registries as its defaults.
 */

/**
 * The built-in harness kinds; Claude Code first, the default kind. Then Codex, and the bridge: a
 * harness in another process, any language, over JSONL stdio (`use: "bridge"`), which says what it
 * declares in its hello, so its instances are probed at start (`HarnessModule.probeAtStart`). Then
 * any Agent Client Protocol agent (`use: "acp"`, core-slimming G9), started on its first turn.
 * Then Persona, and `remote`: a harness on another machine, driven by that machine's executor
 * (`aio-exec`, docs/design/host-executor), which needs the `executors` feature module to connect.
 * `launchAliases` (deprecated, one release): the `HarnessInstance` fields their launch settings
 * were under before `launch`.
 */
/** The harness a new tenant's first machine runs (`aio tenant add`: `harnesses.main.target`), by the executor's name for it: the kind's. */
export const DEFAULT_REMOTE_TARGET = claudeCodeHarnessModule.kind;

export const builtinHarnesses = new HarnessRegistry([claudeCodeHarnessModule, codexHarnessModule, bridgeHarnessModule, acpHarnessModule, personaHarnessModule, remoteHarnessModule], {
  launchAliases: { [claudeCodeHarnessModule.kind]: 'claude', [codexHarnessModule.kind]: 'codex' },
});

/**
 * The built-in channel types, in the order of the config file schema's union. An entry without an
 * `evidence` grant gives what the adapters shipped here say they can (their `caps.evidence`) for
 * lark-bot, mail and http-webhook (which verifies HMAC signatures); a bridge's, module's,
 * provider's or persona's peer is external or user-configured code, so only `device_only`
 * (channel-stamping E3). This trust is given here, by the composition root, not by the modules.
 * What a type adds to the console is its own (`ChannelModule.admin`: lark-bot's bot provisioning),
 * mounted by the gateway for the types its registry has. The agent mailbox (`mailbox`, last) gives
 * its caps too (every letter came with a pal's token: `platform_signed`; its senders are all agents,
 * `agentSenders`), and runs on every deployment with the implicit entry `{ type: "mailbox", account:
 * "me" }` when the config writes none (`implicit`, docs/design/agent-mailbox §9.4): idle, no port
 * open, until the owner's first `aio mail invite` or `aio mail join` turns it on.
 */
export const builtinChannels = new ChannelRegistry(
  [larkBotChannelModule, mailChannelModule, httpWebhookChannelModule, providerChannelModule, personaChannelModule, bridgeChannelModule, moduleChannelModule, mailboxChannelModule, alertmanagerChannelModule],
  {
    defaultEvidence: {
      [larkBotChannelModule.type]: 'caps',
      [mailChannelModule.type]: 'caps',
      [httpWebhookChannelModule.type]: 'caps',
      [mailboxChannelModule.type]: 'caps',
    },
    implicit: { [mailboxChannelModule.type]: { account: 'me' } },
  },
);

/**
 * The built-in feature modules (core-slimming G6), in the order their tools, commands, features and
 * status entries come after the kernel's own, and the order they start (they stop in reverse).
 * Topic titles made by the model (on unless `topicTitles: { enabled: false }`; a host-level
 * feature, decision 16) come first. Then the model tools beyond the kernel's output and reach tools, each group on
 * unless its section says `enabled: false`, in the order the tools were always listed: the watch
 * tools (`watchTools`), the schedule tools (`scheduleTools`), the live tools (`liveTools`), the
 * topic tools (`topicTools`). Then the
 * stranger approval (a host-level feature, decision 16): off unless `policy.strangers: "ask"`,
 * where it always was (or its section `strangers`); `Config.policy.strangers` still says, and
 * written before the start still decides, whether it is on (deprecated, one release). Then the
 * presets (named run defaults, `runDefaults`: a host-level feature, decision 16), on whenever
 * registered: their section `presets` (a map of names) is where it always was in the file's schema,
 * after `harness`, and `Config.presets` (deprecated, one release) is the same object as their
 * settings. Then the owner's run-config chat commands (`/agent`, `/preset`, `/model`, `/effort`,
 * `/plan`, `/bypass`, `/compact` and their `/status` line; a host-level feature, decision 16): on
 * unless `ownerCommands: { enabled: false }`; what they set and `Policy.plan` stay the kernel's,
 * which asks the presets module what a preset gives. Then the north projections (core-slimming
 * G9), each off unless its section is in the file: the ACP server (`acpServer`; editors and t3code
 * reach a session through `aio acp`, the command it adds to the CLI) and the AG-UI endpoint (`agUi`;
 * web UIs, over HTTP and SSE). Then the executors (`executors`, off unless its section is in the
 * file): the listener remote harnesses' machines connect to, their enrollment and `aio executor`,
 * and with `executors.local` this machine's own executor (`aio-exec`, found as `aio exec` finds it),
 * through which a session created on `local` opens in a new herdr tab.
 * Then the agent mailbox (`mailbox`, no section: its settings are the `mailbox` channel entry's,
 * implicit unless written): it places letters, picks the one reply at the end of a letter's turn and
 * serves `aio mail` (docs/design/agent-mailbox).
 * The external MCP endpoint (off unless its
 * section `externalMcp` is in the file) is the
 * last: it starts after everything else and stops first, so no external write comes in while the
 * rest stops; a module added later goes before it. Its settings and status stay where they were
 * before it was a module: `Config.externalMcp` (deprecated, one release) and `GET /api/status`
 * `externalMcp`. The Claude Code terminal is not one of these: it is what the claude-code harness
 * kind's adapter does (`HarnessAdapter.takeover`, with the `tui-bridge` command its kind adds to the
 * CLI), and the gateway's part of it names no harness.
 */
export const builtinModules = new ModuleRegistry([topicTitleModule, watchToolsModule, scheduleToolsModule, timerToolsModule, liveToolsModule, topicToolsModule, strangersModule, triageModule, presetsModule, ownerCommandsModule, acpServerModule, agUiModule, nativeDispatchModule, personaRuntimeModule, executorsModuleWith({ program: localExecutorProgram }), mailboxModule, externalMcpModule, alertmanagerModule], {
  origin: 'builtin',
  fields: {
    [strangersModule.id]: { switch: { path: 'policy.strangers', on: 'ask', off: 'drop' } },
    [presetsModule.id]: { config: 'presets', sectionAfter: 'harness' },
    // Its clients' schedules set before a schedule recorded its module (their principals are always `external:…`).
    [externalMcpModule.id]: { config: 'externalMcp', status: 'externalMcp', schedules: 'external:' },
  },
});

/** The built-in modules' sections of the config file, as written (`ConfigFile` adds them to the kernel's keys). */
export interface BuiltinModuleSections {
  topicTitles?: TopicTitleSection;
  watchTools?: ToolModuleSection;
  scheduleTools?: ToolModuleSection;
  timerTools?: ToolModuleSection;
  liveTools?: ToolModuleSection;
  topicTools?: ToolModuleSection;
  strangers?: StrangersSection;
  triage?: TriageSection;
  presets?: PresetsSection;
  ownerCommands?: OwnerCommandsSection;
  acpServer?: AcpServerSection;
  agUi?: AgUiSection;
  nativeDispatch?: NativeDispatchSection;
  personaRuntime?: PersonaRuntimeSection;
  executors?: ExecutorsSection;
  externalMcp?: ExternalMcpSection;
}

/** The topic titles' section (`topicTitles`: only `enabled`). */
export type { TopicTitleSection } from './topic-title.js';

/** The section of the watch, schedule, live and topic tools (`watchTools`, `scheduleTools`, `liveTools`, `topicTools`: only `enabled`). */
export type { ToolModuleSection } from './tool-modules.js';

/** The stranger approval's section (`strangers`: only `enabled`; `policy.strangers` is its older place). */
export type { StrangersSection } from './strangers.js';

/** Agent triage's section (`triage`: `agent`, `match`, `sessions?`, `timeoutMs?`; off unless written). */
export type { TriageSection } from './triage.js';

/** The presets' section (`presets`: harness instance + model + effort, by name), a preset as resolved (`Config.presets`, deprecated: `Config.modules`), and the reserved name. */
export { DEFAULT_PRESET, type PresetConfig, type PresetsConfig, type PresetsSection } from './presets.js';

/** The owner's run-config commands' section (`ownerCommands`: only `enabled`). */
export type { OwnerCommandsSection } from './owner-commands.js';

/** The ACP server's section and settings (`acpServer`; `aio acp`). */
export type { AcpServerClient, AcpServerConfig, AcpServerSection } from './acp-server.js';

/** The AG-UI endpoint's section and settings (`agUi`). */
export { DEFAULT_AG_UI_PORT, type AgUiConfig, type AgUiSection } from './ag-ui.js';

/** The native-first cross-session dispatch module (`nativeDispatch`: native Codex/Claude channels with herdr fallback). */
export { nativeDispatchModule, type NativeDispatchConfig, type NativeDispatchSection };
/** The Persona runtime module (`personaRuntime`: exposes agents-io sessions on Persona's `runtime.sock`). */
export { personaRuntimeModule, type PersonaRuntimeConfig, type PersonaRuntimeSection };

/** The agent mailbox: its channel type and feature module (`aio mail`), and an entry's keys. */
export { mailboxChannelModule, mailboxModule, type MailboxChannelEntry, type MailboxSettings } from '@agents-io/channel-mailbox';

/** The executors' section and settings (`executors`: the listener for remote harnesses' machines, `aio executor`). */
export { executorsModule, remoteHarnessModule, type ExecutorsConfig, type ExecutorsSection } from '@agents-io/harness-remote';

/** The external MCP endpoint's settings and their parts (`Config.externalMcp`, deprecated: `Config.modules`). */
export { DEFAULT_EXTERNAL_MCP_PORT, type ExternalMcpClient, type ExternalMcpConfig, type ExternalMcpSection } from './external-mcp.js';

/** A built-in channel type's own keys, as written (`ChannelEntry` adds the keys every entry has). */
export type BuiltinChannelEntry =
  | AlertmanagerChannelEntry
  | LarkBotChannelEntry
  | MailChannelEntry
  | HttpWebhookChannelEntry
  | ProviderChannelEntry
  | PersonaChannelEntry
  | BridgeChannelEntry
  | ModuleChannelEntry
  | MailboxChannelEntry;

/** A built-in channel type's own keys, resolved (`ResolvedChannel` adds the keys every entry has and `account`). */
export type BuiltinChannelSettings =
  | AlertmanagerChannelEntry
  | LarkBotChannelSettings
  | MailChannelEntry
  | HttpWebhookChannelSettings
  | ProviderChannelEntry
  | PersonaChannelSettings
  | BridgeChannelEntry
  | ModuleChannelSettings
  | MailboxSettings;

/** Deprecated, kept for one release: moved to `@agents-io/channel-lark-bot`. */
export type { LarkChannelConfig } from '@agents-io/channel-lark-bot';
/** Deprecated, kept for one release: moved to `@agents-io/channel-lark-bot` (the default of `console.larkBotCommand`). */
export { CREATE_LARK_BOT } from '@agents-io/channel-lark-bot';
