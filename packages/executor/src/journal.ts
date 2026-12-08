import { closeSync, fsyncSync, ftruncateSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, type ExecError, type ExecTurnState, type HarnessEvent } from '@agents-io/protocol';
import { randomId } from './ids.js';
import type { InputRes, InputState, InputStep } from './observe/input.js';
import type { OpenBody } from './open-args.js';

/*
 * The executor's journal for one host (docs/design/host-executor §6.5): append-only JSONL segments
 * `seg-<n>.jsonl`, plain so another implementation reads the same files. It holds what at-most-once
 * and replay need, and nothing else: the binding records, every intent (fsynced before the harness
 * is called), every command result until the host's `rack` covers it, every durable event until the
 * host's `ack` covers it, the last `syncN` and the highest `hostEpoch` seen. At start the segments
 * are scanned to rebuild that state; a record cut short by a crash is dropped.
 *
 * Records (`k`): `jid`, `bind`, `gen` (a rebind), `native`, `ev`, `intent`, `res`, `turn` (a turn
 * ended here without an event: its session was closed by the host), `ack` and `rack` (hints: the
 * authoritative values come with `resume`), `sync`, `epoch`, `forget`, and a pane start's `tab`,
 * `tab.done` and `launch` (docs/design/session-placement §5.3; a start again after an exit, step
 * 1c, journals them again under the `startTurn`'s `cid`), and pane input's steps `input`
 * (docs/design/observe-only §5.3, §5.4: `intent`, `pasted`, `entered` fsynced before their bytes;
 * `res` journaled right after the event it came with), and a pane key's `key` (observe-only §6, §5.7
 * increment 5: a card's arrow or Enter, a deny's or a stop's Escape, fsynced before the key, under
 * the command's `cid`: a command with a journaled key is never run again), and closing what it
 * opened (docs/design/session-placement §5.7): `tab.moved` (the tab's terminal found again under a
 * new id), `close` (fsynced before the first signal or herdr write of a close), `close.sig` (fsynced
 * right before each signal), `close.done`, `tab.gone` (herdr removed it by itself). `Journal.tabs`
 * keeps every tab a pane start opened (not only a binding's last), across `forget`, until a close
 * ends it or it is found gone. `Journal.read` scans without writing (a dry run's).
 *
 * An observe session's `ev` carries `obs`, the transcript cursor its event came from
 * (docs/design/observe-only §4.6), in the same record, so the cursor and its event are journaled
 * together. The journal keeps each binding's last one (its reopen point at start) and the last one
 * per native id (a re-follow under a new `bid` continues from it), across `forget` and segments.
 *
 * Not yet (later steps of §12.3): compaction (segments are never deleted, so `floorN` stays 0),
 * the byte bounds and the overflow order of §6.5, `child` records.
 */

/** Event classes (§6.1): A is never dropped and is fsynced before it is sent; B is fsynced (batched) before it is sent. Ephemeral events never reach the journal. */
export type EventClass = 'A' | 'B';

