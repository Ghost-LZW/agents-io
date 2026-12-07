import {
  applyScopeAndSecretsToPatches,
  contentToCreateHunks,
  normalizeScopedRecordPath,
  paginateDiffEntries,
  paginateDiffFiles,
  parseUnifiedDiff,
  structuredPatchToHunks,
  type CapturedItemDiff,
  type DiffFilePatch,
  type ItemDiffSource,
  type ItemDiffUnavailableReason,
  type NativeItemDiffResult,
  type SessionDiffFileAnswer,
  type SessionDiffFileEntry,
  type SessionEvent,
  type SessionItemDiffAnswer,
} from '@agents-io/protocol';

/**
 * Extract structured file patches from a legacy `item.completed.native` payload already stored in
 * the durable session log (for sessions recorded before the `session_item_diffs` side-store).
 */
export function extractLegacyLogItemPatches(e: SessionEvent): DiffFilePatch[] {
  const b = e.body;
  if (b.t !== 'item.completed' || b.item.status !== 'completed') return [];
  const raw = e.native;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const r = raw as Record<string, unknown>;
  const fallbackPath = b.item.detail?.kind === 'file' ? b.item.detail.files[0]?.path : undefined;
  const path = typeof r.filePath === 'string' && r.filePath ? r.filePath : fallbackPath;
  if (!path) return [];

  if (r.type === 'create' && typeof r.content === 'string') {
    const { hunks, added, removed } = contentToCreateHunks(r.content, 'create');
    return [{ path, op: 'create', added, removed, hunks }];
  }
  if (Array.isArray(r.structuredPatch) && r.structuredPatch.length > 0) {
    const { hunks, added, removed } = structuredPatchToHunks(
      r.structuredPatch as Array<{ oldStart?: number; oldLines?: number; newStart?: number; newLines?: number; lines?: string[] }>,
    );
    if (hunks.length > 0) {
      return [{ path, op: r.type === 'create' ? 'create' : 'edit', added, removed, hunks }];
    }
  }
  return [];
}

/**
 * Extract turn-level unified diff patches from a durable `diff.updated.native` payload (`{ diff }`)
 * as a fallback when per-item hunks are unavailable.
 */
export function extractTurnDiffPatches(e: SessionEvent): DiffFilePatch[] {
  if (e.body.t !== 'diff.updated') return [];
  const raw = e.native;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const diff = (raw as { diff?: unknown }).diff;
  if (typeof diff !== 'string' || !diff.trim()) return [];
  return parseUnifiedDiff(diff);
}

/** Build a metadata-only `DiffFilePatch[]` from `item.completed.detail` when no hunks exist. */
export function detailOnlyPatches(e: SessionEvent): DiffFilePatch[] {
  const b = e.body;
  if (b.t !== 'item.completed' || b.item.detail?.kind !== 'file') return [];
  return b.item.detail.files
    .filter((f): f is typeof f & { path: string } => typeof f.path === 'string' && f.path.length > 0)
    .map((f) => ({
      path: f.op === 'move' && f.to ? f.to : f.path,
      op: f.op,
      ...(f.op === 'move' && f.to ? { fromPath: f.path } : {}),
      ...(f.added !== undefined ? { added: f.added } : {}),
      ...(f.removed !== undefined ? { removed: f.removed } : {}),
      hunks: [],
    }));
}

export interface ResolveItemDiffContext {
  sessionKey: string;
  itemId: string;
  filterPath?: string;
  cursor?: string;
  maxLines?: number;
  maxBytes?: number;
  cwd?: string;
  extraDirs: readonly string[];
  allowSecrets: boolean;
  /** True only for owner at `full` tier (feature `session.diff.outside`, SI-9). Default false (fail-closed). */
  allowOutside?: boolean;
  stored?: CapturedItemDiff;
  evicted: boolean;
  logFloor: number;
  logEvents: readonly SessionEvent[];
  allowEvent?: (e: SessionEvent) => boolean;
  readRemoteOrNative: () => Promise<
    | { ok: true; source: 'store' | 'transcript'; result: NativeItemDiffResult }
    | { ok: true; direct: SessionItemDiffAnswer }
    | { ok: false; reason: ItemDiffUnavailableReason }
  >;
}

