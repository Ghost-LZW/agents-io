import { isAbsolute, relative } from 'node:path';
import {
  commandExecution,
  contentToCreateHunks,
  diffLinesToHunks,
  structuredPatchToHunks,
  type BodyOf,
  type DiffFilePatch,
  type DiffHunk,
  type ItemDetail,
  type ItemSummary,
} from '@agents-io/protocol';
import { workflowMeta } from './subagent.js';

type ItemType = ItemSummary['type'];

const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const SUBAGENT_TOOLS = new Set(['Agent', 'Task', 'Workflow']);
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** Switching plan mode on or off: no side effect of its own (the plan is approved, not run). */
const PLAN_TOOLS = new Set(['EnterPlanMode', 'ExitPlanMode']);
/** Tools that ask the human something instead of doing something. */
export const QUESTION_TOOLS = new Set(['AskUserQuestion']);

/** Only an actual background job id proves the shell call left work behind. */
export function claudeExecution(tool: string, result: unknown, isError: boolean): ItemSummary['execution'] {
  if (!SHELL_TOOLS.has(tool) || !result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  const job = r.backgroundTaskId ?? r.background_task_id;
  const value: NonNullable<ItemSummary['execution']> = commandExecution(r) ?? {};
  if (typeof job === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(job) && !isError && value.exitCode === undefined) {
    value.background = true;
    value.jobId = job;
    value.run = 'running';
  }
  return Object.keys(value).length ? value : undefined;
}

export function itemType(tool: string): ItemType {
  if (SHELL_TOOLS.has(tool)) return 'command';
  if (FILE_TOOLS.has(tool)) return 'file_change';
  if (SUBAGENT_TOOLS.has(tool)) return 'subagent';
  if (NETWORK_TOOLS.has(tool)) return 'web_search';
  if (tool.startsWith('mcp__')) return 'mcp_tool';
  return 'tool';
}

/** The first `n` UTF-16 units of `s`, one fewer when the cut would split a surrogate pair (an emoji). */
export function cutWhole(s: string, n: number): string {
  const t = s.slice(0, Math.max(0, n));
  return /[\ud800-\udbff]$/.test(t) ? t.slice(0, -1) : t;
}

export function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? cutWhole(t, max - 1) + '…' : t;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** A short, human-readable summary of a tool's input. */
export function inputSummary(tool: string, input: unknown, max = 120): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  if (tool === 'ExitPlanMode') {
    const plan = str(i.plan);
    return plan ? oneLine(planHeading(plan) ?? plan, max) : undefined;
  }
  if (tool === 'Workflow') {
    const m = workflowMeta(i.script);
    const said = m.description ?? m.name;
    return said ? oneLine(said, max) : undefined;
  }
  const pick =
    str(i.command) ??
    str(i.file_path) ??
    str(i.notebook_path) ??
    str(i.url) ??
    str(i.query) ??
    str(i.pattern) ??
    str(i.description) ??
    str(i.prompt) ??
    str(i.path);
  if (pick) return oneLine(pick, max);
  if (tool === 'TodoWrite' && Array.isArray(i.todos)) return `${i.todos.length} todos`;
  if (QUESTION_TOOLS.has(tool) && Array.isArray(i.questions)) {
    const q = i.questions[0] as { question?: unknown } | undefined;
    if (str(q?.question)) return oneLine(q!.question as string, max);
  }
  const json = JSON.stringify(input);
  return json && json !== '{}' ? oneLine(json, max) : undefined;
}

/** `mcp__server__tool` → `{ server, name }` (docs/HOSTS.md §4.4); built-ins: undefined. */
export function mcpTool(tool: string): { server: string; name: string } | undefined {
  if (!tool.startsWith('mcp__')) return undefined;
  const [, server, ...rest] = tool.split('__');
  return { server: server!, name: rest.join('__') };
}

/** `mcp__server__tool` → `server.tool`; built-ins unchanged. */
export function toolLabel(tool: string): string {
  const m = mcpTool(tool);
  return m ? `${m.server}.${m.name}` : tool;
}

