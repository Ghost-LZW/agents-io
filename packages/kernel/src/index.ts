/*
 * @agents-io/kernel: the daemon kernel with no module in it (docs/design/core-slimming §4, §6). It
 * depends on no module package; a registry not given is an empty one (`coreRegistries`).
 * `@agents-io/daemon` is the composition root: it registers the built-in modules and re-exports this
 * API with them as the defaults.
 */
export * from './config.js';
export * from './config-modules.js';
export * from './config-watcher.js';
export * from './harness-registry.js';
export * from './channel-registry.js';
export * from './modules.js';
export * from './run-defaults.js';
export { ChannelModuleFiles, isModuleChannelType, moduleChannelModule, moduleChannelType, moduleSpec, withModuleAccountMatchers, type ModuleAccountMatcher, type ModuleChannelEntry, type ModuleChannelSettings } from './module-channel.js';
export { NO_REGISTRIES, coreRegistries, type Registries } from './core.js';
export * from './gateway.js';
export { retentionVerdict, SessionRetention, type RetentionFacts, type RetentionKeep, type RetentionLimits, type RetentionRule, type RetentionVerdict } from './session-retention.js';
export { INTERNAL_STREAM_PREFIXES, isInternalStreamKey } from './stream-keys.js';
export * from './http-mux.js';
export * from './host-lock.js';
export * from './listen.js';
export * from './session-tokens.js';
export * from './client-keys.js';
export * from './client-key-gate.js';
export * from './client.js';
export * from './host.js';
export * from './runs.js';
export * from './dispatches.js';
export * from './request-wait.js';
export * from './io-rules-plan.js';
export * from './io-rules.js';
export * from './io-rules-compat.js';
export * from './io-items.js';
export * from './feed-deliverer.js';
export * from './records.js';
export * from './token.js';
// What a session can do (feature `session.caps`), and the words the CLI and chat use for it.
export { capsColumn, capsLine, deriveSessionCaps, type SessionCapsSources } from './session-caps.js';
export { LOCAL_MACHINE, formatContextUsage, paneText, placementColumn, readGitBranchSync, resolveSessionState, resumeCommandFor, shortenHome, tabPlaceText, whereLine } from './placement.js';
export { createdSessionKey, modelLines } from './session-create.js';
export { PAST_LIMIT_DEFAULT, PAST_LIMIT_MAX, PAST_REMOTE_BUDGET, pastPartialLine, pastState, pastWhen } from './sessions-past.js';
export { SessionIndex, type IndexRow, type IndexSources, type LearnedContextWindow } from './session-index.js';
export { FrameConn, LocalServer, type FrameTransport, type HostFrames, type LocalHost, type Peer } from './local-server.js';
// The console's seam: what the gateway gives the console API (`@agents-io/console`) and takes of it.
export * from './console-host.js';
export { adminContributions, type AdminOwner, type OwnedAdmin } from './admin-contributions.js';
// What a composition root's own modules and CLI use: the owner commands' reply in a fixed session,
// the kernel's ephemeral turn (topic titles), a module harness's CLI commands, the test hooks' switch.
export { FIXED_SESSION } from './commands.js';
export { EPHEMERAL_TURN_MS, ephemeralTurn } from './ephemeral-turn.js';
// The U20 gate of a reader outside the daemon (`KernelContext.subscribeExternal` is it for a module; the north projections use its parts).
export {
  EXTERNAL_HAS_CHECKED,
  ExternalView,
  historyExternal,
  historyPage,
  replay,
  replayWithFold,
  sourceHasChecked,
  type ExternalPreFold,
  type ExternalSource,
} from './external-view.js';
export { checkHarnessModule, harnessModuleCommands } from './module-loader.js';
export { TEST_HOOKS_ENV, testHooksFromEnv } from './test-hooks.js';
// What the console package uses: the env file reader, the credential marks of a schema.
export { loadEnvFile, parseEnv } from './env-file.js';
export { credentialMark, isSecretKey } from './schema-marks.js';
