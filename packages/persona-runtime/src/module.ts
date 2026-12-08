import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { Type, type Static, type TObject } from '@sinclair/typebox';
import type {
  BodyOf,
  ContentBlock,
  Decision,
  KernelContext,
  KernelRunOverrides,
  KernelSubscription,
  ModuleManifest,
  ModuleToolDef,
  Origin,
  TurnContext,
} from '@agents-io/protocol';
import {
  AgentsIoRuntimeDriver,
  clampInboxMode,
  createAgentsIoPersonaRuntime,
  type AgentsIoRuntimeBackend,
  type PersistedSessionMeta,
} from './driver.js';
import type { HubTool, InboxPolicy, PersonaRuntime, PersonaRuntimeOptions } from './runtime.js';
import { RpcError } from './wire.js';

const FEATURE = 'persona.runtime';
const SESSIONS_RECORD_KEY = 'sessions';
const DEFAULT_INTERRUPT_SETTLE_MS = 15_000;
const TOOL_LIST_NAME = 'persona_assistant_tools';
const TOOL_CALL_NAME = 'persona_assistant_call';
export const PERSONA_RUNTIME_PRINCIPAL_ID = 'external:persona-runtime';

/** The keys of the `personaRuntime` section (the daemon adds and owns `enabled`). */
const PersonaRuntimeKeys = {
  runtime: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  launcher: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  socketPath: Type.Optional(Type.String({ minLength: 1 })),
  assistantDir: Type.Optional(Type.String({ minLength: 1 })),
  agent: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  answerFirst: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('phone'), Type.Literal('local')])),
};

/** The `personaRuntime` section of the config file, as written. */
export type PersonaRuntimeSection = Static<TObject<typeof PersonaRuntimeKeys>> & { enabled?: boolean };

/** Resolved settings for the Persona runtime feature module. */
export type PersonaRuntimeConfig = Static<TObject<typeof PersonaRuntimeKeys>> & {
  /** Persona engine kind mapped from the configured agent's harness (e.g. `claude`, `codex`). */
  personaAgent?: string;
  /** Raw harness kind resolved for diagnostics when `personaAgent` could not be mapped. */
  resolvedHarnessKind?: string;
};

/** Closed list of Persona `AssistantEngineKind` values accepted by `assistant.segment.check`. */
const KNOWN_PERSONA_ENGINES = new Set([
  'claude',
  'codex',
  'agy',
  'pi',
  'opencode',
  'omp',
  'dsh',
  'grok',
  'gemini',
  'qwen',
  'kimi',
  'droid',
  'cursor',
  'traex',
]);

/** Map an agents-io harness kind to Persona's known `AssistantEngineKind` for `runtime.hello.agent`. */
export function mapHarnessKindToPersonaAgent(harnessKind: string | undefined): string | undefined {
  if (!harnessKind) return undefined;
  const k = harnessKind.trim().toLowerCase();
  if (k === 'claude-code' || k === 'claude') return 'claude';
  if (k === 'codex') return 'codex';
  if (KNOWN_PERSONA_ENGINES.has(k)) return k;
  return undefined;
}

function resolveHarnessKindForAgent(
  agentName: string | undefined,
  ctx: { valueAt(path: string): unknown },
): string | undefined {
  const agents = ctx.valueAt('agents');
  const defaultAgent = ctx.valueAt('defaultAgent');
  const presets = ctx.valueAt('presets');
  const harnesses = ctx.valueAt('harnesses');
  const defaultHarness = ctx.valueAt('defaultHarness');

  let harnessName: string | undefined;
  if (isRecord(agents)) {
    const targetName =
      agentName ??
      (typeof defaultAgent === 'string' && defaultAgent.trim() ? defaultAgent.trim() : undefined) ??
      Object.keys(agents)[0];
    const agentEntry = targetName ? agents[targetName] : undefined;
    if (isRecord(agentEntry)) {
      if (typeof agentEntry.harness === 'string' && agentEntry.harness.trim()) {
        harnessName = agentEntry.harness.trim();
      } else if (typeof agentEntry.preset === 'string' && agentEntry.preset.trim() && isRecord(presets)) {
        const presetEntry = presets[agentEntry.preset.trim()];
        if (isRecord(presetEntry) && typeof presetEntry.harness === 'string' && presetEntry.harness.trim()) {
          harnessName = presetEntry.harness.trim();
        }
      }
    }
  }

  if (isRecord(harnesses)) {
    const resolvedName =
      harnessName ??
      (typeof defaultHarness === 'string' && defaultHarness.trim() ? defaultHarness.trim() : undefined) ??
      Object.keys(harnesses)[0];
    const harnessEntry = resolvedName ? harnesses[resolvedName] : undefined;
    if (isRecord(harnessEntry) && typeof harnessEntry.use === 'string' && harnessEntry.use.trim()) {
      return harnessEntry.use.trim();
    }
  }

  const legacyHarness = ctx.valueAt('harness');
  if (isRecord(legacyHarness) && typeof legacyHarness.use === 'string' && legacyHarness.use.trim()) {
    return legacyHarness.use.trim();
  }
  return undefined;
}

const PERSONA_MCP_TOOLS: readonly ModuleToolDef[] = [
  {
    name: TOOL_LIST_NAME,
    description: 'List Persona assistant tools currently available for this assistant conversation (including ask_user, schedule_followup, and gated extension tools).',
    input: Type.Object({}, { additionalProperties: false }),
    readOnly: true,
    needsTurn: false,
  },
  {
    name: TOOL_CALL_NAME,
    description: 'Invoke a Persona assistant tool by name with JSON arguments (use persona_assistant_tools to inspect available tools and schemas).',
    input: Type.Object(
      {
        name: Type.String({ minLength: 1 }),
        args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      },
      { additionalProperties: false },
    ),
    needsTurn: true,
  },
];