/**
 * Resolve `session.item.diff` across the non-streamed side-store, legacy durable log `native`,
 * and on-demand session-machine transcript/executor lookup (SI-9).
 */
export async function resolveSessionItemDiff(ctx: ResolveItemDiffContext): Promise<SessionItemDiffAnswer> {
  // Check U20 withholding if an event exists for this item.
  let logEvent: SessionEvent | undefined;
  let sawCompaction = false;
  for (const e of ctx.logEvents) {
    if (e.body.t === 'session.compacted') sawCompaction = true;
    if (e.body.t === 'item.completed' && e.body.item.itemId === ctx.itemId) {
      if (ctx.allowEvent && !ctx.allowEvent(e)) {
        return {
          sessionKey: ctx.sessionKey,
          itemId: ctx.itemId,
          source: 'none',
          available: false,
          reason: 'not_found',
          files: [],
          outside: 0,
          truncated: false,
        };
      }
      logEvent = e;
    }
  }
  // U20 fail-closed: when withholding is active for a non-owner caller and no allowed log event
  // proves this item is visible, never leak hunks from the side-store or remote transcript.
  if (ctx.allowEvent && !logEvent) {
    return {
      sessionKey: ctx.sessionKey,
      itemId: ctx.itemId,
      source: 'none',
      available: false,
      reason: 'not_found',
      files: [],
      outside: 0,
      truncated: false,
    };
  }

  let source: ItemDiffSource = 'none';
  let turnId: string | undefined = logEvent?.turnId;
  let rawFiles: DiffFilePatch[] = [];
  let reason: ItemDiffUnavailableReason | undefined;

  if (ctx.stored) {
    source = 'store';
    turnId = ctx.stored.turnId ?? turnId;
    rawFiles = ctx.stored.files;
    reason = ctx.stored.reason;
  }

  if (rawFiles.length === 0 && logEvent) {
    const legacy = extractLegacyLogItemPatches(logEvent);
    if (legacy.length > 0) {
      source = 'log';
      rawFiles = legacy;
      reason = undefined;
    }
  }

  if (rawFiles.length === 0) {
    const remote = await ctx.readRemoteOrNative();
    if (remote.ok && 'direct' in remote) {
      // Remote executor already answered with a sanitized `SessionItemDiffAnswer`.
      const d = remote.direct;
      if (d.available || d.files.length > 0 || d.outside > 0) return d;
      if (!reason && d.reason) reason = d.reason;
    } else if (remote.ok && remote.result.found) {
      source = remote.source;
      turnId = remote.result.turnId ?? turnId;
      rawFiles = remote.result.files;
      reason = remote.result.reason;
    } else if (!remote.ok) {
      reason = remote.reason;
    } else if (remote.result.reason) {
      reason = remote.result.reason;
    }
  }

  // If still no hunks, fall back to detail metadata from log (with available: false + honest reason).
  if (rawFiles.length === 0 && logEvent) {
    const meta = detailOnlyPatches(logEvent);
    if (meta.length > 0) {
      const scopedMeta = applyScopeAndSecretsToPatches(meta, {
        cwd: ctx.cwd,
        extraDirs: ctx.extraDirs,
        allowSecrets: ctx.allowSecrets,
        allowOutside: ctx.allowOutside,
        filterPath: ctx.filterPath,
      });
      const pagedMeta = paginateDiffFiles(scopedMeta.files, {
        cursor: ctx.cursor,
        maxLines: ctx.maxLines,
        maxBytes: ctx.maxBytes,
      });
      const finalReason: ItemDiffUnavailableReason =
        reason && reason !== 'not_found'
          ? reason
          : scopedMeta.outside > 0 && scopedMeta.files.length === 0
            ? 'outside_scope'
            : ctx.evicted
              ? 'evicted'
              : 'no_content';
      return {
        sessionKey: ctx.sessionKey,
        itemId: ctx.itemId,
        ...(turnId ? { turnId } : {}),
        source: 'log',
        available: false,
        reason: finalReason,
        files: pagedMeta.files,
        outside: scopedMeta.outside,
        truncated: pagedMeta.truncated,
        ...(pagedMeta.nextCursor ? { nextCursor: pagedMeta.nextCursor } : {}),
      };
    }
  }

  if (rawFiles.length === 0) {
    const finalReason: ItemDiffUnavailableReason =
      reason && reason !== 'not_found'
        ? reason
        : !logEvent && ctx.logFloor > 0
          ? 'log_trimmed'
          : ctx.evicted
            ? 'evicted'
            : !logEvent && sawCompaction
              ? 'compacted'
              : logEvent
                ? 'no_content'
                : 'not_found';
    return {
      sessionKey: ctx.sessionKey,
      itemId: ctx.itemId,
      ...(turnId ? { turnId } : {}),
      source,
      available: false,
      reason: finalReason,
      files: [],
      outside: 0,
      truncated: false,
    };
  }

  const scoped = applyScopeAndSecretsToPatches(rawFiles, {
    cwd: ctx.cwd,
    extraDirs: ctx.extraDirs,
    allowSecrets: ctx.allowSecrets,
    allowOutside: ctx.allowOutside,
    filterPath: ctx.filterPath,
  });
  const paged = paginateDiffFiles(scoped.files, {
    cursor: ctx.cursor,
    maxLines: ctx.maxLines,
    maxBytes: ctx.maxBytes,
  });
  const hasContent = paged.files.some(
    (f) => f.hunks.length > 0 || f.binary || f.oversized || f.redacted === 'secret' || f.op === 'move',
  );
  const available = hasContent || (rawFiles.length > 0 && scoped.outside > 0 && !ctx.filterPath);
  const finalReason = available
    ? undefined
    : reason ?? (scoped.outside > 0 ? 'outside_scope' : 'no_content');

  return {
    sessionKey: ctx.sessionKey,
    itemId: ctx.itemId,
    ...(turnId ? { turnId } : {}),
    source,
    available,
    ...(finalReason ? { reason: finalReason } : {}),
    files: paged.files,
    outside: scoped.outside,
    truncated: paged.truncated || scoped.cut,
    ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
  };
}

