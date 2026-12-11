import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ExecHello, ExecHostFrame, HarnessEvent, SessionEvent } from '@agents-io/protocol';
import { ExecutorHost, type LinkHandle } from '../src/host.js';

export const tmp = (name = 'aio-remote-') => realpathSync(mkdtempSync(join(tmpdir(), name)));

/** A session log in memory: what the lane appends, read as the kernel's `events` reads it. */
export class FakeLog {
  private readonly rows = new Map<string, SessionEvent[]>();
  append(sessionKey: string, e: HarnessEvent): SessionEvent {
    const list = this.rows.get(sessionKey) ?? [];
    this.rows.set(sessionKey, list);
    const row = { ...e, v: 1, sessionKey, seq: list.length + 1, harness: 'remote', generation: 1, visibility: 'operators' } as SessionEvent;
    list.push(row);
    return row;
  }
  events = (sessionKey: string, fromSeq: number): SessionEvent[] => (this.rows.get(sessionKey) ?? []).filter((e) => e.seq > fromSeq);
  all(sessionKey: string): SessionEvent[] {
    return this.rows.get(sessionKey) ?? [];
  }
}

/** A link with no socket: records what the host sends and how it was closed. */
export class FakeLink implements LinkHandle {
  sent: ExecHostFrame[] = [];
  closed: { code: number; reason: string } | undefined;
  live = false;
  jid: string | undefined;
  instanceId: string | undefined;
  constructor(
    private readonly host: ExecutorHost,
    readonly machineId: string,
  ) {}
  send(f: ExecHostFrame): void {
    if (!this.closed) this.sent.push(f);
  }
  close(code: number, reason: string): void {
    this.closed ??= { code, reason };
    this.live = false;
    this.host.unregister(this);
  }
  /** Connect: `welcome`, then the executor's `hello`; live when the host answered `resume`. */
  connect(hello: ExecHello) {
    this.sent.push(this.host.register(this));
    this.jid = hello.jid;
    this.instanceId = hello.instanceId;
    const resume = this.host.sync(this, hello);
    if (resume) this.live = true;
    return resume;
  }
  frames<T extends ExecHostFrame['t']>(t: T): Extract<ExecHostFrame, { t: T }>[] {
    return this.sent.filter((f) => f.t === t) as Extract<ExecHostFrame, { t: T }>[];
  }
}

export const JID = `j_${'a'.repeat(26)}`;
export const JID2 = `j_${'b'.repeat(26)}`;
export const INSTANCE = `i_${'c'.repeat(26)}`;

export function hello(o: Partial<ExecHello> = {}): ExecHello {
  return {
    t: 'hello',
    jid: JID,
    instanceId: INSTANCE,
    syncN: 0,
    exec: { impl: 'aio-exec', version: '0.1.0', features: [] },
    inventory: [],
    defaults: {},
    buffer: { state: 'ok', unackedBytes: 0 },
    bindings: [],
    ...o,
  };
}

export const NONCE = 'n'.repeat(22);
export const joinReq = (joinNonce = NONCE, hostname = 'box-a.lan') => ({ joinNonce, hostname, os: 'linux', exec: { version: '0.1.0' }, harnesses: ['claude'] });

/** A host on a fresh database (in memory unless `file`), listening at a made-up public URL. */
export function newHost(o: { file?: string; log?: FakeLog } = {}) {
  const db = new DatabaseSync(o.file ?? ':memory:');
  const log = o.log ?? new FakeLog();
  const audits: { machineId: string; what: string; data: Record<string, unknown> }[] = [];
  const host = ExecutorHost.of(db, { events: log.events });
  host.publicUrl = 'http://host.example:7443';
  host.audit = (machineId, what, data) => void audits.push({ machineId, what, data });
  return { db, host, log, audits };
}

/** Invite, join and approve `name`; its token. */
export async function enrolled(host: ExecutorHost, name = 'box-a', nonce = NONCE): Promise<{ machineId: string; token: string }> {
  const { link } = host.enroll.invite(name, { approved: true });
  const code = /aioi_[a-z2-7]{26}$/.exec(link)![0];
  const a = await host.enroll.join(code, joinReq(nonce), '10.0.0.2', { pollMs: 0 });
  if (a.status !== 200) throw new Error(`join answered ${a.status}`);
  return { machineId: a.body.machineId, token: a.body.token };
}

export const codeOf = (link: string) => /aioi_[a-z2-7]{26}$/.exec(link)![0];

/** The key adoptions made before had (`observe:<machineId>/<nativeId>`): kept as an opaque id by those sessions, given to no new one. */
export const observeSessionKey = (machineId: string, nativeId: string): string => `observe:${machineId}/${nativeId}`;