export type JournalRecord =
  | { k: 'jid'; jid: string; at: number }
  /**
   * `paneAgain` (session-placement §5.6 step 1c): a pane binding opened to start again after its
   * terminal UI exited, with no session (its next `startTurn` opens one, and a tab): never followed
   * at start; cleared by the next `tab` of that binding.
   */
  | { k: 'bind'; bid: string; esid: string; gen: number; he: number; harness: string; open: OpenBody; nativeId?: string; paneAgain?: true }
  | { k: 'gen'; bid: string; gen: number; he: number }
  | { k: 'native'; bid: string; nativeId: string }
  | { k: 'ev'; bid: string; esid: string; gen: number; x: number; cls: EventClass; e: HarnessEvent; closed?: { reason: string }; obs?: ObsRecordCursor }
  | { k: 'intent'; bid: string; cid: string; n: number; turnId: string; inst: string }
  | { k: 'res'; bid: string; cid: string; n: number; ok: boolean; value?: unknown; error?: ExecError }
  | { k: 'ack'; bid: string; x: number }
  | { k: 'rack'; bid: string; n: number }
  | { k: 'turn'; bid: string; turnId: string; state: 'lost' }
  /**
   * Executor handover adoption (EU-4): advances an open turn's state to `'running'` owned by this
   * `inst` (never leaving `state === 'intent'` with `t.inst === this.instanceId`).
   */
  | { k: 'turn.adopt'; bid: string; turnId: string; inst: string }
  | { k: 'sync'; syncN: number }
  | { k: 'epoch'; he: number }
  | { k: 'forget'; bid: string }
  /** An observe binding the host closed: never reopened at start (a new `bind` opens it again). */
  | { k: 'end'; bid: string }
  /**
   * A pane start (docs/design/session-placement §5.2, §5.3), under the open's `cid`: `tab` before
   * herdr is asked for a tab (fsynced), `tab.done` with what it opened, `launch` before the launch
   * line (fsynced; the uuid is then excluded from the observe scan). Kept across `forget`.
   */
  | { k: 'tab'; bid: string; cid: string; kind?: string }
  /** `label` and `at` (§5.7: the clean-up's listing), `serverId` herdr's identity of that server then, when it says one. */
  | { k: 'tab.done'; bid: string; cid: string; server: string; tab: string; pane: string; terminal?: string; label?: string; serverId?: string; at?: number; kind?: string }
  /** §5.7: the tab of that start found again (its process, after a herdr restart that renumbered): its pane and terminal now. */
  | { k: 'tab.moved'; bid: string; cid: string; pane: string; terminal?: string }
  /**
   * §5.7: the tab of that start is gone by itself (herdr lists no pane under its terminal id and no
   * process of ours runs): forgotten, so the clean-up stops asking herdr about it. Nothing is closed.
   */
  | { k: 'tab.gone'; bid: string; cid: string }
  /**
   * §5.7: a close of the tab of start `tab` (its `tab.done` cid), under the close's own `cid` (the
   * `paneClose` command's, or `e:<tab cid>` for an exit's): fsynced after every refusal passed and
   * before any signal or herdr write. `pid` / `start` the process it ends (the `launch`'s); `at`
   * (an exit's) when the pane closes.
   */
  | { k: 'close'; bid: string; cid: string; tab: string; why: 'archive' | 'close' | 'clean' | 'exited' | 'idle'; by?: string; pid?: number; start?: number; at?: number; force?: true }
  /** §5.7: fsynced right before each signal of a close: a restart goes on only from one (a close without it is given up). */
  | { k: 'close.sig'; bid: string; cid: string; sig: 'SIGTERM' | 'SIGKILL' }
  /** §5.7: how a close ended: `closed` (the pane closed), `gone` (herdr had removed it), `kept` (not ours by then), `abandoned` (a restart before its signal), `failed` (`step`). */
  | { k: 'close.done'; bid: string; cid: string; result: 'closed' | 'gone' | 'kept' | 'abandoned' | 'failed'; step?: 'process' | 'tab'; why?: string }
  /**
   * `pid`: the tab's shell, which the launcher and then the terminal UI keep (`exec`); `start` its
   * start time (epoch seconds, step 1c: a restarted executor follows the same process again only when
   * pid and start match); `resume` a start again after an exit (`--resume <uuid>`, step 1c), whose
   * `cid` is the `startTurn`'s that opened its tab.
   */
  | { k: 'launch'; bid: string; cid: string; uuid?: string; server: string; pane: string; terminal?: string; pid?: number; start?: number; resume?: true; launchId: string; kind?: string }
  /** Native session id proved post-launch (`preassignsId: false` kinds). */
  | { k: 'pane.native'; bid: string; cid?: string; uuid: string }
  /** A person typed directly in this host-opened tab (`initiator: 'foreign'`). */
  | { k: 'tab.human'; bid: string; cid: string }
  /** A step of typed input into a pane (observe-only §5.3): keyed by the host turn. */
  | ({ k: 'input'; bid: string } & (InputStep | InputRes))
  /** A key into a pane (observe-only §6, §5.7), fsynced before it, under the command it answers (`r:<requestId>`, `i:<turnId>`). */
  | { k: 'key'; bid: string; cid: string; key: string }
  /**
   * Feature `respond.driven` (host-executor §5.3, HX-11): fsynced before calling `respond` on a
   * driven headless harness, so a crash before `res` never dispatches the same decision twice.
   */
  | { k: 'respond.intent'; bid: string; cid: string; n: number; requestId: string; inst: string };

