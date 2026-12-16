import { Type, type Static, type TProperties } from '@sinclair/typebox';
import { InputRecord } from './inbound.js';
import { HarnessCaps, RunSpec } from './run.js';
import { HarnessEvent, ObservePane } from './events.js';
import { HarnessDeclares } from './wire.js';
import { MODEL_NAME_PATTERN } from './model-source.js';
import { Decision } from './requests.js';
import { StartupStage } from './slots.js';
import { check, errors } from './validate.js';
import { ExecAgentTools } from './agent-tools.js';
import { SKILL_SET_LIMITS, SkillSetSkill } from './skill-set.js';

/*
 * The executor link (docs/design/host-executor §3, §5): a session host and an executor, the
 * process that drives harnesses on another machine (or another account), over one WebSocket. The
 * executor dials the host by default; the host may dial an executor it can reach instead (§4.3).
 * Either way the executor proves which machine it is with its machine token in the upgrade's
 * `Authorization: Bearer` header, and after the upgrade both directions speak the same frames:
 * UTF-8 JSON text frames, one object per frame, each with `t`. Unknown `t` values and unknown
 * fields are ignored so either side can be newer, with one exception: the bodies of `open` and
 * `startTurn` are closed lists (`execRefusedField`), because the executor's config, not the host,
 * decides what runs on its machine (§4.7).
 *
 * These are their own schemas, not the harness bridge's frames (`wire.ts`): the bridge's `open`
 * carries a session key, a host cwd and an MCP token, none of which a host may send here. Only
 * leaf schemas (`InputRecord`, `RunSpec`, `HarnessEvent`) are shared.
 *
 * This file holds what the first increment (§12.3) speaks: enrollment (the invite link, the join
 * request and its answers, the machine token), `welcome`/`hello`/`resume`, acks, events, results,
 * `ping`/`pong`/`bye`, and the commands `open`, `startTurn`, `interrupt`, `close`. Optional
 * `steer` and `respond` commands require their corresponding features in `hello`.
 *
 * Observe-only (docs/design/observe-only §2.5, increments 1b and 1c), additive: inventory `mode:
 * "observe"`, `hello.observed` and the `observed` frame (terminal agents, metadata only), `open` with
 * `resume` on an observe instance to adopt one, the error codes `observe_gone` and
 * `input_unavailable`, the unknown-outcome code `process_exited`. Its sessions' `session.bound`
 * carries `observe` (`events.ts`).
 *
 * Pane-hosted agents (docs/design/session-placement §5, step 1a), additive: the executor feature
 * `pane`, `open.pane` (the harness's own terminal UI in a new herdr tab on that machine),
 * `ExecOpenValue.hosting` / `.pane` / `.cwd` / `.paneStart`, `place.check` with `pane`, the error
 * codes `herdr_unavailable`, `pane_unsupported`, `pane_start_failed` (with `detail`).
 *
 * Pane input (observe-only §5.3 increment 4, session-placement §5.6 step 2; herdr and Claude Code),
 * additive: a session whose `session.bound.observe` says `input: "pane"` takes `startTurn` (typed into
 * its pane under the exact-box rule); the error codes `agent_blocked` (retryable) and `input_too_long`,
 * the unknown-outcome code `delivery_unconfirmed`.
 *
 * Cards and stop in a pane (observe-only §6, §5.7 increment 5, session-placement §5.6 step 3; herdr
 * and Claude Code), additive: the executor feature `respond` and the command `respond` (a decision for
 * a request the binding's session opened: a menu card in its pane; cid `r:<requestId>`, answered
 * `{state: "applied"}`), the error codes `stale_request` (the menu changed or went away: nothing was
 * pressed; a fresh card shows what is there now) and `decision_unavailable` (the menu does not offer
 * that decision). A host sends `respond` only to an executor whose `hello` lists `respond`; an
 * executor declares cards only to a host whose `welcome.features` lists `respond` (`EXEC_HOST_FEATURES`).
 *
 * Driven headless `respond` (host-executor §5.3, §6.7, §9.3; INVARIANTS HX-11), additive: the
 * executor feature `respond.driven` and host feature `respond.driven`, `EXEC_ERRORS.unknown_request`,
 * `ExecRespondValue.state: "applied" | "already_resolved"`, and `ExecOpenValue.openRequests` on a
 * `rebound` answer. A host sends `respond` for a driven headless binding only to an executor whose
 * `hello` lists `respond.driven`, recording the command atomically with `request.resolved`
 * (`prepareRespond`) and fencing it with the binding's `esid`; the executor journals a
 * `respond.intent` before dispatching to the harness (at most once across drops and restarts),
 * re-emits open requests on `open` rebind, and withdraws requests the harness no longer holds.
 *
 * Exit and restarts of a pane-hosted agent (session-placement §5.6 step 1c), additive: an `open` with
 * `pane` of a binding whose terminal UI an earlier executor process launched answers `rebound` once
 * that same process (pid and start time) is found alive again (no tab, no launch); one whose terminal
 * UI exited answers with `paneStart.state: "pending"` and starts it again with `--resume <its native
 * id>` in one new tab at the next `startTurn` (an `open` with `pane` may then name that id in
 * `resume`; at most one such tab per open, PL-9). Before any such tab the native id's holder is checked: a live process another hand
 * started in a herdr pane is followed instead (with a notice), one elsewhere refuses with the error
 * code `native_in_use`, and a check that could not run with `held_unknown` (PL-7).
 *
 * Closing what agents-io opened (session-placement §5.7, PL-9 as amended), additive: the executor
 * feature `pane.close`, the command `paneClose` (cid `c:<id>`, answered `ExecPaneCloseValue`), the
 * query op `pane.tabs` (the tabs its journal says it opened, read only), the error codes
 * `session_busy`, `input_pending`, `close_failed`, `pane_unsupported` with `detail.reason`
 * `headless` | `unproven`, and the durable event `session.closing` (the hook point: a close began,
 * before it ends the agent; a `notice` follows when it then ended nothing). An older executor lists
 * no `pane.close`: a host closes nothing there. Newer (decision 68): `paneClose` also ends the agent
 * in a terminal agents-io did not open (a person's a pane binding follows, or one an observe binding
 * adopted) and keeps that tab; `ExecPaneCloseValue.tab` says which (`closed` | `kept`).
 */

/** The WebSocket subprotocol; it fixes the frame version (only `welcome` repeats it as `v`). */
export const EXEC_SUBPROTOCOL = 'aio-exec.1';

/** `v` of `welcome`. */
export const EXEC_VERSION = 1 as const;
const EV = Type.Literal(EXEC_VERSION);

/** The link's path on the host's listener (and on an executor that listens, §4.3). */
export const EXEC_PATH = '/executor';
/** An invite link is `<publicUrl>/executor/join/<invite code>` (§4.1). */
export const EXEC_JOIN_PATH = '/executor/join/';

/** Link limits and timers (§3, §5.3, §6.4). The host's `welcome.limits` may lower the frame and window ones. */
export const EXEC_LIMITS = {
  /** The upgrade budget: from the TCP connection to the end of the upgrade, where the token is checked. */
  handshakeMs: 10_000,
  /** A 1 MiB blob chunk in base64 plus its envelope. */
  maxFrame: 2 * 1024 * 1024,
  /** Durable events (and their bytes) in flight before an ack. */
  window: { events: 512, bytes: 8 * 1024 * 1024 },
  /** WebSocket ping interval, both sides. */
  pingMs: 15_000,
  /** App-level `ping` frame interval, both sides, for proxies that swallow control frames. */
  appPingMs: 30_000,
  /** A side that has received nothing this long closes the link: the machine is away, not gone. */
  silenceMs: 45_000,
  /** Unanswered commands per binding. */
  maxUnansweredPerBinding: 64,
  /** How long the host waits for a `res` on a live link before it treats the command as dropped (resent on the next sync, never rerun). */
  resDeadlineMs: { open: 60_000, other: 15_000 },
  /** How long the executor lets one adapter call run; past it a journaled intent answers `unknown` (`adapter_timeout`). */
  adapterDeadlineMs: { open: 45_000, other: 10_000 },
  /** `startTurn` while the previous turn of the binding is still ending is held this long, then `busy`. */
  busyHoldMs: 30_000,
} as const;

/** WebSocket close codes of a live link. A refused token never gets this far: the upgrade answers `EXEC_UPGRADE_STATUS`. */
export const EXEC_CLOSE = {
  /** Planned two-slot host handover (RFC 6455 Service Restart): executor fast-reconnects. */
  handover: 1012,
  protocol: 4400,
  /** The machine was revoked, or re-joined with a new token (§4.5, §4.6). */
  revoked: 4403,
  /** A newer link of the same machine took over; reason `duplicate_token` when two processes keep taking it from each other (§3). */
  superseded: 4409,
  rateLimited: 4429,
} as const;

/** HTTP answers that refuse a link at the upgrade, before any frame; nothing else is revealed (§3). */
export const EXEC_UPGRADE_STATUS = {
  /** Unknown or wrong token. */
  tokenRefused: 401,
  revoked: 403,
  rateLimited: 429,
} as const;

// ---- Ids and encodings ----------------------------------------------------
// base32 is RFC 4648, lowercase, no padding; binary and secrets are base64url without padding (§2.2).

/** 128 random bits after a prefix. */
const rid = (prefix: string) => Type.String({ pattern: `^${prefix}_[a-z2-7]{26}$` });

/** A host (one per tenant): `h_` + 16 base32 characters. */
export const ExecHostId = Type.String({ pattern: '^h_[a-z2-7]{16}$' });
/** A machine as one host knows it: `m_` + 20 base32 characters, minted by the host at invite. */
export const ExecMachineId = Type.String({ pattern: '^m_[a-z2-7]{20}$' });
/** A binding lineage (session × instance on one machine), minted by the host; opaque to the executor. */
export const ExecBid = rid('b');
/** A compute binding (one harness open on the executor). */
export const ExecEsid = rid('e');
export const ExecJid = rid('j');
export const ExecInstanceId = rid('i');

const Count = Type.Integer({ minimum: 0 });
const Pos = Type.Integer({ minimum: 1 });

// ---- Enrollment (§4.1, §4.2) ----------------------------------------------

/** The one-time code of an invite link: `aioi_` + 128 random bits in base32. The host stores only its SHA-256. */
export const ExecInviteCode = Type.String({ pattern: '^aioi_[a-z2-7]{26}$' });

const MACHINE_TOKEN = /^aiom_(m_[a-z2-7]{20})_([A-Za-z0-9_-]{43})$/;

/**
 * The machine token: `aiom_<machineId>_<secret>`, the secret 256 random bits in base64url. Sent on
 * every connection as `Authorization: Bearer <token>`, never in a URL, a frame or a log line. The
 * host stores only its SHA-256.
 */
export const ExecMachineToken = Type.String({ pattern: MACHINE_TOKEN.source });

/**
 * The token the host presents when it dials an executor that listens (§4.3): `aiod_` + 256 random
 * bits in base64url. The executor keeps only its SHA-256.
 */
export const ExecDialToken = Type.String({ pattern: '^aiod_[A-Za-z0-9_-]{43}$' });

const SESSION_TOKEN = /^aios_(h_[a-z2-7]{16})_([A-Za-z0-9_-]{43})$/;

/**
 * A host-minted, machine-bound bearer token for remote agent reach (`aios_<hostId>_<43 b64url>`).
 * Sent in `open.reachToken` (in memory on the wire only) and in `rpc.token` / `session.hello`.
 * The host stores only its SHA-256 hash.
 */
export const ExecSessionToken = Type.String({ pattern: SESSION_TOKEN.source });
export type ExecSessionToken = Static<typeof ExecSessionToken>;

/** Extract `hostId` from a well-formed session token, or `undefined` if malformed. */
export function parseSessionTokenHostId(token: string): string | undefined {
  const m = SESSION_TOKEN.exec(token);
  return m ? m[1] : undefined;
}

/**
 * The parts of a machine token, or `undefined` when it is not one. Both parts may contain `_`, so
 * it is parsed by fixed lengths, never split on `_`. The `machineId` part only finds the row; the
 * host still compares the whole token's hash.
 */
export function parseExecMachineToken(token: string): { machineId: string; secret: string } | undefined {
  const m = MACHINE_TOKEN.exec(token);
  return m ? { machineId: m[1]!, secret: m[2]! } : undefined;
}

/** A machine token from its parts; throws when they do not make one. */
export function execMachineToken(machineId: string, secret: string): string {
  const token = `aiom_${machineId}_${secret}`;
  if (!MACHINE_TOKEN.test(token)) throw new Error('not a machine id and a 43-character base64url secret');
  return token;
}

/** The token of an `Authorization: Bearer <token>` header, or `undefined`. The scheme is case-insensitive. */
export function parseExecBearer(header: string | undefined): string | undefined {
  const m = header === undefined ? null : /^Bearer +([^\s]+) *$/i.exec(header);
  return m ? m[1] : undefined;
}

/** The invite link for a code: `<publicUrl>/executor/join/<code>`. */
export function execInviteLink(publicUrl: string, code: string): string {
  return `${publicUrl.replace(/\/+$/, '')}${EXEC_JOIN_PATH}${code}`;
}

