import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  EXEC_LIMITS,
  EXEC_SUBPROTOCOL,
  ensurePrivateDir,
  execMachineToken,
  parseExecBearer,
  writePrivateFile,
  type ExecCmd,
  type ExecEv,
  type ExecHello,
  type ExecHostFrame,
  type ExecRes,
  type InputRecord,
} from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import type { RunningExecutor, RunOptions } from '../src/executor.js';
import { hostDir, tokenPath } from '../src/paths.js';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** Node running TypeScript sources (no dist/ needed), as the bridge's tests do. */
export const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];
export const fakeHarness = join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs');

export const HOST_ID = 'h_aaaaaaaaaaaaaaaa';
export const MACHINE_ID = 'm_bbbbbbbbbbbbbbbbbbbb';
export const TOKEN = execMachineToken(MACHINE_ID, 'S'.repeat(43));
export const bid = (c: string) => `b_${c.repeat(26)}`;

export const tmp = (name = 'aio-exec-') => realpathSync(mkdtempSync(join(tmpdir(), name)));

/**
 * `runExecutor` as a test starts it: in private homes (`privateHomesEnv`) unless the test gives its own
 * `env`, so it never puts the skill, herdr's integration or session hooks in the homes the run names.
 */
export async function startExecutor(o: RunOptions): Promise<RunningExecutor> {
  const { runExecutor } = await import('../src/executor.js');
  return runExecutor({ ...o, env: o.env ?? privateHomesEnv() });
}

/** A state dir with the token stored, a work dir, and a config with one bridge instance (`fake`) running the bridge's fake harness. */
export function setup(url: string, extra: Record<string, unknown> = {}) {
  const base = tmp();
  const stateDir = join(base, 'state');
  const work = join(base, 'work');
  mkdirSync(work);
  const record = join(base, 'record.jsonl');
  ensurePrivateDir(hostDir(stateDir, HOST_ID));
  writePrivateFile(tokenPath(stateDir, HOST_ID), TOKEN);
  const configPath = join(base, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: { [HOST_ID]: { url } },
      harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record } } },
      cwdRoots: [work],
      defaultCwd: work,
      // No terminal agents of the machine running the tests: a test that observes turns it on with its own dirs.
      observe: { enabled: false },
      ...extra,
    }),
  );
  return { base, stateDir, work, record, configPath };
}

/** What the fake harness recorded (`{ call, …, pid }`), in order. */
export function calls(record: string): Record<string, any>[] {
  return existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

export const input = (inputId: string, text: string): InputRecord => ({
  inputId,
  origin: { kind: 'human', principal: null, evidence: 'none', via: 'test', adapter: 'test' },
  content: [{ type: 'text', text }],
  replyRoute: null,
  channelContext: {},
});

export const run = { harness: 'host-name', model: 'm', profile: 'default' };

/**
 * A stand-in for the session host's side of the link: checks the token at the upgrade (401
 * otherwise), sends `welcome`, records every frame each link receives.
 */
export class FakeHost {
  readonly wss: WebSocketServer;
  hostEpoch = 1;
  /** The host features its `welcome` lists (a host that takes cards, increment 5, by default). */
  features: string[] = ['respond'];
  linkEpoch = 0;
  token = TOKEN;
  hostId = HOST_ID;
  refused = 0;
  links: { ws: WebSocket; frames: any[] }[] = [];
  private waiters: Array<() => void> = [];

  constructor() {
    this.wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      path: '/executor',
      handleProtocols: (p) => (p.has(EXEC_SUBPROTOCOL) ? EXEC_SUBPROTOCOL : false),
      verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
        const ok = parseExecBearer(info.req.headers.authorization) === this.token;
        if (!ok) this.refused += 1;
        cb(ok, 401);
      },
    });
    this.wss.on('connection', (ws) => {
      const link = { ws, frames: [] as any[] };
      this.links.push(link);
      ws.on('message', (d) => {
        link.frames.push(JSON.parse(d.toString()));
        this.wake();
      });
      ws.on('close', () => this.wake());
      this.linkEpoch += 1;
      this.send({ t: 'welcome', v: 1, hostId: this.hostId, hostEpoch: this.hostEpoch, linkEpoch: this.linkEpoch, limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window }, features: [...this.features] });
    });
  }

  async ready(): Promise<string> {
    await new Promise<void>((r) => (this.wss.address() ? r() : this.wss.once('listening', () => r())));
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/executor`;
  }

  get link() {
    return this.links[this.links.length - 1]!;
  }

  send(f: ExecHostFrame): void {
    this.link.ws.send(JSON.stringify(f));
  }

  /** Every frame of every link, in order. */
  all(): any[] {
    return this.links.flatMap((l) => l.frames);
  }

  async waitFor<T>(pred: () => T | undefined | false, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = pred();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out; frames: ${JSON.stringify(this.all().map((f) => f.t + (f.cid ? `:${f.cid}` : '') + (f.x ? `:${f.x}` : '')))}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
  }

  /** The current link's `hello`. */
  hello(n = Math.max(1, this.links.length)): Promise<ExecHello> {
    return this.waitFor(() => this.links.length >= n && this.links[n - 1]!.frames.find((f) => f.t === 'hello'));
  }

  /** The answer to `cid` on the current link (the `k`th copy). */
  res(cid: string, k = 1): Promise<ExecRes> {
    return this.waitFor(() => this.link.frames.filter((f) => f.t === 'res' && f.cid === cid)[k - 1]);
  }

  cmd(c: Omit<ExecCmd, 't'> & Record<string, unknown>): Promise<ExecRes> {
    const before = this.link.frames.filter((f) => f.t === 'res' && f.cid === c.cid).length;
    this.send({ t: 'cmd', ...c } as ExecCmd);
    return this.res(c.cid, before + 1);
  }

  /** The `ev` frames of a binding over every link. */
  evs(b: string): ExecEv[] {
    return this.all().filter((f) => f.t === 'ev' && f.bid === b);
  }

  async close(): Promise<void> {
    for (const l of this.links) l.ws.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }
}

export const quietLog = (lines: string[] = []) => (level: string, msg: string) => void lines.push(`${level}: ${msg}`);