function toolError(msg: string): Error {
  const err = new Error(msg);
  err.name = 'ToolError';
  return err;
}

function peerOrigin(sessionKey: string): Origin {
  return {
    kind: 'peer',
    principal: { id: PERSONA_RUNTIME_PRINCIPAL_ID, labels: ['external'] },
    evidence: 'device_only',
    via: `persona-runtime:${sessionKey}`,
    adapter: 'persona-runtime',
  };
}

function sessionIdFromKey(sessionKey: string): string | undefined {
  if (sessionKey.startsWith('persona-rt-inbox:')) return sessionKey.slice('persona-rt-inbox:'.length);
  if (sessionKey.startsWith('persona-rt:')) return sessionKey.slice('persona-rt:'.length);
  return undefined;
}

function applyRunMode(
  kernel: KernelContext,
  sessionKey: string,
  mode: string | undefined,
  origin?: string,
  effort?: string,
): void {
  const effortPatch = effort && effort.trim() ? { effort: effort.trim() } : {};
  const set = (o: KernelRunOverrides): void => setRunConfig(kernel, sessionKey, o);
  if (origin === 'inbox') {
    const clamped = clampInboxMode(mode);
    set({ mode: 'default', profile: 'restricted', ...effortPatch });
    void clamped;
    return;
  }
  if (!mode) {
    if (effort && effort.trim()) set(effortPatch);
    return;
  }
  const m = mode.trim().toLowerCase();
  if (m === 'plan') {
    set({ mode: 'plan', profile: 'restricted', ...effortPatch });
  } else if (m === 'bypass' || m === 'bypasspermissions' || m === 'bypass_permissions') {
    set({ mode: 'default', profile: 'bypass', ...effortPatch });
  } else if (m === 'default' || m === 'acceptedits' || m === 'accept_edits' || m === 'auto') {
    set({ mode: 'default', profile: null, ...effortPatch });
  } else if (effort && effort.trim()) {
    set(effortPatch);
  }
}

/**
 * `runConfig.set`, never failing the message it comes with: a refusal (feature `session.config`:
 * an effort the harness does not take, `effort_unknown`, or has none, `unsupported`) drops the
 * effort and sets the rest; any other refusal (a session whose terminal holds it, a read-only one)
 * leaves its run config as it is. Logged, the message goes on.
 */
function setRunConfig(kernel: KernelContext, sessionKey: string, o: KernelRunOverrides): void {
  try {
    kernel.runConfig.set(sessionKey, o);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code !== 'string') throw err;
    kernel.log('warn', `${sessionKey}: run config ${JSON.stringify(o)} not set (${code}): ${(err as Error).message}`);
    if (o.effort === undefined || (code !== 'effort_unknown' && code !== 'unsupported')) return;
    const { effort: _dropped, ...rest } = o;
    if (Object.keys(rest).length) setRunConfig(kernel, sessionKey, rest);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function expandEnvAndHome(raw: string): string {
  const home = homedir();
  let s = raw.trim();
  if (s.startsWith('@') && s.length > 1) s = s.slice(1);
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (!u.hostname || u.hostname.toLowerCase() === 'localhost') {
        s = decodeURIComponent(u.pathname);
      }
    } catch {
      // keep raw so fail-closed check can still evaluate
    }
  }
  s = s.replace(/^\$\{HOME\}(?=\/|$)/, home).replace(/^\$HOME(?=\/|$)/, home);
  if (s === '~') return home;
  if (s.startsWith('~/')) return resolvePath(home, s.slice(2));
  return s;
}