/**
 * An invite link's join URL (where the executor posts, without query or fragment) and its code, or
 * `undefined` when it is not an `http(s)://…/executor/join/<code>` link. A `publicUrl` with a path
 * prefix (behind a reverse proxy) keeps it.
 */
export function parseExecInviteLink(link: string): { joinUrl: string; code: string } | undefined {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const m = /\/executor\/join\/(aioi_[a-z2-7]{26})$/.exec(u.pathname);
  if (!m || u.username || u.password) return undefined;
  return { joinUrl: `${u.origin}${u.pathname}`, code: m[1]! };
}

/**
 * Executor → host, `POST` to the invite link; the same request long-polls (`EXEC_JOIN.pollMs`)
 * until the owner approves. `joinNonce` (128 random bits, base64url) is kept by the executor until
 * it has its token, so running `join` again with the same link continues the same join. The host
 * records `hostname` and the peer address for the approve card; `harnesses` are names only.
 */
export const ExecJoinRequest = Type.Object({
  joinNonce: Type.String({ pattern: '^[A-Za-z0-9_-]{22}$' }),
  hostname: Type.String({ maxLength: 255 }),
  os: Type.String({ maxLength: 64 }),
  exec: Type.Object({ version: Type.String({ maxLength: 64 }) }),
  harnesses: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 64 }),
});
export type ExecJoinRequest = Static<typeof ExecJoinRequest>;

/** `202`: recorded, waiting for the owner's approval; poll again. */
export const ExecJoinPending = Type.Object({
  machineId: ExecMachineId,
  hostId: ExecHostId,
  state: Type.Literal('pending'),
  /** The owner's name for the machine, so the waiting side can say what to approve (`aio executor approve <name>`). */
  name: Type.Optional(Type.String()),
});
export type ExecJoinPending = Static<typeof ExecJoinPending>;

/**
 * `200`: approved. Minted at this answer; a lost answer is replaced by fresh tokens on the next
 * poll with the same `joinNonce`. The executor writes `token` before it drops its `joinNonce`.
 * `wsUrl` is where it dials (`ws://` or `wss://`, path `EXEC_PATH`).
 */
export const ExecJoinGranted = Type.Object({
  machineId: ExecMachineId,
  hostId: ExecHostId,
  wsUrl: Type.String({ pattern: '^wss?://' }),
  token: ExecMachineToken,
  dialToken: ExecDialToken,
});
export type ExecJoinGranted = Static<typeof ExecJoinGranted>;

/** Every other answer: a non-2xx status with this body (the shape of `AdminError`). */
export const ExecJoinRefused = Type.Object({ error: Type.Object({ code: Type.String(), message: Type.String() }) });
export type ExecJoinRefused = Static<typeof ExecJoinRefused>;

/**
 * The join refusals and their statuses. `code_used`: another `joinNonce` holds the invite, or it is
 * used up. `rejected`: the owner tapped Reject; the invite is free again for the right machine.
 * A code the executor does not know is handled by its status.
 */
export const EXEC_JOIN_REFUSALS = {
  unknown_code: 404,
  code_used: 409,
  expired: 410,
  rejected: 403,
} as const;
export type ExecJoinRefusal = keyof typeof EXEC_JOIN_REFUSALS;

/** Join timers (§4.1). */
export const EXEC_JOIN = {
  /** One long-poll waits this long for the owner's answer, then answers `202` again. */
  pollMs: 50_000,
  /** An invite, used or pending, expires this long after it was made. */
  inviteTtlMs: 7 * 24 * 60 * 60 * 1000,
} as const;

// ---- Link (§4.4, §5.2) ----------------------------------------------------

export const ExecLimits = Type.Object({
  maxFrame: Pos,
  window: Type.Object({ events: Pos, bytes: Pos }),
});
export type ExecLimits = Static<typeof ExecLimits>;

export const EXEC_UPDATE_LIMITS = {
  maxBundleBytes: 64 * 1024 * 1024,
  maxChunkBytes: 262_144,
  maxConcurrentHostTransfers: 4,
  wsBackpressureBytes: 1_048_576,
  httpsIdleTimeoutMs: 15_000,
  chunkTimeoutMs: 15_000,
} as const;

export const EXEC_BLOB_LIMITS = {
  maxChunkBytes: 256 * 1024,
  chunkTimeoutMs: 15_000,
  maxBlobBytes: 64 * 1024 * 1024,
  /** The largest blob an executor pushes (`blob.put`): the host store's own default limit. */
  maxPutBytes: 20 * 1024 * 1024,
  /** Blobs being pushed at once on one link. */
  maxPutsInFlight: 4,
} as const;

export const ExecutorVersionRelation = Type.Union([
  Type.Literal('current'),
  Type.Literal('behind'),
  Type.Literal('ahead'),
  Type.Literal('unknown'),
]);
export type ExecutorVersionRelation = Static<typeof ExecutorVersionRelation>;

export const ExecutorUpdatePolicy = Type.Union([
  Type.Literal('automatic'),
  Type.Literal('offered'),
  Type.Literal('pinned'),
]);
export type ExecutorUpdatePolicy = Static<typeof ExecutorUpdatePolicy>;

export const ExecutorUpdateState = Type.Union([
  Type.Literal('idle'),
  Type.Literal('offered'),
  Type.Literal('staging'),
  Type.Literal('switching'),
  Type.Literal('probation'),
  Type.Literal('failed'),
  Type.Literal('rolled_back'),
  Type.Literal('unmanaged'),
  Type.Literal('unsupported'),
]);
export type ExecutorUpdateState = Static<typeof ExecutorUpdateState>;

/** Host release offer carried on `welcome.release` and `update.offer` / `update.apply` (feature `update`, EU-1/EU-3). */
export const ExecReleaseOffer = Type.Object({
  version: Type.String({ minLength: 1, maxLength: 64 }),
  format: Type.Literal('portable-js'),
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  size: Type.Integer({ minimum: 1, maximum: EXEC_UPDATE_LIMITS.maxBundleBytes }),
  url: Type.Optional(Type.String({ pattern: '^https://[^\\s]+$' })),
  policy: ExecutorUpdatePolicy,
});
export type ExecReleaseOffer = Static<typeof ExecReleaseOffer>;

/** Live transfer progress reported on `ExecUpdateReport` during bundle staging. */
export const ExecUpdateProgress = Type.Object({
  bytesDone: Count,
  bytesTotal: Count,
  bytesPerSec: Type.Optional(Type.Number({ minimum: 0 })),
});
export type ExecUpdateProgress = Static<typeof ExecUpdateProgress>;

/** Executor update & keeper status reported in `hello.update` and `update.status` (feature `update`, EU-2/EU-5). */
export const ExecUpdateReport = Type.Object({
  managed: Type.Boolean(),
  state: ExecutorUpdateState,
  targetVersion: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  activeSlot: Type.Optional(Type.Union([Type.Literal('a'), Type.Literal('b')])),
  keeperRestartNeeded: Type.Optional(Type.Boolean()),
  quarantinedVersion: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  progress: Type.Optional(ExecUpdateProgress),
  errorCode: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  error: Type.Optional(Type.String()),
});
export type ExecUpdateReport = Static<typeof ExecUpdateReport>;

/**
 * Host → executor, the first frame after the upgrade. The executor checks that `hostId` is the host
 * it joined and sends nothing before this. The host has committed `hostEpoch` durably before it
 * sends it; an executor that has seen a higher one answers `bye{stale_host_epoch, seen}` (§4.4).
 */
export const ExecWelcome = Type.Object({
  t: Type.Literal('welcome'),
  v: EV,
  hostId: ExecHostId,
  hostEpoch: Pos,
  linkEpoch: Pos,
  limits: ExecLimits,
  features: Type.Array(Type.String({ minLength: 1 })),
  /** Feature `update`: matching host release offer when a portable bundle is available. */
  release: Type.Optional(ExecReleaseOffer),
});
export type ExecWelcome = Static<typeof ExecWelcome>;

/** Either side, every `EXEC_LIMITS.appPingMs`; answered by `pong` with the same `ts`. */
export const ExecPing = Type.Object({ t: Type.Literal('ping'), ts: Count });
export type ExecPing = Static<typeof ExecPing>;
export const ExecPong = Type.Object({ t: Type.Literal('pong'), ts: Count });
export type ExecPong = Static<typeof ExecPong>;

/** Why a side ends the link (`host_handover` pairs with `EXEC_CLOSE.handover` = 1012). A reason a side does not know is a plain close. */
export const EXEC_BYE_REASONS = ['host_stopping', 'host_handover', 'executor_stopping', 'executor_handover', 'revoked', 'superseded', 'stale_host_epoch'] as const;
export type ExecByeReason = (typeof EXEC_BYE_REASONS)[number];

/** Either side, before it closes. `seen`: with `stale_host_epoch`, the highest `hostEpoch` the executor has seen. */
export const ExecBye = Type.Object({ t: Type.Literal('bye'), reason: Type.String(), seen: Type.Optional(Pos) });
export type ExecBye = Static<typeof ExecBye>;

// ---- Sync (§5.2) ----------------------------------------------------------

/** Executor → host while replaying/compacting before `hello` (pre-sync `starting` mode). */
export const ExecStarting = Type.Object({
  t: Type.Literal('starting'),
  stage: StartupStage,
  startedAt: Type.Optional(Type.Number()),
  updatedAt: Type.Optional(Type.Number()),
  bytesDone: Type.Optional(Count),
  bytesTotal: Type.Optional(Count),
  records: Type.Optional(Count),
  segmentsDone: Type.Optional(Count),
  segmentsTotal: Type.Optional(Count),
  message: Type.Optional(Type.String()),
});
export type ExecStarting = Static<typeof ExecStarting>;

/** One harness the executor's config offers (`hello.inventory`). The host caches it so it can answer while the machine is away. */
/** Discoverable session options. Account data and launch arguments stay on the executor. */
export const HarnessOptions = Type.Object({
  managed: Type.Boolean(),
  displayName: Type.String(),
  state: Type.Union([Type.Literal('ready'), Type.Literal('login'), Type.Literal('failed')]),
  choices: Type.Array(Type.Object({
    kind: Type.Union([Type.Literal('model'), Type.Literal('mode'), Type.Literal('effort')]),
    current: Type.Optional(Type.String()),
    options: Type.Array(Type.Object({ value: Type.String(), label: Type.String() })),
  })),
});
export type HarnessOptions = Static<typeof HarnessOptions>;
export const ExecInventoryEntry = Type.Object({
  native: Type.Optional(HarnessOptions),
  /** The executor-local name a host's `open.harness` names. */
  name: Type.String({ minLength: 1 }),
  /** The adapter kind behind it. */
  kind: Type.String({ minLength: 1 }),
  /** Explicit ACP flavor configured on this instance (e.g. `agy`, `claude`), when `kind === 'acp'` and `flavor` is set. */
  flavor: Type.Optional(Type.String({ minLength: 1 })),
  version: Type.String(),
  /**
   * `drive`, or `observe` (docs/design/observe-only §2.2): an instance that adopts a terminal agent a
   * person started by hand (`open` with `resume`), never starts one; its caps are all false; or
   * `pane` (docs/design/session-placement §5.3, step 1b): a pane-only instance, which takes an `open`
   * only with `pane` (its terminal UI in a new herdr tab, never headless), as the host's own machine
   * (`local`) offers its instances. A string so a later mode does not fail an older host's check.
   */
  mode: Type.String(),
  caps: HarnessCaps,
  declares: HarnessDeclares,
  methods: Type.Array(Type.String()),
});
export type ExecInventoryEntry = Static<typeof ExecInventoryEntry>;

/** Same complete inventory as hello. Only after a live change and welcome.features inventory. */
export const ExecInventoryFrame = Type.Object({ t: Type.Literal('inventory'), inventory: Type.Array(ExecInventoryEntry) });
export type ExecInventoryFrame = Static<typeof ExecInventoryFrame>;

/**
 * What the executor's journal knows of one turn. `intent-inflight`: this process journaled the
 * intent and is still in the harness call (its result follows on this link). `intent-orphaned`: an
 * earlier process wrote it, so the executor has already settled the turn `executor_restarted`.
 */
export const ExecTurnState = Type.Union([
  Type.Literal('intent-inflight'),
  Type.Literal('intent-orphaned'),
  Type.Literal('accepted'),
  Type.Literal('running'),
  Type.Literal('completed'),
  Type.Literal('lost'),
]);
export type ExecTurnState = Static<typeof ExecTurnState>;

export const ExecHelloBinding = Type.Object({
  bid: ExecBid,
  esid: ExecEsid,
  gen: Count,
  /** The highest event sequence the journal holds for this binding. */
  lastX: Count,
  /** Events at or below it were trimmed (the last `ack` the journal kept): a replay can start no lower than `ackX + 1`. */
  ackX: Count,
  he: Pos,
  nativeId: Type.Optional(Type.String()),
  /** Every command with `n ≤ floorN` was compacted (only after a `rack` covered it). */
  floorN: Count,
  /** The highest command number the journal has seen. A command above `floorN` it does not list provably never reached it. */
  maxN: Count,
  turns: Type.Array(Type.Object({ turnId: Type.String(), n: Pos, state: ExecTurnState })),
  openRequests: Type.Optional(Type.Array(Type.String())),
});
export type ExecHelloBinding = Static<typeof ExecHelloBinding>;

