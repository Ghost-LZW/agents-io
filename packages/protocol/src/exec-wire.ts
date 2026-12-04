import { Type, type Static, type TProperties } from '@sinclair/typebox';
import { InputRecord } from './inbound.js';
import { HarnessCaps, RunSpec } from './run.js';
import { HarnessEvent } from './events.js';
import { HarnessDeclares } from './wire.js';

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
 * `ping`/`pong`/`bye`, and the commands `open`, `startTurn`, `interrupt`, `close`. `steer`,
 * `respond`, blobs, MCP and gaps are added with the steps that implement them.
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
});
export type ExecWelcome = Static<typeof ExecWelcome>;

/** Either side, every `EXEC_LIMITS.appPingMs`; answered by `pong` with the same `ts`. */
export const ExecPing = Type.Object({ t: Type.Literal('ping'), ts: Count });
export type ExecPing = Static<typeof ExecPing>;
export const ExecPong = Type.Object({ t: Type.Literal('pong'), ts: Count });
export type ExecPong = Static<typeof ExecPong>;

/** Why a side ends the link. A reason a side does not know is a plain close. */
export const EXEC_BYE_REASONS = ['host_stopping', 'executor_stopping', 'revoked', 'superseded', 'stale_host_epoch'] as const;
export type ExecByeReason = (typeof EXEC_BYE_REASONS)[number];

/** Either side, before it closes. `seen`: with `stale_host_epoch`, the highest `hostEpoch` the executor has seen. */
export const ExecBye = Type.Object({ t: Type.Literal('bye'), reason: Type.String(), seen: Type.Optional(Pos) });
export type ExecBye = Static<typeof ExecBye>;

// ---- Sync (§5.2) ----------------------------------------------------------

/** One harness the executor's config offers (`hello.inventory`). The host caches it so it can answer while the machine is away. */
export const ExecInventoryEntry = Type.Object({
  /** The executor-local name a host's `open.harness` names. */
  name: Type.String({ minLength: 1 }),
  /** The adapter kind behind it. */
  kind: Type.String({ minLength: 1 }),
  version: Type.String(),
  /** `drive` today; a string so a later mode does not fail an older host's check. */
  mode: Type.String(),
  caps: HarnessCaps,
  declares: HarnessDeclares,
  methods: Type.Array(Type.String()),
});
export type ExecInventoryEntry = Static<typeof ExecInventoryEntry>;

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
  closed: Type.Optional(Type.Object({ reason: Type.String() })),
});
export type ExecEv = Static<typeof ExecEv>;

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
} as const satisfies Record<string, { retryable: boolean }>;
export type ExecErrorCode = keyof typeof EXEC_ERRORS;

export function execError(code: ExecErrorCode, message: string): ExecError {
  return { code, message, retryable: EXEC_ERRORS[code].retryable };
}

/** The `error.code` of a turn whose outcome is unknown (§8.1), as far as this increment detects them. */
export const EXEC_UNKNOWN_OUTCOME_CODES = ['executor_restarted', 'adapter_timeout', 'executor_reset'] as const;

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
 * Open (or rebind) the binding's harness. `esid` naming the live compute binding rebinds it to the
 * new `gen`; otherwise a fresh open, closing any older one. `harness` names an instance of the
 * executor's own config; it builds the open arguments from that config plus these fields only.
 */
