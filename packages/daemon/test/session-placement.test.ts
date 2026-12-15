import { hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { SessionInfo, errors, type HarnessPlace, type KernelContext, type ModuleManifest, type PlacementMachine, type SessionEvent } from '@agents-io/protocol';
import { FEATURES, ModuleRegistry, shortenHome } from '@agents-io/kernel';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

/*
 * Where a session runs (feature `session.placement`, INVARIANTS PL-1, PL-6; docs/HOSTS.md §4.19):
 * `SessionInfo.placement` and `subscribe`'s answer, `session.placed` at a session's first open,
 * the session index (built at start, kept, never a whole log read to list), the `machines` frame,
 * `KernelContext.placement`, `aio sessions`' where column and the chat `/status` `Where:` line.
 */

const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const settled = (w: { gw: { sessions(): SessionInfo[] } }, key: string) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle');
const placed = (events: SessionEvent[]) => events.filter((e) => e.body.t === 'session.placed');

describe('session placement', () => {
  it('sessions and subscribe say where a session runs: this machine, its directory (home as ~), the harness kind and instance; the same object in both, valid; client.features lists session.placement #PL-1', async () => {
    const w = await daemon();
    const c = await w.client();
    expect(await c.features()).toContain('session.placement');
    expect(FEATURES).toContain('session.placement');
    await c.input('s', 'hi');
    await settled(w, 's');
    const info = (await c.sessions()).find((s) => s.sessionKey === 's')!;
    expect(errors(SessionInfo, info)).toEqual([]);
    expect(info.placement).toMatchObject({ machine: 'local', self: true, hostname: hostname(), state: 'ready', cwd: shortenHome(join(w.dir, 'work')), harness: { kind: 'claude-code' }, harnessKind: 'claude-code', startedBy: 'host' });
    // FakeHarness emits no session.bound nativeId; conversationId stays omitted when unbound (PL-1).
    expect(info.placement!.conversationId).toBe(info.placement!.nativeId);
    expect(info.placement!.state).toBe(info.caps!.available);
    const sub = await c.subscribe({ sessionKey: 's', tier: 'card' });
    expect(sub.placement).toEqual(info.placement);
    await sub.close();
    // A session the daemon does not know is not placed.
    const none = await c.subscribe({ sessionKey: 'nobody', tier: 'card' });
    expect(none.placement).toBeUndefined();
    await none.close();
  });

  it('a session\'s first open writes session.placed, once, card tier; a restart writes none again; listing reads no log #PL-6', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s', 'one');
    await settled(w, 's');
    await c.input('s', 'two');
    await settled(w, 's');
    const p = placed(w.gw.hub.log.read('s', 0));
    expect(p).toHaveLength(1);
    expect(p[0]!.body).toEqual({ t: 'session.placed', machine: 'local', autoTitle: true, cwd: shortenHome(join(w.dir, 'work')), kind: 'claude-code', instance: expect.any(String) });
    // A card subscriber sees it (a client re-reads `sessions` on it).
    const sub = await c.subscribe({ sessionKey: 's', tier: 'card', fromSeq: 0 });
    const seen: string[] = [];
    void (async () => {
      for await (const e of sub) seen.push(e.body.t);
    })();
    await until(() => seen.includes('session.placed'));
    await sub.close();
    // Listing sessions reads no log (the index has what it needs).
    const read = vi.spyOn(w.gw.hub.log, 'read');
    w.gw.sessions();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    await w.stop();
    const again = await daemon({ dir: w.dir });
    const c2 = await again.client();
    await c2.input('s', 'three');
    await settled(again, 's');
    expect(placed(again.gw.hub.log.read('s', 0))).toHaveLength(1);
    expect(again.gw.sessions().find((s) => s.sessionKey === 's')!.placement).toMatchObject({ machine: 'local', cwd: shortenHome(join(w.dir, 'work')) });
  });

  it('a database from before the index gets its rows at start from the logs and the tables: no session.placed written for an old session, a model set by /model is the chosen model (source id) #PL-6', async () => {
    const w = await daemon();
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w.gw.sessions().some((s) => s.state === 'idle' && s.head > 0));
    const key = w.gw.sessions()[0]!.sessionKey;
    await w.chat.inject({ sender: alice, text: '/model opus' });
    await until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.placement?.model === 'opus');
    expect(w.gw.sessions().find((s) => s.sessionKey === key)!.placement).toMatchObject({ model: 'opus', modelSource: 'id' });
    await w.stop();
    // As an older daemon left it: no index, no session.placed in the log.
    const db = new DatabaseSync(w.config.logPath);
    db.exec('DROP TABLE session_index');
    db.prepare("DELETE FROM events WHERE json_extract(json, '$.body.t') = 'session.placed'").run();
    db.close();
    const again = await daemon({ dir: w.dir });
    expect(again.gw.sessions().find((s) => s.sessionKey === key)!.placement).toMatchObject({ machine: 'local', model: 'opus', modelSource: 'id' });
    await again.chat.inject({ sender: alice, text: 'again' });
    await until(() => again.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length === 2);
    expect(placed(again.gw.hub.log.read(key, 0))).toEqual([]);
  });

  it('a closed session is placed where a lane would open now: a cwd pinned after its first open wins over what that open chose #PL-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    expect(placed(w.gw.hub.log.read('s', 0))[0]!.body).toMatchObject({ cwd: shortenHome(join(w.dir, 'work')) });
    // A module pins the session's directory later (`pinSessionCwd`), as the tables keep it.
    (w.gw as unknown as { records: { setFlag(k: string, v?: string): void } }).records.setFlag('cwd:s', join(w.dir, 'elsewhere'));
    await w.stop();
    const again = await daemon({ dir: w.dir });
    expect(again.gw.sessions().find((x) => x.sessionKey === 's')!.placement).toMatchObject({ machine: 'local', cwd: shortenHome(join(w.dir, 'elsewhere')) });
  });

  it('a preset set for the session that is no longer given is not said: the agent\'s own model runs; a model set with it still is #PL-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const records = (w.gw as unknown as { records: { setFlag(k: string, v?: string): void } }).records;
    records.setFlag('run:s', JSON.stringify({ preset: 'gone', effort: 'low' }));
    const p = w.gw.sessions().find((x) => x.sessionKey === 's')!.placement!;
    expect(p.model).toBeUndefined();
    expect(p.modelSource).toBeUndefined();
    expect(p.profile).toBeUndefined();
    records.setFlag('run:s', JSON.stringify({ preset: 'gone', model: 'opus' }));
    const q = w.gw.sessions().find((x) => x.sessionKey === 's')!.placement!;
    expect(q).toMatchObject({ model: 'opus', modelSource: 'id' });
    expect(q.profile).toBeUndefined();
  });

  it('a command on a key no session has (an interrupt) leaves no session behind: nothing is placed until a lane records an event #PL-6', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.command({ type: 'interrupt', sessionKey: 'ghost' }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    expect(w.gw.hub.log.read('ghost', 0)).toEqual([]);
    expect(w.gw.hub.log.sessions()).not.toContain('ghost');
  });

  it('a session whose adapter runs it on another machine is placed there: its name, hostname, directory, target and kind; its state is caps.available; aio sessions and the chat /status say where #PL-1', async () => {
    const place: HarnessPlace = { machine: 'box-a', machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', cwd: '~/src/app', target: 'claude', kind: 'claude-code' };
    // An instance with a model of its own (one with none runs Claude Code's own, which the fake does not say).
    const w = await daemon({ declares: { placeOf: () => place } as never, raw: { harnesses: { 'claude-code': { use: 'claude-code', run: { model: 'haiku' } } } } });
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w.gw.sessions().some((s) => s.state === 'idle' && s.head > 0));
    const info = w.gw.sessions()[0]!;
    expect(info.placement).toMatchObject({ machine: 'box-a', self: false, hostname: 'box-a.example', state: 'ready', cwd: '~/src/app', harness: { kind: 'claude-code', target: 'claude' }, startedBy: 'host' });
    expect(info.placement!.state).toBe(info.caps!.available);
    expect(placed(w.gw.hub.log.read(info.sessionKey, 0)).map((e) => e.body)).toEqual([expect.objectContaining({ machine: 'box-a', machineId: 'm_aaaaaaaaaaaaaaaaaaaa', cwd: '~/src/app', kind: 'claude-code' })]);
    const line = (await cli(['sessions', '--socket', w.config.socketPath])).out.split('\n').find((l) => l.startsWith(`${info.sessionKey}\t`))!;
    expect(line.split('\t')).toContain('box-a:~/src/app claude-code');
    const replies = () => w.chat.sent.map((s) => s.edits.at(-1)?.text ?? s.msg.text);
    await w.chat.inject({ sender: alice, text: '/status' });
    await until(() => replies().some((t) => t?.startsWith('session ')));
    const status = replies().find((t) => t?.startsWith('session '))!.split('\n');
    // What the harness reported running (its fake: haiku); the chosen model and effort are the line above's, not repeated.
    expect(status).toContain('Where: box-a ~/src/app · claude-code (claude) · running haiku');
    expect(status.some((l) => l.startsWith('cwd '))).toBe(false);
  });

  it('machines: this machine alone without a module that provides others, with the kinds that run here; with one, its machines after local and its local observe child merged into local; a backend key is forbidden; KernelContext.placement answers the same #PL-1 #PB-1', async () => {
    const w = await daemon();
    const c = await w.client();
    const alone = await c.machines();
    expect(alone).toEqual([{ name: 'local', self: true, hostname: hostname(), state: 'ready', version: expect.stringMatching(/^\d+\.\d+\.\d+/), versionRelation: 'current', kinds: ['claude-code'], defaultCwd: shortenHome(join(w.dir, 'work')), instances: [{ target: expect.any(String), kind: 'claude-code' }] }]);

    const agent = { ref: 'd_aaaaaaaaaa', kind: 'claude-code', startedAt: 1, where: { mux: 'herdr', pane: 'w1:p1' }, pane: { mux: 'herdr', id: 'w1:p1' }, state: 'idle', bound: false };
    // What the local executor child keeps for the agents here: shown with this machine.
    const agentTools = { at: 1, skill: { targets: [{ path: '/home/u/.claude/skills/aio/SKILL.md', state: 'unsafe', note: 'not ours' }] } };
    const others: PlacementMachine[] = [
      // An executor enrolled as `local` before the name was reserved: what it drives joins this machine's, never dropped.
      { name: 'local', self: true, state: 'ready', kinds: ['codex'], instances: [{ target: 'cx-here', kind: 'codex' }], observed: [agent], agentTools },
      { name: 'box-a', self: false, hostname: 'box-a.example', state: 'away', lastSeen: 5, kinds: ['codex'], defaultCwd: '~', instances: [{ target: 'cx', kind: 'codex' }], observed: [] },
    ];
    let kernel: KernelContext | undefined;
    const module: ModuleManifest = {
      id: 'places',
      kind: 'feature',
      setup: (k) => {
        kernel = k;
        return { placement: { machines: () => others } };
      },
    };
    const m = await daemon({ moduleRegistry: new ModuleRegistry([module]) });
    const list = await (await m.client()).machines();
    expect(list.map((x) => x.name)).toEqual(['local', 'box-a']);
    expect(list[0]).toMatchObject({ name: 'local', self: true, hostname: hostname(), kinds: ['claude-code', 'codex'], observed: [agent], agentTools });
    expect(list[0]!.instances).toEqual([{ target: expect.any(String), kind: 'claude-code' }, { target: 'cx-here', kind: 'codex' }]);
    expect(list[1]).toMatchObject({ name: 'box-a', state: 'away', lastSeen: 5 });
    expect(kernel!.placement.machines()).toEqual(list);

    const b = await daemon({ raw: { backends: { alpha: {} } } });
    const { c: key } = await b.backend('alpha');
    await expect(key.machines()).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('observed placement matches machine-prefixed observeNative against bare conversationId, prefers live pane on trusted machines, ignores untrusted overrides, and suppresses pending:* conversationId #PL-1', async () => {
    const machineId = 'm_aaaaaaaaaaaaaaaaaaaa';
    const convId = '11111111-1111-4111-8111-111111111111';
    const obsKey = `observe:${machineId}/${convId}`;
    let observeTrusted: boolean | undefined = undefined;
    let livePaneId = 'w2:p9';
    const place: HarnessPlace = { machine: 'box-a', machineId, hostname: 'box-a.example', cwd: '~/work', target: 'observe-agy', kind: 'agy' };
    const mod: ModuleManifest = {
      id: 'places-obs',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: (): PlacementMachine[] => [
            {
              name: 'box-a',
              machineId,
              self: false,
              state: 'ready',
              kinds: ['agy'],
              ...(observeTrusted === false ? { observeTrusted: false, observeWarning: 'update executor' } : {}),
              observed: [
                {
                  ref: 'd_obs1',
                  kind: 'agy',
                  harnessKind: 'agy',
                  startedAt: 1,
                  where: { mux: 'herdr', server: 'default', pane: livePaneId },
                  pane: { mux: 'herdr', server: 'default', id: livePaneId },
                  nativeId: convId,
                  conversationId: convId,
                  state: 'idle',
                  bound: true,
                },
              ],
            },
          ],
        },
      }),
    };
    const w = await daemon({ moduleRegistry: new ModuleRegistry([mod]), declares: { placeOf: () => place } as never });
    const harnessId = Object.keys(w.config.harnesses)[0]!;
    // Record an observed session.bound with <machineId>/ prefix and older pane w1:p1 (and no sessionKey on observed[]).
    w.gw.hub.log.append(obsKey, {
      ts: Date.now(),
      harness: harnessId,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'session.bound',
        nativeId: `${machineId}/${convId}`,
        mode: 'observed',
        observe: {
          machine: 'box-a',
          pane: { mux: 'herdr', server: 'default', id: 'w1:p1' },
          input: 'pane',
          origin: 'terminal',
        },
      },
    } as never);
    // Rebuild index by restarting on same dir.
    await w.stop();
    const w2 = await daemon({ dir: w.dir, moduleRegistry: new ModuleRegistry([mod]), declares: { placeOf: () => place } as never });

    // Trusted machine: machine-prefixed observeNative matches bare observed.conversationId -> running: true and live pane w2:p9 wins.
    const pTrusted = w2.gw.placement(obsKey);
    expect(pTrusted.running).toBe(true);
    expect(pTrusted.pane).toEqual({ mux: 'herdr', server: 'default', id: 'w2:p9' });
    expect(pTrusted.harnessKind).toBe('agy');
    expect(pTrusted.conversationId).toBe(convId);

    // Untrusted machine: live observed entry must NOT override recorded pane w1:p1.
    observeTrusted = false;
    livePaneId = 'w9:p9';
    const pUntrusted = w2.gw.placement(obsKey);
    expect(pUntrusted.pane).toEqual({ mux: 'herdr', server: 'default', id: 'w1:p1' });
    expect(pUntrusted.conversationId).toBe(convId);

    // A session bound only to a pending:* placeholder must omit conversationId.
    const pendingKey = 's:pending-conv';
    w2.gw.hub.log.append(pendingKey, {
      ts: Date.now(),
      harness: harnessId,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: `${machineId}/pending:123` },
    } as never);
    await w2.stop();
    const w3 = await daemon({ dir: w.dir, moduleRegistry: new ModuleRegistry([mod]), declares: { placeOf: () => place } as never });
    const pPending = w3.gw.placement(pendingKey);
    expect(pPending.harnessKind).toBe('agy');
    expect(pPending.conversationId).toBeUndefined();
  });
});