/**
 * The state of a terminal agent in the `observed` lists (docs/design/observe-only §2.5): the
 * `session.state` names. In a herdr pane it is herdr's `agent_status` (`blocked` → `requires_action`).
 */
export const OBSERVED_STATES = ['running', 'idle', 'requires_action', 'unknown'] as const;
export type ObservedState = (typeof OBSERVED_STATES)[number];

/**
 * Where a terminal agent runs: the multiplexer (`herdr`, `tmux`, … or `none`) and, in a pane the
 * executor bound, its server (herdr's session name; the tmux socket) and pane id in the
 * multiplexer's own names (pane ids are unique only per server); the terminal program (`ssh`,
 * `iTerm2`, …). A display joins its own live terminal of that pane to the session by `(server, pane)`.
 */
export const ExecObservedWhere = Type.Object(
  {
    mux: Type.String(),
    server: Type.Optional(Type.String()),
    pane: Type.Optional(Type.String()),
    terminal: Type.Optional(Type.String()),
    workspaceId: Type.Optional(Type.String({ maxLength: 128 })),
    workspaceLabel: Type.Optional(Type.String({ maxLength: 128 })),
    tabId: Type.Optional(Type.String({ maxLength: 128 })),
    tabLabel: Type.Optional(Type.String({ maxLength: 128 })),
  },
  { additionalProperties: true },
);
export type ExecObservedWhere = Static<typeof ExecObservedWhere>;

/**
 * One harness-spawned subagent child of an observed terminal agent (EX-9, OV-8):
 * metadata only (id, kind, parent, state, optional role and startedAt), never prompts, titles, or content.
 * Subagents are never offered as standalone observed agents, never auto-adopted, and never take a binding.
 */
export const ExecObservedChild = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 256 }),
    kind: Type.Literal('subagent'),
    parent: Type.String({ minLength: 1, maxLength: 256 }),
    state: Type.Union([
      Type.Literal('running'),
      Type.Literal('completed'),
      Type.Literal('failed'),
      Type.Literal('ended'),
    ]),
    role: Type.Optional(Type.String({ maxLength: 128 })),
    startedAt: Type.Optional(Count),
  },
  { additionalProperties: true },
);
export type ExecObservedChild = Static<typeof ExecObservedChild>;

/** A conversation an unbound terminal agent could be in (`ExecObserved.candidates`): its native id and last write (epoch ms). */
export const ExecObservedChoice = Type.Object({ nativeId: Type.String({ minLength: 1, maxLength: 256 }), lastAt: Count }, { additionalProperties: true });
export type ExecObservedChoice = Static<typeof ExecObservedChoice>;

/**
 * One terminal agent the executor sees (`hello.observed`, the `observed` frame): metadata only, never
 * a title or anything else from the conversation (OV-8). `ref` is stable while the process lives;
 * `harness` is the observe instance an `open` names to adopt it (with `resume: nativeId`), possible
 * only when `bound`; `cwd` has the home shortened to `~`; `note` says in one line why it is unbound.
 */
export const ExecObserved = Type.Object(
  {
    ref: Type.String({ minLength: 1, maxLength: 64 }),
    harness: Type.String({ minLength: 1 }),
    kind: Type.String({ minLength: 1 }),
    /** Canonical harness kind (`claude-code`, `codex`, `agy`, …), normalized by the executor. */
    harnessKind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    nativeId: Type.Optional(Type.String()),
    /** Authoritative top-level conversation id resolved by the executor (argv, registry, subagent parent); emitted only when `bound` is true. */
    conversationId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    bound: Type.Boolean(),
    live: Type.Boolean(),
    startedAt: Count,
    cwd: Type.Optional(Type.String()),
    where: ExecObservedWhere,
    state: Type.String(),
    input: Type.String(),
    note: Type.Optional(Type.String()),
    /**
     * herdr did not answer for its pane in the executor's last scan: `where.pane`, `state` and
     * `input` are what herdr said last for the same process (a slow herdr flips nothing). A change of
     * this flag alone raises no `rev`, so the host may see it late.
     */
    herdrStale: Type.Optional(Type.Boolean()),
    /** Feature `origin` (SI-3, OV-8): registry metadata only (never titles or content). */
    version: Type.Optional(Type.String({ maxLength: 64 })),
    client: Type.Optional(Type.String({ maxLength: 64 })),
    /** Feature `dispatches` (EX-9, OV-8): count of currently running harness-spawned subagent children. */
    runningChildren: Type.Optional(Count),
    /** Feature `dispatches` (EX-9, OV-8): harness-spawned subagent children (metadata only, never content/prompts). */
    children: Type.Optional(Type.Array(ExecObservedChild, { maxItems: 64 })),
    /**
     * Unbound because several conversations could be its (OV-2): those a person could choose from
     * with the query `observe.choose` (feature `observe.choose`), the last written first; native ids
     * and minute-rounded last writes (epoch ms) only, never titles (OV-8).
     */
    candidates: Type.Optional(Type.Array(ExecObservedChoice, { maxItems: 8 })),
  },
  { additionalProperties: true },
);
export type ExecObserved = Static<typeof ExecObserved>;

/** At most this many entries in one list, bound (and adopted) entries first; at most one list per `minMs`. */
export const EXEC_OBSERVED_LIMITS = { maxEntries: 512, minMs: 2_000 } as const;
/** Entry cap used when talking to an older host whose `welcome.features` does not list `observed.512`. */
export const EXEC_OBSERVED_LEGACY_MAX_ENTRIES = 64 as const;

/**
 * A kept list the executor could not confirm (its scans fail: `ps` does not answer on a loaded
 * machine): failing `since` (epoch ms), `reason` in one line. Its entries are the last good scan's.
 */
export const ExecObservedStale = Type.Object({ since: Count, reason: Type.String({ maxLength: 512 }) }, { additionalProperties: true });
export type ExecObservedStale = Static<typeof ExecObservedStale>;

/**
 * Executor → host, whenever its list of terminal agents changed (at most every 2 s): the whole list
 * each time, `rev` rising per executor process. The host keeps the last one per machine.
 *
 * Newer, optional: `scannedAt` (epoch ms) the good scan the list is from; `stale` when the scans
 * after it fail. A failing executor sends one frame with `stale` (same `rev`, same entries) when it
 * starts failing and one without when it lists again; it never sends an empty list it did not scan.
 */
export const ExecObservedFrame = Type.Object({
  t: Type.Literal('observed'),
  rev: Count,
  list: Type.Array(ExecObserved, { maxItems: EXEC_OBSERVED_LIMITS.maxEntries }),
  scannedAt: Type.Optional(Count),
  stale: Type.Optional(ExecObservedStale),
});
export type ExecObservedFrame = Static<typeof ExecObservedFrame>;

/**
 * Feature `pane` (docs/design/session-placement §5.3, step 1b): whether this machine can start an
 * agent in a new herdr tab, as the executor saw it when it said `hello`: `state` (`ready`,
 * `no_workspace`, `not_running`, `not_installed`, `server_unknown`, `off`), the herdr `servers`
 * running then, its `pane.default` (`pane` | `headless`: what a create that names this machine and
 * says no `pane` gets, for a client that declared `session.pane`; built-in `headless` until pane
 * input lands) and the `kinds` that may run in a pane. A create asks again (`place.check` with
 * `pane`), so a stale `state` never decides one.
 */
export const ExecPaneInfo = Type.Object(
  {
    state: Type.String(),
    servers: Type.Optional(Type.Array(Type.String())),
    default: Type.Union([Type.Literal('pane'), Type.Literal('headless')]),
    kinds: Type.Array(Type.String()),
  },
  { additionalProperties: true },
);
export type ExecPaneInfo = Static<typeof ExecPaneInfo>;

export { EXEC_AGENT_TOOLS_LIMITS, ExecAgentTools, ExecHerdrHome, ExecSessionHookHome } from './agent-tools.js';
export { formatAgentTools, skillProfileLabel, tildePath } from './agent-tools-format.js';

/**
 * Configured concurrency limits reported by an executor (`hello.limits`; absent from older
 * executors or when no limits are configured).
 */
export const ExecLimitsInfo = Type.Object(
  {
    /** Configured cap on concurrent headless harnesses (`limits.maxConcurrentHarnesses`; absent when unlimited). */
    maxConcurrentHarnesses: Type.Optional(Pos),
    /** Configured cap on live non-observe bindings per host (`limits.maxBindings`; absent when unlimited). */
    maxBindings: Type.Optional(Pos),
  },
  { additionalProperties: true },
);
export type ExecLimitsInfo = Static<typeof ExecLimitsInfo>;

/**
 * Executor → host, sent whenever the executor's active headless harness count changes after `hello`.
 * Older hosts ignore unknown frame types.
 */
export const ExecCapacity = Type.Object({
  t: Type.Literal('capacity'),
  activeHarnesses: Count,
});
export type ExecCapacity = Static<typeof ExecCapacity>;

/**
 * Feature `skills`: what became of one skill of the host's set at one place (`ExecSkillSetReport.targets[]`):
 * the skill, its folder, and `state`: `installed`, `updated`, `unchanged`, `removed` (it left the set),
 * `conflict` (a folder of that name this executor did not install, or another host's: left as is),
 * `modified` (installed here but edited since: left as is), `unsafe` (a folder it may not write),
 * `failed` (`note` says why).
 */
export const ExecSkillSetTarget = Type.Object(
  {
    skill: Type.String({ maxLength: SKILL_SET_LIMITS.nameChars }),
    path: Type.String({ maxLength: SKILL_SET_LIMITS.pathReportChars }),
    state: Type.String({ maxLength: 32 }),
    note: Type.Optional(Type.String({ maxLength: SKILL_SET_LIMITS.noteChars })),
  },
  { additionalProperties: true },
);
export type ExecSkillSetTarget = Static<typeof ExecSkillSetTarget>;

/**
 * Feature `skills`: the host's skill set as an executor has it, in `hello.skills` and `skills.status`:
 * `version` the set it has (absent: none of this host's yet), `at` when it last installed it,
 * `state` `ok` (every skill in place at every place), `refused` (some left: `conflict`, `modified`,
 * `unsafe`) or `failed` (`error`, or a place that failed); `counts` per target state; `targets` the
 * places, those left first (at most `SKILL_SET_LIMITS.maxReportTargets`); `home` the machine's home (paths read as `~/…`).
 */
export const ExecSkillSetReport = Type.Object(
  {
    version: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
    at: Count,
    state: Type.String({ maxLength: 32 }),
    counts: Type.Record(Type.String({ maxLength: 32 }), Count),
    targets: Type.Array(ExecSkillSetTarget, { maxItems: SKILL_SET_LIMITS.maxReportTargets }),
    error: Type.Optional(Type.String({ maxLength: SKILL_SET_LIMITS.noteChars })),
    /** The machine's home directory, so a reader can write the paths as `~/…`. */
    home: Type.Optional(Type.String({ maxLength: SKILL_SET_LIMITS.pathReportChars })),
  },
  { additionalProperties: true },
);
export type ExecSkillSetReport = Static<typeof ExecSkillSetReport>;

/** Executor → host, first frame after `welcome`. */
export const ExecHello = Type.Object({
  t: Type.Literal('hello'),
  jid: ExecJid,
  instanceId: ExecInstanceId,
  /** The last `resume.syncN` this journal stored; lower than the host's record means the journal was rolled back. 0 before the first sync. */
  syncN: Count,
  exec: Type.Object({ impl: Type.String(), version: Type.String(), features: Type.Array(Type.String()) }),
  inventory: Type.Array(ExecInventoryEntry),
  defaults: Type.Object({ cwd: Type.Optional(Type.String()) }),
  buffer: Type.Object({ state: Type.Union([Type.Literal('ok'), Type.Literal('full')]), unackedBytes: Count }),
  bindings: Type.Array(ExecHelloBinding),
  /** The terminal agents the executor sees now (observe-only §2.5; absent from an executor without observe instances). */
  observed: Type.Optional(Type.Array(ExecObserved, { maxItems: EXEC_OBSERVED_LIMITS.maxEntries })),
  /** The `rev` of `observed`. */
  observedRev: Type.Optional(Count),
  /**
   * Newer: `unknown` when the executor observes but has not listed its terminal agents yet (its
   * first scan has not succeeded: no `observed`, no `observedRev`). The host keeps the machine's last
   * list, marked stale, instead of replacing it with an empty one; the `observed` frame that follows
   * the first good scan replaces it. Absent with no `observed`: the executor observes nothing.
   */
  observedState: Type.Optional(Type.Literal('unknown')),
  /** Feature `pane`: whether it can start an agent in a new herdr tab now (`ExecPaneInfo`); absent from an executor without the feature. */
  pane: Type.Optional(ExecPaneInfo),
  /** Feature `update`: keeper-managed / update status at connect time. */
  update: Type.Optional(ExecUpdateReport),
  /** What it keeps for the agents on its machine (`ExecAgentTools`); absent from an older executor. */
  agentTools: Type.Optional(ExecAgentTools),
  /** Feature `skills` (`ExecSkillSetReport`): the host's skill set as this machine has it; absent: it has none of this host's yet. */
  skills: Type.Optional(ExecSkillSetReport),
  /** Configured concurrency limits (`limits.maxConcurrentHarnesses`, `limits.maxBindings`); absent from older executors or when unconfigured. */
  limits: Type.Optional(ExecLimitsInfo),
  /** Number of active headless harnesses running on this executor at connect time; absent from older executors. */
  activeHarnesses: Type.Optional(Count),
});
export type ExecHello = Static<typeof ExecHello>;

