import { createReadStream, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { readClaudeItemDiffFile } from '@agents-io/harness-claude-code';
import { readCodexItemDiffFile } from '@agents-io/harness-codex';
import {
  contentToCreateHunks,
  diffLinesToHunks,
  normalizeScopedRecordPath,
  parseUnifiedDiff,
  type DiffFilePatch,
  type DiffHunk,
  type ItemDiffUnavailableReason,
  type NativeItemDiffResult,
} from '@agents-io/protocol';
import type { ObservedKind } from './bind.js';
import { nativeKind } from './native-kind.js';
import { readNativeDiff } from './native-details.js';
import { fileKeyOf } from './discover.js';
import { decodeAgyArg } from './parse-agy.js';

const MAX_AGY_SCAN_BYTES = 64 * 1024 * 1024;
const TRUNCATION_RE = /<truncated\s+\d+\s+bytes>/;

const AGY_WRITE_TOOLS = new Set(['write_file', 'write_to_file', 'write']);
const AGY_EDIT_TOOLS = new Set([
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'multi_edit',
  'edit',
]);

function decodeArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = decodeAgyArg(v);
  return out;
}

function rawHasTruncation(raw: unknown): boolean {
  if (typeof raw === 'string') return TRUNCATION_RE.test(raw);
  if (Array.isArray(raw)) return raw.some(rawHasTruncation);
  if (raw && typeof raw === 'object') return Object.values(raw as Record<string, unknown>).some(rawHasTruncation);
  return false;
}

function strArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function stripToolTimestamps(raw: string): string {
  return raw.replace(/^\[(?:call|result)[^\]]*\]\s*/gm, '').trim();
}

function extractAgyToolPatch(
  name: string,
  rawArgs: unknown,
  resultText?: string,
): { patch?: DiffFilePatch; truncatedInTranscript?: boolean } {
  const args = decodeArgs(rawArgs);
  const path = strArg(args, 'Path', 'TargetFile', 'file_path', 'path');

  // Prefer unified diff returned in GENERIC result when present (carries exact line numbers).
  if (resultText) {
    const cleaned = stripToolTimestamps(resultText);
    if (/^@@ -\d+/m.test(cleaned) || /^diff --git /m.test(cleaned)) {
      const parsed = parseUnifiedDiff(cleaned, path, AGY_WRITE_TOOLS.has(name) ? 'create' : 'edit');
      const hit = parsed.find((p) => p.hunks.length > 0);
      if (hit) return { patch: { ...hit, path: hit.path || path || '' } };
    }
  }

  if (!path) return {};
  const truncated = rawHasTruncation(rawArgs);

  if (AGY_WRITE_TOOLS.has(name)) {
    const content =
      typeof args.Content === 'string'
        ? args.Content
        : typeof args.CodeContent === 'string'
          ? args.CodeContent
          : typeof args.content === 'string'
            ? args.content
            : undefined;
    if (truncated) return { truncatedInTranscript: true };
    if (content !== undefined) {
      const op = args.Overwrite === true || args.Append === true ? 'edit' : 'create';
      const { hunks, added, removed } = contentToCreateHunks(content, 'create');
      return { patch: { path, op, added, removed, hunks } };
    }
    return {};
  }

  if (AGY_EDIT_TOOLS.has(name)) {
    if (truncated) return { truncatedInTranscript: true };
    const singleOld =
      typeof args.Target === 'string'
        ? args.Target
        : typeof args.TargetContent === 'string'
          ? args.TargetContent
          : typeof args.old_string === 'string'
            ? args.old_string
            : undefined;
    const singleNew =
      typeof args.Replacement === 'string'
        ? args.Replacement
        : typeof args.ReplacementContent === 'string'
          ? args.ReplacementContent
          : typeof args.new_string === 'string'
            ? args.new_string
            : undefined;
    if (singleOld !== undefined && singleNew !== undefined) {
      const { hunks, added, removed } = diffLinesToHunks(singleOld, singleNew);
      return { patch: { path, op: 'edit', added, removed, hunks } };
    }
    const rawEdits = args.Edits ?? args.ReplacementChunks ?? args.edits;
    if (Array.isArray(rawEdits)) {
      const allHunks: DiffHunk[] = [];
      let added = 0;
      let removed = 0;
      for (const e of rawEdits) {
        if (!e || typeof e !== 'object') continue;
        const er = e as Record<string, unknown>;
        const oldS =
          typeof er.Target === 'string'
            ? er.Target
            : typeof er.TargetContent === 'string'
              ? er.TargetContent
              : typeof er.old_string === 'string'
                ? er.old_string
                : undefined;
        const newS =
          typeof er.Replacement === 'string'
            ? er.Replacement
            : typeof er.ReplacementContent === 'string'
              ? er.ReplacementContent
              : typeof er.new_string === 'string'
                ? er.new_string
                : undefined;
        if (oldS !== undefined && newS !== undefined) {
          const d = diffLinesToHunks(oldS, newS);
          allHunks.push(...d.hunks);
          added += d.added;
          removed += d.removed;
        }
      }
      if (allHunks.length > 0) return { patch: { path, op: 'edit', added, removed, hunks: allHunks } };
    }
  }
  return {};
}