/** What the journal knows of a binding's pane start (the last open that asked for one). */
export interface PaneRecord {
  bid: string;
  cid: string;
  step: 'tab' | 'tab.done' | 'launch';
  kind?: string;
  humanTyped?: boolean;
  server?: string;
  tab?: string;
  pane?: string;
  terminal?: string;
  uuid?: string;
  pid?: number;
  /** The pid's start time (epoch seconds), journaled from step 1c on. */
  start?: number;
  /** A start again with `--resume <uuid>` after an exit (step 1c). */
  resume?: true;
  /** Its binding was opened to start again, with no session yet (`bind` with `paneAgain`, step 1c). */
  again?: true;
}

/** A tab a pane start opened (§5.7): what proves it this executor's own. */
export interface TabRecord {
  bid: string;
  /** The `tab.done`'s cid: the open's, or a start again's `startTurn`'s. */
  cid: string;
  kind?: string;
  humanTyped?: boolean;
  server: string;
  serverId?: string;
  tab: string;
  pane: string;
  terminal?: string;
  label?: string;
  at?: number;
  /** The process launched in it (`launch`): the shell's pid, `exec`ed into the launcher, then the harness. */
  pid?: number;
  start?: number;
  uuid?: string;
}

/** A close (§5.7) and how far it got. */
export type CloseRecord = Extract<JournalRecord, { k: 'close' }> & { sig?: 'SIGTERM' | 'SIGKILL'; done?: Extract<JournalRecord, { k: 'close.done' }> };

export const tabKey = (bid: string, cid: string): string => `${bid} ${cid}`;

export type EvRecord = Extract<JournalRecord, { k: 'ev' }> & { bytes?: number };

/** An observe event's transcript cursor (`observe/session.ts` `ObsCursor`). */
export interface ObsRecordCursor {
  nativeId: string;
  fileKey: string;
  turnStart: number;
  n: number;
  /** The terminal agent's process (`pid:<pid>:<start>`). */
  owner?: string;
  /** The choiceless request open then. */
  blocked?: { requestId: string; turnId?: string };
  /** The menu card open then (observe-only §6): a reopen that finds the same menu keeps it, else resolves it. */
  card?: { requestId: string; fp: string; turnId?: string };
  /** The model last reported via `session.ready` (`observe/session.ts` `ObsCursor`). */
  model?: string;
}
export type ResRecord = Extract<JournalRecord, { k: 'res' }>;

/** What the journal knows of one turn. `intent`: journaled, no answer yet. */
export interface TurnRecord {
  turnId: string;
  cid: string;
  n: number;
  /** The process (`instanceId`) that journaled the intent. */
  inst: string;
  state: 'intent' | 'accepted' | 'running' | 'completed' | 'lost';
}

/** An open request of a driven headless binding tracked in the journal (withdrawn on executor restart, HX-11). */
export interface OpenRequestRecord {
  requestId: string;
  turnId?: string;
  audience?: HarnessEvent['audience'];
  proxy?: true;
}

/** A journaled `respond` intent (before calling a driven headless harness; cleared once `res` is written). */
export interface RespondIntentRecord {
  cid: string;
  n: number;
  requestId: string;
  inst: string;
}

export interface BindingState {
  bid: string;
  esid: string;
  gen: number;
  he: number;
  harness: string;
  open: OpenBody;
  nativeId?: string;
  /** The highest event sequence journaled. */
  lastX: number;
  /** Every event at or below it is in the host's log (the last `ack` seen). */
  ackX: number;
  /** Every result at or below it is recorded on the host (the last `rack` seen). */
  rackN: number;
  /** Results at or below it were compacted (never, yet). */
  floorN: number;
  /** The highest command number journaled. */
  maxN: number;
  /** Durable events not yet acked, in `x` order. */
  events: EvRecord[];
  /** An observe binding's last transcript cursor (its reopen point). */
  obs?: ObsRecordCursor;
  /** Its session ended by itself (the last event carried `closed`): not reopened at start; a new `bind` clears it. */
  ended?: boolean;
  /** Command results by `cid`. */
  results: Map<string, ResRecord>;
  /** Pane input deliveries by host turn (observe-only §5.4): what a reopen needs. */
  inputs: Map<string, InputState>;
  /** Commands (`cid`) that pressed a key in a pane (observe-only §6, §5.7): never run again. */
  keyed: Set<string>;
  turns: Map<string, TurnRecord>;
  /** Requests opened and not yet resolved in this binding's journal (for orphan withdrawal at start, HX-11). */
  openRequests: Map<string, OpenRequestRecord>;
  /** Driven headless `respond` intents without a `res` yet, keyed by `cid` (at-most-once across restarts, HX-11). */
  respondIntents: Map<string, RespondIntentRecord>;
}