export interface ResolveDiffFileContext {
  sessionKey: string;
  path: string;
  turnId?: string;
  cursor?: string;
  maxLines?: number;
  maxBytes?: number;
  cwd?: string;
  extraDirs: readonly string[];
  allowSecrets: boolean;
  /** True only for owner at `full` tier (feature `session.diff.outside`, SI-9). Default false (fail-closed). */
  allowOutside?: boolean;
  storedList: readonly CapturedItemDiff[];
  evicted?: boolean;
  logEvents: readonly SessionEvent[];
  allowEvent?: (e: SessionEvent) => boolean;
  readRemoteOrNative: () => Promise<
    | { ok: true; result: NativeItemDiffResult }
    | { ok: true; direct: SessionDiffFileAnswer }
    | { ok: false; reason: ItemDiffUnavailableReason }
  >;
}

/**
 * Resolve `session.diff.file`: all recorded changes to one scoped file across the session or a
 * single turn (from side-store, durable log, turn_diff fallback, or session machine transcript).
 */
export async function resolveSessionDiffFile(
  ctx: ResolveDiffFileContext,
): Promise<SessionDiffFileAnswer | { outsideScope: true } | { remoteError: 'machine_away' | 'unsupported' }> {
  const allowOutside = ctx.allowOutside === true;
  const normWant = normalizeScopedRecordPath(ctx.path, ctx.cwd, ctx.extraDirs);
  let targetPath: string;
  if (normWant.inside) {
    targetPath = normWant.path;
  } else if (allowOutside && normWant.displayPath) {
    targetPath = normWant.displayPath;
  } else {
    return { outsideScope: true };
  }

  const entries: SessionDiffFileEntry[] = [];
  const seenItems = new Set<string>();
  const storedById = new Map<string, CapturedItemDiff>();
  for (const d of ctx.storedList) storedById.set(d.itemId, d);

  // Build map of log events for seq/ts/withholding alignment and legacy log extraction.
  const turnDiffs = new Map<string, { seq: number; ts: number; patch: DiffFilePatch }>();
  const turnsWithItemHunks = new Set<string>();
  const missingDetailEntries: Array<{ itemId: string; turnId?: string; seq: number; ts: number; patch: DiffFilePatch }> = [];

  for (const e of ctx.logEvents) {
    if (e.durability === 'ephemeral') continue;
    if (ctx.allowEvent && !ctx.allowEvent(e)) continue;
    if (ctx.turnId !== undefined && e.turnId !== ctx.turnId) continue;

    if (e.body.t === 'diff.updated' && e.turnId) {
      const patches = extractTurnDiffPatches(e);
      if (patches.length > 0) {
        const scoped = applyScopeAndSecretsToPatches(patches, {
          cwd: ctx.cwd,
          extraDirs: ctx.extraDirs,
          allowSecrets: ctx.allowSecrets,
          allowOutside,
          filterPath: targetPath,
        });
        if (scoped.files[0]) {
          turnDiffs.set(e.turnId, { seq: e.seq, ts: e.ts, patch: scoped.files[0] });
        }
      }
      continue;
    }

    if (e.body.t === 'item.completed' && e.body.item.status === 'completed') {
      const itemId = e.body.item.itemId;
      const stored = storedById.get(itemId);
      const fromStored = stored
        ? applyScopeAndSecretsToPatches(stored.files, {
            cwd: ctx.cwd,
            extraDirs: ctx.extraDirs,
            allowSecrets: ctx.allowSecrets,
            allowOutside,
            filterPath: targetPath,
          }).files
        : [];
      if (fromStored.length > 0) {
        seenItems.add(itemId);
        if (e.turnId) turnsWithItemHunks.add(e.turnId);
        for (const p of fromStored) {
          entries.push({
            itemId,
            ...(e.turnId ? { turnId: e.turnId } : {}),
            seq: e.seq,
            ts: e.ts,
            source: 'store',
            available: p.hunks.length > 0 || p.redacted === 'secret' || p.op === 'move',
            ...(p.hunks.length === 0 && !p.redacted && p.op !== 'move' ? { reason: stored?.reason ?? 'no_content' } : {}),
            patch: p,
          });
        }
        continue;
      }

      const legacy = extractLegacyLogItemPatches(e);
      if (legacy.length > 0) {
        const scoped = applyScopeAndSecretsToPatches(legacy, {
          cwd: ctx.cwd,
          extraDirs: ctx.extraDirs,
          allowSecrets: ctx.allowSecrets,
          allowOutside,
          filterPath: targetPath,
        }).files;
        if (scoped.length > 0) {
          seenItems.add(itemId);
          if (e.turnId) turnsWithItemHunks.add(e.turnId);
          for (const p of scoped) {
            entries.push({
              itemId,
              ...(e.turnId ? { turnId: e.turnId } : {}),
              seq: e.seq,
              ts: e.ts,
              source: 'log',
              available: p.hunks.length > 0 || p.redacted === 'secret' || p.op === 'move',
              patch: p,
            });
          }
          continue;
        }
      }

      // Track log-recorded edits to `targetPath` whose hunks were evicted/absent locally.
      const meta = detailOnlyPatches(e);
      if (meta.length > 0) {
        const scopedMeta = applyScopeAndSecretsToPatches(meta, {
          cwd: ctx.cwd,
          extraDirs: ctx.extraDirs,
          allowSecrets: ctx.allowSecrets,
          allowOutside,
          filterPath: targetPath,
        }).files;
        if (scopedMeta[0]) {
          missingDetailEntries.push({
            itemId,
            ...(e.turnId ? { turnId: e.turnId } : {}),
            seq: e.seq,
            ts: e.ts,
            patch: scopedMeta[0],
          });
        }
      }
    }
  }

  // Include any stored items that weren't matched in logEvents (e.g. after log trim), only if no withholding is active.
  if (!ctx.allowEvent) {
    for (const d of ctx.storedList) {
      if (seenItems.has(d.itemId)) continue;
      if (ctx.turnId !== undefined && d.turnId !== ctx.turnId) continue;
      const scoped = applyScopeAndSecretsToPatches(d.files, {
        cwd: ctx.cwd,
        extraDirs: ctx.extraDirs,
        allowSecrets: ctx.allowSecrets,
        allowOutside,
        filterPath: targetPath,
      }).files;
      for (const p of scoped) {
        seenItems.add(d.itemId);
        if (d.turnId) turnsWithItemHunks.add(d.turnId);
        entries.push({
          itemId: d.itemId,
          ...(d.turnId ? { turnId: d.turnId } : {}),
          ts: d.ts,
          source: 'store',
          available: p.hunks.length > 0 || p.redacted === 'secret' || p.op === 'move',
          ...(p.hunks.length === 0 && !p.redacted && p.op !== 'move' ? { reason: d.reason ?? 'no_content' } : {}),
          patch: p,
        });
      }
    }
  }

  // Ask the session's machine (transcript or remote executor) when no local hunks exist OR some log items are missing hunks.
  let remoteError: 'machine_away' | 'unsupported' | undefined;
  if ((entries.length === 0 || missingDetailEntries.length > 0) && !ctx.allowEvent) {
    const remote = await ctx.readRemoteOrNative();
    if (!remote.ok) {
      if (remote.reason === 'machine_away' || remote.reason === 'unsupported') remoteError = remote.reason;
    } else if ('direct' in remote) {
      if (entries.length === 0 && remote.direct.entries.length > 0) return remote.direct;
      for (const re of remote.direct.entries) {
        if (re.itemId && seenItems.has(re.itemId)) continue;
        if (re.itemId) seenItems.add(re.itemId);
        if (re.turnId) turnsWithItemHunks.add(re.turnId);
        entries.push(re);
      }
    } else if ('result' in remote && remote.result.entries) {
      for (const re of remote.result.entries) {
        if (ctx.turnId !== undefined && re.turnId !== ctx.turnId) continue;
        if (re.itemId && seenItems.has(re.itemId)) continue;
        if (re.patch) {
          const scoped = applyScopeAndSecretsToPatches([re.patch], {
            cwd: ctx.cwd,
            extraDirs: ctx.extraDirs,
            allowSecrets: ctx.allowSecrets,
            allowOutside,
            filterPath: targetPath,
          }).files[0];
          if (!scoped) continue;
          if (re.itemId) seenItems.add(re.itemId);
          if (re.turnId) turnsWithItemHunks.add(re.turnId);
          entries.push({
            ...(re.itemId ? { itemId: re.itemId } : {}),
            ...(re.turnId ? { turnId: re.turnId } : {}),
            ...(re.ts !== undefined ? { ts: re.ts } : {}),
            source: 'transcript',
            available: scoped.hunks.length > 0 || scoped.redacted === 'secret' || scoped.op === 'move',
            ...(scoped.hunks.length === 0 && !scoped.redacted && scoped.op !== 'move' ? { reason: re.reason ?? 'no_content' } : {}),
            patch: scoped,
          });
        }
      }
    }
  }

  // Emit honest unavailable entries for any log-recorded edits that still have no hunks (e.g. evicted from side-store).
  for (const m of missingDetailEntries) {
    if (seenItems.has(m.itemId)) continue;
    if (m.turnId && turnDiffs.has(m.turnId) && !turnsWithItemHunks.has(m.turnId)) continue;
    seenItems.add(m.itemId);
    entries.push({
      itemId: m.itemId,
      ...(m.turnId ? { turnId: m.turnId } : {}),
      seq: m.seq,
      ts: m.ts,
      source: 'log',
      available: false,
      reason: remoteError ?? (ctx.evicted ? 'evicted' : 'no_content'),
      patch: m.patch,
    });
  }

  // Turn-level fallback from `diff.updated.native` for turns that had no item-level hunks.
  for (const [tid, td] of turnDiffs) {
    if (turnsWithItemHunks.has(tid)) continue;
    entries.push({
      turnId: tid,
      seq: td.seq,
      ts: td.ts,
      source: 'turn_diff',
      available: td.patch.hunks.length > 0 || td.patch.redacted === 'secret',
      patch: td.patch,
    });
  }

  if (entries.length === 0 && remoteError) {
    return { remoteError };
  }

  // Sort chronologically when seq/ts are present so mixed store + missing-item entries stay in order.
  entries.sort((a, b) => (a.seq ?? a.ts ?? 0) - (b.seq ?? b.ts ?? 0));

  const paged = paginateDiffEntries(entries, {
    cursor: ctx.cursor,
    maxLines: ctx.maxLines,
    maxBytes: ctx.maxBytes,
  });
  return {
    sessionKey: ctx.sessionKey,
    path: targetPath,
    ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
    source: 'session_record',
    entries: paged.entries,
    truncated: paged.truncated,
    ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
  };
}
