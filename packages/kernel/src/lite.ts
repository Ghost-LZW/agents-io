/*
 * `@agents-io/kernel/lite`: what a client of the daemon needs, without the gateway, the modules or the
 * config's schemas (and so without `@agents-io/protocol`'s): the local client and its errors, the host
 * token file, the config's error, and the lines the CLI prints of sessions. A command of the CLI that
 * only talks to the daemon (`aio whoami`, `aio tell`, `aio sessions`, …) starts on this alone; the full
 * entry (`@agents-io/kernel`) exports the same bindings.
 */
export * from './client.js';
export * from './token.js';
export { ConfigError } from './config-error.js';
export { INTERNAL_STREAM_PREFIXES, isInternalStreamKey } from './stream-keys.js';
export { capsColumn, capsLine, deriveSessionCaps, type SessionCapsSources } from './session-caps.js';
export { LOCAL_MACHINE, formatContextUsage, paneText, placementColumn, readGitBranchSync, resolveSessionState, resumeCommandFor, shortenHome, tabPlaceText, whereLine } from './placement.js';
export { createdSessionKey, modelLines } from './session-create.js';
export { PAST_LIMIT_DEFAULT, PAST_LIMIT_MAX, PAST_REMOTE_BUDGET, pastPartialLine, pastState, pastWhen } from './sessions-past.js';
export { canonical } from './console-host.js';
export { TEST_HOOKS_ENV, testHooksFromEnv } from './test-hooks.js';
export { loadEnvFile, parseEnv } from './env-file.js';
