import type { BodyType, ItemDetail, Level, SessionEvent, Tier } from '@agents-io/protocol';
import type { Visibility } from './log.js';

export interface TierFilter {
  minLevel?: Level;
  /** Body types to leave out. Never removes events a human must answer. */
  optOut?: string[];
}

const LEVEL_RANK: Record<Level, number> = { primary: 0, detail: 1, debug: 2 };

/** RECOMMENDATION §2.6. `full` gets everything; the others a fixed whitelist. */
const CARD: ReadonlySet<BodyType> = new Set<BodyType>([
  'session.state',
  'input.admitted',
  'input.consumed',
  'input.cancelled',
  'input.rejected',
  'turn.started',
  'turn.delivery_added',
  'turn.completed',
  'text.snapshot',
  'item.started',
  'item.completed',
  'plan.updated',
  'headline',
  'notice',
  'delivery.settled',
  'render.anchor',
  // Feature `session.placement`: where the session runs (no content), so a card client re-reads it.
  'session.placed',
  // Feature `session.config`: what the next turns run was changed (names only), so every client follows.
  'config.changed',
  // Feature `session.archive`: the session was put away or back (no content), so every client's list follows.
  'session.archived',
  // Feature `session.rename`: the session's title set or cleared by a person (SI-2), so every client's list follows.
  'session.titled',
  // Feature `session.role`: the session's role set or cleared by the owner (SI-11), so every client's list follows.
  'session.role',
  // Feature `session.info`: what a harness start ran with (SI-3, no content), so every client's list follows.
  'session.started',
  // Feature `pane.close`: a pane-hosted session's agent is about to end and its tab to close (the hook point; no content).
  'session.closing',
  // Launch material (PL-12): what a launch got (a rev, names; no content), so a card client re-reads the placement.
  'launch.material',
  // Feature `session.compacted` (HC-10): durable typed compaction boundary (with optional bounded summary), so every client can draw a divider.
  'session.compacted',
  // Feature `reach.listen.line` (OV-4, RF-17): audit event when a framed line or input is typed into an observed pane (metadata only).
  'observe.typed',
]);
const HEADLINE: ReadonlySet<BodyType> = new Set<BodyType>(['session.state', 'turn.started', 'turn.completed', 'headline']);
const FINAL: ReadonlySet<BodyType> = new Set<BodyType>(['turn.started', 'turn.completed', 'text.snapshot']);

/**
 * Events a human must see on any tier: approvals routed to people. The lane marks
 * them with `audience: 'approval'`; a `request.opened` carrying a human resolver
 * counts even if a producer forgot the audience.
 */
export function mustDeliver(e: SessionEvent): boolean {
  if (e.audience === 'approval') return true;
  return e.body.t === 'request.opened' && e.body.resolver?.kind === 'human';
}

export function defaultVisibility(tier: Tier): Visibility[] {
  return tier === 'full' ? ['participants', 'operators'] : ['participants'];
}

/** Whether `e` reaches a subscriber at `tier`. Approvals routed to humans always do. */
export function passes(e: SessionEvent, tier: Tier, filter: TierFilter = {}, visibility = defaultVisibility(tier)): boolean {
  if (mustDeliver(e)) return e.visibility !== 'internal' || visibility.includes('internal');
  if (!visibility.includes(e.visibility)) return false;
  if (filter.minLevel && LEVEL_RANK[e.level] > LEVEL_RANK[filter.minLevel]) return false;
  if (filter.optOut?.includes(e.body.t)) return false;
  const b = e.body;
  switch (tier) {
    case 'full':
      return true;
    case 'card':
      if (!CARD.has(b.t)) return false;
      if (b.t === 'text.snapshot') return e.audience === 'answer' || e.audience === 'commentary';
      return true;
    case 'headline':
      return HEADLINE.has(b.t);
    case 'final':
      if (!FINAL.has(b.t)) return false;
      if (b.t === 'text.snapshot') return b.final && e.audience === 'answer';
      return true;
  }
}

/**
 * Strip all text and paths from `ItemSummary.detail` at non-`full` tiers (INVARIANTS SI-4):
 * drops `path`, `to`, `prompt`, `report`, `description`, `command`, `cwd`; keeps `kind`, `op`,
 * `added`, `removed`, `cut`, and structured non-text metadata.
 */
function stripDetail(detail: ItemDetail): ItemDetail {
  if (detail.kind === 'file') {
    return {
      kind: 'file',
      files: detail.files.map((f) => ({
        op: f.op,
        ...(f.added !== undefined ? { added: f.added } : {}),
        ...(f.removed !== undefined ? { removed: f.removed } : {}),
      })),
      ...(detail.cut ? { cut: true as const } : {}),
    };
  }
  if (detail.kind === 'read') {
    return {
      kind: 'read',
      files: detail.files.map((f) => ({ op: f.op })),
      ...(detail.cut ? { cut: true as const } : {}),
    };
  }
  // Forward-compatible defensive strip for additive detail kinds (subagent, command, …).
  const out: Record<string, unknown> = {};
  const STRIP_KEYS = new Set(['prompt', 'report', 'description', 'command', 'cwd', 'path', 'to']);
  for (const [k, v] of Object.entries(detail as Record<string, unknown>)) {
    if (!STRIP_KEYS.has(k)) out[k] = v;
  }
  return out as ItemDetail;
}

/** Strip what a tier does not render: `native` outside `full`, item text/paths on card (SI-4). */
export function project(e: SessionEvent, tier: Tier): SessionEvent {
  if (tier === 'full') return e;
  const { native: _native, ...rest } = e;
  const b = rest.body;
  if (
    (b.t === 'item.started' || b.t === 'item.completed') &&
    (b.item.inputSummary !== undefined || b.item.result !== undefined || b.item.detail !== undefined)
  ) {
    const { inputSummary: _i, result: _r, detail, ...item } = b.item;
    return { ...rest, body: { ...b, item: { ...item, ...(detail !== undefined ? { detail: stripDetail(detail) } : {}) } } };
  }
  return rest;
}