/** Prefer `transcript_full.jsonl` alongside `transcript.jsonl` when present (untruncated args). */
export function preferFullAgyTranscript(filePath: string): string {
  if (filePath.endsWith('transcript.jsonl')) {
    const full = join(dirname(filePath), 'transcript_full.jsonl');
    if (existsSync(full)) return full;
  }
  return filePath;
}

/**
 * Parse an Agy `transcript_full.jsonl` or `transcript.jsonl` on disk for a specific `itemId`
 * (matching `ag:<fileKey>:s<stepIdx>:t<k>` via `:s<stepIdx>:t<k>`) or all file edits touching `path`.
 */
export async function readAgyItemDiffFile(
  filePath: string,
  q: { itemId?: string; path?: string; cwd?: string; nativeId?: string },
): Promise<NativeItemDiffResult> {
  const actualPath = preferFullAgyTranscript(filePath);
  const fileKey = q.nativeId ? fileKeyOf(q.nativeId, filePath) : undefined;
  const wantSuffix = q.itemId ? /:s(\d+):t(\d+)$/.exec(q.itemId) : null;
  const wantStep = wantSuffix ? Number.parseInt(wantSuffix[1]!, 10) : undefined;
  const wantToolIdx = wantSuffix ? Number.parseInt(wantSuffix[2]!, 10) : undefined;

  interface OpenTool {
    stepIdx: number;
    toolIdx: number;
    name: string;
    isFileTool: boolean;
    rawArgs: unknown;
    turnId?: string;
    resultText?: string;
  }

  const openByStep = new Map<number, OpenTool>();
  const openQueue: OpenTool[] = [];
  /** Latest PLANNER_RESPONSE tools keyed by `${stepIdx}:${toolIdx}` (deduping RUNNING -> DONE updates). */
  const byToolKey = new Map<string, OpenTool>();
  const seenSteps = new Set<number>();
  let currentTurn: string | undefined;
  let minStep = Number.POSITIVE_INFINITY;
  let maxStep = -1;
  let bytesRead = 0;

  const stream = createReadStream(actualPath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      bytesRead += Buffer.byteLength(line, 'utf8') + 1;
      if (bytesRead > MAX_AGY_SCAN_BYTES) break;
      if (!line || line[0] !== '{') continue;
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const stepIdx = typeof v.step_index === 'number' && Number.isInteger(v.step_index) ? v.step_index : undefined;
      if (stepIdx !== undefined) {
        seenSteps.add(stepIdx);
        if (stepIdx < minStep) minStep = stepIdx;
        if (stepIdx > maxStep) maxStep = stepIdx;
      }
      const type = v.type;
      const status = typeof v.status === 'string' ? v.status : undefined;
      if (type === 'USER_INPUT' && stepIdx !== undefined) {
        currentTurn = fileKey ? `o:${fileKey}:s${stepIdx}` : `o:s${stepIdx}`;
        continue;
      }
      if (type === 'PLANNER_RESPONSE' && stepIdx !== undefined && Array.isArray(v.tool_calls)) {
        const calls = v.tool_calls as Array<Record<string, unknown>>;
        for (let k = 0; k < calls.length; k++) {
          const call = calls[k];
          if (!call || typeof call.name !== 'string') continue;
          const name = call.name;
          const isFileTool = AGY_WRITE_TOOLS.has(name) || AGY_EDIT_TOOLS.has(name);
          const key = `${stepIdx}:${k}`;
          const prev = byToolKey.get(key);
          if (prev) {
            // Update existing record on RUNNING -> DONE without duplicating queue entries.
            prev.name = name;
            prev.isFileTool = isFileTool;
            prev.rawArgs = call.args;
          } else {
            const rec: OpenTool = { stepIdx, toolIdx: k, name, isFileTool, rawArgs: call.args, turnId: currentTurn };
            byToolKey.set(key, rec);
            openByStep.set(stepIdx + 1 + k, rec);
            openQueue.push(rec);
          }
        }
        continue;
      }
      if (type === 'GENERIC' && typeof v.content === 'string') {
        if (status === 'RUNNING') continue;
        let rec: OpenTool | undefined;
        if (stepIdx !== undefined && openByStep.has(stepIdx)) {
          rec = openByStep.get(stepIdx);
          openByStep.delete(stepIdx);
          const qi = openQueue.indexOf(rec!);
          if (qi >= 0) openQueue.splice(qi, 1);
        } else {
          rec = openQueue.shift();
        }
        if (rec) rec.resultText = v.content;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const resolved = [...byToolKey.values()].filter((r) => r.isFileTool);

  if (q.itemId) {
    const hit = resolved.find(
      (r) => wantStep !== undefined && wantToolIdx !== undefined && r.stepIdx === wantStep && r.toolIdx === wantToolIdx,
    );
    if (!hit) {
      // Only classify as `rewritten` when the requested step index is completely missing from the
      // transcript while higher steps exist (e.g. earlier steps dropped by an in-place rewrite).
      // If the step exists (e.g. a non-file tool or invalid tool index), report `not_found`.
      const missingStep = wantStep !== undefined && maxStep >= 0 && !seenSteps.has(wantStep) && (wantStep < minStep || wantStep < maxStep);
      const reason: ItemDiffUnavailableReason = missingStep ? 'rewritten' : 'not_found';
      return { found: false, files: [], reason };
    }
    const res = extractAgyToolPatch(hit.name, hit.rawArgs, hit.resultText);
    if (res.patch && res.patch.hunks.length > 0) {
      return { found: true, turnId: hit.turnId, files: [res.patch] };
    }
    return {
      found: true,
      turnId: hit.turnId,
      files: res.patch ? [res.patch] : [],
      reason: res.truncatedInTranscript ? 'truncated_in_transcript' : 'no_content',
    };
  }

  const wantNorm = q.path ? normalizeScopedRecordPath(q.path, q.cwd) : undefined;
  const wantRel = wantNorm ? (wantNorm.inside ? wantNorm.path : wantNorm.displayPath ?? q.path?.replace(/\\/g, '/').replace(/^\.\//, '')) : undefined;
  const entries: NonNullable<NativeItemDiffResult['entries']> = [];
  for (const r of resolved) {
    const res = extractAgyToolPatch(r.name, r.rawArgs, r.resultText);
    const rawPath = res.patch?.path ?? strArg(decodeArgs(r.rawArgs), 'Path', 'TargetFile', 'file_path', 'path');
    if (!rawPath) continue;
    const pNorm = normalizeScopedRecordPath(rawPath, q.cwd);
    const pRel = pNorm.inside ? pNorm.path : pNorm.displayPath ?? rawPath;
    if (wantRel !== undefined && pRel !== wantRel && rawPath !== q.path) continue;
    entries.push({
      itemId: fileKey ? `ag:${fileKey}:s${r.stepIdx}:t${r.toolIdx}` : `ag:s${r.stepIdx}:t${r.toolIdx}`,
      ...(r.turnId ? { turnId: r.turnId } : {}),
      available: Boolean(res.patch && res.patch.hunks.length > 0),
      ...(!res.patch || res.patch.hunks.length === 0
        ? { reason: res.truncatedInTranscript ? 'truncated_in_transcript' : 'no_content' }
        : {}),
      ...(res.patch ? { patch: res.patch } : {}),
    });
  }
  return {
    found: entries.length > 0,
    files: entries.flatMap((e) => (e.patch ? [e.patch] : [])),
    entries,
  };
}

export async function readObservedItemDiff(
  kind: ObservedKind | string,
  filePath: string,
  q: { itemId?: string; path?: string; cwd?: string; nativeId?: string },
): Promise<NativeItemDiffResult> {
  if (kind === 'claude-code') return readClaudeItemDiffFile(filePath, q);
  if (kind === 'codex') return readCodexItemDiffFile(filePath, q);
  if (nativeKind(kind)) return readNativeDiff(kind, filePath, q);
  if (kind === 'agy') return readAgyItemDiffFile(filePath, q);
  return { found: false, files: [], reason: 'unsupported' };
}