export function itemTitle(tool: string, input: unknown): string {
  if (tool === 'ExitPlanMode') return planTitle(input);
  if (tool === 'Workflow') {
    const m = workflowMeta((input as Record<string, unknown> | undefined)?.script);
    return m.name ? `Workflow: ${oneLine(m.name, 80)}` : 'Workflow';
  }
  const s = inputSummary(tool, input, 80);
  // A subagent says which kind of agent it is: `Agent(general-purpose): <description>`.
  const kind = SUBAGENT_TOOLS.has(tool) ? str((input as Record<string, unknown> | undefined)?.subagent_type) : undefined;
  const label = kind ? `${toolLabel(tool)}(${oneLine(kind, 40)})` : toolLabel(tool);
  return s ? `${label}: ${s}` : label;
}

/** The first markdown heading of a plan. */
function planHeading(plan: string): string | undefined {
  return plan.match(/^#{1,6}[ \t]+(.+)$/m)?.[1]?.trim() || undefined;
}

/** ExitPlanMode's title: the plan's first heading (its input is one markdown string, not a command). */
export function planTitle(input: unknown): string {
  const plan = str((input as Record<string, unknown> | undefined)?.plan);
  const h = plan && planHeading(plan);
  if (!h) return 'Plan ready for approval';
  return oneLine(/^plan\b/i.test(h) ? h : `Plan: ${h}`, 200);
}

/** Input fields that hold a path (written relative to the working directory when inside it). */
const PATH_FIELDS = new Set(['file_path', 'notebook_path', 'path']);

/** Caps of an approval card's `inputPreview` (chars): one field of a tool's input, and a whole plan. */
export const PREVIEW_FIELD_MAX = 4096;
export const PREVIEW_PLAN_MAX = 32 * 1024;

function clip(s: string, max: number): string {
  return s.length > max ? cutWhole(s, max - 1) + '…' : s;
}

/** `text` as diff lines (`+` / `-` before each), within `max` chars; lines past it are counted, not shown. */
function diffLines(mark: '+' | '-', text: string, max: number): string {
  const lines = text.replace(/\n$/, '').split('\n');
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const l = `${mark}${line}`;
    if (used + l.length > max) {
      if (!out.length) out.push(clip(l, max));
      break;
    }
    out.push(l);
    used += l.length + 1;
  }
  const rest = lines.length - out.length;
  if (rest > 0) out.push(`… ${rest} more line${rest === 1 ? '' : 's'}`);
  return out.join('\n');
}

/** An edit as a small `-old` / `+new` diff, each side within half of `max`. */
function editDiff(oldText: unknown, newText: unknown, max: number): string {
  const o = typeof oldText === 'string' ? oldText : '';
  const n = typeof newText === 'string' ? newText : '';
  return [o ? diffLines('-', o, max / 2) : '', n ? diffLines('+', n, max / 2) : ''].filter(Boolean).join('\n');
}

/**
 * What an approval card shows of the call it asks about (`request.opened.inputPreview`): what is
 * approved, not only its name. A command whole (and what it says it does), a write's path and the
 * head of its content, an edit as a small diff, a plan as written (ExitPlanMode); other tools their
 * input fields, one line each. Each field within `PREVIEW_FIELD_MAX` (a plan `PREVIEW_PLAN_MAX`).
 * A path inside `cwd` is written relative to it, as a result's preview and `diff.updated` write it.
 * A question has none: the card's `questions` are what is asked.
 */
