import { parseApplyPatch, prefaceContext, safeAttachmentLabel, safeAttachmentMime, type Audience, type BlobAccess, type BodyOf, type ContentBlock, type DiffFilePatch, type DiffPatchOp, type InputRecord, type ItemFileChange, type ItemFileRead, type ItemSummary, type Level, type PrefaceMemo, type TurnEnd } from '@agents-io/protocol';
import { codexAgentUpdates, codexExecution } from './activity.js';
import type { FileUpdateChange } from './generated/v2/FileUpdateChange.js';
import type { ThreadItem } from './generated/v2/ThreadItem.js';
import type { UserInput } from './generated/v2/UserInput.js';
import type { TurnError } from './generated/v2/TurnError.js';
import type { CodexErrorInfo } from './generated/v2/CodexErrorInfo.js';
import type { TurnStatus } from './generated/v2/TurnStatus.js';
import type { TurnPlanStep } from './generated/v2/TurnPlanStep.js';
import type { SandboxMode } from './generated/v2/SandboxMode.js';
import type { SandboxPolicy } from './generated/v2/SandboxPolicy.js';
import type { AskForApproval } from './generated/v2/AskForApproval.js';
import type { ApprovalsReviewer } from './generated/v2/ApprovalsReviewer.js';

// ---- Inputs -----------------------------------------------------------------

/** Resolves a stored blob (`ContentBlock.ref`) to something Codex can read. Return null to fall back to a text placeholder. */
export type MediaResolver = (block: { ref: string; mime: string; name?: string; type: 'image' | 'file' | 'audio' }) =>
  | Promise<{ path: string } | { url: string } | null>
  | { path: string }
  | { url: string }
  | null;

/** Media from the host's blob store as local paths (`localImage` / `localAudio`, or a path line for files); refs it does not hold resolve to nothing. */
export function blobMediaResolver(blobs: BlobAccess): MediaResolver {
  return async (block) => {
    const st = await blobs.stat(block.ref);
    return st ? { path: st.path } : null;
  };
}

const text = (t: string): UserInput => ({ type: 'text', text: t, text_elements: [] });

/**
 * One-line, structured sender context so the model knows who is talking and from where.
 * With a memo, conversation-wide keys are shown only when they change (`prefaceContext`).
 */
export function senderPreface(input: InputRecord, memo?: PrefaceMemo): string {
  const o = input.origin;
  // Same fields as the Claude Code preface: evidence (decision 5), self, and the hop of an agent message (agent-messaging §4.5).
  const parts = [`from=${o.principal?.id ?? 'unknown'}`, `kind=${o.kind}`, `evidence=${o.evidence}`, `via=${o.via}`];
  if (o.declared) parts.push(`declared=${o.declared}`);
  if (o.self) parts.push('self=true');
  if (input.cause?.hop !== undefined) parts.push(`hop=${input.cause.hop}`);
  // Bare like the Claude Code preface, so the agent can pass it verbatim to a host command (`aio verify`).
  if (input.channelRef) parts.push(`ref=${/^[^\s"]+$/.test(input.channelRef) ? input.channelRef : JSON.stringify(input.channelRef)}`);
  for (const [k, v] of prefaceContext(input, memo)) parts.push(`${k}=${v}`);
  return `[sender ${parts.join(' ')}]`;
}

/** What `preface: false` still shows: that an input arrived through a watch, or was stopped by the loop guard. */
const MARK_KEYS = ['watch', 'watchMode', 'watchSource', 'loopGuard'] as const;

/** Label of context-only inputs (`channelContext.context`): seen in the conversation, not said to the agent. */
export const CONTEXT_LABEL = '[context, not addressed to you: recorded in the conversation; read it, do not reply to it unless the addressed input asks]';

/**
 * An input's own text with every line that would read as a preface this adapter or agents-io writes
 * (`[sender …`, `[agents-io …`) behind a zero-width space, so a sender cannot forge another's.
 */