/** Resolve symlinks along an existing path or its deepest existing ancestor (mirrors Persona realPath). */
function resolveRealPath(absPath: string): string | undefined {
  try {
    return realpathSync(absPath);
  } catch {
    // Walk up until an existing parent can be resolved, then re-attach tail segments.
    const parts: string[] = [];
    let cur = absPath;
    for (let i = 0; i < 64; i++) {
      const parent = dirname(cur);
      if (parent === cur) return undefined;
      parts.unshift(cur.slice(parent.endsWith('/') ? parent.length : parent.length + 1));
      cur = parent;
      try {
        const realParent = realpathSync(cur);
        return resolvePath(realParent, ...parts);
      } catch {
        // continue walking up
      }
    }
    return undefined;
  }
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function normSlash(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function candidateVariants(raw: string, cwd: string): string[] {
  const cleaned = raw.replace(/^["'`(]+|["'`),:;]+$/g, '').trim();
  if (!cleaned) return [];
  const expanded = expandEnvAndHome(cleaned);
  if (!expanded) return [];
  const abs = isAbsolute(expanded) ? resolvePath(expanded) : resolvePath(cwd, expanded);
  const out = new Set<string>([normSlash(abs)]);
  const real = resolveRealPath(abs);
  if (real) out.add(normSlash(real));
  return [...out];
}

function pathMatchesDenyRule(candidateRaw: string, denyRuleRaw: string, cwd: string): boolean {
  const ruleExpanded = expandEnvAndHome(denyRuleRaw);
  if (!ruleExpanded) return false;
  const candidates = candidateVariants(candidateRaw, cwd);
  if (candidates.length === 0) return false;

  const ruleSlash = normSlash(ruleExpanded);
  // Directory glob `/dir/**` must match BOTH `/dir` itself AND anything under `/dir/...`.
  if (ruleSlash.endsWith('/**')) {
    const dirBase = ruleSlash.slice(0, -3);
    const dirRuleVariants = new Set<string>([normSlash(isAbsolute(dirBase) ? resolvePath(dirBase) : resolvePath(cwd, dirBase))]);
    const realBase = resolveRealPath(isAbsolute(dirBase) ? resolvePath(dirBase) : resolvePath(cwd, dirBase));
    if (realBase) dirRuleVariants.add(normSlash(realBase));
    for (const c of candidates) {
      const cl = c.toLowerCase();
      for (const r of dirRuleVariants) {
        const rl = r.toLowerCase();
        if (cl === rl || cl.startsWith(`${rl}/`)) return true;
      }
    }
    return false;
  }

  if (ruleSlash.includes('*') || ruleSlash.includes('?')) {
    const patternVariants = new Set<string>([ruleSlash]);
    const starIdx = ruleSlash.search(/[*?]/);
    if (starIdx > 0) {
      const prefix = ruleSlash.slice(0, starIdx);
      const lastSlash = prefix.lastIndexOf('/');
      if (lastSlash > 0) {
        const dirPart = prefix.slice(0, lastSlash);
        const realDir = resolveRealPath(dirPart);
        if (realDir) patternVariants.add(`${normSlash(realDir)}${ruleSlash.slice(lastSlash)}`);
      }
    }
    for (const pat of patternVariants) {
      const re = globToRegex(pat);
      for (const c of candidates) {
        if (re.test(c)) return true;
        if (!pat.includes('/')) {
          const base = c.split('/').pop() ?? '';
          if (re.test(base)) return true;
        }
      }
    }
    return false;
  }

  const absRule = isAbsolute(ruleSlash) ? resolvePath(ruleSlash) : resolvePath(cwd, ruleSlash);
  const ruleVariants = new Set<string>([normSlash(absRule)]);
  const realRule = resolveRealPath(absRule);
  if (realRule) ruleVariants.add(normSlash(realRule));

  for (const c of candidates) {
    const cl = c.toLowerCase();
    for (const r of ruleVariants) {
      const rl = r.toLowerCase();
      if (cl === rl || cl.startsWith(`${rl}/`)) return true;
    }
  }
  return false;
}

const PATH_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'file',
  'directory',
  'dir',
  'cwd',
  'root',
  'target',
  'source',
  'dest',
  'destination',
  'old_path',
  'new_path',
  'notebook_path',
  'blockedPath',
]);

function collectStructuredCandidates(value: unknown, depth: number, out: string[]): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStructuredCandidates(item, depth + 1, out);
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PATH_KEYS.has(k) || k === 'pattern' || k === 'glob') {
        collectStructuredCandidates(v, depth + 1, out);
      } else if (k === 'command' && typeof v === 'string') {
        for (const tok of v.split(/[\s=]+/)) {
          if (tok) out.push(tok);
        }
      } else if (v && typeof v === 'object') {
        collectStructuredCandidates(v, depth + 1, out);
      }
    }
  }
}

/**
 * Check whether structured native tool input, `blockedPath`, `preview` (only when the input is not
 * structured), or `title` references a restricted path under `inbox_policy.deny_read_paths`.
 */
export function matchesDenyReadPaths(
  preview: string | undefined,
  title: string | undefined,
  denyReadPaths: readonly string[] | undefined,
  cwd: string,
  native?: unknown,
): string | undefined {
  if (!denyReadPaths || denyReadPaths.length === 0) return undefined;
  const candidates: string[] = [];
  let effectiveCwd = cwd;

  if (isRecord(native)) {
    if (typeof native.blockedPath === 'string' && native.blockedPath.trim()) {
      candidates.push(native.blockedPath.trim());
    }
    if (isRecord(native.input)) {
      if (typeof native.input.cwd === 'string' && native.input.cwd.trim()) {
        const exp = expandEnvAndHome(native.input.cwd);
        effectiveCwd = isAbsolute(exp) ? resolvePath(exp) : resolvePath(cwd, exp);
        candidates.push(native.input.cwd.trim());
      }
      collectStructuredCandidates(native.input, 0, candidates);
    }
  }

  // A harness that gives the tool's input structured (Claude Code's `native.input`) has said every path it
  // names, above: its preview is for a person (the head of what is written, a diff, a plan), and its words are no paths.
  const structured = isRecord(native) && isRecord(native.input);
  const text = [structured ? '' : (preview ?? ''), title ?? ''].join(' ').trim();
  if (text) {
    for (const tok of text.split(/[\s=]+/)) {
      if (tok) candidates.push(tok);
    }
  }
  if (candidates.length === 0) return undefined;

  for (const deny of denyReadPaths) {
    const trimmedDeny = deny.trim();
    if (!trimmedDeny) continue;
    for (const tok of candidates) {
      if (pathMatchesDenyRule(tok, trimmedDeny, effectiveCwd)) {
        return trimmedDeny;
      }
    }
  }
  return undefined;
}

/**
 * Translate `inbox_policy.deny_read_paths` into Claude Code `--disallowedTools` rules
 * (`Read(//...)`, `Grep(//...)`, `Glob(//...)`, `Edit(//...)`, `Write(//...)`), including both
 * original and symlink-resolved targets.
 */
export function inboxDenyDisallowedTools(denyReadPaths: readonly string[] | undefined): string[] {
  if (!denyReadPaths || denyReadPaths.length === 0) return [];
  const rules = new Set<string>();
  const tools = ['Read', 'Grep', 'Glob', 'Edit', 'Write'];
  for (const raw of denyReadPaths) {
    const expanded = expandEnvAndHome(raw);
    if (!expanded || expanded.includes(',')) continue;
    const isDirGlob = normSlash(expanded).endsWith('/**');
    const base = isDirGlob ? normSlash(expanded).slice(0, -3) : normSlash(expanded);
    const paths = new Set<string>([base]);
    if (isAbsolute(base)) {
      const real = resolveRealPath(base);
      if (real && !real.includes(',')) paths.add(normSlash(real));
    }
    for (const p of paths) {
      if (!p) continue;
      const prefixed = p.startsWith('/') ? `/${p}` : `/${p}`;
      const suffix = isDirGlob ? '/**' : '';
      for (const t of tools) {
        rules.add(`${t}(${prefixed}${suffix})`);
        if (isDirGlob) rules.add(`${t}(${prefixed})`);
      }
    }
  }
  return [...rules];
}