/**
 * Host → executor, the answer to `hello`. Per binding: replay every durable event above `acks`,
 * then the host resends outstanding commands in `n` order. `syncN` is stored by the host before it
 * sends this; the executor stores it (fsync) before it replays.
 */
export const ExecResume = Type.Object({
  t: Type.Literal('resume'),
  acks: Type.Record(Type.String(), Count),
  racks: Type.Record(Type.String(), Count),
  bindings: Type.Record(Type.String(), Type.Union([Type.Literal('keep'), Type.Literal('close')])),
  /** `false`: the host's cursors name another journal, or this one was rolled back. */
  jidKnown: Type.Boolean(),
  syncN: Pos,
});
export type ExecResume = Static<typeof ExecResume>;

/** Host → executor: every event of the binding with `x ≤ a[bid]` is in the host's log; cumulative. */
export const ExecAck = Type.Object({ t: Type.Literal('ack'), a: Type.Record(Type.String(), Count) });
export type ExecAck = Static<typeof ExecAck>;

/** Host → executor: every command result of the binding with `n ≤ r[bid]` is recorded on the host; the executor may compact them. */
export const ExecRack = Type.Object({ t: Type.Literal('rack'), r: Type.Record(Type.String(), Count) });
export type ExecRack = Static<typeof ExecRack>;

// ---- Events (§5.4) --------------------------------------------------------

/**
 * Executor → host, one durable event. `x` is gapless per binding within one journal. `e` is
 * untrusted: the host rebuilds it (provenance, turn fence) before its session layer sees it.
 * `closed` rides on the last event of a binding whose harness ended by itself.
 */
export const ExecEv = Type.Object({
  t: Type.Literal('ev'),
  bid: ExecBid,
  esid: ExecEsid,
  gen: Count,
  x: Pos,
  e: HarnessEvent,
  /** When task.receipt was negotiated, exact event cursors for a delayed task completion.
   * Never grant access, indicate a successful launch or change a turn by themselves. */
  task: Type.Optional(Type.Object({ launchX: Pos, endX: Pos })),
  /** agy.wake: the exact native completion and the immediately following planner start repeat this tuple. */
  agyWake: Type.Optional(Type.Object({ noticeStep: Pos, itemId: Type.String({ maxLength: 256 }), jobId: Type.String({ maxLength: 128 }) })),
  closed: Type.Optional(Type.Object({ reason: Type.String() })),
});
export type ExecEv = Static<typeof ExecEv>;

/**
 * Executor → host, one passing event (§5.4, class E): a `text.delta` or an event the harness says is
 * `ephemeral` (`item.progress`: a running subagent's latest step; a non-final `text.snapshot`). It has
 * no `x`, is never journaled on either side and is never acked: the executor coalesces it per item
 * (latest wins, deltas joined), sends it at most `EXEC_EPH_LIMITS.perFlush` per `flushMs` and drops it
 * while the link is down, not yet synced, or backed up; `lossy` marks the first one of a binding after
 * a drop. The host's session layer keeps it as it keeps its own harnesses' passing events (published to
 * subscribers, a bounded ring, never in the log). Sent only to a host whose `welcome.features` lists
 * `eph` (an older host ignores an unknown frame type anyway, but would be sent it for nothing).
 */
export const ExecEph = Type.Object({
  t: Type.Literal('eph'),
  bid: ExecBid,
  esid: ExecEsid,
  gen: Count,
  e: HarnessEvent,
  lossy: Type.Optional(Type.Literal(true)),
});
export type ExecEph = Static<typeof ExecEph>;

/**
 * Passing events over the link (`ExecEph`). Executor: queued frames are sent every `flushMs`, at most
 * `perFlush` at a time; at most `maxQueued` wait (the oldest dropped past it); a binding's joined
 * `text.delta` stops growing at `deltaChars` (the rest dropped: the item's final text comes durable);
 * nothing is sent while the socket holds more than `backpressureBytes` unsent (what waits is dropped).
 * Host: at most `hostPerSecond` per link are taken (the rest dropped, the link kept), and at most
 * `hostQueued` wait per session for its lane (the oldest dropped).
 */
export const EXEC_EPH_LIMITS = { flushMs: 100, perFlush: 16, maxQueued: 256, deltaChars: 64 * 1024, backpressureBytes: 256 * 1024, hostPerSecond: 200, hostQueued: 64 } as const;

/** `HarnessEvent.src` of an executor event: `<jid>:<bid>:<x>`, the cursor the host's log row carries (§6.3). */
export function execSrc(jid: string, bid: string, x: number): string {
  return `${jid}:${bid}:${x}`;
}

export function parseExecSrc(src: string): { jid: string; bid: string; x: number } | undefined {
  const m = /^(j_[a-z2-7]{26}):(b_[a-z2-7]{26}):([1-9][0-9]*)$/.exec(src);
  const x = m ? Number(m[3]) : NaN;
  return m && Number.isSafeInteger(x) ? { jid: m[1]!, bid: m[2]!, x } : undefined;
}

// ---- Commands (§5.3) ------------------------------------------------------

/**
 * Error codes of the first increment's commands, and whether retrying can help (§5.3.1). The host
 * maps a refused `startTurn` to a failed turn (retryable ones requeue the inputs once) and a refused
 * `open` to a failed open.
 */
export const EXEC_ERRORS = {
  /** A turn of the binding is still running. */
  busy: { retryable: true },
  /** The executor's journal is full; the host keeps the inputs queued until the machine says `ok`. */
  busy_buffer_full: { retryable: true },
  /** The command's `esid` is not the binding's current compute binding. */
  stale_binding: { retryable: true },
  /** A lower lane generation than the binding's. */
  stale_gen: { retryable: true },
  /** `maxBindings` or `maxConcurrentHarnesses` reached. */
  limit_reached: { retryable: true },
  /** The adapter threw before anything of the turn could have happened. */
  start_failed: { retryable: false },
  /** The adapter refused the profile name (a name the instance's config does not list falls back to the adapter's default for it, §4.7). */
  profile_refused: { retryable: false },
  /** A field outside the closed list (`execRefusedField`); the message names it. */
  field_refused: { retryable: false },
  /** A cwd outside the executor config's `cwdRoots`; the message gives the reason and the path as sent. */
  cwd_refused: { retryable: false },
  /** A cwd inside the roots that is missing or unreadable; the message gives the reason and the path as sent. */
  cwd_missing: { retryable: false },
  /** `open.harness` is not in the executor's config. */
  harness_unknown: { retryable: false },
  /**
   * The native session to resume is not on this machine (a re-join on other hardware, §4.6). On
   * `open` the host opens again without `resume`; on `startTurn` the inputs are requeued once.
   */
  resume_missing: { retryable: true },
  /** A lower `hostEpoch` than one the executor has seen: an older host process. */
  stale_host_epoch: { retryable: false },
  /** The intent was journaled by an earlier process, or the command is at or below `floorN`: it may have run; it is never run again. */
  unknown: { retryable: false },
  /** The command failed its schema. */
  bad_command: { retryable: false },
  /** Observe: the terminal agent exited, or no live terminal agent holds that native id (observe-only §2.5). */
  observe_gone: { retryable: false },
  /** Observe: terminal-agent discovery failed transiently (`ps` / scan failed); retry on the next scan. */
  observe_unavailable: { retryable: true },
  /** Observe: no way to type into that terminal agent now (read only). */
  input_unavailable: { retryable: false },
  /**
   * Observe, pane input (observe-only §5.3, increment 4): the pane is not ready for a paste (a dialog,
   * someone typing in its input box, the agent working, an unknown screen, herdr's state not `idle` or
   * `done`). Nothing was typed; the host keeps the input and tries again at the session's next idle.
   */
  agent_blocked: { retryable: true },
  /** Observe, pane input: the rendered input is over 16 KiB; nothing was typed. */
  input_too_long: { retryable: false },
  /** Pane: herdr does not answer or cannot open a tab on this machine (`detail.reason`: `not_installed` | `not_running` | `off` | `server_unknown` | `no_workspace`). */
  herdr_unavailable: { retryable: false },
  /** Pane: this instance's kind cannot run in a pane here (`detail.reason: "kind"`, `detail.kind`). */
  pane_unsupported: { retryable: false },
  /** Pane: the tab, the launch or the start failed (`detail.step`: `tab` | `launch` | `exited`; `detail.pane` when a tab exists). Never retried: a tab may be open. */
  pane_start_failed: { retryable: false },
  /**
   * Pane, step 1c (PL-7): the native id the terminal UI would start again on is held by a live
   * process this executor cannot follow (outside a herdr pane, or one agents-io drives through
   * another binding; `detail.where`, `detail.pid`). Nothing was started; it is refused again while
   * that process lives.
   */
  native_in_use: { retryable: false },
  /**
   * Pane, step 1c (PL-7): whether a live process holds that native id, or whether the terminal UI it
   * launched still runs, could not be checked here (`ps` did not answer, or an older journal has no
   * start time to compare). Nothing was started; the message says to try again.
   */
  held_unknown: { retryable: false },
  /** Models: no source on this machine knows `namedModel` (`detail.sources`: the sources asked). */
  model_unknown: { retryable: false },
  /**
   * Models: the name is known and not ready here (`detail.why`, from the source), or of another
   * kind than the instance (`detail.harness`, `.kind`), or it cannot run here (`detail.reason`:
   * `model_launch` this harness cannot take a resolved model's settings, `bypass_models` the
   * instance bypasses permissions by model id, `pane` a pane binding cannot change its settings).
   */
  model_unavailable: { retryable: false },
  /** Models: the resolver timed out, exited non-zero or printed something unparsable (`detail.source`, `detail.reason`, `detail.stderr`: its one stderr line). */
  model_source_failed: { retryable: false },
  /** Models: the resolver's answer has a wrong field, a variable or an argument a resolver may not set (`detail.field`, `detail.arg`; PL-8). */
  model_source_invalid: { retryable: false },
  /**
   * Models: a `startTurn` whose `namedModel` needs other process settings than the binding was
   * opened with; the host closes the binding and opens it again with `resume`, then runs the turn.
   */
  reopen_needed: { retryable: false },
  /**
   * Respond (observe-only §6, increment 5): the request is not open on that screen any more (the menu
   * changed, went away, or the session is not followed here). Nothing was pressed; a menu still shown
   * gets a fresh card.
   */
  stale_request: { retryable: false },
  /**
   * Respond: the menu does not offer that decision (its card's `allowedDecisions` say which it does),
   * an answer names no option of it, or an older executor without `respond.driven` refuses a driven
   * headless request. Nothing was pressed or sent.
   */
  decision_unavailable: { retryable: false },
  /**
   * Respond (feature `respond.driven`, host-executor §5.3): the driven harness no longer holds that
   * request (it was cancelled, exited, or the binding moved to a newer `esid`). Nothing was sent.
   */
  unknown_request: { retryable: false },
  /**
   * Pane close (docs/design/session-placement §5.7, feature `pane.close`): a turn is running in the
   * tab (its transcript has one open, a card or the choiceless request is open, or its registry says
   * busy). Nothing was sent; `force` stops the turn first.
   */
  session_busy: { retryable: false },
  /**
   * Pane close: someone may be typing in the tab (text in its input box, a dialog the session did
   * not open, a startup screen such as a sign-in, or a screen that cannot be read). Nothing was sent;
   * `force` closes it anyway (what was typed there ends with the process).
   */
  input_pending: { retryable: false },
  /**
   * Pane close: the agent did not end within the wait after SIGTERM (`detail.step: "process"`; the tab
   * closes when it ends), or herdr did not close the pane (`detail.step: "tab"`; the agent ended).
   */
  close_failed: { retryable: false },
  /**
   * Launch material (docs/design/launch-material, PL-12): the owner's command or file failed and its
   * section says `onFail: "refuse"` (`detail.reason`, `detail.stderr`: its one redacted stderr line).
   * Nothing was started.
   */
  launch_material_failed: { retryable: false },
  /** Feature `run.provider` (decision 84): no provider of that id on this machine now (`detail.provider`); nothing was started. */
  provider_unknown: { retryable: false },
  /** Feature `run.provider`: the provider is of another harness kind than the instance (`detail.kind`). */
  provider_other_harness: { retryable: false },
} as const satisfies Record<string, { retryable: boolean }>;
export type ExecErrorCode = keyof typeof EXEC_ERRORS;

export function execError(code: ExecErrorCode, message: string, detail?: Record<string, unknown>): ExecError {
  return { code, message, retryable: EXEC_ERRORS[code].retryable, ...(detail ? { detail } : {}) };
}

/**
 * The `error.code` of a turn whose outcome is unknown (§8.1), as far as this increment detects them;
 * `delivery_unconfirmed`: an input typed into a terminal agent's pane whose transcript never showed
 * it (observe-only §5.4: never typed again).
 */
