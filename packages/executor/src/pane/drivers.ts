import { createInterface } from 'node:readline';
import { accessSync, createReadStream, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { HarnessEvent } from '@agents-io/protocol';
import { findOnPath, type Instance, type PaneSettings } from '../config.js';
import {
  agySessionIdFromPath,
  codexRolloutMeta,
  defaultAgyHomes,
  defaultClaudeConfigDirs,
  defaultCodexHomes,
  findAgyTranscriptInDirs,
  findClaudeTranscriptInDirs,
  findCodexRolloutInDirs,
  harnessOf,
  procStartMatches,
  procStartOf,
  readProcOpenCodexFilesBatchWithStatus,
  resolveParkedClaudeRegistry,
} from '../observe/discover.js';
import { AgyTranscriptParser, agyInputLine, agyKey, agyOpensTurn } from '../observe/parse-agy.js';
import { ClaudeTranscriptParser, claudeInputLine, claudeOpensTurn, type ClaudeInputLine } from '../observe/parse-claude.js';
import { CodexTranscriptParser, codexInputLine, codexLaunchReceipt, codexKey, codexOpensTurn } from '../observe/parse-codex.js';
import type { ObservedKind } from '../observe/bind.js';
import type { NativeKind } from '../observe/native-kind.js';
import type { ScreenKind } from '../observe/screen.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey } from '../observe/tail.js';
import { acpPaneCommand, claudePaneCommand, codexPaneCommand, resolveAcpFlavor, type PaneCommand, type PaneCommandArgs } from './command.js';
import type { PaneHerdr, PaneServer } from './herdr.js';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export interface TranscriptParser {
  readonly turnOpen: boolean;
  readonly turnStartPending?: boolean;
  readonly turnId: string | undefined;
  readonly toolResults: number;
  readonly modelId: string | undefined;
  line(value: unknown): HarnessEvent[];
  prime(value: unknown): void;
  plan(value: unknown): HarnessEvent[];
  idle(): HarnessEvent[];
  end(why: 'process_exited' | 'conversation_cleared'): HarnessEvent[];
}

export interface PaneProcessProof {
  nativeId?: string;
  status?: 'busy' | 'idle';
  transcriptPath?: string;
  /** Ancestor session IDs when this proof followed Claude Code's `parkedJobId` chain. */
  continuedFrom?: readonly string[];
}

export interface PaneTerminalCaps {
  modelSwitch: 'turn' | 'none';
  effortSwitch: 'turn' | 'none';
  efforts?: string[];
  compact?: string;
  plan: boolean;
}

/**
 * The `paneCaps` a terminal declares: all of them while it is typed into; read only, only the efforts its harness
 * takes (what its model ids may end in, for matching a model's window), since nothing from here reaches it.
 */
export function declaredPaneCaps(caps: PaneTerminalCaps | undefined, input: boolean): PaneTerminalCaps | { efforts: string[] } | undefined {
  if (caps === undefined) return undefined;
  if (input) return caps;
  return caps.efforts !== undefined ? { efforts: caps.efforts } : undefined;
}

export interface PaneControlCommands {
  modelCommand?: (model: string) => string;
  effortCommand?: (effort: string) => string;
  planEnterCommand?: string;
  planExitCommand?: string;
}

export interface PaneDriver {
  readonly kind: string;
  /** The format of the transcript this harness writes (the `kind` a session observed from it has). */
  readonly transcriptKind: ObservedKind;
  screenKind(inst?: Instance): ScreenKind;
  readonly preassignsId: boolean;
  supports(inst: Instance): { ok: true } | { ok: false; reason: string };
  buildCommand(inst: Instance, args: PaneCommandArgs, baseEnv: Readonly<Record<string, string | undefined>>): PaneCommand;
  dataDirs(inst: Instance | undefined, env: Readonly<Record<string, string | undefined>>, settings: Pick<PaneSettings, 'claudeConfigDirs' | 'codexHomes' | 'agyHomes'>): string[];
  legacyStartSec?(pid: number, dirs: readonly string[]): number | undefined;
  executablePath(inst: Instance): string | undefined;
  /** Verify the harness binary exists and is executable before opening a new tab. */
  checkExecutable(
    inst: Instance,
    env: Readonly<Record<string, string | undefined>>,
    cwd?: string,
    overrides?: { env?: Readonly<Record<string, string | undefined>>; unsetEnv?: readonly string[] },
  ): { ok: true; file: string } | { ok: false; reason: string };
  /**
   * The conversation the process proves it holds now (its registry, herdr's report, its open
   * rollout), also when that is not the one the session follows (a `/clear`, a `/resume`: the
   * session's switch rule decides, `observe/conversation.ts`). `knownNativeId` only breaks a tie
   * (several open rollouts). Undefined `nativeId`: no proof now (a registry file being rewritten, not
   * written yet), never a switch.
   */
  proveProcess(ctx: {
    pid: number;
    startSec?: number;
    knownNativeId?: string;
    firstLaunch?: { sinceMs: number; promptDigest?: string };
    dirs: readonly string[];
    inst: Instance;
    herdr?: PaneHerdr;
    server?: PaneServer;
    paneId?: string;
    alive?: (pid: number) => boolean;
  }): Promise<PaneProcessProof | undefined>;
  matchesLaunched(command: string, pid: number, startSec: number, dirs: readonly string[], inst?: Instance): boolean;
  exitedCleanly(ctx: { pid: number; dirs: readonly string[]; transcriptPath?: string; hadOpenTurn: boolean }): boolean;
  findTranscript(dirs: readonly string[], nativeId: string, cwd?: string): string | undefined;
  createTranscriptReader(opts: { fileKey: string; cwd?: string }): {
    parser: TranscriptParser;
    inputLine: (value: unknown) => ClaudeInputLine | undefined;
    keyOf: (value: unknown) => string | undefined;
    skipPrefixes: readonly string[];
    opensTurn: (value: unknown) => boolean;
    verifyTail?: boolean;
    rewritesInPlace?: boolean;
  };
  resumeHint(nativeId: string): string;
  terminalCaps(inst?: Instance): PaneTerminalCaps;
  controlCommands?: PaneControlCommands;
}

function mergedInstEnv(
  inst: Instance,
  env: Readonly<Record<string, string | undefined>>,
  overrides?: { env?: Readonly<Record<string, string | undefined>>; unsetEnv?: readonly string[] },
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  for (const [k, v] of Object.entries(inst.env)) {
    if (v !== undefined) out[k] = v;
    else delete out[k];
  }
  if (overrides?.env) {
    for (const [k, v] of Object.entries(overrides.env)) {
      if (v !== undefined) out[k] = v;
      else delete out[k];
    }
  }
  for (const k of overrides?.unsetEnv ?? []) delete out[k];
  return out;
}

function checkConfiguredExecutable(
  configured: string,
  instName: string,
  pathEnv: string | undefined,
  cwd?: string,
): { ok: true; file: string } | { ok: false; reason: string } {
  if (configured.includes('/')) {
    const target = resolve(cwd ?? process.cwd(), configured);
    try {
      if (statSync(target).isFile()) {
        accessSync(target, constants.X_OK);
        return { ok: true, file: target };
      }
    } catch {}
    return { ok: false, reason: `no executable ${configured} on this machine for ${instName}` };
  }
  const found = findOnPath(configured, pathEnv);
  return found ? { ok: true, file: found } : { ok: false, reason: `no ${configured} on this machine's PATH for ${instName}` };
}

function readClaudeRegistry(dirs: readonly string[], pid: number): Record<string, unknown> | undefined {
  for (const dir of dirs) {
    try {
      return JSON.parse(readFileSync(join(dir, 'sessions', `${pid}.json`), 'utf8')) as Record<string, unknown>;
    } catch {}
  }
  return undefined;
}

function mapHerdrStatus(s: string | undefined): 'busy' | 'idle' | undefined {
  if (s === 'working') return 'busy';
  if (s === 'idle' || s === 'done') return 'idle';
  return undefined;
}

export function claudeLaunchHome(inst: Instance, env: Readonly<Record<string, string | undefined>>): string | undefined {
  const merged = mergedInstEnv(inst, env);
  return (inst.launch as { configDir?: string } | undefined)?.configDir ?? merged.CLAUDE_CONFIG_DIR ?? (merged.HOME ? join(merged.HOME, '.claude') : undefined);
}

const claudeDriver: PaneDriver = {
  kind: 'claude-code',
  transcriptKind: 'claude-code',
  screenKind: () => 'claude-code',
  preassignsId: true,
  supports: () => ({ ok: true }),
  buildCommand: claudePaneCommand,
  dataDirs(inst, env, settings) {
    const merged = inst ? mergedInstEnv(inst, env) : env;
    const own = (inst?.launch as { configDir?: string } | undefined)?.configDir ?? merged.CLAUDE_CONFIG_DIR;
    return [...new Set([...(own ? [own] : []), ...(settings.claudeConfigDirs ?? defaultClaudeConfigDirs(merged))])];
  },
  legacyStartSec(pid, dirs) {
    return procStartOf(readClaudeRegistry(dirs, pid)?.procStart);
  },
  executablePath(inst) {
    return (inst.launch as { claudePath?: string } | undefined)?.claudePath;
  },
  checkExecutable(inst, env, cwd, overrides) {
    const merged = mergedInstEnv(inst, env, overrides);
    const configured = (inst.launch as { claudePath?: string } | undefined)?.claudePath ?? 'claude';
    return checkConfiguredExecutable(configured, inst.name, merged.PATH, cwd);
  },
  async proveProcess({ pid, startSec, dirs, alive }) {
    for (const dir of dirs) {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(readFileSync(join(dir, 'sessions', `${pid}.json`), 'utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (raw.procStart != null && startSec !== undefined && !procStartMatches(raw.procStart, pid, startSec)) {
        continue;
      }
      const rawSessionId = typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : undefined;
      if (!rawSessionId) continue;
      const rawStatus = raw.status === 'busy' || raw.status === 'idle' ? raw.status : undefined;
      const parkedJobId = typeof raw.parkedJobId === 'string' && raw.parkedJobId ? raw.parkedJobId : undefined;
      const resolved = parkedJobId
        ? resolveParkedClaudeRegistry(
            dir,
            { sessionId: rawSessionId, ...(rawStatus ? { status: rawStatus } : {}), parkedJobId },
            { ...(alive ? { alive } : {}) },
          )
        : { sessionId: rawSessionId, ...(rawStatus ? { status: rawStatus } : {}) };
      const sessionId = resolved.sessionId ?? rawSessionId;
      // The id it holds now, whatever the session follows (a `/clear`, a `/resume`: the caller's switch rule decides).
      const status = resolved.status === 'busy' || resolved.status === 'idle' ? resolved.status : undefined;
      return {
        nativeId: sessionId,
        ...(status ? { status } : {}),
        ...(resolved.continuedFrom?.length ? { continuedFrom: resolved.continuedFrom } : {}),
      };
    }
    return undefined;
  },
  matchesLaunched(command, pid, startSec, dirs, inst) {
    if (harnessOf(command) === 'claude-code') return true;
    const exe = inst ? claudeDriver.executablePath(inst) : undefined;
    if (exe !== undefined && command.startsWith(exe)) return true;
    const reg = readClaudeRegistry(dirs, pid);
    return reg !== undefined && procStartMatches(reg.procStart, pid, startSec);
  },
  exitedCleanly({ pid, dirs }) {
    return !dirs.some((d) => existsSync(join(d, 'sessions', `${pid}.json`)));
  },
  findTranscript(dirs, nativeId, cwd) {
    return findClaudeTranscriptInDirs(dirs, nativeId, cwd);
  },
  createTranscriptReader({ fileKey, cwd }) {
    return {
      parser: new ClaudeTranscriptParser({ fileKey, ...(cwd ? { cwd } : {}) }),
      inputLine: claudeInputLine,
      keyOf: claudeKey,
      skipPrefixes: CLAUDE_SKIP_PREFIXES,
      opensTurn: claudeOpensTurn,
    };
  },
  resumeHint: (id) => `claude --resume ${id}`,
  terminalCaps: () => ({
    modelSwitch: 'turn',
    effortSwitch: 'turn',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    compact: '/compact',
    plan: true,
  }),
  controlCommands: {
    modelCommand: (m) => `/model ${m}`,
    effortCommand: (e) => `/effort ${e}`,
    planEnterCommand: '/plan',
  },
};

// A reused pane may advertise yesterday's rollout before the new process has
// written anything. A transcript timestamp, unlike mtime, survives a later touch.
function codexCandidate(path: string, sinceMs?: number): string | undefined {
  const meta = codexRolloutMeta(path);
  if (!meta?.id || meta.subagent || !SESSION_ID_RE.test(meta.id)) return;
  if (sinceMs !== undefined) {
    const born = meta.metaSec !== undefined ? Math.round(meta.metaSec * 1000) : statSync(path, { throwIfNoEntry: false })?.birthtimeMs;
    if (!born || Math.ceil(born) < sinceMs) return;
  }
  return meta.id;
}

/** Check the first real input, not its prefix. Concurrent jobs often share a long preamble and cwd. */
async function matchesLaunchPrompt(path: string, digest: string): Promise<boolean> {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const receipt = codexLaunchReceipt(JSON.parse(line));
      if (receipt !== undefined) return receipt === digest;
    }
  } catch {
    // The first record may still be in flight. Retry on the next probe.
  } finally {
    lines.close();
    stream.destroy();
  }
  return false;
}