const SEGMENT_MAX = 16 * 1024 * 1024;
const UNKNOWN_CODES = new Set(['executor_restarted', 'adapter_timeout', 'executor_reset']);

export class Journal {
  readonly bindings = new Map<string, BindingState>();
  /** Keys journaled before a binding's `bind` record (e.g., folder-trust at `start: "now"`). */
  private readonly preBindKeys = new Map<string, Set<string>>();
  /** High-water marks (`lastX`, `maxN`) of forgotten bindings, kept so re-binding the same `bid` stays strictly monotonic against host cursors. */
  readonly forgotWatermarks = new Map<string, { lastX: number; maxN: number }>();
  /** The last observe cursor per `<harness>:<nativeId>`, whatever binding read it (kept across `forget`). */
  readonly obsCursors = new Map<string, ObsRecordCursor>();
  /** Pane starts by binding (kept across `forget`): at most one tab per open, and the uuids agents-io launched. */
  readonly panes = new Map<string, PaneRecord>();
  /** Every tab a pane start opened (§5.7), by `tabKey(bid, cid)`, kept across `forget`; removed once a close ended it (`closed`, `gone`). */
  readonly tabs = new Map<string, TabRecord>();
  /** Closes by their cid (§5.7): pending ones and how each ended (a copy of the command gets its answer). */
  readonly closes = new Map<string, CloseRecord>();
  jid = '';
  syncN = 0;
  /** The highest `hostEpoch` this journal has seen; lower ones are refused (§4.4). */
  seenEpoch = 0;
  private fd = -1;
  private seg = 0;
  private size = 0;
  private dirty = false;

  private constructor(private readonly dir: string) {}

  /** Open (or create) the journal in `dir`: scan every segment, drop a torn last record, append from there. */
  static open(dir: string): Journal {
    ensurePrivateDir(dir, 'journal directory');
    return Journal.scan(dir, false);
  }

  /**
   * The state of the journal in `dir`, read only (`aio exec panes clean --dry-run`, §5.7): a torn
   * last record is skipped, never cut; no segment or `jid` is written. `append` throws.
   */
  static read(dir: string): Journal {
    return Journal.scan(dir, true);
  }

  private static scan(dir: string, readOnly: boolean): Journal {
    const j = new Journal(dir);
    const segs = readdirSync(dir)
      .map((n) => /^seg-(\d+)\.jsonl$/.exec(n))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
    for (const n of segs) {
      const path = j.segPath(n);
      const text = readFileSync(path, 'utf8');
      const end = text.lastIndexOf('\n') + 1;
      for (const line of text.slice(0, end).split('\n')) {
        if (!line) continue;
        let rec: JournalRecord;
        try {
          rec = JSON.parse(line) as JournalRecord;
        } catch {
          continue;
        }
        j.apply(rec);
      }
      if (n === segs[segs.length - 1] && !readOnly) {
        j.seg = n;
        j.fd = openSync(path, 'r+');
        // A record a crash cut short is dropped, so the next one starts on its own line.
        if (end < Buffer.byteLength(text)) {
          const keep = Buffer.byteLength(text.slice(0, end));
          ftruncateSync(j.fd, keep);
          fsyncSync(j.fd);
        }
        j.size = Buffer.byteLength(text.slice(0, end));
      }
    }
    if (readOnly) return j;
    if (j.fd < 0) j.rotate();
    if (!j.jid) j.append({ k: 'jid', jid: randomId('j'), at: Date.now() }, true);
    return j;
  }