export const EXEC_UNKNOWN_OUTCOME_CODES = ['executor_restarted', 'adapter_timeout', 'executor_reset', 'process_exited', 'delivery_unconfirmed'] as const;

/** Fields every command carries (§5.1). `gen` is the lane generation; `esid` is sent when the host knows the compute binding. */
const cmd = <K extends string, P extends TProperties>(op: K, body: P) =>
  Type.Object({
    t: Type.Literal('cmd'),
    cid: Type.String({ minLength: 1 }),
    /** Per-binding command number, +1 per command the host records; the executor applies a binding's commands in `n` order. */
    n: Pos,
    op: Type.Literal(op),
    bid: ExecBid,
    gen: Count,
    esid: Type.Optional(ExecEsid),
    /** The host's `hostEpoch`: fences an older host process. */
    he: Pos,
    ...body,
  });

/**
 * Deployment policy for startup prompts shown by a terminal program in a pane before it is ready.
 * Default (when absent or unspecified): folder-trust prompts are auto-answered (`"auto"`) unless
 * `trust: "ask"` is set or `trustRoots` is given (auto inside those roots, ask outside); cosmetic
 * onboarding screens (`cosmetic`) default to `"auto"`; bypass-warning and API-key prompts stay
 * `"ask"` unless the session's own launch profile/env requested them (`"ask"` forces asking even
 * then). Login/sign-in prompts are never auto-answered.
 */
export const PaneStartupPolicySchema = Type.Object(
  {
    /** Directory roots under which folder-trust prompts are auto-answered (outside roots asks when `trust` is unset; realpath-checked on the machine; supports `~`). */
    trustRoots: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    /** Folder-trust prompts: `"auto"` (default when `trustRoots` is unset) or `"ask"`. */
    trust: Type.Optional(Type.Union([Type.Literal('ask'), Type.Literal('auto')])),
    /** Cosmetic first-run onboarding prompts (theme picker, security notes): `"auto"` (default) or `"ask"`. */
    cosmetic: Type.Optional(Type.Union([Type.Literal('ask'), Type.Literal('auto')])),
    /** Bypass-permissions confirmation: `"auto"` (only when profile requested bypass & not isolated) or `"ask"` (always ask). */
    bypassWarning: Type.Optional(Type.Union([Type.Literal('ask'), Type.Literal('auto')])),
    /** Custom API-key confirmation: `"auto"` (only when injected by agents-io) or `"ask"` (always ask). */
    apiKey: Type.Optional(Type.Union([Type.Literal('ask'), Type.Literal('auto')])),
    /** Codex's "Hooks need review" (hooks in its home not trusted yet): `"auto"` (default: "Trust all and continue") or `"ask"`. */
    hooks: Type.Optional(Type.Union([Type.Literal('ask'), Type.Literal('auto')])),
  },
  { additionalProperties: false },
);
export type PaneStartupPolicy = Static<typeof PaneStartupPolicySchema>;

/** Validate `PaneStartupPolicy` path roots (each must be absolute or `~` / `~/...`, with no NUL byte). */
export function badPaneStartupPolicy(p: PaneStartupPolicy): string | undefined {
  if (p.trustRoots !== undefined) {
    for (const root of p.trustRoots) {
      if (root.includes('\0')) return `trustRoots entry ${JSON.stringify(root)} contains a NUL byte`;
      if (root !== '~' && !root.startsWith('~/') && !root.startsWith('/')) {
        return `trustRoots entry ${JSON.stringify(root)} must be an absolute path or start with "~/"`;
      }
    }
  }
  return undefined;
}

/**
 * Layer a per-agent `PaneStartupPolicy` over a machine's `PaneStartupPolicy`.
 * Explicitly set fields on `agent` override `machine`; when `agent` sets `trustRoots` without
 * setting `trust`, an inherited `machine.trust` is cleared so the agent's root list governs.
 */
export function mergePaneStartupPolicy(
  machine?: PaneStartupPolicy,
  agent?: PaneStartupPolicy,
): PaneStartupPolicy | undefined {
  if (!machine && !agent) return undefined;
  const out: PaneStartupPolicy = { ...(machine ?? {}) };
  if (machine?.trustRoots !== undefined) out.trustRoots = [...machine.trustRoots];
  if (!agent) return out;
  if (agent.trustRoots !== undefined) {
    out.trustRoots = [...agent.trustRoots];
    if (agent.trust === undefined) delete out.trust;
  }
  if (agent.trust !== undefined) out.trust = agent.trust;
  if (agent.cosmetic !== undefined) out.cosmetic = agent.cosmetic;
  if (agent.bypassWarning !== undefined) out.bypassWarning = agent.bypassWarning;
  if (agent.apiKey !== undefined) out.apiKey = agent.apiKey;
  return out;
}

/**
 * `open.pane` (feature `pane`, docs/design/session-placement §5.2): `server` the herdr server (its
 * session name; absent: the executor config's `pane.server`, else herdr's default), `label` the new
 * tab's fixed label (≤ 40 characters). With `pane.label`, omission creates a neutral tab owned
 * by this binding. `start` says when the terminal UI starts: `now` at the open, `turn` at
 * the binding's first `startTurn`, with that turn's input as its initial prompt (the tab opens at
 * the open either way). The command line, the environment and the session id are the executor's.
 * Step 1c: an `open` of a binding whose terminal UI already ran (a reopen) opens no tab: it follows
 * that process again (`mode: "rebound"`), or, once it exited, starts it again with `--resume` in a
 * new tab at the next `startTurn` (`paneStart.state: "pending"`).
 */
export const ExecPaneOpen = Type.Object({
  server: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  /** When true, the executor may start the named server on demand if it is not running yet. */
  managed: Type.Optional(Type.Boolean()),
  label: Type.Optional(Type.String({ maxLength: 40 })),
  start: Type.Union([Type.Literal('now'), Type.Literal('turn')]),
  /** Optional per-agent startup prompt policy layered over the machine's `pane.startupPolicy`. */
  startupPolicy: Type.Optional(PaneStartupPolicySchema),
});
export type ExecPaneOpen = Static<typeof ExecPaneOpen>;

/**
 * One-way title change on an already live link (feature pane.label). No RPC, outbox or replay.
 * The executor chooses the tab from this binding's journal. Server and pane are assertions only.
 */
export const ExecPaneLabel = Type.Object({
  t: Type.Literal('pane.label'),
  bid: ExecBid,
  labelId: Type.String({ minLength: 1, maxLength: 64 }),
  server: Type.String({ minLength: 1, maxLength: 128 }),
  pane: Type.String({ minLength: 1, maxLength: 128 }),
  seq: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  label: Type.String({ minLength: 1, maxLength: 40 }),
});
export type ExecPaneLabel = Static<typeof ExecPaneLabel>;

/**
 * Open (or rebind) the binding's harness. `esid` naming the live compute binding rebinds it to the
 * new `gen`; otherwise a fresh open, closing any older one. `harness` names an instance of the
 * executor's own config; it builds the open arguments from that config plus these fields only.
 */
export const ExecOpenCmd = cmd('open', {
  harness: Type.String({ minLength: 1 }),
  /** Absent: the executor config's `defaultCwd`. `~` is expanded, then the path and its realpath are checked against `cwdRoots`. */
  cwd: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * A native id without the host's machine prefix: any native session of that harness on this machine,
   * including one started in a terminal there. On an observe instance it is required: the terminal
   * agent to adopt (its `observed` entry's `nativeId`); `run` is then a placeholder the instance ignores.
   */
  resume: Type.Optional(Type.String({ minLength: 1 })),
  importHistory: Type.Optional(Type.Literal(true)),
  /** `profile` is a name looked up in the instance's own profiles; `harness` is the host's instance name and is not used. */
  run: RunSpec,
  instructions: Type.Optional(Type.String()),
  /** Can only restrict. */
  disallowedTools: Type.Optional(Type.Array(Type.String())),
  /** Can only restrict. */
  isolatedPosture: Type.Optional(Type.Boolean()),
  /** Adapter options from the per-kind allowlist; no kind allows any yet, so any key is refused. */
  options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  /**
   * Feature `pane` (docs/design/session-placement §5.2): run the harness's own terminal UI in a new
   * herdr tab on this machine instead of headless. Only to an executor whose `hello` lists `pane`.
   */
  pane: Type.Optional(ExecPaneOpen),
  /**
   * Feature `models` (docs/design/session-placement §2.3): a model name this machine's resolver
   * turns into the harness's settings here (env, unset, allowlisted arguments, model, effort). A
   * name, never settings: the executor resolves it at this open and at a rebuild (the journal keeps
   * the name only, PL-2). Only to an executor whose `hello` lists `models`.
   */
  namedModel: Type.Optional(Type.String({ pattern: MODEL_NAME_PATTERN })),
  /**
   * Feature `agent.rpc`: host-minted, machine-bound session token attached in memory on the wire
   * (never persisted to the host outbox or executor journal).
   */
  reachToken: Type.Optional(ExecSessionToken),
});
export type ExecOpenCmd = Static<typeof ExecOpenCmd>;

/** Start a turn. The executor journals its intent (fsync) before it calls the harness, so a retry never runs it twice. */
export const ExecStartTurnCmd = cmd('startTurn', {
  turnId: Type.String({ minLength: 1 }),
  inputs: Type.Array(InputRecord),
  run: Type.Optional(RunSpec),
  /**
   * Feature `models`: the turn's model name. Its cached resolution gives the turn's model and
   * effort; one whose process settings differ from the binding's is refused `reopen_needed`.
   */
  namedModel: Type.Optional(Type.String({ pattern: MODEL_NAME_PATTERN })),
});
export type ExecStartTurnCmd = Static<typeof ExecStartTurnCmd>;

/** Feature `steer.driven`: one message into this compute session and turn, with no run change. */
export const ExecSteerCmd = cmd('steer', {
  esid: ExecEsid,
  turnId: Type.String({ minLength: 1 }),
  inputs: Type.Array(InputRecord, { minItems: 1, maxItems: 1 }),
});
export type ExecSteerCmd = Static<typeof ExecSteerCmd>;

/** Interrupt one named turn, never a later one. */
export const ExecInterruptCmd = cmd('interrupt', { turnId: Type.String({ minLength: 1 }) });
export type ExecInterruptCmd = Static<typeof ExecInterruptCmd>;

export const ExecCloseCmd = cmd('close', { reason: Type.String() });
export type ExecCloseCmd = Static<typeof ExecCloseCmd>;

/**
 * Feature `respond` (observe-only §6, increment 5) and `respond.driven` (host-executor §5.3, §9.3):
 * the decision for a request the binding's session opened. For a pane card, its keys stay on the
 * executor (`stale_request`, `decision_unavailable`, `unknown`). For a driven headless binding
 * (feature `respond.driven`, fenced by `esid`), the executor journals a `respond.intent` (fsync)
 * before calling the harness and answers `{ state: "applied" | "already_resolved" }`, or refuses
 * `unknown_request` / `unknown`.
 */
export const ExecRespondCmd = cmd('respond', { requestId: Type.String({ minLength: 1, maxLength: 512 }), decision: Decision });
export type ExecRespondCmd = Static<typeof ExecRespondCmd>;

/**
 * Feature `pane.close` (docs/design/session-placement §5.7, INVARIANTS PL-9): end the binding's
 * agent in the terminal it runs in, then close that tab only if this executor opened it; each step
 * decided by a fact about what it acts on (decision 68), never by where the session came from.
 * The agent: the process the executor proved is the session's harness (alive, the same start time,
 * running that harness): the one it launched in its own tab (its journal's `launch`), the one a
 * pane binding follows in a terminal a person opened (its `hand` record), or the one an observe
 * binding adopted (its cursor's `owner`); the same refusals and the same end (SIGTERM, a bounded
 * SIGKILL only when forced and quiet) for each. The tab: closed only when its journal proves it
 * opened it (`tab.done` and `launch`: terminal id, that pid with its start time); any other is
 * kept with the person's shell in it (`ExecPaneCloseValue.tab`). `why`: what asked (`archive`,
 * `close`, `clean`); `by`: who (a principal id, for the notice); `force`: stop a running turn first
 * and close over text in the input box; `tab`: one start's tab of the binding (its journaled `cid`)
 * for the clean-up, closed only with no live agent there (an exited one's, or agents-io's launcher
 * before its `exec`); a live agent there is refused `session_busy` (only its session's close,
 * without `tab`, ends it). Answered `ExecPaneCloseValue`, or refused `pane_unsupported`
 * (`detail.reason`: `headless` its agent runs in no terminal here; `unproven` a process or a tab it
 * cannot prove the session's now, e.g. a shell or another process at the root of a tab it opened,
 * or a pid now running something else), `herdr_unavailable`, `session_busy`, `input_pending`,
 * `close_failed` (`detail.step`: `process` | `tab`). Never deletes the harness's transcript. Only
 * to an executor whose `hello` lists `pane.close`.
 */
export const ExecPaneCloseCmd = cmd('paneClose', {
  why: Type.Union([Type.Literal('archive'), Type.Literal('close'), Type.Literal('clean')]),
  by: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  force: Type.Optional(Type.Boolean()),
  tab: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});
export type ExecPaneCloseCmd = Static<typeof ExecPaneCloseCmd>;

/**
 * Feature `run.apply`: type a model, effort or mode chosen from the host into the binding's terminal UI
 * now, as the harness's own slash commands, instead of before the next message (a terminal agents-io
 * started in a tab, or one a person opened and it follows: decision 68). `run` is the run the session
 * has now; only what differs from what the terminal was last asked is typed. Answered
 * `ExecApplyRunValue`: `applied`, or `deferred` while a turn is open, a message or card is pending or
 * its screen takes no typing right now (it is typed before the next message as without this command).
 * Refused `input_unavailable` (no live terminal for the binding, the terminal takes no
 * input from here, the model or effort is not one it takes). Only to an executor whose `hello` lists
 * `run.apply`.
 */
export const ExecApplyRunCmd = cmd('applyRun', {
  run: Type.Object({
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    effort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    mode: Type.Optional(Type.Union([Type.Literal('default'), Type.Literal('plan')])),
  }),
});
export type ExecApplyRunCmd = Static<typeof ExecApplyRunCmd>;

export const ExecCmd = Type.Union([ExecOpenCmd, ExecStartTurnCmd, ExecSteerCmd, ExecInterruptCmd, ExecCloseCmd, ExecRespondCmd, ExecPaneCloseCmd, ExecApplyRunCmd]);
export type ExecCmd = Static<typeof ExecCmd>;
export type ExecOp = ExecCmd['op'];

/**
 * Deterministic command ids: a resend of the same command has the same `cid`, so the executor
 * answers it from its journal. `he` is in the open and close ids because `gen` alone can be minted
 * again after a host crash.
 */
export const execCid = {
  open: (bid: string, he: number, gen: number) => `o:${bid}:${he}:${gen}`,
  startTurn: (turnId: string) => `t:${turnId}`,
  interrupt: (turnId: string) => `i:${turnId}`,
  steer: (id: string) => `s:${id}`,
  close: (bid: string, he: number, gen: number) => `x:${bid}:${he}:${gen}`,
  respond: (requestId: string, scope?: string) => (scope ? `r:${scope}:${requestId}` : `r:${requestId}`),
  /** One close request (its `opId`, or a fresh id): a copy of it gets the stored answer. */
  paneClose: (id: string) => `c:${id}`,
  /** One change typed now (a fresh id per change: it is never replayed). */
  applyRun: (id: string) => `a:${id}`,
} as const satisfies Record<ExecOp, (...a: never[]) => string>;

/**
 * How a pane start went (`ExecOpenValue.paneStart`, feature `pane`): `started` the terminal UI is up
 * on the executor's session id; `waiting` it is at a startup screen the person answers in the tab
 * (a choiceless request is open); `pending` the tab is open and the terminal UI starts with the
 * binding's first turn (`start: "turn"`); `failed` with `error` (`pane_start_failed`).
 */
export const ExecPaneStart = Type.Object({
  state: Type.Union([Type.Literal('started'), Type.Literal('waiting'), Type.Literal('pending'), Type.Literal('failed')]),
  error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String(), retryable: Type.Boolean(), detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())) })),
});
export type ExecPaneStart = Static<typeof ExecPaneStart>;