function isShellRequest(req: BodyOf<'request.opened'>, native?: unknown): boolean {
  if (isRecord(native)) {
    const tool = typeof native.toolName === 'string' ? native.toolName.trim() : '';
    if (tool) return /^(bash|shell|command|run_command)$/i.test(tool);
    if (isRecord(native.input) && typeof native.input.command === 'string') return true;
  }
  return /^(bash|shell|command)\s*:/i.test(req.title);
}

/** The command line a shell request runs, for the command gate (rule 1); undefined when it is not a shell's. */
export function extractCommandPreview(req: BodyOf<'request.opened'>, native?: unknown): string | undefined {
  if (isRecord(native) && isRecord(native.input) && typeof native.input.command === 'string' && native.input.command.trim()) {
    return native.input.command;
  }
  // A tool the harness names that is not a shell (Claude Code's `native.toolName`): its preview is no command line
  // (a plan, what is written, an MCP tool's fields), and a word in it is no command run.
  if (isRecord(native) && typeof native.toolName === 'string' && native.toolName.trim() && !isShellRequest(req, native)) return undefined;
  if (req.inputPreview && req.inputPreview.trim()) return req.inputPreview;
  const colonIdx = req.title.indexOf(':');
  if (colonIdx >= 0 && /^(bash|shell|command)$/i.test(req.title.slice(0, colonIdx).trim())) {
    return req.title.slice(colonIdx + 1).trim();
  }
  return undefined;
}

function extractFilePath(req: BodyOf<'request.opened'>, native?: unknown): string | undefined {
  if (isRecord(native)) {
    if (isRecord(native.input)) {
      for (const key of ['file_path', 'path', 'notebook_path', 'target', 'destination']) {
        const v = native.input[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    }
    if (typeof native.blockedPath === 'string' && native.blockedPath.trim()) return native.blockedPath.trim();
  }
  return req.inputPreview;
}

function isElicitationToolName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === 'ask_user' || n.endsWith('.ask_user') || n.includes('elicit');
}

function formatInboxPolicyInstructions(policy: InboxPolicy): string {
  const lines = [
    'INBOX ISOLATION POLICY (authoritative): This session processes untrusted external Inbox content in an isolated lane.',
  ];
  if (policy.deny_read_paths && policy.deny_read_paths.length > 0) {
    lines.push(`- NEVER read, inspect, or access any file matching deny_read_paths: ${policy.deny_read_paths.join(', ')}.`);
  }
  if (policy.forbid_elicitation) {
    lines.push('- NEVER ask the user interactive questions or call ask_user / elicitation tools.');
  }
  if (policy.force_command_ask) {
    lines.push('- Every command execution requires explicit confirmation before running.');
  }
  return lines.join('\n');
}

/** Check whether a shell command preview invokes a Persona command-gate tool's restricted command or script path. */
export function matchShellGateTool(
  preview: string | undefined,
  tools: readonly HubTool[],
): { tool: HubTool; matched: string } | undefined {
  if (!preview) return undefined;
  const trimmed = preview.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0] ?? '';
  const firstBase = first.split('/').pop() ?? first;
  for (const tool of tools) {
    const cmd = tool.shell?.command?.trim();
    if (cmd && (first === cmd || firstBase === cmd || tokens.includes(cmd))) {
      return { tool, matched: cmd };
    }
    const p = tool.shell?.path?.trim();
    if (p && (trimmed.includes(p) || first === p)) {
      return { tool, matched: p };
    }
  }
  return undefined;
}

/** Check whether a file path preview resolves inside `memoryDir`. */
export function isInsideDir(targetPath: string | undefined, dir: string | undefined, cwd: string): boolean {
  if (!targetPath || !dir) return false;
  const candidate = targetPath.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, '');
  if (!candidate) return false;
  const absDir = resolvePath(dir);
  const absTarget = isAbsolute(candidate) ? resolvePath(candidate) : resolvePath(cwd, candidate);
  const rel = relative(absDir, absTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function decodeImageBytes(raw: unknown): { bytes: Uint8Array; mime: string } {
  if (!raw || typeof raw !== 'object') {
    throw new RpcError('invalid image payload', 'invalid_image', { delivered: 'none' });
  }
  const obj = raw as Record<string, unknown>;
  let mime = typeof obj.mime === 'string' && obj.mime.trim() ? obj.mime.trim() : typeof obj.mime_type === 'string' && obj.mime_type.trim() ? obj.mime_type.trim() : '';
  let data = typeof obj.data === 'string' ? obj.data.trim() : '';
  if (data.startsWith('data:')) {
    const comma = data.indexOf(',');
    if (comma < 0) throw new RpcError('malformed image data URI', 'invalid_image', { delivered: 'none' });
    const header = data.slice(5, comma);
    if (!mime) mime = header.split(';')[0] || 'image/png';
    data = data.slice(comma + 1);
  }
  if (!mime || !data) {
    throw new RpcError('image requires non-empty mime and base64 data', 'invalid_image', { delivered: 'none' });
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0) {
    throw new RpcError('decoded image is empty', 'invalid_image', { delivered: 'none' });
  }
  return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), mime };
}

function formatToolsContextHint(tools: readonly HubTool[]): string | undefined {
  if (tools.length === 0) return undefined;
  const lines = tools.map((t) => {
    const gate = t.shell?.command || t.shell?.path ? ` (replaces shell ${t.shell.command ?? t.shell.path})` : '';
    return `- ${t.name}${gate}${t.description ? `: ${t.description.split('\n')[0]}` : ''}`;
  });
  return `Persona assistant tools available via ${TOOL_CALL_NAME} (inspect schemas with ${TOOL_LIST_NAME}):\n${lines.join('\n')}`;
}