export function escapeOwnLines(text: string): string {
  return text.replace(/^([^\S\n]*)\[(sender|agents-io)\b/gm, '$1\u200b[$2');
}

function blockText(b: Exclude<ContentBlock, { ref: string; mime: string }>): string {
  switch (b.type) {
    case 'text':
      return b.text;
    case 'quote':
      return b.text
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n');
    case 'transcript': {
      const who = b.speaker ? `${b.speaker}: ` : '';
      return `[transcript ${Math.round(b.startMs / 1000)}s-${Math.round(b.endMs / 1000)}s${b.stable ? '' : ' unstable'}] ${who}${b.text}`;
    }
    case 'ref':
      return b.title ? `[ref ${b.title}](${b.uri})` : `[ref](${b.uri})`;
    case 'event':
      return `[event ${b.name}] ${JSON.stringify(b.data)}`;
  }
}

/** Renders input records to Codex `UserInput` items: text-like blocks become text, images go through the resolver. */
export async function renderInputs(
  inputs: InputRecord[],
  opts: { resolveMedia?: MediaResolver; preface?: boolean; memo?: PrefaceMemo } = {},
): Promise<UserInput[]> {
  const out: UserInput[] = [];
  for (const input of inputs) {
    const lines: string[] = [];
    // The context label stays even without the sender preface: the model must not take context as a request.
    if (input.channelContext.context === true) lines.push(CONTEXT_LABEL);
    if (opts.preface !== false) lines.push(senderPreface(input, opts.memo));
    else {
      // Without the sender preface, a watched or loop-guarded input still says so (decision 5: watched content is marked).
      const marks = MARK_KEYS.filter((k) => input.channelContext[k] !== undefined).map((k) => `${k}=${JSON.stringify(input.channelContext[k])}`);
      if (marks.length) lines.push(`[sender ${marks.join(' ')}]`);
    }
    const flush = () => {
      if (lines.length) out.push(text(lines.splice(0).join('\n')));
    };
    for (const b of input.content) {
      if ('ref' in b) {
        const resolved = opts.resolveMedia ? await opts.resolveMedia(b) : null;
        if (resolved && b.type !== 'file') {
          flush();
          if (b.type === 'image') out.push('path' in resolved ? { type: 'localImage', path: resolved.path } : { type: 'image', url: resolved.url });
          else out.push('path' in resolved ? { type: 'localAudio', path: resolved.path } : { type: 'audio', url: resolved.url });
        } else if (resolved && 'path' in resolved) {
          const safeName = safeAttachmentLabel(b.name);
          const safeMime = safeAttachmentMime(b.mime, { allowWildcard: true });
          lines.push(escapeOwnLines(`[file${safeName ? ` ${safeName}` : ''} (${safeMime}) at ${resolved.path}]`));
        } else {
          const safeName = safeAttachmentLabel(b.name);
          const safeMime = safeAttachmentMime(b.mime, { allowWildcard: true });
          lines.push(escapeOwnLines(`[${b.type} ${safeName ?? b.ref} (${safeMime}) not available]`));
        }
        continue;
      }
      lines.push(escapeOwnLines(blockText(b)));
    }
    flush();
  }
  return out;
}

/**
 * `clientUserMessageId` is one string per turn/start or turn/steer, but one call
 * may carry several inputs. A single input uses its inputId verbatim; a batch is
 * encoded as a JSON array so it survives an adapter restart.
 */
export function encodeClientId(inputIds: string[]): string {
  return inputIds.length === 1 ? inputIds[0]! : JSON.stringify(inputIds);
}

export function decodeClientId(clientId: string): string[] {
  if (clientId.startsWith('[')) {
    try {
      const v = JSON.parse(clientId);
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v;
    } catch {
      /* a plain id that happens to start with '[' */
    }
  }
  return [clientId];
}

// ---- Items ------------------------------------------------------------------

const PREVIEW = 2000;

/** The whole size (UTF-8 bytes) of each cut preview, for `ItemSummary.full` (feature `session.item.full`). */
const CUT_SIZES = new WeakMap<object, number>();

function preview(s: string | null | undefined, isError: boolean): ItemSummary['result'] {
  if (s == null) return undefined;
  const truncated = s.length > PREVIEW;
  const r = { preview: truncated ? '…' + s.slice(-PREVIEW) : s, truncated, isError };
  if (truncated) CUT_SIZES.set(r, Buffer.byteLength(s, 'utf8'));
  return r;
}

function clip(s: string, n = 200): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/** `/bin/zsh -lc 'touch x'` → `touch x` (Codex wraps commands in a login shell). */
export function displayCommand(cmd: string): string {
  const m = cmd.match(/^\S*\/(?:ba|z)?sh -l?c (?:'(.*)'|([^'\s]+))$/s);
  if (!m) return cmd;
  return m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]!;
}

const itemStatus = (s: string): ItemSummary['status'] =>
  s === 'inProgress' ? 'running' : s === 'completed' ? 'completed' : s === 'declined' ? 'declined' : s === 'interrupted' ? 'failed' : 'failed';

export interface MappedItem {
  summary: ItemSummary;
  audience: Audience;
  level: Level;
}

const PATH_MAX = 1024;
const DETAIL_MAX_FILES = 100;
const clipPath = (p: string) => (p.length > PATH_MAX ? p.slice(0, PATH_MAX) : p);

/** Count added / removed lines in a single file's unified or apply_patch diff text. */
function countSingleDiff(diff: string): { added: number; removed: number } | undefined {
  if (!diff || !diff.trim()) return undefined;
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (
      line.startsWith('+++ ') ||
      line.startsWith('--- ') ||
      line.startsWith('@@') ||
      line.startsWith('diff --git ') ||
      line.startsWith('*** ')
    ) {
      continue;
    }
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

/**
 * Maps a Codex ThreadItem to an ItemSummary. Returns undefined for items that only go out as `native`.
 * A cut output says its whole size (`full.result`); a spawned agent is a `subagent` item with its
 * detail (feature `item.subagent`): the new thread, the prompt, the model, its run's state.
 */
export function summarizeItem(item: ThreadItem, cwd?: string): MappedItem | undefined {
  const m = summarizeItemOnly(item, cwd);
  if (!m) return m;
  const size = m.summary.result ? CUT_SIZES.get(m.summary.result) : undefined;
  if (size !== undefined) m.summary.full = { ...(m.summary.full ?? {}), result: size };
  if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
    const agentId = item.receiverThreadIds[0];
    const state = agentId ? item.agentsStates?.[agentId] : undefined;
    const st = (state as { status?: unknown } | undefined)?.status;
    const run = st === 'completed' || st === 'shutdown' ? 'completed' : st === 'errored' || st === 'notFound' ? 'failed' : 'running';
    const prompt = item.prompt ?? undefined;
    m.summary.detail = {
      kind: 'subagent',
      agentType: 'spawned agent',
      ...(agentId ? { agentId } : {}),
      ...(prompt ? { description: clip(prompt.split('\n')[0] ?? '', 200), prompt: prompt.length > 4000 ? { text: prompt.slice(0, 4000), cut: true, bytes: Buffer.byteLength(prompt, 'utf8') } : { text: prompt } } : {}),
      ...(item.model ? { model: item.model } : {}),
      ...(run !== 'running' && state?.message ? { report: state.message.length > 8000 ? { text: state.message.slice(0, 8000), cut: true, bytes: Buffer.byteLength(state.message, 'utf8') } : { text: state.message } } : {}),
      background: true,
      run: m.summary.status === 'failed' ? 'failed' : run,
    };
    if (prompt && prompt.length > 4000) m.summary.full = { ...(m.summary.full ?? {}), input: Buffer.byteLength(prompt, 'utf8') };
  }
  return m;
}

function summarizeItemOnly(item: ThreadItem, cwd?: string): MappedItem | undefined {
  const rel = (p: string) => (cwd && p.startsWith(cwd.endsWith('/') ? cwd : cwd + '/') ? p.slice(cwd.length).replace(/^\//, '') : p);
  const base = (type: ItemSummary['type'], title: string, status: ItemSummary['status']): ItemSummary => ({
    itemId: item.id,
    type,
    title,
    status,
  });
  switch (item.type) {
    case 'agentMessage':
      return {
        summary: { ...base('agent_message', clip(item.text.split('\n')[0] ?? ''), 'completed') },
        audience: phaseAudience(item.phase),
        level: 'primary',
      };
    case 'reasoning':
      return {
        summary: { ...base('reasoning', clip(item.summary.join(' ') || 'Reasoning'), 'completed') },
        // Visible to participants like Claude's thinking; process UIs fold it into a reasoning step.
        audience: 'commentary',
        level: 'detail',
      };
    case 'commandExecution': {
      const status = itemStatus(item.status);
      const shown = displayCommand(item.command);
      const s = base('command', clip(shown), status);
      s.inputSummary = item.cwd;
      if (s.title !== shown) s.full = { input: Buffer.byteLength(item.command, 'utf8') };
      const execution = codexExecution(item);
      if (execution) s.execution = execution;
      const failed = status === 'failed' || (item.exitCode != null && item.exitCode !== 0);
      const r = preview(item.aggregatedOutput ?? (item.exitCode != null ? `exit ${item.exitCode}` : null), failed);
      if (r && status !== 'running') s.result = r;
      if (Array.isArray(item.commandActions) && item.commandActions.length > 0) {
        const readFiles: ItemFileRead[] = [];
        let cut = false;
        for (const a of item.commandActions) {
          let entry: ItemFileRead | undefined;
          if (a.type === 'read' && typeof a.path === 'string' && a.path) {
            entry = { path: clipPath(rel(a.path)), op: 'read' };
          } else if (a.type === 'listFiles' && typeof a.path === 'string' && a.path) {
            entry = { path: clipPath(rel(a.path)), op: 'list' };
          } else if (a.type === 'search') {
            const p = typeof a.path === 'string' && a.path ? a.path : undefined;
            if (p) entry = { path: clipPath(rel(p)), op: 'search' };
          }
          if (!entry) continue;
          if (readFiles.length >= DETAIL_MAX_FILES) {
            cut = true;
            break;
          }
          readFiles.push(entry);
        }
        if (readFiles.length > 0) s.detail = { kind: 'read', files: readFiles, ...(cut ? { cut: true } : {}) };
      }
      return { summary: s, audience: 'status', level: 'primary' };
    }
    case 'fileChange': {
      const paths = item.changes.map((c) => rel(c.path));
      const s = base('file_change', clip(`Edit ${paths.join(', ') || '(no files)'}`), itemStatus(item.status));
      if (s.status !== 'running') {
        s.result = preview(
          item.changes.map((c) => `${c.kind.type} ${rel(c.path)}`).join('\n'),
          s.status === 'failed',
        );
      }
      if (item.changes.length > 0) {
        const cut = item.changes.length > DETAIL_MAX_FILES;
        const files: ItemFileChange[] = item.changes.slice(0, DETAIL_MAX_FILES).map((c) => {
          const isMove = c.kind.type === 'update' && typeof c.kind.move_path === 'string' && c.kind.move_path.length > 0;
          const op: ItemFileChange['op'] = c.kind.type === 'add' ? 'create' : c.kind.type === 'delete' ? 'delete' : isMove ? 'move' : 'edit';
          const counts = s.status !== 'failed' ? countSingleDiff(c.diff) : undefined;
          return {
            path: clipPath(rel(c.path)),
            op,
            ...(isMove && c.kind.type === 'update' && c.kind.move_path ? { to: clipPath(rel(c.kind.move_path)) } : {}),
            ...(counts ? { added: counts.added, removed: counts.removed } : {}),
          };
        });
        s.detail = { kind: 'file', files, ...(cut ? { cut: true } : {}) };
      }
      return { summary: s, audience: 'status', level: 'primary' };
    }
    case 'mcpToolCall': {
      const s = base('mcp_tool', `${item.server}.${item.tool}`, itemStatus(item.status));
      s.inputSummary = clip(JSON.stringify(item.arguments ?? null));
      s.tool = { server: item.server, name: item.tool };
      if (item.error) s.result = preview(item.error.message, true);
      else if (item.result) s.result = preview(contentText(item.result.content), false);
      return { summary: s, audience: 'status', level: 'primary' };
    }
    case 'dynamicToolCall': {
      const s = base('tool', item.namespace ? `${item.namespace}.${item.tool}` : item.tool, itemStatus(item.status));
      s.inputSummary = clip(JSON.stringify(item.arguments ?? null));
      if (item.contentItems) s.result = preview(contentText(item.contentItems), item.success === false);
      return { summary: s, audience: 'status', level: 'primary' };
    }
    case 'collabAgentToolCall': {
      const s = base('subagent', clip(`${item.tool}${item.prompt ? `: ${item.prompt}` : ''}`), itemStatus(item.status));
      const updates = codexAgentUpdates(item);
      if (updates) s.detail = updates;
      return { summary: s, audience: 'status', level: 'primary' };
    }
    case 'subAgentActivity': {
      const s = base('subagent', clip(`${item.kind} ${item.agentPath}`), 'completed');
      s.detail = codexAgentUpdates(item) ?? {
        kind: 'subagent', agentId: item.agentThreadId, agentType: clip(item.agentPath.split('/').pop() || 'spawned agent', 80),
        background: true, run: 'running', ...(item.model ? { model: item.model } : {}),
      };
      return { summary: s, audience: 'status', level: 'detail' };
    }
    case 'webSearch':
      return { summary: base('web_search', clip(item.query || 'Web search'), 'completed'), audience: 'status', level: 'primary' };
    case 'imageView':
      return { summary: base('tool', clip(`View image ${item.path}`), 'completed'), audience: 'status', level: 'detail' };
    case 'imageGeneration':
      return { summary: base('tool', 'Generate image', 'completed'), audience: 'status', level: 'detail' };
    case 'contextCompaction':
      return { summary: base('compaction', 'Compacting context', 'completed'), audience: 'status', level: 'detail' };
    case 'hookPrompt':
      return { summary: base('hook', 'Hook prompt', 'completed'), audience: 'internal', level: 'debug' };
    case 'userMessage':
      return {
        summary: { ...base('user_message', clip(item.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join(' ')), 'completed') },
        audience: 'status',
        level: 'detail',
      };
    default:
      // plan, functionCallOutput, sleep, review mode markers…
      return undefined;
  }
}

/**
 * Started items report `running`; Codex completes one-shot items (agent message,
 * reasoning, web search…) only in `item/completed`, so the started copy is forced
 * to running and the completed copy keeps the item's own status (never running).
 */
export function asStarted(s: ItemSummary): ItemSummary {
  const { result: _r, ...rest } = s;
  return { ...rest, status: 'running' };
}

export function asCompleted(s: ItemSummary): ItemSummary {
  return s.status === 'running' ? { ...s, status: 'completed' } : s;
}

function contentText(content: unknown[]): string {
  return content
    .map((c) => {
      if (c && typeof c === 'object' && 'text' in c && typeof (c as { text: unknown }).text === 'string') return (c as { text: string }).text;
      return JSON.stringify(c);
    })
    .join('\n');
}

export function phaseAudience(phase: string | null | undefined): Audience {
  // Providers do not always set phase; unknown is treated as the answer (legacy behaviour).
  // `partial_answer` (codex-cli 0.171: stable answer text that more output may follow) is answer
  // text too; as with several unphased messages, the turn's last answer item is its final text.
  return phase === 'commentary' ? 'commentary' : 'answer';
}

// ---- Turn / plan / diff -------------------------------------------------------

/** A status this adapter does not know (a newer codex) is `ambiguous`: how the turn ended is unknown (HC-9). */
export function turnStatus(s: TurnStatus): BodyOf<'turn.completed'>['status'] {
  return s === 'completed' || s === 'failed' || s === 'interrupted' ? s : 'ambiguous';
}

const RETRYABLE = new Set([
  'serverOverloaded',
  'rateLimitExceeded',
  'internalServerError',
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
  'flexUnavailable',
]);

export function errorCode(info: CodexErrorInfo | null | undefined): string {
  if (!info) return 'other';
  return typeof info === 'string' ? info : (Object.keys(info)[0] ?? 'other');
}

/** Codex's errors that are a limit of the turn (`TurnEnd.limit`) or a refusal by the model's provider (`declined`). */
const LIMIT_ERRORS: Record<string, NonNullable<TurnEnd['limit']>> = { contextWindowExceeded: 'context', sessionBudgetExceeded: 'budget' };
const DECLINED_ERRORS = new Set(['cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation']);

/**
 * Why a turn ended, from what Codex reported for it (`turn/completed`: its status and error info;
 * INVARIANTS HC-11). A status this adapter does not know (`ambiguous`) says nothing. Codex does not say
 * who interrupted a turn: the lane names who asked.
 */
export function turnEnd(status: BodyOf<'turn.completed'>['status'], error?: BodyOf<'turn.completed'>['error']): TurnEnd | undefined {
  if (status === 'completed') return { reason: 'finished' };
  if (status === 'interrupted') return { reason: 'interrupted' };
  if (status !== 'failed') return undefined;
  const limit = error ? LIMIT_ERRORS[error.code] : undefined;
  if (limit) return { reason: 'limit', limit };
  if (error && DECLINED_ERRORS.has(error.code)) return { reason: 'declined' };
  return { reason: 'failed' };
}

export function turnError(e: TurnError): NonNullable<BodyOf<'turn.completed'>['error']> {
  const code = errorCode(e.codexErrorInfo);
  return { code, retryable: RETRYABLE.has(code), message: e.additionalDetails ? `${e.message}\n${e.additionalDetails}` : e.message };
}

export function planSteps(plan: TurnPlanStep[]): BodyOf<'plan.updated'>['steps'] {
  return plan.map((p) => ({ text: p.step, status: p.status === 'inProgress' ? 'in_progress' : p.status }));
}

/** Per-file +/- counts from the aggregated unified diff in `turn/diff/updated`. */
export function diffStats(diff: string): BodyOf<'diff.updated'>['files'] {
  const files: BodyOf<'diff.updated'>['files'] = [];
  let cur: (typeof files)[number] | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      cur = { path: m?.[2] ?? line.slice(11), added: 0, removed: 0 };
      files.push(cur);
      continue;
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      if (!cur) {
        // diff without `diff --git` headers
        if (line.startsWith('+++ ')) {
          cur = { path: line.slice(4).replace(/^b\//, ''), added: 0, removed: 0 };
          files.push(cur);
        }
      } else if (line.startsWith('+++ ') && line !== '+++ /dev/null') cur.path = line.slice(4).replace(/^b\//, '');
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.removed++;
  }
  return files;
}

// ---- Profiles -------------------------------------------------------------------

/** Deployment mapping from an agents-io permission profile name to Codex settings. */
export interface CodexProfile {
  approvalPolicy?: AskForApproval;
  approvalsReviewer?: ApprovalsReviewer;
  /** Thread-level sandbox mode (thread/start, thread/resume). */
  sandbox?: SandboxMode;
  /** Full turn-level policy; when set it is sent on turn/start instead of one derived from `sandbox`. */
  sandboxPolicy?: SandboxPolicy;
}

export const DEFAULT_PROFILES: Record<string, CodexProfile> = {
  // The owner's turns: YOLO, as `codex --yolo` and Claude Code's bypassPermissions (no sandbox, so network and the whole disk).
  bypass: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};

/** Profiles not configured and not built in: ask before leaving the sandbox. */
export const FALLBACK_PROFILE: CodexProfile = { approvalPolicy: 'on-request', sandbox: 'workspace-write' };

export function resolveProfile(name: string, profiles: Record<string, CodexProfile> | undefined): CodexProfile {
  return profiles?.[name] ?? DEFAULT_PROFILES[name] ?? FALLBACK_PROFILE;
}

export function sandboxModeOf(p: CodexProfile): SandboxMode | undefined {
  if (p.sandbox) return p.sandbox;
  switch (p.sandboxPolicy?.type) {
    case 'dangerFullAccess':
      return 'danger-full-access';
    case 'readOnly':
      return 'read-only';
    case 'workspaceWrite':
      return 'workspace-write';
    default:
      return undefined;
  }
}

export function sandboxPolicyOf(p: CodexProfile): SandboxPolicy | undefined {
  if (p.sandboxPolicy) return p.sandboxPolicy;
  switch (p.sandbox) {
    case 'danger-full-access':
      return { type: 'dangerFullAccess' };
    case 'read-only':
      return { type: 'readOnly', networkAccess: false };
    case 'workspace-write':
      return { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    default:
      return undefined;
  }
}

/**
 * Extract structured `DiffFilePatch[]` from Codex `fileChange` `FileUpdateChange[]`
 * (feature `session.item.diff`, SI-9). Handles both unified diff and apply_patch formats.
 */
export function extractCodexFilePatches(changes: ReadonlyArray<FileUpdateChange>): DiffFilePatch[] {
  const out: DiffFilePatch[] = [];
  for (const c of changes) {
    if (!c?.path) continue;
    const isMove = c.kind.type === 'update' && Boolean(c.kind.move_path);
    const op: DiffPatchOp =
      c.kind.type === 'add' ? 'create' : c.kind.type === 'delete' ? 'delete' : isMove ? 'move' : 'edit';
    const targetPath = isMove && c.kind.type === 'update' && c.kind.move_path ? c.kind.move_path : c.path;
    const parsed = c.diff ? parseApplyPatch(c.diff, targetPath, op) : [];
    if (parsed.length > 0) {
      for (const p of parsed) {
        out.push({
          ...p,
          path: p.path || targetPath,
          op: isMove ? 'move' : p.op || op,
          ...(isMove ? { fromPath: p.fromPath || c.path } : {}),
        });
      }
    } else if (isMove) {
      out.push({ path: targetPath, op: 'move', fromPath: c.path, hunks: [] });
    }
  }
  return out;
}