export const ExecOpenCmd = cmd('open', {
  harness: Type.String({ minLength: 1 }),
  /** Absent: the executor config's `defaultCwd`. `~` is expanded, then the path and its realpath are checked against `cwdRoots`. */
  cwd: Type.Optional(Type.String({ minLength: 1 })),
  /** A native id without the host's machine prefix: any native session of that harness on this machine, including one started in a terminal there. */
  resume: Type.Optional(Type.String({ minLength: 1 })),
  /** `profile` is a name looked up in the instance's own profiles; `harness` is the host's instance name and is not used. */
  run: RunSpec,
  instructions: Type.Optional(Type.String()),
  /** Can only restrict. */
  disallowedTools: Type.Optional(Type.Array(Type.String())),
  /** Can only restrict. */
  isolatedPosture: Type.Optional(Type.Boolean()),
  /** Adapter options from the per-kind allowlist; no kind allows any yet, so any key is refused. */
  options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
export type ExecOpenCmd = Static<typeof ExecOpenCmd>;

/** Start a turn. The executor journals its intent (fsync) before it calls the harness, so a retry never runs it twice. */
export const ExecStartTurnCmd = cmd('startTurn', {
  turnId: Type.String({ minLength: 1 }),
  inputs: Type.Array(InputRecord),
  run: Type.Optional(RunSpec),
});
export type ExecStartTurnCmd = Static<typeof ExecStartTurnCmd>;

/** Interrupt one named turn, never a later one. */
export const ExecInterruptCmd = cmd('interrupt', { turnId: Type.String({ minLength: 1 }) });
export type ExecInterruptCmd = Static<typeof ExecInterruptCmd>;

export const ExecCloseCmd = cmd('close', { reason: Type.String() });
export type ExecCloseCmd = Static<typeof ExecCloseCmd>;

export const ExecCmd = Type.Union([ExecOpenCmd, ExecStartTurnCmd, ExecInterruptCmd, ExecCloseCmd]);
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
  close: (bid: string, he: number, gen: number) => `x:${bid}:${he}:${gen}`,
} as const satisfies Record<ExecOp, (...a: never[]) => string>;

/** `open` answers this. No absolute path is returned. */
export const ExecOpenValue = Type.Object({
  esid: ExecEsid,
  mode: Type.Union([Type.Literal('rebound'), Type.Literal('opened'), Type.Literal('rebuilt')]),
  nativeId: Type.Optional(Type.String()),
  adopted: Type.Optional(Type.Boolean()),
});
export type ExecOpenValue = Static<typeof ExecOpenValue>;

/** `startTurn` answers this. `unknown`: the intent exists but its result was lost; the turn ends ambiguous, never rerun. */
export const ExecStartTurnValue = Type.Object({ state: Type.Union([Type.Literal('accepted'), Type.Literal('unknown')]) });
export type ExecStartTurnValue = Static<typeof ExecStartTurnValue>;

export const ExecInterruptValue = Type.Object({ state: Type.Union([Type.Literal('interrupting'), Type.Literal('not_running')]) });
export type ExecInterruptValue = Static<typeof ExecInterruptValue>;

export const ExecError = Type.Object({ code: Type.String(), message: Type.String(), retryable: Type.Boolean() });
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

// ---- What the executor accepts from a host (§4.7) -------------------------

/** The fields of a command envelope. */
export const EXEC_CMD_FIELDS = ['t', 'cid', 'n', 'op', 'bid', 'gen', 'esid', 'he'] as const;
/** The only host fields an `open` may carry besides the envelope. */
export const EXEC_OPEN_FIELDS = ['harness', 'cwd', 'resume', 'run', 'instructions', 'disallowedTools', 'isolatedPosture', 'options'] as const;
/** The only host fields a `startTurn` may carry besides the envelope. */
export const EXEC_START_TURN_FIELDS = ['turnId', 'inputs', 'run'] as const;
/** The `RunSpec` fields a host may send. */
export const EXEC_RUN_FIELDS = ['harness', 'model', 'effort', 'mode', 'profile'] as const;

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
    cmd.op === 'open' ? EXEC_OPEN_FIELDS : cmd.op === 'startTurn' ? EXEC_START_TURN_FIELDS : undefined;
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
  return sub('run', EXEC_RUN_FIELDS) ?? (cmd.op === 'open' ? sub('options', allowedOptions) : undefined);
}

// ---- Frame unions ---------------------------------------------------------

/** Every frame type the host sends; the executor ignores others. */
export const EXEC_HOST_FRAMES = ['welcome', 'resume', 'ack', 'rack', 'cmd', 'ping', 'pong', 'bye'] as const;
/** Every frame type the executor sends; the host ignores others. */
export const EXEC_EXECUTOR_FRAMES = ['hello', 'ev', 'res', 'ping', 'pong', 'bye'] as const;

/** Host → executor. */
export const ExecHostFrame = Type.Union([ExecWelcome, ExecResume, ExecAck, ExecRack, ExecCmd, ExecPing, ExecPong, ExecBye]);
export type ExecHostFrame = Static<typeof ExecHostFrame>;

/** Executor → host. */
export const ExecExecutorFrame = Type.Union([ExecHello, ExecEv, ExecRes, ExecPing, ExecPong, ExecBye]);
export type ExecExecutorFrame = Static<typeof ExecExecutorFrame>;