function loadRecordsMap(kernel: KernelContext): Record<string, PersistedSessionMeta> {
  const raw = kernel.records.get(SESSIONS_RECORD_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, PersistedSessionMeta>;
    }
  } catch {
    // ignore corrupt record
  }
  return {};
}

function saveRecordsMap(kernel: KernelContext, map: Record<string, PersistedSessionMeta>): void {
  const keys = Object.keys(map);
  kernel.records.set(SESSIONS_RECORD_KEY, keys.length > 0 ? JSON.stringify(map) : undefined);
}

function substituteString(ctx: { substitute(v: unknown, where: string): unknown; fail(msg: string): never }, v: unknown, where: string): string {
  const s = ctx.substitute(v, where);
  if (typeof s !== 'string') ctx.fail(`${where} must be a string`);
  return s;
}

/**
 * Optional feature module exposing agents-io as a Persona runtime (`caps.assistant`, `caps.supervision_policy`).
 * Off unless `personaRuntime` is configured in the daemon config (with `enabled !== false`).
 */
export const personaRuntimeModule: ModuleManifest<PersonaRuntimeConfig> = {
  id: 'persona-runtime',
  kind: 'feature',
  needs: ['kernel:lanes', 'kernel:events', 'kernel:subscribe', 'kernel:records', 'kernel:blobs', 'kernel:runConfig', 'kernel:agents'],
  features: [FEATURE],
  mcpTools: PERSONA_MCP_TOOLS,
  config: {
    section: 'personaRuntime',
    schema: PersonaRuntimeKeys,
    defaultEnabled: false,
    resolve: (raw, ctx) => {
      const c = (raw ?? {}) as Omit<PersonaRuntimeSection, 'enabled'>;
      const out: PersonaRuntimeConfig = {};
      if (c.runtime !== undefined) out.runtime = substituteString(ctx, c.runtime, 'personaRuntime.runtime');
      if (c.name !== undefined) out.name = substituteString(ctx, c.name, 'personaRuntime.name');
      if (c.launcher !== undefined) out.launcher = substituteString(ctx, c.launcher, 'personaRuntime.launcher');
      if (c.socketPath !== undefined) out.socketPath = ctx.path(substituteString(ctx, c.socketPath, 'personaRuntime.socketPath'));
      if (c.assistantDir !== undefined) out.assistantDir = ctx.path(substituteString(ctx, c.assistantDir, 'personaRuntime.assistantDir'));
      if (c.agent !== undefined) out.agent = substituteString(ctx, c.agent, 'personaRuntime.agent');
      if (c.answerFirst !== undefined) out.answerFirst = c.answerFirst;
      const harnessKind = resolveHarnessKindForAgent(out.agent, ctx);
      if (harnessKind) out.resolvedHarnessKind = harnessKind;
      const personaAgent = mapHarnessKindToPersonaAgent(harnessKind);
      if (personaAgent) out.personaAgent = personaAgent;
      return out;
    },
  },
  setup: (kernel: KernelContext, cfg: PersonaRuntimeConfig) => {
    let runtime: PersonaRuntime | undefined;
    let driver: AgentsIoRuntimeDriver | undefined;
    let stopping = false;
    let warnedMissingTools = false;
    const subs = new Map<string, KernelSubscription>();
    const turnEndWaiters = new Map<string, Set<() => void>>();

    const agentExposesPersonaTools = (): boolean => {
      if (!kernel.agents?.tools) return true;
      const list = kernel.agents.tools(cfg.agent);
      return list.includes(TOOL_CALL_NAME) && list.includes(TOOL_LIST_NAME);
    };

    const notifyTurnEnd = (sessionKey: string): void => {
      const set = turnEndWaiters.get(sessionKey);
      if (!set) return;
      turnEndWaiters.delete(sessionKey);
      for (const fn of set) fn();
    };

    const waitForTurnEnd = (sessionKey: string, timeoutMs = DEFAULT_INTERRUPT_SETTLE_MS): Promise<boolean> =>
      new Promise((resolve) => {
        let done = false;
        let set = turnEndWaiters.get(sessionKey);
        if (!set) {
          set = new Set();
          turnEndWaiters.set(sessionKey, set);
        }
        const finish = (settled: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          set?.delete(onEnd);
          if (set && set.size === 0) turnEndWaiters.delete(sessionKey);
          resolve(settled);
        };
        const onEnd = () => finish(true);
        set.add(onEnd);
        const timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
      });

    const ensureSubscription = (sessionKey: string, fromSeq?: number): void => {
      if (stopping || subs.has(sessionKey)) return;
      const sub = kernel.subscribe(sessionKey, fromSeq !== undefined ? { fromSeq } : undefined);
      subs.set(sessionKey, sub);
      void (async () => {
        try {
          for await (const ev of sub) {
            if (stopping) break;
            driver?.handleSessionEvent(sessionKey, ev);
            if (ev.body.t === 'turn.completed') {
              notifyTurnEnd(sessionKey);
            }
          }
        } catch (err) {
          if (!stopping) {
            kernel.log('warn', `${sessionKey}: event subscription ended with error: ${(err as Error).message}`);
          }
        } finally {
          if (subs.get(sessionKey) === sub) subs.delete(sessionKey);
        }
      })();
    };

    const stopSubscription = (sessionKey: string): void => {
      const sub = subs.get(sessionKey);
      if (!sub) return;
      subs.delete(sessionKey);
      sub.close();
    };

    return {
      tools: {
        [TOOL_LIST_NAME]: ({ sessionKey }) => {
          const sid = sessionIdFromKey(sessionKey);
          if (!sid || !driver?.isAssistantSession(sid)) {
            throw toolError('Persona assistant tools are only available in Persona assistant sessions.');
          }
          if (!runtime?.hubConnected) {
            return { connected: false, tools: [] };
          }
          const forbidElicitation = driver.getSession(sid)?.inboxPolicy?.forbid_elicitation === true;
          const visible = forbidElicitation
            ? runtime.assistantTools.filter((t) => !isElicitationToolName(t.name))
            : runtime.assistantTools;
          return {
            connected: true,
            tools: visible.map((t) => ({
              name: t.name,
              ...(t.description ? { description: t.description } : {}),
              ...(t.inputSchema ?? t.input_schema ? { inputSchema: t.inputSchema ?? t.input_schema } : {}),
              ...(t.shell ? { shell: t.shell } : {}),
            })),
          };
        },
        [TOOL_CALL_NAME]: async ({ sessionKey, args }) => {
          const sid = sessionIdFromKey(sessionKey);
          if (!sid || !driver?.isAssistantSession(sid)) {
            throw toolError('Persona assistant tools are only available in Persona assistant sessions.');
          }
          if (!runtime?.ready || !runtime.hubConnected) {
            throw toolError('Persona hub is not currently connected.');
          }
          const name = typeof args.name === 'string' ? args.name.trim() : '';
          if (!name) throw toolError('name is required');
          if (driver.getSession(sid)?.inboxPolicy?.forbid_elicitation && isElicitationToolName(name)) {
            throw toolError(`Tool "${name}" is forbidden in inbox conversations (forbid_elicitation).`);
          }
          const toolArgs = args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? (args.args as Record<string, unknown>)
            : {};
          return runtime.callTool({ name, args: toolArgs, session_id: sid, assistant: true });
        },
      },
      // Always offer both Persona assistant MCP tools while persona-runtime is enabled so:
      // 1) start() sees configured agents.<agent>.tools accurately before runtime.sock connects, and
      // 2) a harness session opened before mcp.tools arrives (or during hub reconnect) does not cache
      //    an empty HostMcpServer tools/list. Both handlers guard assistant session & hubConnected.
      offeredTools: () => [TOOL_LIST_NAME, TOOL_CALL_NAME],
      hooks: {
        resolver: (ctx: TurnContext, req?: BodyOf<'request.opened'>, native?: unknown) => {
          const sid = sessionIdFromKey(ctx.sessionKey);
          if (!sid) return undefined;
          const session = driver?.getSession(sid);
          const isAssistant = driver?.isAssistantSession(sid) ?? false;
          const inboxPolicy = session?.origin === 'inbox' ? session.inboxPolicy : undefined;

          // 0. Inbox isolation policy (origin: "inbox"): deny_read_paths, forbid_elicitation, force_command_ask.
          if (inboxPolicy && req) {
            const matchedDeny = matchesDenyReadPaths(
              req.inputPreview,
              req.title,
              inboxPolicy.deny_read_paths,
              session?.cwd ?? process.cwd(),
              native,
            );
            if (matchedDeny) {
              return {
                kind: 'auto',
                decision: {
                  kind: 'deny',
                  message: `Access to restricted path (${matchedDeny}) is denied by inbox policy.`,
                },
              };
            }
            if (inboxPolicy.forbid_elicitation && (req.kind === 'question' || req.kind === 'elicitation')) {
              return {
                kind: 'auto',
                decision: {
                  kind: 'deny',
                  message: 'User elicitation is forbidden in inbox conversations.',
                },
              };
            }
          }

          // 1. Command-gate shell interception: block gated shell commands/paths and name the Persona tool to use.
          if (isAssistant && runtime && req && (req.kind === 'tool_approval' || req.kind === 'permissions')) {
            const cmdPreview = extractCommandPreview(req, native);
            const gated = matchShellGateTool(cmdPreview, runtime.assistantTools);
            if (gated) {
              return {
                kind: 'auto',
                decision: {
                  kind: 'deny',
                  message: `Shell command "${gated.matched}" is gated; call Persona tool "${gated.tool.name}" via ${TOOL_CALL_NAME} instead.`,
                },
              };
            }
          }

          // 1b. force_command_ask in inbox sessions: every command requires explicit confirmation (never auto-allowed).
          if (inboxPolicy?.force_command_ask && req && (req.kind === 'tool_approval' || req.kind === 'permissions')) {
            return { kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] };
          }

          // 2. Plan mode is read-only.
          const mode = session?.permissionMode?.trim().toLowerCase();
          if (mode === 'plan' && req && (req.kind === 'file_change' || req.risk?.writes || req.risk?.elevated)) {
            return {
              kind: 'auto',
              decision: { kind: 'deny', message: 'Plan mode is read-only; writes and elevated commands are not allowed.' },
            };
          }

          // 3. Non-inbox permission modes applied directly to peer turns (bypassPermissions / acceptEdits).
          // When the node advertises `assistant_command_gate`, Bash cards still route to Persona so the node's
          // command gate can inspect gated writes and issue gate-proxy grants (and auto-allow non-gated commands in bypass).
          if (!inboxPolicy && session?.origin !== 'inbox' && req) {
            const shellNeedsNodeGate =
              isAssistant && runtime?.nodeHas('assistant_command_gate') === true && isShellRequest(req, native);
            if (
              (mode === 'bypasspermissions' || mode === 'bypass' || mode === 'bypass_permissions') &&
              (req.kind === 'tool_approval' || req.kind === 'permissions' || req.kind === 'file_change') &&
              !shellNeedsNodeGate
            ) {
              return { kind: 'auto', decision: { kind: 'allow_once' } };
            }
            if ((mode === 'acceptedits' || mode === 'accept_edits') && req.kind === 'file_change') {
              return { kind: 'auto', decision: { kind: 'allow_once' } };
            }
          }

          // 4. Changes inside memory_dir are auto-allowed outside plan mode on non-inbox sessions only.
          if (
            !inboxPolicy &&
            session?.origin !== 'inbox' &&
            session?.memoryDir &&
            mode !== 'plan' &&
            req &&
            req.kind === 'file_change' &&
            isInsideDir(extractFilePath(req, native), session.memoryDir, session.cwd)
          ) {
            return { kind: 'auto', decision: { kind: 'allow_once' } };
          }

          return { kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] };
        },
      },
      start: async () => {
        stopping = false;
        warnedMissingTools = false;
        if (!cfg.personaAgent) {
          kernel.log(
            'warn',
            `persona-runtime: agent "${cfg.agent ?? 'default'}" harness "${cfg.resolvedHarnessKind ?? 'unknown'}" does not map to a known Persona engine kind (claude, codex, ...); runtime.hello will omit agent and Persona main-chat follow-up messages will be rejected with unknown_engine`,
          );
        }
        if (kernel.agents?.tools) {
          const configured = kernel.agents.tools(cfg.agent);
          if (configured.length === 0) {
            warnedMissingTools = true;
            kernel.log(
              'warn',
              `persona-runtime: agent "${cfg.agent ?? 'default'}" has no tools configured; set agents.${cfg.agent ?? '<name>'}.tools: true (or include ${TOOL_LIST_NAME} and ${TOOL_CALL_NAME}) to expose Persona assistant tools to the model`,
            );
          }
        }
        const backend: AgentsIoRuntimeBackend = {
          async openSession({ sessionKey, cwd, mode, effort, origin, inboxPolicy, env, supervisionInstructions, eager, reset }) {
            applyRunMode(kernel, sessionKey, mode, origin, effort);
            if (origin === 'inbox' && inboxPolicy && kernel.lanes.setInstructions) {
              const policyText = formatInboxPolicyInstructions(inboxPolicy);
              const combined = supervisionInstructions ? `${policyText}\n\n${supervisionInstructions}` : policyText;
              await kernel.lanes.setInstructions(sessionKey, combined);
            }
            const isInbox = origin === 'inbox';
            const disallowedTools = isInbox && inboxPolicy ? inboxDenyDisallowedTools(inboxPolicy.deny_read_paths) : [];
            const res = await kernel.lanes.open(sessionKey, cfg.agent, {
              ...(cwd ? { cwd } : {}),
              ...(env ? { env } : {}),
              disallowedTools,
              ...(isInbox ? { allowedMcpTools: [TOOL_LIST_NAME, TOOL_CALL_NAME], isolatedPosture: true } : {}),
              loopGuardExemptPrincipals: [PERSONA_RUNTIME_PRINCIPAL_ID],
              ...(eager ? { eager: true } : {}),
              ...(reset ? { reset: true } : {}),
            });
            ensureSubscription(sessionKey);
            const workerPid = res?.workerPid ?? kernel.lanes.workerPid?.(sessionKey);
            return workerPid ? { workerPid } : undefined;
          },
          async updateRunConfig({ sessionKey, mode, effort, origin, env }) {
            applyRunMode(kernel, sessionKey, mode, origin, effort);
            if (env) {
              const isInbox = origin === 'inbox';
              await kernel.lanes.open(sessionKey, cfg.agent, {
                env,
                ...(isInbox ? { allowedMcpTools: [TOOL_LIST_NAME, TOOL_CALL_NAME], isolatedPosture: true } : {}),
                loopGuardExemptPrincipals: [PERSONA_RUNTIME_PRINCIPAL_ID],
              });
            }
          },
          getWorkerPid(sessionKey) {
            return kernel.lanes.workerPid?.(sessionKey);
          },
          async sendInput({ sessionId, sessionKey, text, images, context, clientMsgId, assistant, mode, effort, origin, inboxPolicy, env, assistantTools }) {
            ensureSubscription(sessionKey);
            applyRunMode(kernel, sessionKey, mode, origin, effort);
            if (env || !kernel.lanes.has(sessionKey)) {
              const isInbox = origin === 'inbox';
              const disallowedTools = isInbox && inboxPolicy ? inboxDenyDisallowedTools(inboxPolicy.deny_read_paths) : undefined;
              await kernel.lanes.open(sessionKey, cfg.agent, {
                ...(env ? { env } : {}),
                ...(disallowedTools !== undefined ? { disallowedTools } : {}),
                ...(isInbox ? { allowedMcpTools: [TOOL_LIST_NAME, TOOL_CALL_NAME], isolatedPosture: true } : {}),
                loopGuardExemptPrincipals: [PERSONA_RUNTIME_PRINCIPAL_ID],
              });
            }

            const content: ContentBlock[] = [];
            const contextParts: string[] = [];
            if (context && context.trim()) contextParts.push(context.trim());
            const filteredTools =
              inboxPolicy?.forbid_elicitation && assistantTools
                ? assistantTools.filter((t) => !isElicitationToolName(t.name))
                : assistantTools;
            if (assistant && filteredTools && filteredTools.length > 0) {
              if (agentExposesPersonaTools()) {
                const hint = formatToolsContextHint(filteredTools);
                if (hint) contextParts.push(hint);
              } else if (!warnedMissingTools) {
                warnedMissingTools = true;
                kernel.log(
                  'warn',
                  `persona-runtime: suppressing Persona assistant tools hint because agents.${cfg.agent ?? '<name>'}.tools does not include ${TOOL_LIST_NAME} and ${TOOL_CALL_NAME}`,
                );
              }
            }
            const wrappedParts = contextParts.map((part) =>
              part.startsWith('<persona-context>') && part.endsWith('</persona-context>')
                ? part
                : `<persona-context>\n${part}\n</persona-context>`,
            );
            const composed =
              wrappedParts.length > 0
                ? `${wrappedParts.join('\n\n')}\n\n${text}`
                : text;
            if (composed) content.push({ type: 'text', text: composed });

            if (Array.isArray(images) && images.length > 0) {
              for (const img of images) {
                const { bytes, mime } = decodeImageBytes(img);
                const ref = await kernel.blobs.put(bytes, { mime });
                content.push({ type: 'image', ref, mime });
              }
            }
            if (content.length === 0) content.push({ type: 'text', text: '' });

            const inputId = clientMsgId ? `pr_${sessionId}_${clientMsgId}` : `pr_${randomUUID()}`;
            const res = await kernel.lanes.input(sessionKey, {
              inputId,
              content,
              origin: peerOrigin(sessionKey),
              replyRoute: null,
              channelContext: {
                ...(clientMsgId ? { clientMsgId } : {}),
                ...(contextParts.length > 0 ? { hasPersonaContext: true } : {}),
                ...(origin === 'inbox' ? { personaOrigin: 'inbox' } : {}),
              },
            });
            if (!res.ok) {
              throw new RpcError(res.reason || 'input refused', 'input_refused', { delivered: 'none' });
            }
            if (res.disposition === 'observe_only') {
              throw new RpcError('input was kept as context only (observe_only)', 'observe_only', { delivered: 'none' });
            }
            if (res.disposition === 'duplicate') {
              return { duplicate: true };
            }
            const workerPid = kernel.lanes.workerPid?.(sessionKey);
            return {
              queued: res.disposition === 'queued',
              ...(workerPid ? { workerPid } : {}),
            };
          },
          async interrupt(sessionKey) {
            ensureSubscription(sessionKey);
            const settledPromise = waitForTurnEnd(sessionKey);
            const outcome = await kernel.lanes.command({ type: 'interrupt', sessionKey }, peerOrigin(sessionKey));
            if (!outcome.ok) {
              notifyTurnEnd(sessionKey);
              if (outcome.code === 'no_active_turn') return { settled: true };
              throw new RpcError(outcome.message || outcome.code, outcome.code);
            }
            const settled = await settledPromise;
            return settled ? { settled: true } : {};
          },
          async setSupervisionInstructions(sessionKey, instructions) {
            if (!kernel.lanes.setInstructions) {
              throw Object.assign(new Error('kernel does not support per-session instructions'), {
                code: 'assistant_supervision_runtime',
              });
            }
            const sid = sessionIdFromKey(sessionKey);
            const session = sid ? driver?.getSession(sid) : undefined;
            const inboxPolicy = session?.origin === 'inbox' ? session.inboxPolicy : undefined;
            if (inboxPolicy) {
              const policyText = formatInboxPolicyInstructions(inboxPolicy);
              const combined = instructions ? `${policyText}\n\n${instructions}` : policyText;
              await kernel.lanes.setInstructions(sessionKey, combined);
              return;
            }
            await kernel.lanes.setInstructions(sessionKey, instructions);
          },
          async resolveRequest(sessionKey: string, requestId: string, decision: Decision) {
            const outcome = await kernel.lanes.command(
              { type: 'resolve', sessionKey, requestId, decision },
              peerOrigin(sessionKey),
            );
            if (!outcome.ok) {
              kernel.log('warn', `${sessionKey}: resolveRequest(${requestId}) refused (${outcome.code}): ${outcome.message}`);
            }
          },
          async fallbackResolve() {
            return { kind: 'deny', message: 'Interaction was dismissed on the phone.' };
          },
          async closeSession(sessionKey) {
            stopSubscription(sessionKey);
            await kernel.lanes.close?.(sessionKey, 'session closed');
          },
          loadPersistedSessions() {
            return Object.values(loadRecordsMap(kernel));
          },
          log(level, msg) {
            kernel.log(level, msg);
          },
          onRestoreFailure(failure) {
            kernel.reportRestoreFailure?.(failure);
          },
          savePersistedSession(meta) {
            const map = loadRecordsMap(kernel);
            map[meta.id] = meta;
            saveRecordsMap(kernel, map);
          },
          deletePersistedSession(sessionId) {
            const map = loadRecordsMap(kernel);
            if (Object.hasOwn(map, sessionId)) {
              delete map[sessionId];
              saveRecordsMap(kernel, map);
            }
          },
          readSessionEvents(sessionKey) {
            return kernel.events(sessionKey, 0);
          },
          ensureSubscribed(sessionKey, fromSeq) {
            ensureSubscription(sessionKey, fromSeq);
          },
        };

        const opts: PersonaRuntimeOptions & { assistantDir?: string } = {
          ...(cfg.runtime ? { runtime: cfg.runtime } : {}),
          ...(cfg.name ? { name: cfg.name } : {}),
          ...(cfg.launcher ? { launcher: cfg.launcher } : {}),
          ...(cfg.personaAgent ? { agent: cfg.personaAgent } : {}),
          ...(cfg.socketPath ? { socketPath: cfg.socketPath } : {}),
          ...(cfg.assistantDir ? { assistantDir: cfg.assistantDir } : {}),
          ...(cfg.answerFirst ? { answerFirst: cfg.answerFirst } : {}),
          assistant: true,
          supervisionPolicy: typeof kernel.lanes.setInstructions === 'function',
          inboxPolicy: typeof kernel.lanes.workerPid === 'function',
          assistantEnvironment: true,
          log: (msg) => kernel.log('info', msg),
        };

        const created = createAgentsIoPersonaRuntime(backend, opts);
        runtime = created.runtime;
        driver = created.driver;
        driver.rehydrateAll();
        runtime.start();
      },
      features: () => (runtime ? [FEATURE] : []),
      status: () =>
        runtime
          ? {
              runtime: runtime.id,
              connected: runtime.ready,
              hubConnected: runtime.hubConnected,
              assistantTools: runtime.assistantTools.length,
              subscriptions: subs.size,
            }
          : undefined,
      stop: async () => {
        stopping = true;
        for (const sk of [...turnEndWaiters.keys()]) notifyTurnEnd(sk);
        for (const sub of subs.values()) sub.close();
        subs.clear();
        runtime?.stop();
        runtime = undefined;
        driver = undefined;
      },
    };
  },
};
