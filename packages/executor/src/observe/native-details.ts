import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ITEM_FULL_LIMITS,
  WORKSPACE_LIMITS,
  contentToCreateHunks,
  diffLinesToHunks,
  normalizeScopedRecordPath,
  parseApplyPatch,
  type DiffFilePatch,
  type NativeItemDiffResult,
  type NativeItemFull,
} from '@agents-io/protocol';
import { fileKeyOf } from './discover.js';
import { openCodeStore, sqlStore, type NativeKind } from './native-kind.js';
import { dbSession, parsed, readPart, validSession } from './native-history.js';
import { geminiOutput } from './gemini-jobs.js';
import { openCodeRows } from './native-opencode.js';
import {
  digest,
  fileTool,
  listOf,
  journalRows,
  nativeInput,
  nativeItemId,
  nativePath,
  RecordDecoder,
  stringOf,
  type NativeRecord,
} from './native-records.js';

type Query = { nativeId?: string; itemId?: string; path?: string; cwd?: string };

/** Preserve byte positions across CRLF, multibyte text and stream boundaries. The hot tail
 * uses these same offsets as ids when the provider has no persistent message id. */
async function* fileRows(kind: NativeKind, path: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const { maxScanBytes, maxLineBytes } = ITEM_FULL_LIMITS;
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.size === 0) return;
    const decoder = new RecordDecoder(kind);
    if (path.endsWith('.json')) {
      if (st.size > maxLineBytes) return;
      const buf = Buffer.allocUnsafe(st.size);
      const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
      const doc = parsed(buf.toString('utf8', 0, bytesRead));
      for (const [i, msg] of listOf(doc?.messages ?? doc?.history).entries()) yield* decoder.decode(msg, 'i' + i);
      return;
    }
    // Favor the same recent portion as the live observer for very large transcripts.
    const start = Math.max(0, st.size - maxScanBytes);
    let at = start,
      rowStart = start,
      skip = start > 0;
    let chunks: Buffer[] = [];
    const stream = fd.createReadStream({ autoClose: false, start, end: st.size - 1, highWaterMark: 256 * 1024 });
    for await (const buf of stream as AsyncIterable<Buffer>) {
      let i = 0;
      while (i < buf.length) {
        const lf = buf.indexOf(10, i);
        const end = lf < 0 ? buf.length : lf;
        if (at + end - rowStart > maxLineBytes) skip = true;
        if (!skip) chunks.push(buf.subarray(i, end));
        if (lf < 0) break;
        if (!skip) {
          const v = parsed((chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)).toString('utf8'));
          if (v) yield* decoder.decode(v, 'b' + rowStart);
        }
        rowStart = at + lf + 1;
        i = lf + 1;
        skip = false;
        chunks = [];
      }
      at += buf.length;
    }
    if (!skip && chunks.length) {
      const v = parsed(Buffer.concat(chunks).toString('utf8'));
      if (v) yield* decoder.decode(v, 'b' + rowStart);
    }
  } finally {
    await fd.close();
  }
}

/** Gemini records the child id on its parent call. The child file contains
 * internal setup and recovery prompts. Only the actual delegated brief, tools,
 * replies and final report belong in this conversation. */
function geminiHeader(path: string) {
  try {
    return parsed(readPart(path, 16384).split('\n', 1)[0]);
  } catch {
    return undefined;
  }
}

async function* geminiChildren(path: string, session: string, launch: NativeRecord, budget: { bytes: number }): AsyncGenerator<NativeRecord> {
  if (!validSession(session) || !launch.call || !validSession(launch.agent) || budget.bytes <= 0) return;
  const parent = geminiHeader(path);
  if (parent?.sessionId !== session || parent.kind === 'subagent') return;
  const root = join(dirname(path), session);
  const target = join(root, launch.agent + '.jsonl');
  const meta = await lstat(root).catch(() => undefined);
  if (!meta?.isDirectory()) return;
  const stat = await lstat(target).catch(() => undefined);
  if (!stat?.isFile() || stat.size > budget.bytes) return;
  const child = geminiHeader(target);
  if (child?.kind !== 'subagent' || child.sessionId !== launch.agent || child.projectHash !== parent.projectHash) return;
  budget.bytes -= stat.size;
  const source = launch.call;
  const prompt = stringOf(launch.input?.prompt);
  if (prompt) yield { k: 'user', source, key: launch.agent + ':brief', ts: launch.ts, text: prompt };
  let last: string | undefined;
  for await (const r of fileRows('gemini', target)) {
    if (r.k !== 'tool' && r.k !== 'text') continue;
    if (r.k === 'tool' && r.name === 'complete_task') continue;
    if (r.k === 'text') last = r.text;
    yield { ...r, key: launch.agent + ':' + r.key, source };
  }
  if (launch.status === 'completed' && launch.text && launch.text !== last)
    yield { k: 'text', source, key: launch.agent + ':report', text: launch.text, ts: launch.ts };
}

