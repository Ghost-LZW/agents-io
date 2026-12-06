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

  it('feature feed.turns writes wait-free owner feed notices for failed and long-running live turns without duplicating waits or spamming quick turns #WN-9', async () => {
    // 1. Short threshold (80 ms): quick turn (<80ms) is silent; long turn (>=80ms) and failed turn write wait-free owner notices with lastText.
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
        if (text.includes('fail')) {
          t.emit({ t: 'text.snapshot', text: 'Partial log before crash. token=sk-live-secret-1234567890abcdef', final: true }, { audience: 'answer' });
          throw new Error('simulated build error with Bearer super-secret-token-value');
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

    expect(await c.features()).toContain('feed.turns');

    // Quick turn: no feed notice.
    await c.command({ type: 'input', sessionKey: 's:quick', input: { content: [{ type: 'text', text: 'quick' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:quick', 0).some((e) => e.body.t === 'turn.completed'));
    const afterQuick = await c.noticesRead({ all: true });
    expect(afterQuick.notices.filter((n) => n.child === 's:quick')).toEqual([]);

    // Long turn: writes `code: "turn.completed"` notice with lastText.
    await c.command({ type: 'input', sessionKey: 's:long', input: { content: [{ type: 'text', text: 'long work' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:long', 0).some((e) => e.body.t === 'turn.completed'));
    const afterLong = await c.noticesRead({ all: true });
    const longNotice = afterLong.notices.find((n) => n.child === 's:long');
    expect(longNotice?.wait).toBeNull();
    expect(longNotice?.block).toMatchObject({
      event: 'notice',
      code: 'turn.completed',
      text: 'Refactored the worker cleanly.',
      target: 's:long',
    });

    // Failed turn: writes safe summary without raw error.message and redacts secret-looking words in preview.
    await c.command({ type: 'input', sessionKey: 's:fail', input: { content: [{ type: 'text', text: 'fail now' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:fail', 0).some((e) => e.body.t === 'turn.completed'));
    const afterFail = await c.noticesRead({ all: true });
    const failNotice = afterFail.notices.find((n) => n.child === 's:fail');
    expect(failNotice?.wait).toBeNull();
    expect(failNotice?.block).toMatchObject({ event: 'notice', code: 'turn.failed', target: 's:fail' });
    const failText = (failNotice?.block as { text: string }).text;
    expect(failText).toContain('Partial log before crash.');
    expect(failText).not.toContain('super-secret-token-value');
    expect(failText).not.toContain('sk-live-secret-1234567890abcdef');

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
    const otherWaitNotices = (await c.noticesRead({ all: true })).notices.filter((n) => n.child === 's:other-wait');
    expect(otherWaitNotices.some((n) => n.eventId.startsWith('turn-notice:'))).toBe(true);

    // Active owner Wait covering this turn (even without 'turn' in events on a one-shot until: "turn") suppresses duplicate `turn-notice:` row.
    await c.waitAdd({ child: { sessionKey: 's:waited' }, until: 'turn', events: ['needs_you'] });
    await c.command({ type: 'input', sessionKey: 's:waited', input: { content: [{ type: 'text', text: 'long waited' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:waited', 0).some((e) => e.body.t === 'turn.completed'));
    await new Promise((r) => setTimeout(r, 50));
    const afterWaited = await c.noticesRead({ all: true });
    const waitedNotices = afterWaited.notices.filter((n) => n.child === 's:waited');
    expect(waitedNotices.filter((n) => n.eventId.startsWith('turn-notice:'))).toEqual([]);
    expect(waitedNotices.some((n) => n.wait !== null && n.block.event === 'turn.completed')).toBe(true);

    // 2. `turnNoticeAfterMs: 0` disables automatic turn feed notices completely.
    const wOff = await startDaemon({
      raw: { policy: { owners: [] }, waits: { turnNoticeAfterMs: 0 } },
      script: async () => {
        throw new Error('disabled fail');
      },
    });
    const cOff = await wOff.client();
    await cOff.command({ type: 'input', sessionKey: 's:off', input: { content: [{ type: 'text', text: 'fail' }] }, mode: 'queue' });
    await until(() => wOff.gw.hub.log.read('s:off', 0).some((e) => e.body.t === 'turn.completed'));
    expect((await cOff.noticesRead({ all: true })).notices).toEqual([]);
  });
});