/** `open` answers this. No absolute path is returned. */
/** Feature `origin` (SI-3): what an executor open learned about the harness start. */
export const ExecStarted = Type.Object(
  {
    version: Type.Optional(Type.String({ maxLength: 64 })),
    createdBy: Type.Optional(Type.String({ maxLength: 64 })),
    model: Type.Optional(Type.String({ maxLength: 128 })),
    effort: Type.Optional(Type.String({ maxLength: 64 })),
    client: Type.Optional(Type.String({ maxLength: 64 })),
    startedAt: Type.Optional(Type.Number()),
    flags: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 32 })),
    permissionMode: Type.Optional(Type.String({ maxLength: 64 })),
  },
  { additionalProperties: true },
);
export type ExecStarted = Static<typeof ExecStarted>;

/** Feature `pane.tab` (SI-3): the herdr tab agents-io opened for a pane-hosted session, with optional workspace/tab labels. */
export const ExecTab = Type.Object({
  server: Type.String({ minLength: 1, maxLength: 128 }),
  id: Type.String({ minLength: 1, maxLength: 128 }),
  pane: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  workspaceId: Type.Optional(Type.String({ maxLength: 128 })),
  workspaceLabel: Type.Optional(Type.String({ maxLength: 128 })),
  label: Type.Optional(Type.String({ maxLength: 128 })),
});
export type ExecTab = Static<typeof ExecTab>;

export const ExecOpenValue = Type.Object({
  esid: ExecEsid,
  mode: Type.Union([Type.Literal('rebound'), Type.Literal('opened'), Type.Literal('rebuilt')]),
  nativeId: Type.Optional(Type.String()),
  adopted: Type.Optional(Type.Boolean()),
  /** Feature `pane`: what runs the harness (`pane`: its terminal UI in a herdr tab; absent: headless). */
  hosting: Type.Optional(Type.Union([Type.Literal('headless'), Type.Literal('pane')])),
  /** Feature `pane`: the tab's root pane, in herdr's names (`ObservePane`). */
  pane: Type.Optional(ObservePane),
  /** Feature `pane.tab`: the herdr tab opened by agents-io. */
  tab: Type.Optional(ExecTab),
  /** Feature `origin`: what the open learned about the harness start. */
  started: Type.Optional(ExecStarted),
  /** The directory it runs in, this machine's home shortened to `~` (PL-1). */
  cwd: Type.Optional(Type.String()),
  paneStart: Type.Optional(ExecPaneStart),
  /** Feature `respond.driven` (host-executor §5.3): request ids still held by the live compute binding on a `rebound` answer. */
  openRequests: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /**
   * On a `rebound` answer: the binding follows a terminal that runs on its own (a pane, or one a
   * person opened), live or followed again. The requests on that terminal's screen are its
   * session's own (it keeps or resolves them from what it reads); `openRequests` lists only the
   * `requireHuman` requests this executor holds.
   */
  followed: Type.Optional(Type.Literal(true)),
});
export type ExecOpenValue = Static<typeof ExecOpenValue>;

/** `startTurn` answers this. `unknown`: the intent exists but its result was lost; the turn ends ambiguous, never rerun. */
export const ExecStartTurnValue = Type.Object({ state: Type.Union([Type.Literal('accepted'), Type.Literal('unknown')]) });
export type ExecStartTurnValue = Static<typeof ExecStartTurnValue>;

export const ExecInterruptValue = Type.Object({ state: Type.Union([Type.Literal('interrupting'), Type.Literal('not_running')]) });
export type ExecInterruptValue = Static<typeof ExecInterruptValue>;

/** `respond` answers this (feature `respond` / `respond.driven`): the decision was applied, or the driven binding already resolved the request. */
export const ExecRespondValue = Type.Object({ state: Type.Union([Type.Literal('applied'), Type.Literal('already_resolved')]) });
export type ExecRespondValue = Static<typeof ExecRespondValue>;

/**
 * `paneClose` answers this (feature `pane.close`): `closed` the agent ended (and the pane of a tab
 * it opened is closed, or herdr had removed it); `not_running` nothing of the session's was left to
 * end; `closing` the agent was asked to end (SIGTERM) and has not yet: a tab it opened closes when it
 * ends. `pane`: herdr's pane id it closed (or was in), `server` herdr's server. `tab`: `closed` a
 * tab this executor opened, `kept` a terminal it did not open (a person's: their shell holds it again).
 */
export const ExecPaneCloseValue = Type.Object({
  state: Type.Union([Type.Literal('closed'), Type.Literal('not_running'), Type.Literal('closing')]),
  pane: Type.Optional(Type.String()),
  server: Type.Optional(Type.String()),
  tab: Type.Optional(Type.Union([Type.Literal('closed'), Type.Literal('kept')])),
});
export type ExecPaneCloseValue = Static<typeof ExecPaneCloseValue>;

/** `applyRun` answers this (feature `run.apply`). */
export const ExecApplyRunValue = Type.Object({ state: Type.Union([Type.Literal('applied'), Type.Literal('deferred')]) });
export type ExecApplyRunValue = Static<typeof ExecApplyRunValue>;

/**
 * One tab `pane.tabs` lists (feature `pane.close`, session-placement §5.7): a tab this executor's
 * journal says it opened, and what it is now. `state`: `running` (the agent it launched runs
 * there), `exited` (it ended; herdr keeps the pane and says so), `closing` (a close is pending),
 * `kept` (not ours to close now: `why` says, e.g. a shell or another process runs there, herdr
 * restarted). `closable`: a close would act (`current`: its session's close; else the clean-up's
 * `tab`, which ends no live agent: an earlier start's running agent is `closable: false` with
 * `why`). A tab herdr no longer lists, with nothing of ours running, is left out and forgotten.
 */
export const ExecPaneTab = Type.Object({
  bid: Type.String(),
  cid: Type.String(),
  server: Type.String(),
  pane: Type.String(),
  label: Type.Optional(Type.String()),
  state: Type.Union([Type.Literal('running'), Type.Literal('exited'), Type.Literal('closing'), Type.Literal('kept')]),
  closable: Type.Boolean(),
  /** The binding's current start (its live session's tab), not an earlier start's. */
  current: Type.Boolean(),
  why: Type.Optional(Type.String()),
  since: Type.Optional(Type.Number()),
  humanTyped: Type.Optional(Type.Boolean()),
});
export type ExecPaneTab = Static<typeof ExecPaneTab>;

/** A command's refusal. `detail` (additive): what the refused value was (`pane_start_failed`'s `step` and `pane`, `herdr_unavailable`'s `reason`). */
export const ExecError = Type.Object({ code: Type.String(), message: Type.String(), retryable: Type.Boolean(), detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())) });
export type ExecError = Static<typeof ExecError>;

/** Executor → host, one per command. `replayed`: the journal's stored answer to an earlier copy of this `cid`. */
export const ExecRes = Type.Object({
  t: Type.Literal('res'),
  cid: Type.String({ minLength: 1 }),
  ok: Type.Boolean(),
  value: Type.Optional(Type.Unknown()),
  replayed: Type.Optional(Type.Boolean()),
  error: Type.Optional(ExecError),
});
export type ExecRes = Static<typeof ExecRes>;

// ---- Queries (docs/design/session-placement §2.3) --------------------------

/**
 * Executor features (`hello.exec.features`) a host checks before it sends what needs them. `query`:
 * the executor answers `q` with `qr` (op `place.check`). `pane`: it takes `open.pane` and
 * `place.check` with `pane: true` (docs/design/session-placement §5.3). `models`: it answers
 * `models.list` and `place.check` with `namedModel` / `bid`, and takes `namedModel` on `open` and
 * `startTurn` (§2.3; listed whether or not a resolver is configured there). `respond`: it takes the
 * `respond` command (observe-only §6, increment 5: a menu card of a pane answered from a client).
 * `past`: it answers `past.list` (docs/design/session-placement §4.5 step 2: this machine's own
 * earlier harness sessions, for a host's `sessions.past`). `pane.close`: it takes `paneClose` and
 * answers `pane.tabs` (docs/design/session-placement §5.7: it closes only tabs it opened itself). A
 * host never sends what a feature carries to an executor that does not list it; an older host
 * never sends it at all. `run.aliases`: it takes `run.aliases` on `open` and `startTurn` (feature
 * `session.create.aliases`: a harness's own roles' models, `runAliasEnv`). `run.settings`: it takes
 * `run.settings` and `run.env` (feature `session.create.settings`: the harness's own settings and
 * variables, a variable's secret read from this machine's secret store). `providers`: it answers
 * `providers.list` `{ refresh? }` (decision 84: this machine's providers, their models and their
 * subscriptions' usage, asked here), `providers.add` `{ path, kind? }` and `providers.remove` `{ id }`
 * (a settings file the owner names). `providers.candidates`: it answers `providers.candidates` `{ kind? }`
 * (files and homes here that could be added by path, each described as it would be as a provider).
 * `run.provider`: it takes `run.provider` (a provider's id) on `open`. `observe.panes`: its `observed`
 * list has the terminal UIs it started in tabs too, bound to their conversations (decision 68), so a
 * host tells whether any terminal UI there runs from that list alone; an older executor's list has
 * only the ones it did not start.
 */
export const EXEC_FEATURES = { query: 'query', pane: 'pane', paneStartupPolicy: 'pane.startupPolicy', models: 'models', respond: 'respond', respondDriven: 'respond.driven', steerDriven: 'steer.driven', past: 'past', paneClose: 'pane.close', origin: 'origin', paneTab: 'pane.tab', paneLabel: 'pane.label', pastInfo: 'past.info', listenLine: 'listen.line', itemDiff: 'item.diff', itemDiffOutside: 'item.diff.outside', itemFull: 'item.full', workspace: 'workspace', checkpoint: 'workspace.checkpoint', agentRpc: 'agent.rpc', update: 'update', updatePrestage: 'update.prestage', observeReliable: 'observe.reliable', observeChoose: 'observe.choose', observePanes: 'observe.panes', aliases: 'run.aliases', settings: 'run.settings', providers: 'providers', harnessManage: 'harness.manage', acpHistory: 'acp.history', activity: 'session.activity', providerCandidates: 'providers.candidates', provider: 'run.provider', skills: 'skills', applyRun: 'run.apply', resumeCarry: 'resume.carry' } as const;