export function approvalPreview(tool: string, input: unknown, cwd?: string): string | undefined {
  if (!input || typeof input !== 'object' || QUESTION_TOOLS.has(tool)) return undefined;
  const i = input as Record<string, unknown>;
  const F = PREVIEW_FIELD_MAX;
  const named = str(i.file_path) ?? str(i.notebook_path);
  const path = named && displayPath(named, cwd);
  if (tool === 'ExitPlanMode') return str(i.plan) ? clip(i.plan as string, PREVIEW_PLAN_MAX) : undefined;
  if (SHELL_TOOLS.has(tool) && str(i.command)) {
    const what = str(i.description);
    return [clip(i.command as string, F), what ? `# ${oneLine(what, 200)}` : ''].filter(Boolean).join('\n');
  }
  if (tool === 'Write' && path) {
    const content = typeof i.content === 'string' ? i.content : '';
    return `${path}\n${content ? diffLines('+', content, F) : '(empty file)'}`;
  }
  if (tool === 'Edit' && path) {
    const d = editDiff(i.old_string, i.new_string, F);
    const head = `${path}${i.replace_all === true ? ' (every occurrence)' : ''}`;
    return d ? `${head}\n${d}` : head;
  }
  if (tool === 'MultiEdit' && path && Array.isArray(i.edits)) {
    const edits = i.edits as Array<Record<string, unknown>>;
    const each = Math.max(256, F / Math.max(1, edits.length));
    return clip(`${path}\n${edits.map((e) => editDiff(e.old_string, e.new_string, each)).join('\n@@\n')}`, F);
  }
  if (tool === 'NotebookEdit' && path) {
    const mode = str(i.edit_mode) ?? 'replace';
    const cell = str(i.cell_id);
    const head = `${path} (${mode} cell${cell ? ` ${cell}` : ''})`;
    return mode === 'delete' || !str(i.new_source) ? head : `${head}\n${diffLines('+', i.new_source as string, F)}`;
  }
  const lines = Object.entries(i)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${oneLine(typeof v === 'string' ? (PATH_FIELDS.has(k) ? displayPath(v, cwd) : v) : (JSON.stringify(v) ?? ''), 400)}`);
  return lines.length ? clip(lines.join('\n'), F) : undefined;
}

/** Risk flags from the tool name (and, for shells, an obvious elevation marker). */
export function riskOf(tool: string, input: unknown, blockedPath?: string): BodyOf<'request.opened'>['risk'] {
  const risk: BodyOf<'request.opened'>['risk'] = {};
  if (SHELL_TOOLS.has(tool)) {
    risk.writes = true;
    risk.elevated = true;
    const cmd = str((input as Record<string, unknown> | undefined)?.command) ?? '';
    if (/(^|[\s;&|(])(curl|wget|ssh|scp|rsync|git\s+(push|pull|fetch|clone)|npm\s+(publish|install)|pnpm\s+(publish|install|add))\b/.test(cmd))
      risk.network = true;
  } else if (FILE_TOOLS.has(tool)) risk.writes = true;
  else if (NETWORK_TOOLS.has(tool)) risk.network = true;
  else if (tool.startsWith('mcp__')) risk.network = true;
  else if (!READ_TOOLS.has(tool) && !QUESTION_TOOLS.has(tool) && !SUBAGENT_TOOLS.has(tool) && !PLAN_TOOLS.has(tool)) risk.writes = true;
  if (blockedPath) risk.elevated = true;
  return risk;
}

/** Flattens a tool_result `content` into text. */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content
    .map((c: { type?: string; text?: string }) => (c?.type === 'text' ? (c.text ?? '') : c?.type ? `[${c.type}]` : ''))
    .join('\n');
}

/** `path` relative to `cwd` when it is inside it (as a diff names it), else as given. */
export function displayPath(path: string, cwd?: string): string {
  if (!cwd || !isAbsolute(path)) return path;
  const r = relative(cwd, path);
  return r && r !== '..' && !r.startsWith('../') && !isAbsolute(r) ? r : path;
}

const lineCount = (s: string) => (s ? s.replace(/\n$/, '').split('\n').length : 0);

const PATH_MAX = 1024;
const clipPath = (p: string) => (p.length > PATH_MAX ? p.slice(0, PATH_MAX) : p);

/**
 * Count added and removed lines between `oldText` and `newText`, stripping shared prefix/suffix
 * lines first so unchanged context lines are not double-counted.
 */
export function countLineDiff(oldText: string, newText: string): { added: number; removed: number } {
  if (oldText === newText) return { added: 0, removed: 0 };
  const a = oldText ? oldText.replace(/\n$/, '').split('\n') : [];
  const b = newText ? newText.replace(/\n$/, '').split('\n') : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const remA = a.slice(start, endA + 1);
  const remB = b.slice(start, endB + 1);
  if (!remA.length || !remB.length) return { added: remB.length, removed: remA.length };
  // Use exact LCS for moderate hunks; multiset fallback for very large blocks.
  if (remA.length * remB.length <= 250_000) {
    const n = remB.length;
    let prev = new Uint32Array(n + 1);
    let curr = new Uint32Array(n + 1);
    for (let i = 1; i <= remA.length; i++) {
      for (let j = 1; j <= n; j++) {
        curr[j] = remA[i - 1] === remB[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
      curr.fill(0);
    }
    const lcs = prev[n]!;
    return { added: remB.length - lcs, removed: remA.length - lcs };
  }
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = count(remA);
  const cb = count(remB);
  let added = 0;
  let removed = 0;
  for (const [l, k] of cb) added += Math.max(0, k - (ca.get(l) ?? 0));
  for (const [l, k] of ca) removed += Math.max(0, k - (cb.get(l) ?? 0));
  return { added, removed };
}

/**
 * File-change path, op, and +/- counts for Claude Code file tools (`Edit`, `Write`, `MultiEdit`,
 * `NotebookEdit`): prefers `tool_use_result` (`structuredPatch` / `type: 'create'`), falling back
 * to `old_string`/`new_string`, `edits[]`, `content`, or `new_source` from the tool input.
 */
export function fileChangeCounts(
  tool: string,
  input: unknown,
  structured: unknown,
): { path: string; op: 'create' | 'edit'; added?: number; removed?: number } | undefined {
  if (!FILE_TOOLS.has(tool)) return undefined;
  const c = fileChange(input, structured);
  if (c) return { path: c.path, op: c.created ? 'create' : 'edit', added: c.added, removed: c.removed };
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined;
  const r = structured && typeof structured === 'object' ? (structured as Record<string, unknown>) : undefined;
  const path = str(r?.filePath) ?? str(i?.file_path) ?? str(i?.notebook_path);
  if (!path) return undefined;
  if (tool === 'Write') {
    // Only emit Write line counts when `fileChange` confirmed creation or a structured patch above;
    // without `tool_use_result`, Write may overwrite an existing file of unknown line count.
    const op: 'create' | 'edit' = r?.type === 'create' ? 'create' : 'edit';
    return { path, op };
  }
  if (tool === 'Edit') {
    if (typeof i?.old_string === 'string' && typeof i?.new_string === 'string') {
      const { added, removed } = countLineDiff(i.old_string, i.new_string);
      return { path, op: 'edit', added, removed };
    }
    return { path, op: 'edit' };
  }
  if (tool === 'MultiEdit') {
    if (Array.isArray(i?.edits)) {
      let added = 0;
      let removed = 0;
      let any = false;
      for (const e of i.edits as Array<Record<string, unknown>>) {
        if (typeof e?.old_string === 'string' && typeof e?.new_string === 'string') {
          const d = countLineDiff(e.old_string, e.new_string);
          added += d.added;
          removed += d.removed;
          any = true;
        }
      }
      if (any) return { path, op: 'edit', added, removed };
    }
    return { path, op: 'edit' };
  }
  if (tool === 'NotebookEdit') {
    const mode = str(i?.edit_mode) ?? 'replace';
    const src = typeof i?.new_source === 'string' ? i.new_source : undefined;
    if (mode === 'insert' && src !== undefined) return { path, op: 'edit', added: lineCount(src), removed: 0 };
    if (mode === 'replace' && src !== undefined) return { path, op: 'edit', added: lineCount(src) };
    return { path, op: 'edit' };
  }
  return { path, op: 'edit' };
}

/**
 * Structured `ItemDetail` (`file` or `read`) for a Claude Code tool call (docs/design/session-info
 * §4.2, §5.1). Pass `includeCounts: false` on `item.started` or failed completions.
 */
export function itemDetail(
  tool: string,
  input: unknown,
  structured: unknown,
  cwd?: string,
  includeCounts = true,
): ItemDetail | undefined {
  if (FILE_TOOLS.has(tool)) {
    const c = fileChangeCounts(tool, input, includeCounts ? structured : undefined);
    if (!c) return undefined;
    return {
      kind: 'file',
      files: [
        {
          path: clipPath(displayPath(c.path, cwd)),
          op: c.op,
          ...(includeCounts && c.added !== undefined ? { added: c.added } : {}),
          ...(includeCounts && c.removed !== undefined ? { removed: c.removed } : {}),
        },
      ],
    };
  }
  if (READ_TOOLS.has(tool)) {
    const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined;
    if (!i) return undefined;
    if (tool === 'Read' || tool === 'NotebookRead') {
      const p = str(i.file_path) ?? str(i.notebook_path) ?? str(i.path);
      if (!p) return undefined;
      return { kind: 'read', files: [{ path: clipPath(displayPath(p, cwd)), op: 'read' }] };
    }
    if (tool === 'LS') {
      const p = str(i.path);
      if (!p) return undefined;
      return { kind: 'read', files: [{ path: clipPath(displayPath(p, cwd)), op: 'list' }] };
    }
    // Glob / Grep: only emit a read entry when an actual path/directory was given (never treat a regex/glob pattern as a filename).
    const p = str(i.path);
    if (!p) return undefined;
    return { kind: 'read', files: [{ path: clipPath(displayPath(p, cwd)), op: 'search' }] };
  }
  return undefined;
}

/**
 * A file change's path and +/- line counts, from Claude Code's `tool_use_result` (`type: "create"`
 * with the content; else its `structuredPatch` hunks). Never from `originalFile`. Undefined when the
 * result does not say (a subagent's calls carry none; NotebookEdit has no patch).
 */
export function fileChange(input: unknown, structured: unknown): { path: string; created: boolean; added: number; removed: number } | undefined {
  if (!structured || typeof structured !== 'object') return undefined;
  const r = structured as Record<string, unknown>;
  const path = str(r.filePath) ?? str((input as Record<string, unknown> | undefined)?.file_path);
  if (!path) return undefined;
  if (r.type === 'create' && typeof r.content === 'string') return { path, created: true, added: lineCount(r.content), removed: 0 };
  if (!Array.isArray(r.structuredPatch)) return undefined;
  let added = 0;
  let removed = 0;
  for (const h of r.structuredPatch as Array<{ lines?: unknown } | null>) {
    const lines = h?.lines;
    for (const l of Array.isArray(lines) ? lines : []) {
      if (typeof l !== 'string') continue;
      if (l.startsWith('+')) added++;
      else if (l.startsWith('-')) removed++;
    }
  }
  return { path, created: false, added, removed };
}

/**
 * Extract structured `DiffFilePatch` hunks for a completed Claude Code file-change tool call
 * (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`), preferring `tool_use_result.structuredPatch`
 * / `type: 'create'` `content`, and falling back to tool input strings (`old_string`/`new_string`,
 * `edits[]`, `content`, `new_source`). Returns `undefined` when the harness kept no content.
 */