export async function geminiChildRecords(path: string, itemId: string) {
  const session = geminiHeader(path)?.sessionId;
  if (!validSession(session)) return;
  const key = fileKeyOf(session, path);
  if (!itemId.startsWith('n:' + key + ':')) return;
  let launch: NativeRecord | undefined;
  for await (const r of fileRows('gemini', path)) {
    if (r.k === 'tool' && r.name === 'invoke_agent' && nativeItemId(key, r) === itemId) launch = r;
  }
  if (!launch) return;
  const rows = [launch];
  for await (const child of geminiChildren(path, session, launch, { bytes: ITEM_FULL_LIMITS.maxLineBytes })) rows.push(child);
  return { key, rows };
}

/** Resolve opaque item ids inside one bound record. For SQLite the session id is
 * part of the database locator; never visit sibling sessions or free-form file paths. */
async function* entries(kind: NativeKind, path: string, q: Query) {
  if (!q.nativeId || (sqlStore(kind) && dbSession(path) !== q.nativeId)) return;
  const fileKey = fileKeyOf(q.nativeId, path);
  if (q.itemId && !q.itemId.startsWith('n:' + fileKey + ':')) return;
  const rows = openCodeStore(kind)
    ? openCodeRows(path, 0, undefined, {
        match: (r) => nativeItemId(fileKey, r) === q.itemId,
        children: !!q.itemId,
      }).rows
    : sqlStore(kind)
      ? journalRows(kind, path, true)
      : fileRows(kind, path);
  let turnId: string | undefined;
  const children = new Map<string, { launch: NativeRecord; turnId?: string }>();
  let found = false;
  for await (const r of rows) {
    if (!r.source) {
      if (r.k === 'finish' && kind !== 'gemini') turnId = undefined;
      if ((r.k === 'user' && (!turnId || !r.untilIdle)) || (r.k === 'wake' && !turnId)) turnId = 'o:' + fileKey + ':' + digest(r.key);
    }
    if (r.k !== 'user' && r.k !== 'text' && r.k !== 'tool' && r.k !== 'job') continue;
    const itemId = nativeItemId(fileKey, r);
    if (q.itemId && q.itemId !== itemId) {
      if (kind === 'gemini' && r.name === 'invoke_agent' && r.agent) {
        children.set(itemId, { launch: r, turnId });
        if (children.size > 64) children.delete(children.keys().next().value!);
      }
      continue;
    }
    found = true;
    yield { itemId, turnId, r };
  }
  if (found || !q.itemId || !children.size) return;
  const budget = { bytes: ITEM_FULL_LIMITS.maxLineBytes };
  for (const child of Array.from(children.values()).reverse()) {
    for await (const r of geminiChildren(path, q.nativeId, child.launch, budget)) {
      if (nativeItemId(fileKey, r) !== q.itemId) continue;
      yield { itemId: q.itemId, turnId: child.turnId, r };
      found = true;
    }
    if (found) return;
  }
}

export async function readNativeFull(kind: NativeKind, path: string, q: Query & { itemId: string }): Promise<NativeItemFull> {
  const out: NativeItemFull = { found: false };
  for await (const { r } of entries(kind, path, q)) {
    out.found = true;
    if (r.k === 'user') out.input = r.text;
    else if (r.k === 'text') out.result = r.text;
    else {
      const input = nativeInput(r.input ?? {});
      if (input && (!out.input || !r.job)) out.input = input;
      // The launch acknowledgement is superseded by the command's later receipt.
      const live = kind === 'gemini' && r.pid ? geminiOutput(path, r, ITEM_FULL_LIMITS.maxLineBytes) : undefined;
      if (live?.text) out.result = live.text;
      else if (r.text !== undefined) out.result = r.text;
      else if (r.job && r.status !== 'running') delete out.result;
    }
  }
  return out;
}

