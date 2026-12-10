import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type ExecEv } from '@agents-io/protocol';
import { type RunningExecutor } from '../src/executor.js';
import { FakeHost, startExecutor, bid, input, quietLog, run, setup, tmp } from './helpers.js';
import { fakeHerdr, flag } from './pane/helpers.js';

/*
 * ACP flavor catalog models through a fake executor config:
 * - A catalog entry whose `harness` names an ACP flavor (e.g. `agy`) resolves to a driven ACP
 *   instance configured with that explicit `flavor` (both headless and in a herdr pane).
 * - In pane mode, the resolved model reaches the agent via `--model` (the pane launcher's flag)
 *   and resolved env reaches only the launched process.
 * - In headless mode, the resolved model reaches the ACP agent via `session/set_config_option`
 *   and resolved env reaches a dedicated `ownProcess` child.
 * - An unflavored ACP instance (even named `agy`) is never matched by a flavor name, and
 *   refusals for unknown kinds/flavors list both driven kinds and explicit ACP flavors.
 */

const timers = { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 };
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** Write a fake `agy` binary that speaks minimal ACP JSON-RPC (`agy acp`) and records calls/env. */
function makeFakeAgy(dir: string, recordFile: string): string {
  const script = join(dir, 'fake-agy.mjs');
  writeFileSync(
    script,
    `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const rec = (entry) => appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(entry) + '\\n');
let currentModel = 'default-model';
const modelOption = () => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: currentModel,
  options: [
    { value: 'default-model', name: 'Default' },
    { value: 'acme-pro-v1', name: 'Acme Pro' },
    { value: 'acme-fast-v1', name: 'Acme Fast' },
  ],
});
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    rec({ event: 'initialize', acmeKey: process.env.ACME_KEY ?? null, argv: process.argv.slice(2) });
    out({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'antigravity-cli', version: '1.0.0' },
      },
    });
  } else if (msg.method === 'session/new') {
    rec({ event: 'session/new', acmeKey: process.env.ACME_KEY ?? null });
    out({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp_sess_1',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Ask' }] },
        configOptions: [modelOption()],
      },
    });
  } else if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model' && typeof msg.params.value === 'string') {
      currentModel = msg.params.value;
    }
    rec({ event: 'session/set_config_option', params: msg.params, acmeKey: process.env.ACME_KEY ?? null });
    out({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [modelOption()] } });
  } else if (msg.method === 'session/prompt') {
    rec({ event: 'session/prompt', model: currentModel, acmeKey: process.env.ACME_KEY ?? null });
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'model:' + currentModel } },
      },
    });
    out({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.id !== undefined) {
    out({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
  );
  const bin = join(dir, 'agy');
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** Write a fake model resolver script with catalog entries for `agy` and an unconfigured flavor. */
function makeFakeResolver(dir: string) {
  const script = join(dir, 'resolver.mjs');
  const catalog = {
    list: [
      { name: 'acme-pro', harness: 'agy', model: 'acme-pro-v1' },
      { name: 'acme-fast', harness: 'agy', model: 'acme-fast-v1' },
      { name: 'ghost-model', harness: 'ghost', model: 'ghost-1' },
    ],
    resolve: {
      'acme-pro': { harness: 'agy', env: { ACME_KEY: 'acme-test-key-1' }, args: ['--model', 'acme-pro-v1'] },
      'acme-fast': { harness: 'agy', model: 'acme-fast-v1' },
      'ghost-model': { harness: 'ghost', model: 'ghost-1' },
    },
  };
  writeFileSync(
    script,
    `const cat = ${JSON.stringify(catalog)};
const [cmd, name] = process.argv.slice(2);
process.stdout.write(JSON.stringify(cmd === 'list' ? cat.list : cat.resolve[name]));
`,
  );
  return {
    list: [process.execPath, script, 'list'],
    resolve: [process.execPath, script, 'resolve', '{name}'],
  };
}

function readRecords(file: string): Record<string, unknown>[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function startWithAgy(opts: { withFlavor: boolean }) {
  const host = new FakeHost();
  cleanup.push(() => host.close());
  const url = await host.ready();

  const binDir = tmp('aio-acp-flavor-bin-');
  const recordFile = join(binDir, 'acp-record.jsonl');
  const agyBin = makeFakeAgy(binDir, recordFile);
  const agyHome = join(binDir, 'agy-home');
  mkdirSync(agyHome);
  const models = makeFakeResolver(binDir);

  const s = setup(url, {
    harnesses: {
      agy: {
        use: 'acp',
        command: agyBin,
        args: ['acp'],
        ...(opts.withFlavor ? { flavor: 'agy' } : {}),
        env: { ANTIGRAVITY_CLI_CONFIG_DIR: agyHome },
      },
    },
    pane: { startTimeoutMs: 2_000 },
    models,
  });
  const app = join(s.work, 'app');
  mkdirSync(app);

  const herdr = fakeHerdr();
  const logs: string[] = [];
  const exec: RunningExecutor = await startExecutor({
    stateDir: s.stateDir,
    configPath: s.configPath,
    log: quietLog(logs),
    timers,
    self: ['/usr/bin/node', '/opt/aio-exec/main.js'],
    pane: {
      exec: herdr.exec,
      pace: { pollMs: 20, shellMs: 400, reportMs: 3_000, herdrMs: 20, runningMs: 20, idleMs: 40, moveMs: 40 },
      held: async () => [],
    },
  });
  cleanup.push(() => exec.stop());
  const hello = await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

  const query = async (op: 'place.check' | 'models.list', args: Record<string, unknown>) => {
    const qid = `q_${Math.random().toString(36).slice(2, 8)}`;
    host.send({ t: 'q', qid, op, args });
    return host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === qid)) as Promise<
      { t: 'qr'; qid: string; ok: true; value: Record<string, unknown> } | { t: 'qr'; qid: string; ok: false; error: { code: string; message: string; detail?: Record<string, unknown> } }
    >;
  };

  return { host, exec, hello, query, herdr: herdr.state, agyBin, app, recordFile, logs };
}

describe('ACP flavor catalog models (executor)', () => {
  it('resolves catalog model whose harness names an ACP flavor, passes --model in a pane session, and passes model + ownProcess env in a headless session', async () => {
    const t = await startWithAgy({ withFlavor: true });

    // hello inventory advertises the explicit ACP flavor and modelLaunch/modelArgs declarations.
    expect(t.hello.inventory.find((i) => i.name === 'agy')).toMatchObject({
      name: 'agy',
      kind: 'acp',
      flavor: 'agy',
      declares: {
        sessionEnv: 'own-process',
        modelLaunch: 'own-process',
        modelArgs: expect.arrayContaining([
          { flag: '--model', to: 'model' },
          { flag: '--effort', to: 'effort' },
        ]),
      },
    });

    // place.check succeeds both without target/kind (inferred from catalog harness "agy") and with explicit target/kind.
    expect(await t.query('place.check', { cwd: t.app, namedModel: 'acme-pro' })).toMatchObject({
      ok: true,
      value: { target: 'agy', kind: 'acp', model: { name: 'acme-pro', harness: 'agy', model: 'acme-pro-v1', ready: true, envKeys: ['ACME_KEY'] } },
    });
    expect(await t.query('place.check', { cwd: t.app, target: 'agy', kind: 'acp', namedModel: 'acme-pro', pane: true })).toMatchObject({
      ok: true,
      value: { target: 'agy', kind: 'acp', model: { name: 'acme-pro', harness: 'agy', model: 'acme-pro-v1' }, pane: { state: 'ready', server: 'default' } },
    });
    expect(await t.query('place.check', { cwd: t.app, target: 'agy', kind: 'agy', namedModel: 'acme-pro', pane: true })).toMatchObject({
      ok: true,
      value: { target: 'agy', kind: 'acp', model: { name: 'acme-pro', harness: 'agy', model: 'acme-pro-v1' }, pane: { state: 'ready', server: 'default' } },
    });

    // Unknown flavor/kind still fails with harness_unknown and lists the ACP flavor.
    const refused = await t.query('place.check', { cwd: t.app, namedModel: 'ghost-model' });
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'harness_unknown',
        message: expect.stringContaining('acp (flavors: agy)'),
        detail: { kinds: ['acp'], flavors: ['agy'] },
      },
    });

    // 1) Pane session: --model reaches the launched agy command line and resolved env reaches its process.
    const B_PANE = bid('a');
    const openedPane = await t.host.cmd({
      cid: execCid.open(B_PANE, 1, 1),
      n: 1,
      op: 'open',
      bid: B_PANE,
      gen: 1,
      he: 1,
      harness: 'agy',
      cwd: t.app,
      run: { ...run, model: '' },
      namedModel: 'acme-pro',
      pane: { start: 'turn', label: 'Agy Pane' },
    });
    expect(openedPane).toMatchObject({ ok: true, value: { mode: 'opened', hosting: 'pane' } });
    // Trigger launch on turn 1; fakeHerdr records the exact argv/env the pane launcher execs.
    const startedPane = await t.host.cmd({
      cid: execCid.startTurn('turn_pane_1'),
      n: 2,
      op: 'startTurn',
      bid: B_PANE,
      gen: 1,
      he: 1,
      turnId: 'turn_pane_1',
      namedModel: 'acme-pro',
      inputs: [input('in_p1', 'hello pane')],
    });
    expect(startedPane, JSON.stringify(startedPane)).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.starts.length).toBeGreaterThan(0);
    const launched = t.herdr.starts[0]!;
    expect(launched.file).toBe(t.agyBin);
    expect(flag(launched.argv, '--model')).toBe('acme-pro-v1');
    expect(launched.env.ACME_KEY).toBe('acme-test-key-1');

    // 2) Headless session with resolved env + --model: ownProcess gets ACME_KEY and ACP receives session/set_config_option.
    const B_HEAD = bid('b');
    const openedHeadless = await t.host.cmd({
      cid: execCid.open(B_HEAD, 1, 1),
      n: 1,
      op: 'open',
      bid: B_HEAD,
      gen: 1,
      he: 1,
      harness: 'agy',
      cwd: t.app,
      run: { ...run, model: '' },
      namedModel: 'acme-pro',
    });
    expect(openedHeadless).toMatchObject({ ok: true, value: { mode: 'opened', nativeId: 'acp_sess_1' } });
    const startedHeadless = await t.host.cmd({
      cid: execCid.startTurn('turn_head_1'),
      n: 2,
      op: 'startTurn',
      bid: B_HEAD,
      gen: 1,
      he: 1,
      turnId: 'turn_head_1',
      namedModel: 'acme-pro',
      inputs: [input('in_h1', 'hello headless')],
    });
    expect(startedHeadless).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => t.host.evs(B_HEAD).some((e: ExecEv) => e.e.body.t === 'turn.completed'));
    const headBodies = t.host.evs(B_HEAD).map((e: ExecEv) => e.e.body);
    expect(headBodies).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'model:acme-pro-v1', final: true }));
    const records = readRecords(t.recordFile);
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'session/set_config_option',
        params: { sessionId: 'acp_sess_1', configId: 'model', value: 'acme-pro-v1' },
        acmeKey: 'acme-test-key-1',
      }),
    );

    // 3) Headless session with model-only catalog entry (no env/args): still applies model via session/set_config_option.
    const B_FAST = bid('c');
    expect(
      await t.host.cmd({
        cid: execCid.open(B_FAST, 1, 1),
        n: 1,
        op: 'open',
        bid: B_FAST,
        gen: 1,
        he: 1,
        harness: 'agy',
        cwd: t.app,
        run: { ...run, model: '' },
        namedModel: 'acme-fast',
      }),
    ).toMatchObject({ ok: true, value: { mode: 'opened' } });
    expect(
      await t.host.cmd({
        cid: execCid.startTurn('turn_fast_1'),
        n: 2,
        op: 'startTurn',
        bid: B_FAST,
        gen: 1,
        he: 1,
        turnId: 'turn_fast_1',
        run: { ...run, model: '' },
        namedModel: 'acme-fast',
        inputs: [input('in_f1', 'hello fast')],
      }),
    ).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => t.host.evs(B_FAST).some((e: ExecEv) => e.e.body.t === 'turn.completed'));
    expect(t.host.evs(B_FAST).map((e: ExecEv) => e.e.body)).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'model:acme-fast-v1', final: true }));
  }, 20_000);

  it('never matches an ACP instance with no configured flavor (even when named like the flavor)', async () => {
    const t = await startWithAgy({ withFlavor: false });

    const entry = t.hello.inventory.find((i) => i.name === 'agy');
    expect(entry).toMatchObject({ name: 'agy', kind: 'acp' });
    expect(entry?.flavor).toBeUndefined();

    // Without target/kind, catalog harness "agy" is refused as harness_unknown (no flavor advertised).
    const noTarget = await t.query('place.check', { cwd: t.app, namedModel: 'acme-pro' });
    expect(noTarget).toMatchObject({
      ok: false,
      error: {
        code: 'harness_unknown',
        message: "no driven agy harness in this machine's executor config (it drives acp)",
        detail: { kinds: ['acp'] },
      },
    });
    expect(!noTarget.ok && noTarget.error.detail).not.toHaveProperty('flavors');

    // Even targeting instance "agy" explicitly refuses the agy-flavor catalog model because the instance has no flavor.
    const withTarget = await t.query('place.check', { cwd: t.app, target: 'agy', kind: 'acp', namedModel: 'acme-pro' });
    expect(withTarget).toMatchObject({
      ok: false,
      error: {
        code: 'model_unavailable',
        message: expect.stringContaining('acme-pro runs on agy, and agy on this machine is acp'),
      },
    });
  }, 15_000);
});