  /** Append a record; `sync` fsyncs before returning (an intent: before the harness is called). */
  append(rec: JournalRecord, sync = false): void {
    if (this.fd < 0) throw new Error('the journal is read only here (or closed)');
    const line = Buffer.from(JSON.stringify(rec) + '\n');
    if (this.size + line.length > SEGMENT_MAX && this.size > 0) {
      this.sync();
      this.rotate();
    }
    writeSync(this.fd, line, 0, line.length, this.size);
    this.size += line.length;
    this.dirty = true;
    this.apply(rec);
    if (sync) this.sync();
  }

  /** Make every appended record durable. */
  sync(): void {
    if (!this.dirty) return;
    fsyncSync(this.fd);
    this.dirty = false;
  }

  close(): void {
    if (this.fd < 0) return;
    this.sync();
    closeSync(this.fd);
    this.fd = -1;
  }

  /** Bytes of durable events not yet acked, over every binding (`hello.buffer`). */
  unackedBytes(): number {
    let n = 0;
    for (const b of this.bindings.values()) for (const e of b.events) n += eventBytes(e);
    return n;
  }

  /** A turn's state as `hello` reports it: `intent` splits by whether this process wrote it (§5.2). */
  static helloState(t: TurnRecord, inst: string): ExecTurnState {
    if (t.state === 'intent') return t.inst === inst ? 'intent-inflight' : 'intent-orphaned';
    return t.state;
  }

  private segPath(n: number): string {
    return join(this.dir, `seg-${String(n).padStart(6, '0')}.jsonl`);
  }

  private rotate(): void {
    if (this.fd >= 0) closeSync(this.fd);
    this.seg += 1;
    this.fd = openSync(this.segPath(this.seg), 'wx', 0o600);
    this.size = 0;
    // The new name is durable before anything relies on it.
    const dfd = openSync(this.dir, 'r');
    try {
      fsyncSync(dfd);
    } catch {
      // Some filesystems refuse fsync on a directory.
    } finally {
      closeSync(dfd);
    }
  }