function changeFiles(r: NativeRecord): DiffFilePatch[] {
  const args = r.input ?? {};
  const path = nativePath(args);
  const patch = r.diff || stringOf(args.patchText) || stringOf(args.patch) || stringOf(args.patch_text);
  const cap = WORKSPACE_LIMITS.maxTextFileBytes;
  if (patch && patch.length <= cap) {
    const files = parseApplyPatch(patch, path);
    if (files.length) return files;
  }
  if (!path) return [];
  const op = /^delete/i.test(r.name!) ? 'delete' : /^create/i.test(r.name!) ? 'create' : 'edit';
  const base: DiffFilePatch = { path, op, hunks: [] };
  if (patch.length > cap) return [{ ...base, oversized: true }];
  const edits = Array.isArray(args.edits) ? listOf(args.edits) : [args];
  for (const e of edits) {
    const before = e.old_string ?? e.oldString ?? e.oldText ?? e.old_text;
    const after = e.new_string ?? e.newString ?? e.newText ?? e.new_text;
    if (typeof before !== 'string' || typeof after !== 'string') continue;
    if (before.length + after.length > cap) return [{ path, op, hunks: [], oversized: true }];
    const diff = diffLinesToHunks(before, after);
    base.hunks.push(...diff.hunks);
    base.added = (base.added ?? 0) + diff.added;
    base.removed = (base.removed ?? 0) + diff.removed;
  }
  const content = args.content ?? args.file_text;
  if (!base.hunks.length && /^(?:write|write_file|create_file)$/i.test(r.name!) && typeof content === 'string') {
    if (content.length > cap) return [{ ...base, oversized: true }];
    return [{ ...base, ...contentToCreateHunks(content, 'create') }];
  }
  return [base];
}

export async function readNativeDiff(kind: NativeKind, path: string, q: Query): Promise<NativeItemDiffResult> {
  const calls = new Map<string, { r: NativeRecord; turnId?: string }>();
  const relative = (p: string) => {
    const scoped = normalizeScopedRecordPath(p, q.cwd);
    return scoped.inside ? scoped.path : (scoped.displayPath ?? p);
  };
  const want = q.path ? relative(q.path) : undefined;
  for await (const { itemId, turnId, r } of entries(kind, path, q)) {
    if (r.k !== 'tool' || (r.source && !q.itemId)) continue;
    const old = calls.get(itemId);
    if (!old && !fileTool(r.name ?? '')) continue;
    const input = old?.r.input && r.input ? { ...old.r.input, ...r.input } : (r.input ?? old?.r.input);
    const record = { ...old?.r, ...r, input, name: r.name || old?.r.name };
    // A path lookup only needs calls touching this file. A patch can span several.
    const p = nativePath(input ?? {});
    if (want !== undefined && p && relative(p) !== want && !/patch/i.test(record.name ?? '')) continue;
    calls.set(itemId, { r: record, turnId: old?.turnId ?? turnId });
  }
  const entriesForFile: NonNullable<NativeItemDiffResult['entries']> = [];
  for (const [itemId, { r, turnId }] of calls) {
    if (r.status !== 'completed' || r.declined || (r.exit !== undefined && r.exit !== 0)) continue;
    for (const patch of changeFiles(r)) {
      if (want !== undefined && relative(patch.path) !== want && (!patch.fromPath || relative(patch.fromPath) !== want)) continue;
      const available = patch.hunks.length > 0 || patch.op === 'move' || !!patch.oversized;
      entriesForFile.push({ itemId, turnId, ...(r.ts ? { ts: r.ts } : {}), available, patch, ...(!available ? { reason: 'no_content' as const } : {}) });
    }
  }
  const files = entriesForFile.map((e) => e.patch!);
  return {
    found: files.length > 0,
    files,
    ...(q.itemId ? { turnId: entriesForFile[0]?.turnId } : { entries: entriesForFile }),
    ...(!files.length ? { reason: 'not_found' as const } : !entriesForFile.some((e) => e.available) ? { reason: 'no_content' as const } : {}),
  };
}
