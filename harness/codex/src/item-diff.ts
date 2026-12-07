import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import {
  normalizeScopedRecordPath,
  parseApplyPatch,
  type DiffFilePatch,
  type DiffPatchOp,
  type NativeItemDiffResult,
} from '@agents-io/protocol';
import { codexPastInfo } from './past.js';

const MAX_ROLLOUT_SCAN_BYTES = 64 * 1024 * 1024;

function extractRolloutFileChangePatches(item: Record<string, unknown>): DiffFilePatch[] {
  const out: DiffFilePatch[] = [];
  if (Array.isArray(item.changes)) {
    for (const raw of item.changes) {
      if (!raw || typeof raw !== 'object') continue;
      const c = raw as Record<string, unknown>;
      const rawPath = typeof c.path === 'string' ? c.path : undefined;
      const kind = c.kind;
      let kindType: string | undefined;
      let movePath: string | undefined;
      if (typeof kind === 'string') kindType = kind;
      else if (kind && typeof kind === 'object') {
        const k = kind as Record<string, unknown>;
        if (typeof k.type === 'string') kindType = k.type;
        if (typeof k.move_path === 'string' && k.move_path) movePath = k.move_path;
        else if (typeof k.movePath === 'string' && k.movePath) movePath = k.movePath;
      }
      const isMove = Boolean(movePath);
      const op: DiffPatchOp =
        kindType === 'add' || kindType === 'create'
          ? 'create'
          : kindType === 'delete' || kindType === 'remove'
            ? 'delete'
            : isMove
              ? 'move'
              : 'edit';
      const target = movePath || rawPath || '';
      const rawDiff = typeof c.diff === 'string' ? c.diff : typeof c.patch === 'string' ? c.patch : '';
      const parsed = rawDiff ? parseApplyPatch(rawDiff, target, op) : [];
      if (parsed.length > 0) {
        for (const p of parsed) {
          out.push({
            ...p,
            path: p.path || target,
            op: isMove ? 'move' : p.op || op,
            ...(isMove && rawPath ? { fromPath: p.fromPath || rawPath } : {}),
          });
        }
      } else if (target && isMove && rawPath) {
        out.push({ path: target, op: 'move', fromPath: rawPath, hunks: [] });
      }
    }
  }
  if (out.length === 0) {
    const rawPatch = typeof item.patch === 'string' ? item.patch : typeof item.diff === 'string' ? item.diff : '';
    const fallbackPath = typeof item.path === 'string' ? item.path : undefined;
    if (rawPatch) out.push(...parseApplyPatch(rawPatch, fallbackPath, 'edit'));
  }
  return out;
}

/**
 * Read one file-change item's hunks (or all file-change items touching `path`) from a Codex
 * rollout JSONL file on disk (feature `session.item.diff`, SI-9).
 */
export async function readCodexItemDiffFile(
  filePath: string,
  q: { itemId?: string; path?: string; cwd?: string },
): Promise<NativeItemDiffResult> {
  let bytesRead = 0;
  let rolloutCwd = q.cwd;
  let currentTurn: string | undefined;
  let lineSeq = 0;
  let itemSeq = 0;
  const entries: NonNullable<NativeItemDiffResult['entries']> = [];

  const wantRelOf = () => {
    if (!q.path) return undefined;
    const wantNorm = normalizeScopedRecordPath(q.path, rolloutCwd);
    return wantNorm.inside ? wantNorm.path : wantNorm.displayPath ?? q.path.replace(/\\/g, '/').replace(/^\.\//, '');
  };

  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      bytesRead += Buffer.byteLength(line, 'utf8') + 1;
      if (bytesRead > MAX_ROLLOUT_SCAN_BYTES) break;
      if (!line || line[0] !== '{') continue;
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      lineSeq++;
      const ord = typeof v.ordinal === 'number' && Number.isInteger(v.ordinal) ? v.ordinal : lineSeq;
      const payload = v.payload && typeof v.payload === 'object' ? (v.payload as Record<string, unknown>) : undefined;
      if (v.type === 'session_meta' && typeof payload?.cwd === 'string' && payload.cwd && !rolloutCwd) {
        rolloutCwd = payload.cwd;
        continue;
      }
      if (v.type === 'turn_context' && typeof payload?.cwd === 'string' && payload.cwd && !rolloutCwd) {
        rolloutCwd = payload.cwd;
        continue;
      }
      if (v.type !== 'event_msg' || !payload) continue;
      if (payload.type === 'task_started') {
        const tid = typeof payload.turn_id === 'string' ? payload.turn_id : undefined;
        currentTurn = tid ? `o:${tid}` : undefined;
        continue;
      }
      if (payload.type === 'user_message') {
        itemSeq++;
        continue;
      }
      if (payload.type !== 'item_completed') continue;
      const item = payload.item && typeof payload.item === 'object' ? (payload.item as Record<string, unknown>) : undefined;
      if (!item) continue;
      itemSeq++;
      if (item.type !== 'FileChange' && item.type !== 'fileChange') continue;
      if (item.status === 'failed' || item.status === 'declined') continue;

      const rawId = typeof item.id === 'string' && item.id ? item.id : undefined;
      const syntheticSuffix = `:${ord}:${itemSeq}`;
      const matchedId =
        !q.itemId
          ? true
          : rawId === q.itemId || (rawId === undefined && q.itemId.startsWith('cx:') && q.itemId.endsWith(syntheticSuffix));

      if (!matchedId) continue;

      const patches = extractRolloutFileChangePatches(item);
      const ts = typeof v.timestamp === 'string' ? Date.parse(v.timestamp) : undefined;
      if (q.itemId) {
        return patches.some((p) => p.hunks.length > 0 || p.op === 'move')
          ? { found: true, turnId: currentTurn, files: patches }
          : { found: true, turnId: currentTurn, files: patches, reason: 'no_content' };
      }

      if (q.path) {
        const wantRel = wantRelOf();
        for (const patch of patches) {
          const pNorm = normalizeScopedRecordPath(patch.path, rolloutCwd);
          const pRel = pNorm.inside ? pNorm.path : pNorm.displayPath ?? patch.path;
          const fNorm = patch.fromPath ? normalizeScopedRecordPath(patch.fromPath, rolloutCwd) : undefined;
          const fRel = fNorm ? (fNorm.inside ? fNorm.path : fNorm.displayPath ?? patch.fromPath) : undefined;
          if (pRel === wantRel || fRel === wantRel || patch.path === q.path) {
            entries.push({
              ...(rawId ? { itemId: rawId } : {}),
              ...(currentTurn ? { turnId: currentTurn } : {}),
              ...(ts !== undefined && Number.isFinite(ts) ? { ts } : {}),
              available: patch.hunks.length > 0,
              ...(patch.hunks.length === 0 ? { reason: 'no_content' } : {}),
              patch,
            });
          }
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  if (q.itemId) return { found: false, files: [], reason: 'not_found' };
  const files: DiffFilePatch[] = entries.flatMap((e) => (e.patch ? [e.patch] : []));
  return { found: entries.length > 0, files, entries };
}

export async function readCodexItemDiff(
  home: string,
  nativeId: string,
  q: { itemId?: string; path?: string; cwd?: string },
): Promise<NativeItemDiffResult | undefined> {
  const info = await codexPastInfo(home, nativeId);
  if (!info?.transcriptPath) return undefined;
  return readCodexItemDiffFile(info.transcriptPath, { ...q, cwd: q.cwd ?? info.cwd });
}