/**
 * Host features (`welcome.features`) an executor checks before it declares what needs them.
 * `respond`: the host's lane takes a pane's menu cards (`session.bound.observe.answers: "screen"`:
 * only a person's answer, never an automatic or timed-out one, observe-only §6) and sends their
 * answers as `respond`; an executor declares `answers: "screen"` / `interrupt: "keys"` only to a host
 * that lists it (an older host's lane would treat a card as an ordinary request, decide it by policy
 * and press nothing). An older executor ignores the list. `launch.material` (docs/design/launch-material):
 * the host takes the event `launch.material` and the notice code `launch_material`; an executor
 * journals them as they are and, at each send, gives a host that does not list it (its link would
 * close on a body it does not know) a `notice` coded `other` in their place (the event at
 * `debug`/`internal`), so a host rolled back while they wait unacknowledged is safe too.
 * `observed.512`: the host accepts up to `EXEC_OBSERVED_LIMITS.maxEntries` (512) entries in
 * `hello.observed` and `observed.list`; executors cap at 64 (`EXEC_OBSERVED_LEGACY_MAX_ENTRIES`)
 * when talking to an older host that does not list it. `eph`: the host takes passing events (`ExecEph`)
 * and hands them to its sessions' subscribers; an executor sends them only to a host that lists it.
 * `blob.put`: the host takes blobs the executor pushes (`ExecBlobPut`: an image in a prompt typed in a
 * terminal, HX-13) into its store; an executor pushes none to a host that does not list it.
 */
export const EXEC_HOST_FEATURES = { questionConfirm: 'question.confirm', inventory: 'inventory', respond: 'respond', respondDriven: 'respond.driven', launchMaterial: 'launch.material', observed512: 'observed.512', compacted: 'session.compacted', agentRpc: 'agent.rpc', agentRpcAs: 'agent.rpc.as', agentRpcRules: 'agent.rpc.rules', update: 'update', blobs: 'blobs', blobPut: 'blob.put', closingIdle: 'closing.idle', taskReceipt: 'task.receipt', agyWake: 'agy.wake', eph: 'eph', skills: 'skills' } as const;

/**
 * The query ops and the executor feature each needs. `models` (docs/design/session-placement
 * §2.3): `models.list`, and `place.check` with `namedModel` (and `bid`). `past` (§4.5 step 2):
 * `past.list`. `pane.close` (§5.7): `pane.tabs` `{}` answers `{ tabs: ExecPaneTab[] }`, read only.
 */
export const EXEC_QUERY_OPS = { 'place.check': EXEC_FEATURES.query, 'models.list': EXEC_FEATURES.models, 'past.list': EXEC_FEATURES.past, 'past.info.get': EXEC_FEATURES.pastInfo, 'pane.tabs': EXEC_FEATURES.paneClose, 'pane.screen.check': EXEC_FEATURES.listenLine, 'session.item.diff': EXEC_FEATURES.itemDiff, 'session.diff.file': EXEC_FEATURES.itemDiff, 'session.item.full': EXEC_FEATURES.itemFull, 'session.item.children': EXEC_FEATURES.itemFull, 'session.activity': EXEC_FEATURES.activity, 'workspace.checkpoint': EXEC_FEATURES.checkpoint, 'workspace.git.status': EXEC_FEATURES.workspace, 'workspace.git.diff': EXEC_FEATURES.workspace, 'workspace.fs.list': EXEC_FEATURES.workspace, 'workspace.fs.read': EXEC_FEATURES.workspace, 'workspace.fs.find': EXEC_FEATURES.workspace, 'observe.choose': EXEC_FEATURES.observeChoose, 'providers.list': EXEC_FEATURES.providers, 'providers.add': EXEC_FEATURES.providers, 'providers.remove': EXEC_FEATURES.providers, 'harness.manage': EXEC_FEATURES.harnessManage, 'providers.candidates': EXEC_FEATURES.providerCandidates } as const;
export type ExecQueryOp = keyof typeof EXEC_QUERY_OPS;

/**
 * Feature `past` (docs/design/session-placement §4.5 step 2; INVARIANTS PL-10, OV-8): what one
 * `past.list` answers at most (`limit` 1 to `maxLimit`); how long a title it gives (cut with `…`:
 * a listing line); a `cwd` longer than `cwdChars` left out, a session whose native id is longer
 * than `idChars` not listed, a `failed` message cut to `messageChars` (the host takes no more); and
 * `answerBytes`, the most one answer's JSON takes (a page ends early there, its `next` after the
 * last entry given), so one answer stays far below `EXEC_LIMITS.maxFrame`.
 */
export const EXEC_PAST_LIMITS = { maxLimit: 100, titleChars: 200, cwdChars: 4096, idChars: 256, messageChars: 1024, versionChars: 64, modelChars: 128, clientChars: 64, answerBytes: 512 * 1024 } as const;

/** A query's deadline on the host (it is unbound and read only: nothing waits on it but the asker). */
export const EXEC_QUERY_DEADLINE_MS = 10_000;

/**
 * Host → executor: an unbound, read-only question (not journaled, not in the outbox, not resent:
 * a link that drops fails it on the host). `place.check` `args`: `{ cwd?, target?, kind?, pane?,
 * server? }`: would an `open` here in `cwd` (absent: the default) on `target` (absent: the first
 * driven instance of `kind`) be refused, with the same checks as `open`; with `pane: true` (feature
 * `pane`) also whether a new herdr tab could open on `server` (absent: the configured one). Only
 * to an executor whose `hello` listed the op's feature (`EXEC_QUERY_OPS`), and `pane` only to one
 * that lists `pane`. Feature `models`: `place.check` with `namedModel` also resolves that name
 * here as an `open` would (the target is then of the name's harness kind unless named), and with
 * `bid` says whether that binding needs a new process for it; `models.list` `{}` lists this
 * machine's resolver's names. Feature `past`: `past.list` `{ cwd?, under?, kind?, before?: {
 * lastAt, id }, limit }` lists this machine's own earlier harness sessions (`cwd` a directory of
 * this machine, `~` its home; `before.id` `<kind>:<native id>`, or `""` for every session at that
 * `lastAt`), sent only for a reader allowed them (an owner or a host: OV-8).
 */
export const ExecQuery = Type.Object({
  t: Type.Literal('q'),
  qid: Type.String({ minLength: 1, maxLength: 64 }),
  op: Type.String({ minLength: 1 }),
  args: Type.Record(Type.String(), Type.Unknown()),
});
export type ExecQuery = Static<typeof ExecQuery>;

/** A query's refusal: as a command's, with `detail` (`reason` and `path` of a refused cwd, `kinds` a target was looked for in). */
export const ExecQueryError = Type.Object({ code: Type.String(), message: Type.String(), retryable: Type.Boolean(), detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())) });
export type ExecQueryError = Static<typeof ExecQueryError>;

/**
 * Executor → host, the answer to one `q`. `place.check`'s value: `{ cwd, target?, kind? }` (`cwd`
 * with this machine's home shortened to `~`, never absolute under it; PL-1). Refusals:
 * `cwd_refused` (`detail.reason`: `outside_roots` | `not_absolute` | `missing` | `not_a_directory`
 * | `unreadable`; `detail.path` as sent), `harness_unknown` (`detail.kinds`: what it drives),
 * `unsupported` (an op it does not know). With `pane: true` the value adds `pane: { state: "ready",
 * server }`, or it refuses `herdr_unavailable` (`detail.reason`: `not_installed` | `not_running` |
 * `off` | `server_unknown`) or `pane_unsupported` (`detail.reason: "kind"`, `detail.kind`).
 * With `namedModel` (feature `models`) the value adds `model: { name, harness, model?, effort?,
 * profile?, ready: true, envKeys }` (env **names**, never values, PL-2) and, with `bid`, `process:
 * "same" | "differs"`; or it refuses `model_unknown` (`detail.sources`), `model_unavailable`
 * (`detail.why`), `model_source_failed` (`detail.source`, `.reason`, `.stderr`) or
 * `model_source_invalid` (`detail.field`, `.arg`). `models.list`'s value: `{ source: { state:
 * "ok" | "failed" | "none", message?, stderr? }, models: [{ name, harness, ready, why?,
 * description?, profile?, model?, effort? }] }` (`none`: no resolver configured here; `stderr`: the
 * failed resolver's last line, redacted). `past.list`'s value (feature `past`): `{ sessions: [{
 * nativeId, kind, cwd?, title?, titleSource?, createdAt?, lastAt, bytes? }], next?: { lastAt, id
 * }, failed?: [{ harness, message }] }`: newest first (`lastAt` descending, then `<kind>:<native
 * id>` ascending), at most `limit`; `next` (absent: no more) is the `before` of the next page;
 * each listed file's metadata and title line only (its first and last 64 KiB at most, never a
 * transcript's body), `cwd` and a `failed` message with this machine's home shortened to `~`,
 * every field and the whole answer within `EXEC_PAST_LIMITS`; a native session one of this host's
 * bindings holds is left out (the host lists it as hosted). Never journaled; the host writes none
 * of it to its log or index (OV-8). Refusals: `invalid_args` (`detail.field`), `cwd_refused`
 * (`detail.reason: "not_absolute"`).
 */
export const ExecQueryResult = Type.Object({
  t: Type.Literal('qr'),
  qid: Type.String({ minLength: 1, maxLength: 64 }),
  ok: Type.Boolean(),
  value: Type.Optional(Type.Unknown()),
  error: Type.Optional(ExecQueryError),
});
export type ExecQueryResult = Static<typeof ExecQueryResult>;

// ---- What the executor accepts from a host (§4.7) -------------------------

/** The fields of a command envelope. */
export const EXEC_CMD_FIELDS = ['t', 'cid', 'n', 'op', 'bid', 'gen', 'esid', 'he'] as const;
/** The only host fields an `open` may carry besides the envelope. */
export const EXEC_OPEN_FIELDS = ['harness', 'cwd', 'resume', 'importHistory', 'run', 'instructions', 'disallowedTools', 'isolatedPosture', 'options', 'pane', 'namedModel', 'reachToken'] as const;
/** The only host fields a `startTurn` may carry besides the envelope. */
export const EXEC_START_TURN_FIELDS = ['turnId', 'inputs', 'run', 'namedModel'] as const;
/** The `open.pane` fields a host may send. */
export const EXEC_PANE_FIELDS = ['server', 'label', 'start', 'startupPolicy'] as const;
/** The `RunSpec` fields a host may send. */
export const EXEC_RUN_FIELDS = ['harness', 'model', 'effort', 'mode', 'profile', 'aliases', 'settings', 'env', 'provider'] as const;

/**
 * Fields a host is known to want that would widen what runs (env, its own MCP endpoint, adapter
 * settings, profiles, SDK hooks, bypass models). They are refused by the closed lists above, not
 * by this list; it names the cases the executor's tests and audit must cover. `*` is any suffix.
 */
export const EXEC_REFUSED_FIELDS = ['env', 'mcp', 'mcp.url', 'mcp.token', 'options.env', 'options.profiles', 'options.sdk', 'options.mcp*', 'options.bypassModels'] as const;

/**
 * The first field of a host command the executor must refuse (`field_refused`), as a dotted path,
 * or `undefined`. `open` and `startTurn` are closed lists, `run` too, and `options` keys must be in
 * `allowedOptions` (the adapter kind's allowlist; none so far). Nothing is dropped silently: a
 * field is either used or refused. Other ops ignore unknown fields, as every frame does.
 */
