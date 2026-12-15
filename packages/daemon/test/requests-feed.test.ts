import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OpenRequest,
  OwnerByRule,
  RequestsListAnswer,
  type Attention,
  type KernelContext,
  type ModuleManifest,
  type Origin,
  type RequestChangeEvent,
  type WaitNotice,
} from '@agents-io/protocol';
import { Type } from '@sinclair/typebox';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { formatRequestLines } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon as startDaemon, tmp, until } from './helpers.js';

describe('requests.list, ResolvedBy.where, owner tell, and module request/attention/feed hooks', () => {
  it.each(['screen', 'terminal', 'no-options', 'require-human', 'headless'])(
    'reports a client-launched %s question consistently to the owner in the feed and list #RQ-1 #ID-10',
    async (mode) => {
      const sessionKey = 's:worker';
      const requestId = 'worker-question';
      const w = await startDaemon({
        policy: { resolve: () => ({ kind: 'human', principals: ['client:launcher'], routes: [] }) },
        script: async (t) => {
          if (mode !== 'headless') {
            t.emit({
              t: 'session.bound', nativeId: 'worker-pane',
              observe: { input: 'pane', answers: mode === 'terminal' ? 'none' : 'screen', interrupt: 'keys', fidelity: 'transcript' },
            });
          }
          t.emit({
            t: 'request.opened', requestId, kind: 'question', title: 'Select a target', risk: {},
            questions: [{ id: 'answer', text: 'Which target?', options: [{ label: 'blue' }, { label: 'green' }] }],
            ...(mode === 'require-human' ? { requireHuman: true } : {}),
            allowedDecisions: mode === 'no-options' ? [] : ['answer'], allowAlways: false, defaultDeny: false,
          });
          await t.waitDecision(requestId);
        },
      });
      const feed: RequestChangeEvent[] = [];
      cleanups.push(w.gw.onRequestChange(w.gw.localOrigin(sessionKey), (ev) => feed.push(ev)));
      const c = await w.client();
      await c.input(sessionKey, 'start');
      await until(() => feed.some((ev) => ev.type === 'opened'));
      const [request] = (await c.requestsList({ sessionKey })).requests;
      const expected = { requestId, resolverKind: 'human', answerable: mode === 'screen' };
      expect(request).toMatchObject(expected);
      expect(feed[0]).toMatchObject({ type: 'opened', request: { ...expected, turnId: request!.turnId } });
      if (mode === 'screen') {
        await c.command({ type: 'resolve', sessionKey, requestId, expectedTurnId: request!.turnId!,
          decision: { kind: 'answer', answers: { answer: 'blue' } } });
        expect((await c.requestsList({ sessionKey })).requests).toEqual([]);
      }
    },
  );

  it('advertises requests.list, lists open requests across sessions with openedAt/answerable, records ResolvedBy.where, and supports aio requests CLI #LN-11 #ID-10', async () => {
    expect(FEATURES).toContain('requests.list');

    let modCtx!: KernelContext;
    const probeMod: ModuleManifest = {
      id: 'inbox-probe',
      kind: 'feature',
      config: {
        section: 'inboxProbe',
        defaultEnabled: true,
        schema: { ownerBy: Type.Optional(Type.Array(OwnerByRule)) },
        resolve: (raw) => raw,
      },
      setup: (k) => {
        modCtx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'module' as const }]);
    const script: FakeTurnScript = async (t) => {
      const reqId = `req-${t.turnId}`;
      t.emit({
        t: 'request.opened',
        requestId: reqId,
        kind: 'tool_approval',
        title: 'Run tests',
        risk: { writes: true },
        inputPreview: 'pnpm test',
        allowedDecisions: ['allow_once', 'allow_session', 'deny'],
        allowAlways: true,
        defaultDeny: true,
      });
      const d = await t.waitDecision(reqId);
      t.emit({ t: 'text.snapshot', text: `decided:${d.kind}`, final: true }, { audience: 'answer' });
    };

    const w = await startDaemon({
      script,
      moduleRegistry: registry,
      policy: {
        owners: ['local:owner'],
        resolve: () => ({ kind: 'human', principals: ['local:owner', 'me'], routes: [] }),
      },
      raw: {
        backends: { alpha: {} },
        policy: { owners: ['local:owner'] },
        inboxProbe: { ownerBy: [{ tenant: 'default' }] },
      },
    });

    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'local:owner', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:inbox-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;
    const spoofOrigin: Origin = {
      kind: 'human',
      principal: { id: 'local:owner', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:inbox-probe',
      adapter: 'display-relay',
      by: { tenant: 'other' },
    } as Origin;
    const localOwnerAsPeer: Origin = {
      kind: 'peer',
      principal: { id: w.config.local.principal.id, labels: [] },
      evidence: 'shared_secret',
      via: 'module:inbox-probe',
      adapter: 'inbox-probe',
    };
    const peerOrigin: Origin = {
      kind: 'peer',
      principal: { id: 'external:peer', labels: [] },
      evidence: 'shared_secret',
      via: 'module:inbox-probe',
      adapter: 'inbox-probe',
    };

    const reqEvents: RequestChangeEvent[] = [];
    const attEvents: { sessionKey: string; attention: Attention }[] = [];
    const offReq = modCtx.requests!.onChange(ownerOrigin, (ev) => reqEvents.push(ev));
    const offAtt = modCtx.attention!.onChange(ownerOrigin, (sessionKey, attention) => attEvents.push({ sessionKey, attention }));
    cleanups.push(offReq, offAtt);

    // ID-10: wrong ownerBy or peer spoofing local owner principal is refused on requests/attention/notices APIs.
    await expect(modCtx.requests!.list(spoofOrigin)).rejects.toThrow(/refused origin/);
    await expect(modCtx.requests!.list(localOwnerAsPeer)).rejects.toThrow(/refused origin/);
    expect(() => modCtx.requests!.onChange(spoofOrigin, () => undefined)).toThrow(/refused origin/);
    expect(() => modCtx.attention!.onChange(spoofOrigin, () => undefined)).toThrow(/refused origin/);
    await expect(modCtx.notices!.read(spoofOrigin)).rejects.toThrow(/refused origin/);
    await expect(modCtx.notices!.read(peerOrigin)).rejects.toThrow(/requires an owner origin/);
    await expect(modCtx.notices!.ack(ownerOrigin, { upTo: -1 })).rejects.toThrow(/non-negative integer/);

    const c = await w.client();
    await c.input('local:main', 'run tests please');
    await until(() => reqEvents.some((e) => e.type === 'opened' && e.sessionKey === 'local:main'));

    // requests.list via LocalClient returns the open request with openedAt, turnId, inputPreview, answerable: true.
    const listed = await c.requestsList();
    expect(listed.requests).toHaveLength(1);
    const q = listed.requests[0]!;
    expect(q).toMatchObject({
      sessionKey: 'local:main',
      kind: 'tool_approval',
      title: 'Run tests',
      inputPreview: 'pnpm test',
      allowedDecisions: ['allow_once', 'allow_session', 'deny'],
      allowAlways: true,
      defaultDeny: true,
      resolverKind: 'human',
      answerable: true,
    });
    expect(typeof q.openedAt).toBe('number');
    expect(q.turnId).toBeTruthy();

    // Attention listener fired needs_you for local:main.
    expect(attEvents.some((e) => e.sessionKey === 'local:main' && e.attention.state === 'needs_you')).toBe(true);

    // Owner module sees the open request; non-holder peer sees none; backend key is forbidden.
    const modList = await modCtx.requests!.list(ownerOrigin);
    expect(modList.ok).toBe(true);
    if (modList.ok) expect(modList.value.requests).toHaveLength(1);

    const peerList = await modCtx.requests!.list(peerOrigin);
    expect(peerList.ok).toBe(true);
    if (peerList.ok) expect(peerList.value.requests).toHaveLength(0);

    const peerSingle = await modCtx.requests!.list(peerOrigin, { sessionKey: 'local:main' });
    expect(peerSingle).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'not_holder' } });

    const { c: backendClient } = await w.backend('alpha');
    expect(await backendClient.exchange({ type: 'requests.list' })).toMatchObject({
      ok: false,
      error: { code: 'forbidden', detail: { reason: 'backend_key' } },
    });

    // CLI aio requests --json, human lines, and exit code 65 on missing session work.
    const cliJson = await cli(['requests', '--socket', w.config.socketPath, '--json']);
    expect(cliJson.code).toBe(0);
    expect(JSON.parse(cliJson.out).requests).toHaveLength(1);
    expect(formatRequestLines(listed)[0]).toContain('Run tests');
    const cliMissing = await cli(['requests', '--socket', w.config.socketPath, '--session', 'no:such:session']);
    expect(cliMissing.code).toBe(65);

    // Resolving via ownerOrigin (adapter: 'display-relay') records ResolvedBy.where = 'display-relay'.
    const res = await modCtx.lanes.command({ type: 'resolve', sessionKey: 'local:main', requestId: q.requestId, decision: { kind: 'allow_once' } }, ownerOrigin);
    expect(res.ok).toBe(true);
    await until(() => reqEvents.some((e) => e.type === 'resolved' && e.requestId === q.requestId));

    const resolvedEv = reqEvents.find((e) => e.type === 'resolved' && e.requestId === q.requestId)!;
    expect(resolvedEv.type).toBe('resolved');
    if (resolvedEv.type === 'resolved') {
      expect(resolvedEv.decision).toEqual({ kind: 'allow_once' });
      expect(resolvedEv.by).toEqual({ kind: 'human', id: 'local:owner', where: 'display-relay' });
    }

    // After resolution, requests.list is empty.
    expect((await c.requestsList()).requests).toEqual([]);
    expect(OpenRequest).toBeDefined();
    expect(RequestsListAnswer).toBeDefined();
  });

  it('supports session.tell target "owner" into owner feed, KernelContext.notices.read/ack/onChange, and aio notify --no-ack #WN-9 #ID-10', async () => {
    let modCtx!: KernelContext;
    const probeMod: ModuleManifest = {
      id: 'feed-probe',
      kind: 'feature',
      config: {
        section: 'feedProbe',
        defaultEnabled: true,
        schema: { ownerBy: Type.Optional(Type.Array(OwnerByRule)) },
        resolve: (raw) => raw,
      },
      setup: (k) => {
        modCtx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'module' as const }]);
    const w = await startDaemon({
      moduleRegistry: registry,
      raw: {
        policy: { owners: [] },
        feedProbe: { ownerBy: [{ tenant: 'default' }] },
      },
    });

    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'owner', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:feed-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;

    const liveNotices: WaitNotice[] = [];
    const off = modCtx.notices!.onChange(ownerOrigin, (n) => liveNotices.push(n));
    cleanups.push(off);

    // Tell targeting "owner" delivers directly to owner's feed as a wait-free notice (WN-9).
    const c = await w.client();
    const told = await c.tell({ target: 'owner', line: 'Deploy finished', body: 'All checks passed', from: 's:builder' });
    expect(told).toMatchObject({ delivery: 'delivered' });

    await until(() => liveNotices.some((n) => n.block.event === 'notice' && n.block.code === 'tell'));
    const row = liveNotices.find((n) => n.block.event === 'notice' && n.block.code === 'tell')!;
    expect(row.wait).toBeNull();
    expect(row.source).toBe('notice');
    expect(row.block).toMatchObject({ event: 'notice', code: 'tell', text: 'Deploy finished\n\nAll checks passed', target: 's:builder' });

    // KernelContext.notices.read returns it even when policy.owners is empty (falls back to local:owner).
    const read1 = await modCtx.notices!.read(ownerOrigin, { all: true });
    expect(read1.ok).toBe(true);
    if (read1.ok) {
      expect(read1.value.unread).toBeGreaterThanOrEqual(1);
      expect(read1.value.notices.some((n) => n.seq === row.seq)).toBe(true);
    }

    // aio notify --json --no-ack prints unread notice without acking.
    const peek = await cli(['notify', '--socket', w.config.socketPath, '--json', '--no-ack']);
    expect(peek.code).toBe(0);
    expect(peek.out.trim().split('\n').some((l) => JSON.parse(l).seq === row.seq)).toBe(true);

    // Still unread after --no-ack; normal aio notify --json prints and acks it.
    const drain = await cli(['notify', '--socket', w.config.socketPath, '--json']);
    expect(drain.code).toBe(0);
    expect(drain.out.trim().split('\n').some((l) => JSON.parse(l).seq === row.seq)).toBe(true);

    const readAfter = await modCtx.notices!.read(ownerOrigin, {});
    expect(readAfter.ok).toBe(true);
    if (readAfter.ok) expect(readAfter.value.unread).toBe(0);

    // Regression: noticesReadOwner pages past the 100-row registry default so unread notices after >100 older rows are never truncated.
    for (let i = 0; i < 105; i++) {
      w.gw.waits.addOwnerNotice(`hist:${i}`, { code: 'tell', text: `older ${i}`, target: 'local:main' }, 'local:main');
    }
    await modCtx.notices!.ack(ownerOrigin, {});
    w.gw.waits.addOwnerNotice('hist:live-after-105', { code: 'tell', text: 'unread after 105 rows', target: 'local:main' }, 'local:main');
    const past100 = await modCtx.notices!.read(ownerOrigin, { all: false, limit: 200 });
    expect(past100.ok).toBe(true);
    if (past100.ok) {
      expect(past100.value.unread).toBe(1);
      expect(past100.value.notices.map((n) => n.eventId)).toEqual(['hist:live-after-105']);
    }
  });

  it('aio requests exits 69 on an older daemon without feature requests.list #LN-11', async () => {
    const dir = tmp();
    const sock = join(dir, 'old.sock');
    const srv = createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString();
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const f = JSON.parse(line) as { id: string; type: string };
          if (f.type === 'client.features') {
            socket.write(JSON.stringify({ v: 1, type: 'result', id: f.id, ok: true, value: { features: ['sessions'] } }) + '\n');
          } else {
            socket.write(JSON.stringify({ v: 1, type: 'result', id: f.id, ok: false, error: { code: 'invalid_frame', message: 'unknown frame' } }) + '\n');
          }
        }
      });
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const res = await cli(['requests', '--socket', sock]);
    expect(res.code).toBe(69);
    expect(res.err).toContain('no requests.list');
  });

  it('feature feed.turns is quiet for completed turns by default, notifies failures immediately, supports aio wait --detach watches and KernelContext.waits, and keeps waits.turnNoticeAfterMs as opt-in #WN-9 #ID-10', async () => {
    // 1. Default config (`waits.turnNoticeAfterMs` unset -> 0): completed turns are SILENT,
    //    failed turns notify immediately (redacted, safe summary), and watched sessions notify via durable Waits.
    let modCtx!: KernelContext;
    const watchMod: ModuleManifest = {
      id: 'watch-probe',
      kind: 'feature',
      config: {
        section: 'watchProbe',
        defaultEnabled: true,
        schema: { ownerBy: Type.Optional(Type.Array(OwnerByRule)) },
        resolve: (raw) => raw,
      },
      setup: (k) => {
        modCtx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: watchMod, origin: 'module' as const }]);
    const wDef = await startDaemon({
      moduleRegistry: registry,
      raw: { policy: { owners: [] }, watchProbe: { ownerBy: [{ tenant: 'default' }] } },
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        if (text.includes('fail')) {
          t.emit({ t: 'text.snapshot', text: 'Partial log before crash. token=sk-live-secret-1234567890abcdef', final: true }, { audience: 'answer' });
          throw new Error('simulated build error with Bearer super-secret-token-value');
        }
        await new Promise((r) => setTimeout(r, 40));
        t.emit({ t: 'text.snapshot', text: `Done: ${text}`, final: true }, { audience: 'answer' });
      },
    });
    const cDef = await wDef.client();
    expect(await cDef.features()).toContain('feed.turns');
    expect(modCtx.waits?.turnNoticeAfterMs).toBe(0);

    // Unwatched completed turn: ZERO owner feed notice by default.
    await cDef.command({ type: 'input', sessionKey: 's:unwatched', input: { content: [{ type: 'text', text: 'silent work' }] }, mode: 'queue' });
    await until(() => wDef.gw.hub.log.read('s:unwatched', 0).some((e) => e.body.t === 'turn.completed'));
    expect((await cDef.noticesRead({ all: true })).notices.filter((n) => n.child === 's:unwatched')).toEqual([]);

    // Failed turn: STILL writes `code: "turn.failed"` immediately (safe summary + redacted preview) even at default turnNoticeAfterMs=0!
    await cDef.command({ type: 'input', sessionKey: 's:fail-def', input: { content: [{ type: 'text', text: 'fail now' }] }, mode: 'queue' });
    await until(() => wDef.gw.hub.log.read('s:fail-def', 0).some((e) => e.body.t === 'turn.completed'));
    const failDefNotice = (await cDef.noticesRead({ all: true })).notices.find((n) => n.child === 's:fail-def');
    expect(failDefNotice?.wait).toBeNull();
    expect(failDefNotice?.block).toMatchObject({ event: 'notice', code: 'turn.failed', target: 's:fail-def' });
    const failDefText = (failDefNotice?.block as { text: string }).text;
    expect(failDefText).toContain('Partial log before crash.');
    expect(failDefText).not.toContain('super-secret-token-value');
    expect(failDefText).not.toContain('sk-live-secret-1234567890abcdef');

    // `aio wait <session> --detach` (default `--until turn` = once) notifies for ONE turn, then becomes `done`; second turn is silent.
    const wOnce = await cli(['wait', 's:unwatched', '--detach', '--socket', wDef.config.socketPath, '--json']);
    expect(wOnce.code).toBe(0);
    const onceObj = JSON.parse(wOnce.out) as { id: string; until: string; state: string };
    expect(onceObj.until).toBe('turn');
    expect(onceObj.state).toBe('active');

    await cDef.command({ type: 'input', sessionKey: 's:unwatched', input: { content: [{ type: 'text', text: 'watched turn 1' }] }, mode: 'queue' });
    await until(() => wDef.gw.hub.log.read('s:unwatched', 0).filter((e) => e.body.t === 'turn.completed').length >= 2);
    await until(async () => (await cDef.noticesRead({ all: true })).notices.some((n) => n.wait === onceObj.id));
    const onceNotices = (await cDef.noticesRead({ all: true })).notices.filter((n) => n.wait === onceObj.id);
    expect(onceNotices).toHaveLength(1);
    expect(onceNotices[0]?.block).toMatchObject({ event: 'turn.completed', lastText: 'Done: watched turn 1' });

    // Second turn after one-shot watch finishes produces NO additional notice.
    await cDef.command({ type: 'input', sessionKey: 's:unwatched', input: { content: [{ type: 'text', text: 'after once' }] }, mode: 'queue' });
    await until(() => wDef.gw.hub.log.read('s:unwatched', 0).filter((e) => e.body.t === 'turn.completed').length >= 3);
    await new Promise((r) => setTimeout(r, 40));
    expect((await cDef.noticesRead({ all: true })).notices.filter((n) => n.child === 's:unwatched')).toHaveLength(1);

    // `aio wait <session> --detach --until end` notifies on every turn until `aio wait stop <session>`.
    const wEvery = await cli(['wait', 's:unwatched', '--detach', '--until', 'end', '--socket', wDef.config.socketPath, '--json']);
    expect(wEvery.code).toBe(0);
    const everyObj = JSON.parse(wEvery.out) as { id: string; until: string };
    expect(everyObj.until).toBe('end');

    await cDef.command({ type: 'input', sessionKey: 's:unwatched', input: { content: [{ type: 'text', text: 'every 1' }] }, mode: 'queue' });
    await until(() => wDef.gw.hub.log.read('s:unwatched', 0).filter((e) => e.body.t === 'turn.completed').length >= 4);
    await until(async () => (await cDef.noticesRead({ all: true })).notices.filter((n) => n.wait === everyObj.id).length >= 1);

    await cDef.command({ type: 'input', sessionKey: 's:unwatched', input: { content: [{ type: 'text', text: 'every 2' }] }, mode: 'queue' });
    await until(() => wDef.gw.hub.log.read('s:unwatched', 0).filter((e) => e.body.t === 'turn.completed').length >= 5);
    await until(async () => (await cDef.noticesRead({ all: true })).notices.filter((n) => n.wait === everyObj.id).length >= 2);

    const stopRes = await cli(['wait', 'stop', 's:unwatched', '--socket', wDef.config.socketPath, '--json']);
    expect(stopRes.code).toBe(0);
    expect(JSON.parse(stopRes.out).stopped).toHaveLength(1);

    // After unwatching, next turn is silent again.
    await cDef.command({ type: 'input', sessionKey: 's:unwatched', input: { content: [{ type: 'text', text: 'after stop' }] }, mode: 'queue' });
    await until(() => wDef.gw.hub.log.read('s:unwatched', 0).filter((e) => e.body.t === 'turn.completed').length >= 6);
    await new Promise((r) => setTimeout(r, 40));
    expect((await cDef.noticesRead({ all: true })).notices.filter((n) => n.wait === everyObj.id)).toHaveLength(2);

    // KernelContext.waits works for owner module origin, refuses unknown session, and rejects non-owner origin (ID-10).
    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'local:owner', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:watch-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;
    const peerOrigin: Origin = {
      kind: 'peer',
      principal: { id: 'peer:guest', labels: [] },
      evidence: 'device_only',
      via: 'module:watch-probe',
      adapter: 'display-relay',
    } as Origin;
    await expect(modCtx.waits!.list(peerOrigin)).rejects.toThrow(/requires an owner origin|refused origin/);
    await expect(modCtx.waits!.list(ownerOrigin, { child: 1 as never })).rejects.toThrow(/filter\.child/);
    await expect(modCtx.waits!.add(ownerOrigin, { child: { sessionKey: 's:unwatched' }, until: 'bogus' as never })).rejects.toThrow(/valid WaitAddRequest/);
    // Self-wait and unknown session waiter are rejected (never suppress owner failure notices).
    const selfWait = await modCtx.waits!.add(ownerOrigin, { child: { sessionKey: 's:unwatched' }, waiter: { session: 's:unwatched' }, until: 'turn', events: ['turn'] });
    expect(selfWait).toMatchObject({ ok: false, code: 'bad_request' });
    const unknownWaiter = await modCtx.waits!.add(ownerOrigin, { child: { sessionKey: 's:unwatched' }, waiter: { session: 's:ghost' }, until: 'turn', events: ['turn'] });
    expect(unknownWaiter).toMatchObject({ ok: false, code: 'not_found' });
    // Invalid management flags and missing operands throw ConfigError (exit code 2 in CLI entrypoint).
    await expect(cli(['wait', 'stop', 's:unwatched', '--until', 'end', '--socket', wDef.config.socketPath])).rejects.toThrow(/do not apply to stop/);
    await expect(cli(['wait', 'stop', '--socket', wDef.config.socketPath])).rejects.toThrow(/usage: aio wait stop/);
    await expect(cli(['wait', 'stop', 's:unwatched', 'extra', '--socket', wDef.config.socketPath])).rejects.toThrow(/usage: aio wait stop/);
    const missingAdd = await modCtx.waits!.add(ownerOrigin, { child: { sessionKey: 's:no-such' }, until: 'turn', events: ['turn', 'finished'] });
    expect(missingAdd).toMatchObject({ ok: false, code: 'not_found' });
    const modAdded = await modCtx.waits!.add(ownerOrigin, { child: { sessionKey: 's:unwatched' }, until: 'turn', events: ['turn', 'finished'] });
    expect(modAdded.ok).toBe(true);
    if (modAdded.ok) {
      const modListed = await modCtx.waits!.list(ownerOrigin, { child: 's:unwatched' });
      expect(modListed.ok && modListed.value.some((x) => x.id === modAdded.value.id && x.state === 'active')).toBe(true);
      expect(await modCtx.waits!.list(ownerOrigin, { child: '' })).toMatchObject({ ok: true, value: [] });
      const modRemoved = await modCtx.waits!.remove(ownerOrigin, modAdded.value.id);
      expect(modRemoved.ok && modRemoved.value.state === 'stopped').toBe(true);
    }

    // 2. Explicit opt-in (`waits.turnNoticeAfterMs: 80`): quick turn (<80ms) is silent; long turn (>=80ms) writes wait-free `code: "turn.completed"` with lastText and surrogate-safe truncation.
    const w = await startDaemon({
      raw: {
        policy: { owners: [] },
        waits: { turnNoticeAfterMs: 80 },
      },
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        if (text.includes('long')) {
          await new Promise((r) => setTimeout(r, 110));
          t.emit({ t: 'text.snapshot', text: 'Refactored the worker cleanly.', final: true }, { audience: 'answer' });
          return;
        }
        if (text.includes('emoji')) {
          await new Promise((r) => setTimeout(r, 110));
          t.emit({ t: 'text.snapshot', text: '🚀'.repeat(700), final: true }, { audience: 'answer' });
          return;
        }
        t.emit({ t: 'text.snapshot', text: 'quick reply', final: true }, { audience: 'answer' });
      },
    });
    const c = await w.client();

    // Quick turn: no feed notice.
    await c.command({ type: 'input', sessionKey: 's:quick', input: { content: [{ type: 'text', text: 'quick' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:quick', 0).some((e) => e.body.t === 'turn.completed'));
    expect((await c.noticesRead({ all: true })).notices.filter((n) => n.child === 's:quick')).toEqual([]);

    // Long turn: writes `code: "turn.completed"` notice with lastText.
    await c.command({ type: 'input', sessionKey: 's:long', input: { content: [{ type: 'text', text: 'long work' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:long', 0).some((e) => e.body.t === 'turn.completed'));
    const longNotice = (await c.noticesRead({ all: true })).notices.find((n) => n.child === 's:long');
    expect(longNotice?.wait).toBeNull();
    expect(longNotice?.block).toMatchObject({
      event: 'notice',
      code: 'turn.completed',
      text: 'Refactored the worker cleanly.',
      target: 's:long',
    });

    // Long emoji answer: tail truncation stays <= 1000 UTF-16 code units and emits zero lone surrogates.
    await c.command({ type: 'input', sessionKey: 's:emoji', input: { content: [{ type: 'text', text: 'emoji work' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:emoji', 0).some((e) => e.body.t === 'turn.completed'));
    const emojiNotice = (await c.noticesRead({ all: true })).notices.find((n) => n.child === 's:emoji');
    const emojiText = (emojiNotice?.block as { text: string } | undefined)?.text ?? '';
    expect(emojiText.startsWith('…')).toBe(true);
    expect(emojiText.length).toBeLessThanOrEqual(1000);
    expect(/[\ud800-\udfff]/.test(emojiText.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''))).toBe(false);

    // Wait targeting a DIFFERENT inputId does NOT suppress a notice for this turn.
    await c.waitAdd({ child: { sessionKey: 's:other-wait' }, until: { inputId: 'unrelated-input-id' }, events: ['turn'] });
    await c.command({ type: 'input', sessionKey: 's:other-wait', input: { content: [{ type: 'text', text: 'long unrelated' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:other-wait', 0).some((e) => e.body.t === 'turn.completed'));
    expect((await c.noticesRead({ all: true })).notices.filter((n) => n.child === 's:other-wait').some((n) => n.eventId.startsWith('turn-notice:'))).toBe(true);

    // Active owner Wait covering this turn (even without 'turn' in events on a one-shot until: "turn") suppresses duplicate `turn-notice:` row.
    await c.waitAdd({ child: { sessionKey: 's:waited' }, until: 'turn', events: ['needs_you'] });
    await c.command({ type: 'input', sessionKey: 's:waited', input: { content: [{ type: 'text', text: 'long waited' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:waited', 0).some((e) => e.body.t === 'turn.completed'));
    await new Promise((r) => setTimeout(r, 50));
    const waitedNotices = (await c.noticesRead({ all: true })).notices.filter((n) => n.child === 's:waited');
    expect(waitedNotices.filter((n) => n.eventId.startsWith('turn-notice:'))).toEqual([]);
    expect(waitedNotices.some((n) => n.wait !== null && n.block.event === 'turn.completed')).toBe(true);
  });

  it('plumbs RequestChangeEvent.reason on withdrawal and keeps hydrated requests answerable in requests.list after restart #RS-7', async () => {
    const dir = tmp();
    let modCtx!: KernelContext;
    const probeMod: ModuleManifest = {
      id: 'req-reason-probe',
      kind: 'feature',
      setup: (k) => {
        modCtx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'builtin' as const }]);

    // 1. Start daemon with an idle request, then stop cleanly (non-adopting) -> RequestChangeEvent carries reason 'host_restarted'.
    const w1 = await startDaemon({
      dir,
      moduleRegistry: registry,
      script: async (t) => {
        t.emit({
          t: 'request.opened',
          requestId: 'r_withdraw_ev',
          kind: 'tool_approval',
          title: 'Deploy prod',
          risk: { elevated: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        });
        await t.waitDecision('r_withdraw_ev');
      },
      policy: { resolve: () => ({ kind: 'human', principals: ['local:me'], routes: [] }) },
    });
    const ownerOrigin: Origin = { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' };
    const changes: RequestChangeEvent[] = [];
    const off = modCtx.requests!.onChange(ownerOrigin, (ev) => changes.push(ev));
    const c1 = await w1.client();
    await c1.command({ type: 'input', sessionKey: 's:reason', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => changes.some((e) => e.type === 'opened' && e.request.requestId === 'r_withdraw_ev'));
    // Clean gateway stop withdraws the open request with reason 'host_restarted'.
    await w1.stop();
    off();
    expect(changes.find((e) => e.type === 'resolved' && e.requestId === 'r_withdraw_ev')).toMatchObject({
      type: 'resolved',
      requestId: 'r_withdraw_ev',
      decision: null,
      by: 'runtime_cancelled',
      reason: 'host_restarted',
    });

    // 2. Restart on same dir: withdrawn request is NOT in requests.list.
    const w2 = await startDaemon({ dir, moduleRegistry: registry });
    const c2 = await w2.client();
    expect((await c2.requestsList({ sessionKey: 's:reason' })).requests).toEqual([]);
  });
});