export function extractClaudeFilePatch(tool: string, input: unknown, structured: unknown): DiffFilePatch | undefined {
  if (!FILE_TOOLS.has(tool)) return undefined;
  const r = structured && typeof structured === 'object' ? (structured as Record<string, unknown>) : undefined;
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined;
  const path = str(r?.filePath) ?? str(i?.file_path) ?? str(i?.notebook_path);
  if (!path) return undefined;

  if (r && r.type === 'create' && typeof r.content === 'string') {
    const { hunks, added, removed } = contentToCreateHunks(r.content, 'create');
    return { path, op: 'create', added, removed, hunks };
  }
  if (r && Array.isArray(r.structuredPatch) && r.structuredPatch.length > 0) {
    const { hunks, added, removed } = structuredPatchToHunks(
      r.structuredPatch as Array<{ oldStart?: number; oldLines?: number; newStart?: number; newLines?: number; lines?: string[] }>,
    );
    if (hunks.length > 0) {
      return { path, op: r.type === 'create' ? 'create' : 'edit', added, removed, hunks };
    }
  }
  if (tool === 'Edit' && typeof i?.old_string === 'string' && typeof i?.new_string === 'string') {
    const { hunks, added, removed } = diffLinesToHunks(i.old_string, i.new_string);
    return { path, op: 'edit', added, removed, hunks };
  }
  if (tool === 'MultiEdit' && Array.isArray(i?.edits)) {
    const allHunks: DiffHunk[] = [];
    let added = 0;
    let removed = 0;
    for (const e of i.edits as Array<Record<string, unknown>>) {
      if (typeof e?.old_string === 'string' && typeof e?.new_string === 'string') {
        const d = diffLinesToHunks(e.old_string, e.new_string);
        allHunks.push(...d.hunks);
        added += d.added;
        removed += d.removed;
      }
    }
    if (allHunks.length > 0) return { path, op: 'edit', added, removed, hunks: allHunks };
  }
  if (tool === 'Write' && typeof i?.content === 'string') {
    const { hunks, added, removed } = contentToCreateHunks(i.content, 'create');
    return { path, op: r?.type === 'create' ? 'create' : 'edit', added, removed, hunks };
  }
  if (tool === 'NotebookEdit' && typeof i?.new_source === 'string') {
    const mode = str(i.edit_mode) ?? 'replace';
    const { hunks, added, removed } = contentToCreateHunks(i.new_source, mode === 'delete' ? 'delete' : 'create');
    return { path, op: 'edit', added, removed, hunks };
  }
  return undefined;
}

