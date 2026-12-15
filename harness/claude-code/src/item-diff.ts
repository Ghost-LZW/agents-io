import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { taskItemId, normalizeScopedRecordPath, type DiffFilePatch, type NativeItemDiffResult } from '@agents-io/protocol';
import { findTranscript } from './read-turns.js';
import { extractClaudeFilePatch, itemType } from './tools.js';

const MAX_TRANSCRIPT_SCAN_BYTES = 64 * 1024 * 1024;

interface ToolStart {
  name: string;
  input: unknown;
  turnId?: string;
}

/**
 * Read one file-change item's hunks (or all file-change items touching `path`) directly from a
 * Claude Code JSONL transcript file on disk (feature `session.item.diff`, SI-9).
 */
export async function readClaudeItemDiffFile(
  filePath: string,
  q: { itemId?: string; path?: string; cwd?: string },
): Promise<NativeItemDiffResult> {
  if (q.itemId) q = { ...q, itemId: taskItemId(q.itemId) };
  const starts = new Map<string, ToolStart>();
  let bytesRead = 0;
  let currentTurn: string | undefined;
  let transcriptCwd = q.cwd;
  const entries: NonNullable<NativeItemDiffResult['entries']> = [];

  const wantRelOf = () => {
    if (!q.path) return undefined;
    const wantNorm = normalizeScopedRecordPath(q.path, transcriptCwd);
    return wantNorm.inside ? wantNorm.path : wantNorm.displayPath ?? q.path.replace(/\\/g, '/').replace(/^\.\//, '');
  };

  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      bytesRead += Buffer.byteLength(line, 'utf8') + 1;
      if (bytesRead > MAX_TRANSCRIPT_SCAN_BYTES) break;
      if (!line || line[0] !== '{') continue;
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!transcriptCwd && typeof v.cwd === 'string' && v.cwd) transcriptCwd = v.cwd;
      if (v.isSidechain === true) continue;

      const type = v.type;
      const msg = v.message && typeof v.message === 'object' ? (v.message as Record<string, unknown>) : undefined;
      const content = Array.isArray(msg?.content) ? (msg!.content as Array<Record<string, unknown>>) : undefined;
      if (type === 'user' && typeof v.uuid === 'string' && !content?.some((b) => b?.type === 'tool_result')) {
        currentTurn = `o:${v.uuid}`;
      }

      if (type === 'assistant' && content) {
        for (const block of content) {
          if (block?.type !== 'tool_use' && block?.type !== 'server_tool_use') continue;
          const id = typeof block.id === 'string' ? taskItemId(block.id) : undefined;
          const name = typeof block.name === 'string' ? block.name : undefined;
          if (!id || !name || itemType(name) !== 'file_change') continue;
          starts.set(id, { name, input: block.input, turnId: currentTurn });
        }
        continue;
      }

      if (type === 'user' && content) {
        const lineStructured = v.toolUseResult ?? v.tool_use_result;
        const toolResults = content.filter((b) => b?.type === 'tool_result');
        const ts = typeof v.timestamp === 'string' ? Date.parse(v.timestamp) : undefined;
        for (const block of toolResults) {
          const id = typeof block.tool_use_id === 'string' ? taskItemId(block.tool_use_id) : undefined;
          if (!id) continue;
          const start = starts.get(id);
          if (!start) continue;
          starts.delete(id);
          const isError = block.is_error === true;
          if (q.itemId && id !== q.itemId) continue;

          if (isError) {
            if (q.itemId === id) {
              return { found: true, turnId: start.turnId, files: [], reason: 'no_content' };
            }
            continue;
          }

          // When a user message carries multiple tool_result blocks, only apply line-level
          // `toolUseResult` to the matching file_path block (avoid cross-contaminating sibling edits).
          let structured: unknown = lineStructured;
          if (toolResults.length > 1 && lineStructured && typeof lineStructured === 'object') {
            const fp = (lineStructured as { filePath?: unknown }).filePath;
            const inp = start.input && typeof start.input === 'object' ? (start.input as Record<string, unknown>) : undefined;
            const inPath = typeof inp?.file_path === 'string' ? inp.file_path : typeof inp?.notebook_path === 'string' ? inp.notebook_path : undefined;
            if (typeof fp !== 'string' || !inPath || fp !== inPath) structured = undefined;
          }

          const patch = extractClaudeFilePatch(start.name, start.input, structured);
          if (q.itemId === id) {
            return patch
              ? { found: true, turnId: start.turnId, files: [patch] }
              : { found: true, turnId: start.turnId, files: [], reason: 'no_content' };
          }

          if (q.path && patch) {
            const wantRel = wantRelOf();
            const pNorm = normalizeScopedRecordPath(patch.path, transcriptCwd);
            const pRel = pNorm.inside ? pNorm.path : pNorm.displayPath ?? patch.path;
            if (pRel === wantRel || patch.path === q.path) {
              entries.push({
                itemId: id,
                ...(start.turnId ? { turnId: start.turnId } : {}),
                ...(ts !== undefined && Number.isFinite(ts) ? { ts } : {}),
                available: patch.hunks.length > 0,
                ...(patch.hunks.length === 0 ? { reason: 'no_content' } : {}),
                patch,
              });
            }
          }
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  if (q.itemId) {
    // If tool_use existed without tool_result, report no_content; else not found.
    if (starts.has(q.itemId)) {
      return { found: true, turnId: starts.get(q.itemId)!.turnId, files: [], reason: 'no_content' };
    }
    return { found: false, files: [], reason: 'not_found' };
  }
  const files: DiffFilePatch[] = entries.flatMap((e) => (e.patch ? [e.patch] : []));
  return { found: entries.length > 0, files, entries };
}

export async function readClaudeItemDiff(
  configDir: string,
  nativeId: string,
  q: { itemId?: string; path?: string; cwd?: string },
): Promise<NativeItemDiffResult | undefined> {
  const filePath = findTranscript(configDir, nativeId);
  if (!filePath) return undefined;
  return readClaudeItemDiffFile(filePath, q);
}