  /** The one reducer: scan and append both go through it, so the state is the same either way. */
  private apply(rec: JournalRecord): void {
    switch (rec.k) {
      case 'jid':
        this.jid ||= rec.jid;
        return;
      case 'sync':
        this.syncN = Math.max(this.syncN, rec.syncN);
        return;
      case 'epoch':
        this.seenEpoch = Math.max(this.seenEpoch, rec.he);
        return;
      case 'bind': {
        const p = this.panes.get(rec.bid);
        if (p) {
          if (rec.paneAgain) p.again = true;
          else delete p.again;
        }
        const b = this.bindings.get(rec.bid);
        const pre = this.preBindKeys.get(rec.bid);
        if (pre) this.preBindKeys.delete(rec.bid);
        if (b) {
          const changedEsid = b.esid !== rec.esid;
          Object.assign(b, { esid: rec.esid, gen: rec.gen, he: rec.he, harness: rec.harness, open: rec.open });
          if (rec.nativeId !== undefined) b.nativeId = rec.nativeId;
          delete b.ended;
          if (changedEsid) b.openRequests.clear();
          if (pre) for (const c of pre) b.keyed.add(c);
        } else {
          const wm = this.forgotWatermarks.get(rec.bid);
          const baseX = wm?.lastX ?? 0;
          const baseN = wm?.maxN ?? 0;
          this.bindings.set(rec.bid, {
            bid: rec.bid,
            esid: rec.esid,
            gen: rec.gen,
            he: rec.he,
            harness: rec.harness,
            open: rec.open,
            ...(rec.nativeId !== undefined ? { nativeId: rec.nativeId } : {}),
            lastX: baseX,
            ackX: baseX,
            rackN: baseN,
            floorN: baseN,
            maxN: baseN,
            events: [],
            results: new Map(),
            turns: new Map(),
            inputs: new Map(),
            keyed: new Set(pre),
            openRequests: new Map(),
            respondIntents: new Map(),
          });
        }
        return;
      }
      case 'forget': {
        const prev = this.bindings.get(rec.bid);
        if (prev) {
          const cur = this.forgotWatermarks.get(rec.bid);
          this.forgotWatermarks.set(rec.bid, {
            lastX: Math.max(cur?.lastX ?? 0, prev.lastX),
            maxN: Math.max(cur?.maxN ?? 0, prev.maxN),
          });
        }
        this.bindings.delete(rec.bid);
        this.preBindKeys.delete(rec.bid);
        return;
      }
      case 'tab':
        this.panes.set(rec.bid, { bid: rec.bid, cid: rec.cid, step: 'tab', ...(rec.kind !== undefined ? { kind: rec.kind } : {}) });
        return;
      case 'tab.done':
      case 'launch': {
        const p = this.panes.get(rec.bid);
        const base: PaneRecord = p && p.cid === rec.cid ? p : { bid: rec.bid, cid: rec.cid, step: 'tab' };
        const { k, launchId: _l, label: _lb, serverId: _s, at: _a, ...rest } = rec as typeof rec & { launchId?: string; label?: string; serverId?: string; at?: number };
        this.panes.set(rec.bid, { ...base, ...rest, step: k });
        const key = tabKey(rec.bid, rec.cid);
        if (rec.k === 'tab.done') {
          const { k: _k, ...t } = rec;
          this.tabs.set(key, t);
        } else {
          const t = this.tabs.get(key);
          if (t) {
            Object.assign(t, {
              ...(rec.pid !== undefined ? { pid: rec.pid } : {}),
              ...(rec.start !== undefined ? { start: rec.start } : {}),
              ...(rec.uuid !== undefined ? { uuid: rec.uuid } : {}),
              ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
            });
          }
        }
        return;
      }
      case 'pane.native': {
        const p = this.panes.get(rec.bid);
        if (p && (rec.cid === undefined || p.cid === rec.cid)) p.uuid = rec.uuid;
        const tabCid = rec.cid ?? p?.cid;
        if (tabCid !== undefined) {
          const t = this.tabs.get(tabKey(rec.bid, tabCid));
          if (t) t.uuid = rec.uuid;
        }
        const b = this.bindings.get(rec.bid);
        if (b) b.nativeId = rec.uuid;
        return;
      }
      case 'tab.human': {
        const p = this.panes.get(rec.bid);
        if (p && p.cid === rec.cid) p.humanTyped = true;
        const t = this.tabs.get(tabKey(rec.bid, rec.cid));
        if (t) t.humanTyped = true;
        return;
      }
      case 'tab.moved': {
        const t = this.tabs.get(tabKey(rec.bid, rec.cid));
        if (t) {
          t.pane = rec.pane;
          if (rec.terminal !== undefined) t.terminal = rec.terminal;
        }
        return;
      }
      case 'tab.gone':
        this.tabs.delete(tabKey(rec.bid, rec.cid));
        return;
      case 'close':
        this.closes.set(rec.cid, { ...rec });
        return;
      case 'close.sig': {
        const c = this.closes.get(rec.cid);
        if (c) c.sig = rec.sig;
        return;
      }
      case 'close.done': {
        const c = this.closes.get(rec.cid);
        if (c) {
          c.done = rec;
          if (rec.result === 'closed' || rec.result === 'gone') this.tabs.delete(tabKey(c.bid, c.tab));
        }
        return;
      }
    }
    const b = this.bindings.get(rec.bid);
    if (!b) {
      if (rec.k === 'key') {
        let s = this.preBindKeys.get(rec.bid);
        if (!s) this.preBindKeys.set(rec.bid, (s = new Set()));
        s.add(rec.cid);
      }
      return;
    }
    switch (rec.k) {
      case 'gen':
        b.gen = rec.gen;
        b.he = rec.he;
        return;
      case 'native':
        b.nativeId = rec.nativeId;
        return;
      case 'ev': {
        b.lastX = Math.max(b.lastX, rec.x);
        if (rec.x > b.ackX) b.events.push(rec);
        if (rec.obs) {
          b.obs = rec.obs;
          this.obsCursors.set(`${b.harness}:${rec.obs.nativeId}`, rec.obs);
        }
        if (rec.closed) {
          b.ended = true;
          b.openRequests.clear();
        }
        const body = rec.e.body;
        if (body.t === 'turn.started' || body.t === 'turn.adopted') {
          const t = b.turns.get(body.turnId);
          if (t && t.state !== 'completed' && t.state !== 'lost') t.state = 'running';
        } else if (body.t === 'turn.completed') {
          const t = b.turns.get(body.turnId);
          if (t) t.state = body.status === 'ambiguous' && UNKNOWN_CODES.has(body.error?.code ?? '') ? 'lost' : 'completed';
          for (const [id, r] of [...b.openRequests]) if (r.turnId === body.turnId) b.openRequests.delete(id);
        } else if (body.t === 'request.opened') {
          const activeTurn = rec.e.turnId ?? [...b.turns.values()].find((t) => t.state === 'running' || t.state === 'accepted' || t.state === 'intent')?.turnId;
          b.openRequests.set(body.requestId, {
            requestId: body.requestId,
            ...(activeTurn !== undefined ? { turnId: activeTurn } : {}),
            ...(rec.e.audience !== undefined ? { audience: rec.e.audience } : {}),
            ...(body.requireHuman === true ? { proxy: true } : {}),
          });
        } else if (body.t === 'request.resolved') {
          b.openRequests.delete(body.requestId);
        }
        return;
      }
      case 'intent':
        b.maxN = Math.max(b.maxN, rec.n);
        b.turns.set(rec.turnId, { turnId: rec.turnId, cid: rec.cid, n: rec.n, inst: rec.inst, state: 'intent' });
        return;
      case 'respond.intent':
        b.maxN = Math.max(b.maxN, rec.n);
        b.respondIntents.set(rec.cid, { cid: rec.cid, n: rec.n, requestId: rec.requestId, inst: rec.inst });
        return;
      case 'res': {
        b.maxN = Math.max(b.maxN, rec.n);
        b.results.set(rec.cid, rec);
        b.respondIntents.delete(rec.cid);
        const t = [...b.turns.values()].find((x) => x.cid === rec.cid);
        if (t && t.state === 'intent') t.state = rec.ok && (rec.value as { state?: string } | undefined)?.state === 'accepted' ? 'accepted' : rec.ok ? 'lost' : 'completed';
        return;
      }
      case 'ack':
        if (rec.x > b.ackX) {
          b.ackX = rec.x;
          b.events = b.events.filter((e) => e.x > rec.x);
        }
        return;
      case 'rack':
        b.rackN = Math.max(b.rackN, rec.n);
        return;
      case 'turn': {
        const t = b.turns.get(rec.turnId);
        if (t && isOpen(t)) t.state = rec.state;
        return;
      }
      case 'turn.adopt': {
        const t = b.turns.get(rec.turnId);
        if (t && isOpen(t)) {
          t.state = 'running';
          t.inst = rec.inst;
        }
        return;
      }
      case 'end':
        b.ended = true;
        b.openRequests.clear();
        return;
      case 'key':
        b.keyed.add(rec.cid);
        return;
      case 'input': {
        if (rec.step === 'intent') {
          const { k: _k, bid: _b, step: _s, ...rest } = rec;
          b.inputs.set(rec.turnId, { ...rest, step: 'intent' });
          // At most a few deliveries are kept: the oldest settled ones go first.
          if (b.inputs.size > 32) for (const [id, x] of b.inputs) if (b.inputs.size > 32 && x.res) b.inputs.delete(id);
          return;
        }
        const x = b.inputs.get(rec.turnId);
        if (!x) return;
        if (rec.step === 'res') x.res = { state: rec.state, ...(rec.nativeTurn !== undefined ? { nativeTurn: rec.nativeTurn } : {}), ...(rec.slash ? { slash: true } : {}) };
        else if (rec.step === 'pasted' && x.step === 'intent') x.step = 'pasted';
        else if (rec.step === 'entered') x.step = 'entered';
        return;
      }
    }
  }

  /** Whether a key command (`cid`) was already journaled for `bid` (including pre-bind launch keys). */
  isKeyed(bid: string, cid: string): boolean {
    return this.bindings.get(bid)?.keyed.has(cid) === true || this.preBindKeys.get(bid)?.has(cid) === true;
  }
}

/** A turn the journal shows started and not ended. */
export const isOpen = (t: TurnRecord): boolean => t.state === 'intent' || t.state === 'accepted' || t.state === 'running';

export const eventBytes = (e: EvRecord): number => (e.bytes ??= JSON.stringify(e.e).length);