const codexDriver: PaneDriver = {
  kind: 'codex',
  transcriptKind: 'codex',
  screenKind: () => 'codex',
  preassignsId: false,
  supports: () => ({ ok: true }),
  buildCommand: codexPaneCommand,
  dataDirs(inst, env, settings) {
    const merged = inst ? mergedInstEnv(inst, env) : env;
    const own = (inst?.launch as { codexHome?: string } | undefined)?.codexHome ?? merged.CODEX_HOME;
    return [...new Set([...(own ? [own] : []), ...(settings.codexHomes ?? defaultCodexHomes(merged))])];
  },
  executablePath(inst) {
    return (inst.launch as { bin?: string } | undefined)?.bin;
  },
  checkExecutable(inst, env, cwd, overrides) {
    const merged = mergedInstEnv(inst, env, overrides);
    const configured = (inst.launch as { bin?: string } | undefined)?.bin ?? 'codex';
    return checkConfiguredExecutable(configured, inst.name, merged.PATH, cwd);
  },
  async proveProcess({ pid, knownNativeId, firstLaunch, dirs, herdr, server, paneId }) {
    const info = herdr && server && paneId ? await herdr.agentInfo(server, paneId) : undefined;
    const status = mapHerdrStatus(info?.status);
    const session = info?.session;
    let reported: PaneProcessProof | undefined;
    if (session && (!session.agent || session.agent === 'codex')) {
      const path = session.kind === 'path' ? session.value :
        SESSION_ID_RE.test(session.value) ? findCodexRolloutInDirs(dirs, session.value) : undefined;
      const id = path ? codexCandidate(path, firstLaunch?.sinceMs) :
        !firstLaunch && session.kind === 'id' && SESSION_ID_RE.test(session.value) ? session.value : undefined;
      if (id && (session.kind === 'path' || id === session.value)) {
        reported = { nativeId: id, ...(path ? { transcriptPath: path } : {}), ...(status ? { status } : {}) };
        if (!firstLaunch && (knownNativeId === undefined || knownNativeId === id)) return reported;
      }
    }
    try {
      const open = await readProcOpenCodexFilesBatchWithStatus([pid], dirs);
      const files = open.map.get(pid)?.files ?? [];
      const found = new Map<string, string>();
      for (const f of files) {
        const id = codexCandidate(f, firstLaunch?.sinceMs);
        if (id && !found.has(id)) found.set(id, f);
      }
      // Several open rollouts: the known one breaks the tie; one alone is the one it holds now.
      if (knownNativeId !== undefined && found.has(knownNativeId)) {
        return { nativeId: knownNativeId, transcriptPath: found.get(knownNativeId)!, ...(status ? { status } : {}) };
      }
      if (found.size === 1) {
        const [id, path] = [...found.entries()][0]!;
        return { nativeId: id, transcriptPath: path, ...(status ? { status } : {}) };
      }
    } catch {
      // Ignore FD lookup failure and fall back to knownNativeId / herdr status.
    }
    // A process-owned descriptor beats an inconsistent pane report. Without
    // one, a new prompted launch must match its own input before replay begins.
    if (reported && (!firstLaunch?.promptDigest || (reported.transcriptPath && await matchesLaunchPrompt(reported.transcriptPath, firstLaunch.promptDigest)))) {
      return reported;
    }
    if (firstLaunch) return undefined;
    if (knownNativeId !== undefined) {
      const t = findCodexRolloutInDirs(dirs, knownNativeId);
      if (t) return { nativeId: knownNativeId, transcriptPath: t, ...(status ? { status } : {}) };
    }
    return status ? { status } : undefined;
  },
  matchesLaunched(command, _pid, _startSec, _dirs, inst) {
    if (harnessOf(command) === 'codex') return true;
    const exe = inst ? codexDriver.executablePath(inst) : undefined;
    return exe !== undefined && command.startsWith(exe);
  },
  exitedCleanly({ transcriptPath, hadOpenTurn }) {
    return transcriptPath !== undefined && !hadOpenTurn;
  },
  findTranscript(dirs, nativeId) {
    return findCodexRolloutInDirs(dirs, nativeId);
  },
  createTranscriptReader({ fileKey, cwd }) {
    return {
      parser: new CodexTranscriptParser({ fileKey, ...(cwd ? { cwd } : {}) }),
      inputLine: codexInputLine,
      keyOf: codexKey,
      skipPrefixes: [],
      opensTurn: codexOpensTurn,
    };
  },
  resumeHint: (id) => `codex resume ${id}`,
  // Codex's TUI takes `/model <slug>` (for this session only); its effort goes with a model (`/model <slug>
  // --reasoning=<level>`), so no effort command of its own is offered.
  terminalCaps: () => ({
    modelSwitch: 'turn',
    effortSwitch: 'none',
    compact: '/compact',
    plan: false,
  }),
  controlCommands: {
    modelCommand: (m) => `/model ${m}`,
  },
};