const TOOLS_USED = /^\s*<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>\s*/;
/** `cat -n` style line numbers Read puts before each line (`   12\t…`, older `   12→…`). */
const LINE_NUMBER = /^ *\d+(?:\t|→)/;

/**
 * The text of a finished tool call's `result.preview`: for a person, not the receipt the model gets.
 * `structured` is the call's `tool_use_result` (absent on a subagent's own calls): a file change is
 * summed up from it (`created poem.txt (+4)`, `poem.txt +1 −1`), ToolSearch names what it loaded
 * (never its diagnostics: local server names, error pages), Read shows the file without line numbers,
 * a subagent its report without the wrappers the model reads it in. Errors stay as they are.
 */
export function resultPreviewText(tool: string, input: unknown, content: unknown, structured: unknown, isError: boolean, cwd?: string): string {
  const text = resultText(content);
  if (isError) return text;
  if (tool === 'EnterPlanMode') return 'Plan mode on';
  if (tool === 'ExitPlanMode') return 'Plan approved';
  if (tool === 'ToolSearch') {
    const matches = (structured as { matches?: unknown } | undefined)?.matches;
    const names = Array.isArray(matches)
      ? matches.filter((n): n is string => typeof n === 'string')
      : Array.isArray(content)
        ? content.map((c: { type?: unknown; tool_name?: unknown }) => (c?.type === 'tool_reference' && typeof c.tool_name === 'string' ? c.tool_name : '')).filter(Boolean)
        : [];
    return names.length ? `loaded: ${names.join(', ')}` : 'no matching tools';
  }
  if (tool === 'Read') {
    const file = (structured as { file?: { content?: unknown } } | undefined)?.file;
    if (typeof file?.content === 'string') return file.content.trimEnd();
    const lines = text.split('\n');
    return LINE_NUMBER.test(lines[0] ?? '') ? lines.map((l) => l.replace(LINE_NUMBER, '')).join('\n').trimEnd() : text;
  }
  if (SUBAGENT_TOOLS.has(tool)) {
    const report = (structured as { content?: unknown } | undefined)?.content;
    const parts = Array.isArray(report)
      ? report
          .filter((c: { type?: unknown; text?: unknown }) => c?.type === 'text' && typeof c.text === 'string')
          .map((c: { text: string }) => c.text.replace(TOOLS_USED, '').trim())
          .filter(Boolean)
      : [];
    return parts.length ? parts.join('\n\n') : text.replace(TOOLS_USED, '');
  }
  if (FILE_TOOLS.has(tool)) {
    const c = fileChange(input, structured);
    const i = (input ?? {}) as Record<string, unknown>;
    const path = c?.path ?? str(i.file_path) ?? str(i.notebook_path);
    if (!path) return text;
    const p = displayPath(path, cwd);
    if (!c) return `${tool === 'Write' ? 'wrote' : 'edited'} ${p}`;
    return c.created ? `created ${p} (+${c.added})` : `${p} +${c.added} −${c.removed}`;
  }
  return text;
}

export function preview(text: string, max: number): { preview: string; truncated: boolean } {
  return text.length > max ? { preview: cutWhole(text, max - 1) + '…', truncated: true } : { preview: text, truncated: false };
}

/** TodoWrite input → plan steps, or undefined if it is not a todo list. */
export function planSteps(tool: string, input: unknown): BodyOf<'plan.updated'>['steps'] | undefined {
  if (tool !== 'TodoWrite') return undefined;
  const todos = (input as { todos?: unknown } | undefined)?.todos;
  if (!Array.isArray(todos)) return undefined;
  return todos.map((t: { content?: unknown; status?: unknown }) => ({
    text: typeof t.content === 'string' ? t.content : JSON.stringify(t),
    status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending',
  }));
}