export function execRefusedField(cmd: Readonly<Record<string, unknown>>, allowedOptions: readonly string[] = []): string | undefined {
  const own: readonly string[] | undefined =
    cmd.op === 'open' ? EXEC_OPEN_FIELDS : cmd.op === 'startTurn' ? EXEC_START_TURN_FIELDS : cmd.op === 'steer' ? ['turnId', 'inputs'] : undefined;
  if (!own) return undefined;
  for (const k of Object.keys(cmd)) {
    if (!(EXEC_CMD_FIELDS as readonly string[]).includes(k) && !own.includes(k)) return k;
  }
  const sub = (name: string, allowed: readonly string[]): string | undefined => {
    const v = cmd[name];
    if (v === undefined || typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
    const bad = Object.keys(v).find((k) => !allowed.includes(k));
    return bad === undefined ? undefined : `${name}.${bad}`;
  };
  return sub('run', EXEC_RUN_FIELDS) ?? (cmd.op === 'open' ? (sub('options', allowedOptions) ?? sub('pane', EXEC_PANE_FIELDS)) : undefined);
}

// ---- Agent RPC over the executor link (feature `agent.rpc`) ---------------

export { EXEC_RPC_LIMITS } from './constants.js';

export const EXEC_RPC_ERROR_CODES = [
  'host_unreachable',
  'link_dropped',
  'executor_disconnected',
  'timeout',
  'busy',
  'payload_too_large',
  'unauthorized',
  'forbidden',
  'not_found',
  'bad_request',
  'internal',
] as const;

export const ExecRpcErrorCode = Type.Union([
  Type.Literal('host_unreachable'),
  Type.Literal('link_dropped'),
  Type.Literal('executor_disconnected'),
  Type.Literal('timeout'),
  Type.Literal('busy'),
  Type.Literal('payload_too_large'),
  Type.Literal('unauthorized'),
  Type.Literal('forbidden'),
  Type.Literal('not_found'),
  Type.Literal('bad_request'),
  Type.Literal('internal'),
]);
export type ExecRpcErrorCode = (typeof EXEC_RPC_ERROR_CODES)[number];

export const ExecRpcError = Type.Object({
  code: Type.String({ minLength: 1 }),
  message: Type.String(),
  retryable: Type.Boolean(),
  detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
export type ExecRpcError = Static<typeof ExecRpcError>;

/** Observed session witness carried on `ExecRpc` (`agent.rpc.as`) in place of a bearer `token`. */
export const ExecRpcAs = Type.Object({
  ref: Type.String({ minLength: 1, maxLength: 64 }),
  nativeId: Type.String({ minLength: 1, maxLength: 256 }),
});
export type ExecRpcAs = Static<typeof ExecRpcAs>;

/** Executor -> host: invoke an agent-scoped RPC on behalf of a bearer session token or an observed witness. */
export const ExecRpc = Type.Object({
  t: Type.Literal('rpc'),
  id: Type.String({ minLength: 1, maxLength: 128 }),
  token: Type.Optional(ExecSessionToken),
  as: Type.Optional(ExecRpcAs),
  op: Type.String({ minLength: 1, maxLength: 64 }),
  body: Type.Unknown(),
  deadlineMs: Type.Optional(Pos),
});
export type ExecRpc = Static<typeof ExecRpc>;

/** Runtime check: an `ExecRpc` must carry exactly one of `token` or `as`. */
export function hasValidExecRpcAuth(rpc: Pick<ExecRpc, 'token' | 'as'>): boolean {
  return (rpc.token !== undefined) !== (rpc.as !== undefined);
}

/** Executor -> host: best-effort cancellation when the local caller disconnects. */
export const ExecRpcCancel = Type.Object({
  t: Type.Literal('rpc.cancel'),
  id: Type.String({ minLength: 1, maxLength: 128 }),
});
export type ExecRpcCancel = Static<typeof ExecRpcCancel>;

/** Host -> executor: structured result for an `ExecRpc` call. */
export const ExecRpcResult = Type.Object({
  t: Type.Literal('rpc.res'),
  id: Type.String({ minLength: 1, maxLength: 128 }),
  ok: Type.Boolean(),
  value: Type.Optional(Type.Unknown()),
  error: Type.Optional(ExecRpcError),
});
export type ExecRpcResult = Static<typeof ExecRpcResult>;

export type ParsedExecFrame<T> = { ok: true; frame: T } | { ok: false; error: string };

export function parseExecRpc(raw: unknown): ParsedExecFrame<ExecRpc> {
  if (!check(ExecRpc, raw)) {
    return { ok: false, error: errors(ExecRpc, raw).slice(0, 3).join('; ') || 'invalid rpc frame' };
  }
  if (!hasValidExecRpcAuth(raw)) {
    return { ok: false, error: 'rpc frame requires exactly one of token or as' };
  }
  return { ok: true, frame: raw };
}

export function parseExecRpcCancel(raw: unknown): ParsedExecFrame<ExecRpcCancel> {
  if (check(ExecRpcCancel, raw)) return { ok: true, frame: raw };
  return { ok: false, error: errors(ExecRpcCancel, raw).slice(0, 3).join('; ') || 'invalid rpc.cancel frame' };
}

export function parseExecRpcResult(raw: unknown): ParsedExecFrame<ExecRpcResult> {
  if (check(ExecRpcResult, raw)) return { ok: true, frame: raw };
  return { ok: false, error: errors(ExecRpcResult, raw).slice(0, 3).join('; ') || 'invalid rpc.res frame' };
}

// ---- Executor self-update over the link (feature `update`) ----------------

/** Host -> Executor: announce or refresh an offered release / policy. */
export const ExecUpdateOffer = Type.Object({
  t: Type.Literal('update.offer'),
  release: ExecReleaseOffer,
});
export type ExecUpdateOffer = Static<typeof ExecUpdateOffer>;

/**
 * Host -> Executor (feature `update.prestage`, EU-7): the release the host is updating to, sent while its
 * keeper prepares the hand-over. The executor fetches it and stages it into its spare slot, and switches
 * nothing: the switch stays the policy's (`update.apply`, or `automatic` once the new host offers it).
 */
export const ExecUpdatePrestage = Type.Object({
  t: Type.Literal('update.prestage'),
  release: ExecReleaseOffer,
});
export type ExecUpdatePrestage = Static<typeof ExecUpdatePrestage>;

/** Host -> Executor: trigger staging and handover to `release`. */
export const ExecUpdateApply = Type.Object({
  t: Type.Literal('update.apply'),
  id: Type.String({ minLength: 1, maxLength: 128 }),
  release: ExecReleaseOffer,
  retry: Type.Optional(Type.Boolean()),
  force: Type.Optional(Type.Boolean()),
});
export type ExecUpdateApply = Static<typeof ExecUpdateApply>;

/** Executor -> Host: pull one bounded bundle chunk (<= 256 KiB raw). */
export const ExecUpdateChunkGet = Type.Object({
  t: Type.Literal('update.chunk.get'),
  id: Type.String({ minLength: 1, maxLength: 128 }),
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  offset: Count,
  length: Type.Integer({ minimum: 1, maximum: EXEC_UPDATE_LIMITS.maxChunkBytes }),
});
export type ExecUpdateChunkGet = Static<typeof ExecUpdateChunkGet>;

/** Host -> Executor: bounded chunk payload or error (`bundle_changed`, `bad_request`). */
export const ExecUpdateChunk = Type.Union([
  Type.Object({
    t: Type.Literal('update.chunk'),
    id: Type.String({ minLength: 1, maxLength: 128 }),
    ok: Type.Literal(true),
    offset: Count,
    size: Type.Integer({ minimum: 0, maximum: EXEC_UPDATE_LIMITS.maxChunkBytes }),
    base64: Type.String(),
    eof: Type.Boolean(),
  }),
  Type.Object({
    t: Type.Literal('update.chunk'),
    id: Type.String({ minLength: 1, maxLength: 128 }),
    ok: Type.Literal(false),
    error: Type.Object({ code: Type.String(), message: Type.String() }),
  }),
]);
export type ExecUpdateChunk = Static<typeof ExecUpdateChunk>;

/** Executor -> Host: live update state transition report. */
export const ExecUpdateStatus = Type.Object({
  t: Type.Literal('update.status'),
  report: ExecUpdateReport,
});
export type ExecUpdateStatus = Static<typeof ExecUpdateStatus>;

// ---- Pull-based blob transfer over the link (feature `blobs`) ------------

/** Executor -> Host: pull one bounded blob chunk (<= 256 KiB raw). */
export const ExecBlobChunkGet = Type.Object({
  t: Type.Literal('blob.chunk.get'),
  reqId: Type.String({ minLength: 1, maxLength: 128 }),
  ref: Type.String({ minLength: 1, maxLength: 256 }),
  offset: Count,
  length: Type.Integer({ minimum: 1, maximum: EXEC_BLOB_LIMITS.maxChunkBytes }),
});
export type ExecBlobChunkGet = Static<typeof ExecBlobChunkGet>;

/** Host -> Executor: bounded blob chunk payload or error (`forbidden`, `not_found`, `bad_request`, `too_large`, `read_failed`, `busy`). */
export const ExecBlobChunk = Type.Union([
  Type.Object({
    t: Type.Literal('blob.chunk'),
    reqId: Type.String({ minLength: 1, maxLength: 128 }),
    ref: Type.String({ minLength: 1, maxLength: 256 }),
    offset: Count,
    totalSize: Count,
    mime: Type.String({ minLength: 1 }),
    name: Type.Optional(Type.String()),
    dataBase64: Type.String(),
    eof: Type.Boolean(),
  }),
  Type.Object({
    t: Type.Literal('blob.chunk'),
    reqId: Type.String({ minLength: 1, maxLength: 128 }),
    ref: Type.String({ minLength: 1, maxLength: 256 }),
    error: Type.Object({ code: Type.String({ minLength: 1 }), message: Type.String() }),
  }),
]);
export type ExecBlobChunk = Static<typeof ExecBlobChunk>;

// ---- Push-based blob transfer over the link (feature `blob.put`, HX-13) -----

/**
 * Executor -> Host: one bounded chunk (<= 256 KiB raw) of a blob the executor read on its machine
 * (an image in a prompt typed in a terminal), the mirror of `blob.chunk.get`. Chunks of one `reqId`
 * come in order from offset 0; the host answers each with `blob.put.ack` and puts the whole into its
 * store once `eof`, if its sha256 is `ref` (else `bad_ref`, nothing stored). At most
 * `EXEC_BLOB_LIMITS.maxPutBytes` a blob; a host that does not list `blob.put` gets none.
 */
export const ExecBlobPut = Type.Object({
  t: Type.Literal('blob.put'),
  reqId: Type.String({ minLength: 1, maxLength: 128 }),
  ref: Type.String({ minLength: 1, maxLength: 256 }),
  offset: Count,
  totalSize: Count,
  mime: Type.String({ minLength: 1, maxLength: 128 }),
  dataBase64: Type.String(),
  eof: Type.Boolean(),
});
export type ExecBlobPut = Static<typeof ExecBlobPut>;

/** Host -> Executor: a `blob.put` chunk taken (`stored` once the whole blob is in the store), or why not (`busy`, `bad_request`, `too_large`, `bad_ref`, `write_failed`). */
export const ExecBlobPutAck = Type.Object({
  t: Type.Literal('blob.put.ack'),
  reqId: Type.String({ minLength: 1, maxLength: 128 }),
  ref: Type.String({ minLength: 1, maxLength: 256 }),
  offset: Type.Optional(Count),
  stored: Type.Optional(Type.Literal(true)),
  error: Type.Optional(Type.Object({ code: Type.String({ minLength: 1 }), message: Type.String() })),
});
export type ExecBlobPutAck = Static<typeof ExecBlobPutAck>;

// ---- The host's skill set (feature `skills`) -----------------------------

/**
 * Host -> executor (both list `skills`): the host's whole skill set (`SkillSetContent`, at most
 * `SKILL_SET_LIMITS`) and its `version` (`skillSetVersion`), sent when the executor comes live with
 * another version (`hello.skills.version`) and to every live one when an operator publishes. The
 * executor checks it (schema, `skillSetProblem`, the version is the content's), keeps it in its state
 * directory, installs it where it installs the aio skill, and answers `skills.status`.
 */
export const ExecSkillsSet = Type.Object({
  t: Type.Literal('skills.set'),
  version: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  skills: Type.Array(SkillSetSkill, { maxItems: SKILL_SET_LIMITS.maxSkills }),
});
export type ExecSkillsSet = Static<typeof ExecSkillsSet>;

/** Executor -> host (one that lists `skills`): what became of the set, after each install (`ExecSkillSetReport`). */
export const ExecSkillsStatus = Type.Object({
  t: Type.Literal('skills.status'),
  report: ExecSkillSetReport,
});
export type ExecSkillsStatus = Static<typeof ExecSkillsStatus>;

// ---- Frame unions ---------------------------------------------------------

/** Every frame type the host sends; the executor ignores others. */
export const EXEC_HOST_FRAMES = ['welcome', 'resume', 'ack', 'rack', 'cmd', 'pane.label', 'q', 'rpc.res', 'update.offer', 'update.prestage', 'update.apply', 'update.chunk', 'blob.chunk', 'blob.put.ack', 'skills.set', 'ping', 'pong', 'bye'] as const;
/** Every frame type the executor sends; the host ignores others. */
export const EXEC_EXECUTOR_FRAMES = ['starting', 'hello', 'capacity', 'ev', 'eph', 'res', 'qr', 'observed', 'rpc', 'rpc.cancel', 'update.chunk.get', 'update.status', 'blob.chunk.get', 'blob.put', 'skills.status', 'ping', 'pong', 'bye'] as const;

/** Host → executor. */
export const ExecHostFrame = Type.Union([ExecWelcome, ExecResume, ExecAck, ExecRack, ExecCmd, ExecPaneLabel, ExecQuery, ExecRpcResult, ExecUpdateOffer, ExecUpdatePrestage, ExecUpdateApply, ExecUpdateChunk, ExecBlobChunk, ExecBlobPutAck, ExecSkillsSet, ExecPing, ExecPong, ExecBye]);
export type ExecHostFrame = Static<typeof ExecHostFrame>;

/** Executor → host. */
export const ExecExecutorFrame = Type.Union([ExecStarting, ExecHello, ExecCapacity, ExecEv, ExecEph, ExecRes, ExecQueryResult, ExecInventoryFrame, ExecObservedFrame, ExecRpc, ExecRpcCancel, ExecUpdateChunkGet, ExecUpdateStatus, ExecBlobChunkGet, ExecBlobPut, ExecSkillsStatus, ExecPing, ExecPong, ExecBye]);
export type ExecExecutorFrame = Static<typeof ExecExecutorFrame>;