/** The effort levels agy documents (`agy --help`, `--effort`). */
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

const acpDriver: PaneDriver = {
  kind: 'acp',
  transcriptKind: 'agy',
  screenKind: () => 'agy',
  preassignsId: false,
  supports(inst) {
    if (resolveAcpFlavor(inst) === 'agy') return { ok: true };
    const cmd = ((inst.launch as { command?: string } | undefined)?.command) ?? inst.name;
    return { ok: false, reason: `ACP server ${cmd} has no interactive terminal UI; runs headless` };
  },
  buildCommand: acpPaneCommand,
  dataDirs(inst, env, settings) {
    const merged = inst ? mergedInstEnv(inst, env) : env;
    const own = merged.ANTIGRAVITY_CLI_CONFIG_DIR;
    return [...new Set([...(own ? [own] : []), ...(settings.agyHomes ?? defaultAgyHomes(merged))])];
  },
  executablePath(inst) {
    return (inst.launch as { command?: string } | undefined)?.command;
  },
  checkExecutable(inst, env, cwd, overrides) {
    const merged = mergedInstEnv(inst, env, overrides);
    const configured = (inst.launch as { command?: string } | undefined)?.command ?? 'agy';
    return checkConfiguredExecutable(configured, inst.name, merged.PATH, cwd);
  },
  async proveProcess({ knownNativeId, dirs, herdr, server, paneId }) {
    const info = herdr && server && paneId ? await herdr.agentInfo(server, paneId) : undefined;
    const status = mapHerdrStatus(info?.status);
    const session = info?.session;
    if (session && (!session.agent || session.agent === 'agy')) {
      if (session.kind === 'path') {
        const id = agySessionIdFromPath(dirs, session.value);
        if (id) {
          return { nativeId: id, transcriptPath: session.value, ...(status ? { status } : {}) };
        }
      } else if (session.kind === 'id' && SESSION_ID_RE.test(session.value)) {
        const t = findAgyTranscriptInDirs(dirs, session.value);
        return { nativeId: session.value, ...(t ? { transcriptPath: t } : {}), ...(status ? { status } : {}) };
      }
    }
    if (knownNativeId !== undefined) {
      const t = findAgyTranscriptInDirs(dirs, knownNativeId);
      if (t) return { nativeId: knownNativeId, transcriptPath: t, ...(status ? { status } : {}) };
    }
    return status ? { status } : undefined;
  },
  matchesLaunched(command, _pid, _startSec, _dirs, inst) {
    if (harnessOf(command) === 'agy') return true;
    const exe = inst ? acpDriver.executablePath(inst) : undefined;
    return exe !== undefined && command.startsWith(exe);
  },
  exitedCleanly({ transcriptPath, hadOpenTurn }) {
    return transcriptPath !== undefined && !hadOpenTurn;
  },
  findTranscript(dirs, nativeId) {
    return findAgyTranscriptInDirs(dirs, nativeId);
  },
  createTranscriptReader({ fileKey, cwd }) {
    return {
      parser: new AgyTranscriptParser({ fileKey, ...(cwd ? { cwd } : {}) }),
      inputLine: agyInputLine,
      keyOf: agyKey,
      skipPrefixes: [],
      opensTurn: agyOpensTurn,
      verifyTail: true,
      rewritesInPlace: true,
    };
  },
  resumeHint: (id) => `agy --conversation ${id}`,
  // agy's TUI takes `/model <name>` (a name, slug or label; agy also saves it as its default) and `/effort <level>`;
  // the efforts it takes (`agy --help` `--effort`; also the suffix of its model ids): an agy instance's, or a terminal
  // read by its agy screen (no instance). Another ACP flavor declares none and takes no change typed from here.
  terminalCaps: (inst) => {
    const agy = inst === undefined || resolveAcpFlavor(inst) === 'agy';
    return {
      modelSwitch: agy ? 'turn' : 'none',
      effortSwitch: agy ? 'turn' : 'none',
      ...(agy ? { efforts: [...AGY_EFFORTS] } : {}),
      compact: '/compact',
      plan: false,
    };
  },
  controlCommands: {
    modelCommand: (m) => `/model ${m}`,
    effortCommand: (e) => `/effort ${e}`,
  },
};

export type PaneDriverKind = 'claude-code' | 'codex' | 'acp';

export const PANE_DRIVERS: Readonly<Record<PaneDriverKind, PaneDriver>> = {
  'claude-code': claudeDriver,
  codex: codexDriver,
  acp: acpDriver,
};

export function paneDriverFor(kind: string): PaneDriver | undefined {
  return (PANE_DRIVERS as Readonly<Record<string, PaneDriver | undefined>>)[kind];
}

/** The driver of a terminal UI by its screen grammar (an observed terminal's kind): `agy` is the terminal `acp` one. */
export function paneDriverForScreen(kind: Exclude<ScreenKind, NativeKind>): PaneDriver {
  return kind === 'agy' ? acpDriver : kind === 'codex' ? codexDriver : claudeDriver;
}

export function paneDriverKinds(): PaneDriverKind[] {
  return Object.keys(PANE_DRIVERS) as PaneDriverKind[];
}
