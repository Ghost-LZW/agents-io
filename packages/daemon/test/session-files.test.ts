import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KernelContext, ModuleManifest, Origin, SessionEvent, SessionFilesAnswer } from '@agents-io/protocol';
import { LocalClient, ModuleRegistry, readTokenFile, tokenPath } from '@agents-io/kernel';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { formatFilesLines, main as cliMain } from '../src/cli.js';
import { Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';
import { CLAUDE_CODE_DECLARES } from './declares.js';
import { cleanups, until } from './helpers.js';

function tmp(prefix = 'aio-files-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureCli() {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => out.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => err.push(a.map(String).join(' '));
  return {
    out,
    err,
    restore() {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

async function startDaemon(opts: {
  dir?: string;
  cwd?: string;
  raw?: Record<string, unknown>;
  harness?: FakeHarness;
  moduleRegistry?: ModuleRegistry;
} = {}) {
  const dir = opts.dir ?? tmp();
  const cwd = opts.cwd ?? join(dir, 'repo');
  const registry = opts.moduleRegistry ?? builtinModules;
  const base = resolveConfig(
    {
      policy: { owners: ['fake:alice'] },
      local: { principal: 'fake:alice' },
      dataDir: dir,
      agents: { helper: { harness: 'cc', cwd } },
      harnesses: { cc: { use: 'claude-code', run: { model: 'demo-sonnet' } } },
      defaultAgent: 'helper',
      topicTitles: { enabled: false },
      ...opts.raw,
    },
    { env: {}, baseDir: dir, cwd, moduleRegistry: registry },
  );
  const config = { ...base, socketPath: join(dir, 'run', 'aio.sock') };
  const chat = new FakeChannel('fake');
  const h = opts.harness ?? new FakeHarness();
  Object.assign(h, CLAUDE_CODE_DECLARES);
  const gw = await Gateway.start({
    config,
    buildHarness: (inst) => new InstanceHarness(inst, h),
    channels: [{ adapter: chat }],
    moduleRegistry: registry,
    logger: () => {},
  });
  let stopped = false;
  const stop = async () => {
    if (!stopped) await gw.stop();
    stopped = true;
  };
  cleanups.push(stop);
  const client = await LocalClient.connect(config.socketPath);
  cleanups.push(() => client.close());
  return { dir, cwd, config, gw, chat, h, client, stop };
}

describe('session.diff and session.files (#SI-4, #PL-6)', () => {
  it('advertises session.diff and session.files, folds file/read detail without double-counting, strips paths at card tier, and serves aio files CLI #SI-4 #PL-6', async () => {
    const dir = tmp();
    const cwd = join(dir, 'repo');
    const homeFile = join(homedir(), '.aio-test-demo-note.md');
    const h = new FakeHarness();
    h.script = async (t) => {
      t.emit({
        t: 'item.started',
        item: {
          itemId: 'w1',
          type: 'file_change',
          title: 'Write: src/app.ts',
          status: 'running',
          detail: { kind: 'file', files: [{ path: join(cwd, 'src/app.ts'), op: 'create' }] },
        },
      });
      t.emit({
        t: 'item.completed',
        item: {
          itemId: 'w1',
          type: 'file_change',
          title: 'Write: src/app.ts',
          status: 'completed',
          inputSummary: join(cwd, 'src/app.ts'),
          result: { preview: 'created src/app.ts (+10)', truncated: false, isError: false },
          detail: { kind: 'file', files: [{ path: join(cwd, 'src/app.ts'), op: 'create', added: 10, removed: 0 }] },
        },
      });
      t.emit({ t: 'diff.updated', files: [{ path: 'src/app.ts', added: 10, removed: 0 }] });
      t.emit({
        t: 'item.completed',
        item: {
          itemId: 'e1',
          type: 'file_change',
          title: 'Edit: src/app.ts',
          status: 'completed',
          detail: { kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: 2, removed: 3 }] },
        },
      });
      t.emit({ t: 'diff.updated', files: [{ path: 'src/app.ts', added: 12, removed: 3 }] });
      t.emit({
        t: 'item.completed',
        item: {
          itemId: 'r1',
          type: 'tool',
          title: 'Read: src/app.ts',
          status: 'completed',
          detail: {
            kind: 'read',
            files: [
              { path: join(cwd, 'src/app.ts'), op: 'read' },
              { path: homeFile, op: 'read' },
              { path: '/etc/aio-demo-outside.conf', op: 'read' },
            ],
          },
        },
      });
      t.say('Updated src/app.ts');
    };

    const w = await startDaemon({ dir, cwd, harness: h });
    const feats = await w.client.features();
    expect(feats).toContain('session.diff');
    expect(feats).toContain('session.files');

    // Subscribe at both card and full tiers before the turn runs (separate connections, since one sub per session per conn).
    const cardEvs: SessionEvent[] = [];
    const fullEvs: SessionEvent[] = [];
    const fullClient = await LocalClient.connect(w.config.socketPath);
    cleanups.push(() => fullClient.close());
    const cardSub = await w.client.subscribe({ sessionKey: 'main', tier: 'card', fromSeq: 0 });
    const fullSub = await fullClient.subscribe({ sessionKey: 'main', tier: 'full', fromSeq: 0 });
    void (async () => {
      for await (const e of cardSub) cardEvs.push(e);
    })();
    void (async () => {
      for await (const e of fullSub) fullEvs.push(e);
    })();

    await w.client.command({ type: 'input', sessionKey: 'main', input: { content: [{ type: 'text', text: 'update the app' }] }, mode: 'queue' });
    await until(() => fullEvs.some((e) => e.body.t === 'turn.completed'));
    await until(() => cardEvs.some((e) => e.body.t === 'turn.completed'));
    await cardSub.close();
    await fullSub.close();

    // Card tier strips paths from item.detail while keeping ops and counts (#SI-4).
    const cardW1 = cardEvs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'w1')!;
    expect(cardW1.body.t === 'item.completed' && cardW1.body.item.detail).toEqual({
      kind: 'file',
      files: [{ op: 'create', added: 10, removed: 0 }],
    });
    expect(cardW1.body.t === 'item.completed' && cardW1.body.item.inputSummary).toBeUndefined();
    const cardR1 = cardEvs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'r1')!;
    expect(cardR1.body.t === 'item.completed' && cardR1.body.item.detail).toEqual({
      kind: 'read',
      files: [{ op: 'read' }, { op: 'read' }, { op: 'read' }],
    });
    expect(JSON.stringify(cardR1.body.t === 'item.completed' ? cardR1.body.item.detail : {})).not.toContain('aio-demo-outside');

    // Full tier preserves full paths.
    const fullW1 = fullEvs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'w1')!;
    expect(fullW1.body.t === 'item.completed' && fullW1.body.item.detail).toEqual({
      kind: 'file',
      files: [{ path: join(cwd, 'src/app.ts'), op: 'create', added: 10, removed: 0 }],
    });

    // session.files RPC for owner at full tier returns all recorded paths, tagging outside entries with `outside: true` and `outside: 0` (feature `session.diff.outside`).
    expect(feats).toContain('session.diff.outside');
    const ans = await w.client.sessionFiles('main');
    expect(ans.outside).toBe(0);
    expect(ans.truncated).toBe(false);
    expect(ans.files).toEqual([
      expect.objectContaining({ path: '/etc/aio-demo-outside.conf', read: true, outside: true, lastItemId: 'r1' }),
      expect.objectContaining({ path: 'src/app.ts', changed: { added: 12, removed: 3 }, read: true, lastItemId: 'r1' }),
      expect.objectContaining({ path: '~/.aio-test-demo-note.md', read: true, outside: true, lastItemId: 'r1' }),
    ]);

    // CLI `aio files main` human-readable and `--json`.
    const c1 = captureCli();
    try {
      const rc1 = await cliMain(['files', 'main', '--socket', w.config.socketPath]);
      expect(rc1).toBe(0);
      expect(c1.out.join('\n')).toContain('+12 −3 (read)');
      expect(c1.out.join('\n')).toContain('src/app.ts');
      expect(c1.out.join('\n')).toContain('~/.aio-test-demo-note.md [outside]');
      expect(c1.out.join('\n')).toContain('/etc/aio-demo-outside.conf [outside]');
    } finally {
      c1.restore();
    }

    const c2 = captureCli();
    try {
      const rc2 = await cliMain(['files', 'main', '--json', '--socket', w.config.socketPath]);
      expect(rc2).toBe(0);
      expect(JSON.parse(c2.out.join('\n')) as SessionFilesAnswer).toEqual(ans);
    } finally {
      c2.restore();
    }

    // CLI error exit codes: ConfigError (usage exit 2), 65 not_found.
    await expect(cliMain(['files', '--socket', w.config.socketPath])).rejects.toThrow(/usage: aio files/);
    const cMissing = captureCli();
    try {
      expect(await cliMain(['files', 'no-such-session', '--socket', w.config.socketPath])).toBe(65);
    } finally {
      cMissing.restore();
    }

    // Empty formatting helper and terminal escape of control/bidi characters (while --json stays raw).
    expect(formatFilesLines({ files: [], outside: 0, truncated: false })).toEqual(['(no files)']);
    const escaped = formatFilesLines({
      files: [{ path: 'src/\u001b[31mred\u202e.ts\nline2', changed: { added: 1, removed: 0 }, lastAt: 1 }],
      outside: 0,
      truncated: false,
    });
    expect(escaped[0]).toContain('\\x1b[31mred\\u202e.ts\\nline2');
    expect(escaped[0]).not.toContain('\u001b');
    expect(escaped[0]).not.toContain('\u202e');
  });

  it('withholds file activity of pending or denied U20 checked turns from external holders and ExternalView diff.updated #SI-4 #DL-7', async () => {
    let ctx!: KernelContext;
    const probeMod: ModuleManifest = {
      id: 'u20-files-probe',
      kind: 'feature',
      setup: (k) => {
        ctx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'module' as const }]);
    const w = await startDaemon({ moduleRegistry: registry });

    const holderOrigin: Origin = { kind: 'peer', principal: { id: 'external:display', labels: [] }, evidence: 'shared_secret', via: 'module:display', adapter: 'display' };
    const ownerOrigin: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' };
    const created = await ctx.sessions.create({ opId: 'op-u20-1', agent: 'helper' }, holderOrigin);
    expect(created.ok).toBe(true);
    const key = (created as { ok: true; value: { sessionKey: string } }).value.sessionKey;
    const route = { channel: 'fake', account: 'default', conversationId: 'c-checked' };

    // Append an unchecked turn (t0), a pending checked turn (t1), and a denied checked turn (t2) owned by holderOrigin.
    const holderId = holderOrigin.principal!.id;
    const hub = (w.gw as unknown as { hub: { append(k: string, e: Record<string, unknown>): void } }).hub;
    hub.append(key, { ts: 1000, turnId: 't0', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't0', owner: holderId, inputIds: [], replyRoute: route, checked: false } });
    hub.append(key, { ts: 1010, turnId: 't0', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item: { itemId: 'ok1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/public.ts', op: 'edit', added: 2, removed: 0 }] } } } });
    hub.append(key, { ts: 1020, turnId: 't0', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 't0', status: 'completed' } });

    // Pending checked turn (t1): not yet settled.
    hub.append(key, { ts: 2000, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't1', owner: holderId, inputIds: [], replyRoute: route, checked: true } });
    hub.append(key, { ts: 2010, turnId: 't1', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item: { itemId: 'chk1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/pending.ts', op: 'edit', added: 5, removed: 0 }] } } } });
    hub.append(key, { ts: 2011, turnId: 't1', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'diff.updated', files: [{ path: 'src/pending.ts', added: 5, removed: 0 }] } });
    hub.append(key, { ts: 2020, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 't1', status: 'completed' } });

    // Denied checked turn (t2): settled held.
    hub.append(key, { ts: 3000, turnId: 't2', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't2', owner: holderId, inputIds: [], replyRoute: route, checked: true } });
    hub.append(key, { ts: 3010, turnId: 't2', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item: { itemId: 'den1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/denied.ts', op: 'edit', added: 7, removed: 1 }] } } } });
    hub.append(key, { ts: 3011, turnId: 't2', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'diff.updated', files: [{ path: 'src/denied.ts', added: 7, removed: 1 }] } });
    hub.append(key, { ts: 3020, turnId: 't2', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 't2', status: 'completed' } });
    hub.append(key, { ts: 3030, turnId: 't2', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'delivery.settled', operationId: 'op-den', kind: 'reply', turnId: 't2', route, result: 'held', denied: true, attempts: 1 } });

    // Owner sees all three files via the gateway; a module without ownerBy cannot spoof a human origin (ID-10).
    const ownerAns = w.gw.sessionFilesQuery(key, ownerOrigin);
    expect(ownerAns.ok).toBe(true);
    expect((ownerAns as { ok: true; value: SessionFilesAnswer }).value.files.map((f) => f.path).sort()).toEqual(['src/denied.ts', 'src/pending.ts', 'src/public.ts']);
    await expect(ctx.sessions.files(key, ownerOrigin)).rejects.toThrow(/refused origin/);

    // External holder sees ONLY the unchecked turn's file while t1 is pending and t2 is denied.
    const holderPending = await ctx.sessions.files(key, holderOrigin);
    expect(holderPending.ok).toBe(true);
    expect((holderPending as { ok: true; value: SessionFilesAnswer }).value.files.map((f) => f.path)).toEqual(['src/public.ts']);

    // Once t1 passes its exit check (delivered), external holder sees t1 too, but still NEVER sees denied t2.
    hub.append(key, { ts: 4000, turnId: 't1', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'delivery.settled', operationId: 'op-ok', kind: 'reply', turnId: 't1', route, result: 'delivered', attempts: 1 } });
    const holderReleased = await ctx.sessions.files(key, holderOrigin);
    expect(holderReleased.ok).toBe(true);
    expect((holderReleased as { ok: true; value: SessionFilesAnswer }).value.files.map((f) => f.path).sort()).toEqual(['src/pending.ts', 'src/public.ts']);

    // ExternalView live subscription must also withhold diff.updated during a pending checked turn.
    const extSub = ctx.subscribeExternal(key, 0);
    const seenExt: SessionEvent[] = [];
    void (async () => {
      for await (const e of extSub) seenExt.push(e);
    })();
    hub.append(key, { ts: 5000, turnId: 't3', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't3', owner: holderId, inputIds: [], replyRoute: route, checked: true } });
    hub.append(key, { ts: 5010, turnId: 't3', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'diff.updated', files: [{ path: 'src/live-secret.ts', added: 9, removed: 0 }] } });
    await until(() => seenExt.some((e) => e.body.t === 'turn.started' && e.body.turnId === 't3'));
    await new Promise((r) => setTimeout(r, 30));
    expect(seenExt.some((e) => e.body.t === 'diff.updated' && e.body.files.some((f) => f.path === 'src/live-secret.ts'))).toBe(false);
    extSub.close();
  });

  it('gates session.files like full tier: owner, host, and sole holder plugin succeed; non-holder and backend keys get forbidden #SI-4 #PB-1', async () => {
    let ctx!: KernelContext;
    const probeMod: ModuleManifest = {
      id: 'files-probe',
      kind: 'feature',
      setup: (k) => {
        ctx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'module' as const }]);
    const h = new FakeHarness();
    h.script = async (t) => {
      t.emit({
        t: 'item.completed',
        item: {
          itemId: 'e1',
          type: 'file_change',
          title: 'Edit',
          status: 'completed',
          detail: {
            kind: 'file',
            files: [
              { path: 'README.md', op: 'edit', added: 1, removed: 0 },
              { path: '/etc/holder-outside.conf', op: 'edit', added: 2, removed: 0 },
            ],
          },
        },
      });
      t.say('ok');
    };
    const w = await startDaemon({
      harness: h,
      moduleRegistry: registry,
      raw: { backends: { alpha: {} } },
    });

    const holderOrigin: Origin = { kind: 'peer', principal: { id: 'external:display', labels: [] }, evidence: 'shared_secret', via: 'module:display', adapter: 'display' };
    const outsiderOrigin: Origin = { kind: 'peer', principal: { id: 'external:other', labels: [] }, evidence: 'shared_secret', via: 'module:other', adapter: 'other' };
    const ownerOrigin: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' };
    const backendOrigin: Origin = { kind: 'peer', principal: { id: 'backend:alpha', labels: [] }, evidence: 'shared_secret', via: 'host', adapter: 'host' };

    const created = await ctx.sessions.create({ opId: 'op-files-1', agent: 'helper' }, holderOrigin);
    expect(created.ok).toBe(true);
    const key = (created as { ok: true; value: { sessionKey: string } }).value.sessionKey;

    await ctx.lanes.input(key, {
      inputId: 'in-holder-1',
      origin: holderOrigin,
      content: [{ type: 'text', text: 'edit readme' }],
      replyRoute: null,
    });
    await until(() => w.gw.sessionFilesQuery(key, ownerOrigin).ok && ((w.gw.sessionFilesQuery(key, ownerOrigin) as { ok: true; value: SessionFilesAnswer }).value.files.length > 0));

    // Owner via gateway sees both README.md and outside /etc/holder-outside.conf (tagged outside: true);
    // module spoofing human origin without ownerBy is refused (ID-10).
    const asOwner = w.gw.sessionFilesQuery(key, ownerOrigin);
    expect(asOwner.ok).toBe(true);
    expect((asOwner as { ok: true; value: SessionFilesAnswer }).value.files).toHaveLength(2);
    expect((asOwner as { ok: true; value: SessionFilesAnswer }).value.files.find((f) => f.path === '/etc/holder-outside.conf')?.outside).toBe(true);
    expect((asOwner as { ok: true; value: SessionFilesAnswer }).value.outside).toBe(0);
    await expect(ctx.sessions.files(key, ownerOrigin)).rejects.toThrow(/refused origin/);
    await expect(ctx.sessions.info({ sessionKey: key }, ownerOrigin)).rejects.toThrow(/refused origin/);
    await expect(ctx.sessions.rename(key, 'spoof', ownerOrigin)).rejects.toThrow(/refused origin/);

    // Non-owner holder plugin sees ONLY inside README.md; outside file is omitted and counted in `outside: 1`.
    const asHolder = await ctx.sessions.files(key, holderOrigin);
    expect(asHolder.ok).toBe(true);
    expect((asHolder as { ok: true; value: SessionFilesAnswer }).value.files.map((f) => f.path)).toEqual(['README.md']);
    expect((asHolder as { ok: true; value: SessionFilesAnswer }).value.outside).toBe(1);

    // Non-holder plugin is forbidden.
    const asOutsider = await ctx.sessions.files(key, outsiderOrigin);
    expect(asOutsider).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'not_holder' } });

    // Backend key origin is forbidden (both via KernelContext and over socket).
    const asBackend = await ctx.sessions.files(key, backendOrigin);
    expect(asBackend).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'backend_key' } });

    // Host token connection succeeds via LocalClient (full tier: sees both inside and outside files).
    const hostToken = readTokenFile(tokenPath(w.config.socketPath));
    const hostClient = await LocalClient.connect(w.config.socketPath);
    cleanups.push(() => hostClient.close());
    await hostClient.hello({ token: hostToken, name: 'test-host' });
    const asHost = await hostClient.sessionFiles(key);
    expect(asHost.files.map((f) => f.path)).toEqual(['/etc/holder-outside.conf', 'README.md']);
    expect(asHost.outside).toBe(0);
  });

  it('aio files exits 69 on an older daemon without feature session.files #SI-4', async () => {
    const dir = tmp();
    const sock = join(dir, 'old.sock');
    const server = createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const f = JSON.parse(line) as { id: string; type: string };
          if (f.type === 'client.features') {
            socket.write(`${JSON.stringify({ v: 1, type: 'result', id: f.id, ok: true, value: { features: ['session.info'] } })}\n`);
          } else {
            socket.write(`${JSON.stringify({ v: 1, type: 'result', id: f.id, ok: false, error: { code: 'invalid_frame', message: 'unknown frame type' } })}\n`);
          }
        }
      });
    });
    await new Promise<void>((res) => server.listen(sock, res));
    cleanups.push(() => new Promise<void>((res) => server.close(() => res())));

    const c = captureCli();
    try {
      const rc = await cliMain(['files', 'main', '--socket', sock]);
      expect(rc).toBe(69);
      expect(c.err.join('\n')).toContain('session.files');
    } finally {
      c.restore();
    }
  });
});
