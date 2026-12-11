import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type {
  HarnessAdapter,
  HarnessOpenArgs,
  HarnessSession,
  InputRecord,
  KernelContext,
  ModuleManifest,
  NativePast,
  SessionEvent,
  SessionInfoAnswer,
} from '@agents-io/protocol';
import { claudePastInfo } from '@agents-io/harness-claude-code';
import { codexPastInfo } from '@agents-io/harness-codex';
import { LocalClient, ModuleRegistry, readTokenFile, tokenPath } from '@agents-io/kernel';
import { SqliteSessionLog } from '@agents-io/session';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { main as cliMain } from '../src/cli.js';
import { Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';
import { CLAUDE_CODE_DECLARES, CODEX_DECLARES } from './declares.js';
import { cleanups, until } from './helpers.js';

const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const dm = { conversation: { id: 'c-alice', kind: 'dm' as const } };

function tmp(prefix = 'aio-info-'): string {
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

/** A FakeHarness wrapper that attaches `started`, custom `pastInfo`, and records all open args / turn inputs. */
class InspectableHarness extends FakeHarness {
  readonly seenOpens: HarnessOpenArgs[] = [];
  readonly seenInputs: InputRecord[][] = [];
  startedInfo: HarnessSession['started'];
  pastInfoFn?: (nativeId: string) => Promise<NativePast | undefined>;
  emitRogueStarted = false;
  readyVersion?: string;
  readyModel?: string;

  override async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    this.seenOpens.push(args);
    const base = await super.open(args);
    const wrapped: HarnessSession = {
      ...(base.nativeId ? { nativeId: () => base.nativeId!() } : {}),
      ...(this.startedInfo ? { started: this.startedInfo } : {}),
      events: base.events,
      startTurn: async (turnId, inputs, run) => {
        this.seenInputs.push(inputs);
        return base.startTurn(turnId, inputs, run);
      },
      steer: base.steer.bind(base),
      interrupt: base.interrupt.bind(base),
      respond: base.respond.bind(base),
      close: base.close.bind(base),
    };
    return wrapped;
  }

  override async pastInfo(nativeId: string): Promise<NativePast | undefined> {
    return this.pastInfoFn ? this.pastInfoFn(nativeId) : undefined;
  }
}

async function startDaemon(opts: {
  dir?: string;
  raw?: Record<string, unknown>;
  harness?: InspectableHarness;
  moduleRegistry?: ModuleRegistry;
} = {}) {
  const dir = opts.dir ?? tmp();
  const registry = opts.moduleRegistry ?? builtinModules;
  const base = resolveConfig(
    {
      policy: { owners: ['fake:alice'] },
      local: { principal: 'fake:alice' },
      dataDir: dir,
      agents: { helper: { harness: 'cc' } },
      harnesses: { cc: { use: 'claude-code', run: { model: 'demo-sonnet', effort: 'high' } } },
      defaultAgent: 'helper',
      topicTitles: { enabled: false },
      ...opts.raw,
    },
    { env: {}, baseDir: dir, cwd: dir, moduleRegistry: registry },
  );
  const config = { ...base, socketPath: join(dir, 'run', 'aio.sock') };
  const chat = new FakeChannel('fake');
  const h = opts.harness ?? new InspectableHarness();
  Object.assign(h, CLAUDE_CODE_DECLARES);
  const gw = await Gateway.start({
    config,
    buildHarness: (inst) => new InstanceHarness(inst, inst.kind === 'codex' ? Object.assign(new FakeHarness(), CODEX_DECLARES) : h),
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
  return { dir, config, gw, chat, h, client, stop };
}

describe('session.info, LaunchRecord and session.started (#SI-3, #SI-6)', () => {
  it('writes one durable session.started per differing start, drops harness copy, backfills version/model from session.ready, keeps envKeys names-only and allowlisted flags, tracks now diffs & counts, and never moves lastAt #SI-3 #PL-6 #SI-6', async () => {
    const h = new InspectableHarness();
    h.startedInfo = {
      client: 'sdk-ts',
      permissionMode: 'default',
      flags: ['--permission-mode', '--setting-sources', '--secret-token=leak', 'raw-positional'],
    };
    const secretValue = 'SUPER_SECRET_VALUE_98765';
    let turnNum = 0;
    h.script = async (t) => {
      turnNum++;
      // Harness emits a rogue session.started that the lane MUST drop.
      t.emit({ t: 'session.started', machine: 'evil', hosting: 'terminal', flags: ['--evil'] } as never);
      t.emit({ t: 'session.ready', model: turnNum <= 2 ? 'demo-sonnet-2026' : 'demo-opus-2026', version: '2.4.1' });
      t.emit({
        t: 'item.completed',
        item: { type: 'tool', title: 'read', status: 'ok', summary: 'ok' },
      });
      if (turnNum === 1) {
        t.emit({
          t: 'item.completed',
          item: { type: 'subagent', title: 'sub', status: 'ok', summary: 'done' },
        });
      }
      t.emit({ t: 'text.snapshot', text: `reply ${turnNum}`, final: true }, { audience: 'answer' });
    };

    let capturedKernel: KernelContext | undefined;
    const probeMod: ModuleManifest = {
      id: 'info-probe',
      kind: 'feature',
      setup: (k) => {
        capturedKernel = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'builtin' as const }]);
    const w = await startDaemon({
      harness: h,
      moduleRegistry: registry,
      raw: {
        agents: { helper: { harness: 'cc' } },
        harnesses: { cc: { use: 'claude-code', run: { model: 'demo-sonnet', effort: 'high' } } },
        policy: { owners: ['fake:alice'] },
      },
    });

    // Pin an env key with a secret value on the session before its first turn.
    const key = 'fake:default:c-alice';
    (w.gw as unknown as { records: { pin(k: string, a: string, l: { env: Record<string, string> }): void } }).records.pin(key, 'helper', {
      env: { DEMO_TOKEN: secretValue },
    });

    await w.chat.inject({ ...dm, sender: alice, text: 'hello first' });
    await until(() => w.chat.sent.some((s) => s.finalized && (s.edits.at(-1)?.text ?? s.msg.text) === 'reply 1'));

    const events1 = w.gw.hub.log.read(key, 0);
    const startedEvents1 = events1.filter((e) => e.body.t === 'session.started');
    expect(startedEvents1).toHaveLength(1);
    expect(startedEvents1[0]!.body).toMatchObject({
      t: 'session.started',
      machine: 'local',
      kind: 'claude-code',
      instance: 'cc',
      client: 'sdk-ts',
      hosting: 'headless',
      flags: ['--permission-mode', '--setting-sources'],
      envKeys: ['DEMO_TOKEN'],
    });
    // Decision 68: who started it is no field of the event any more (an older log's `adopted` is still read).
    expect(startedEvents1[0]!.body).not.toHaveProperty('adopted');
    // Rogue harness-emitted session.started was dropped.
    expect(startedEvents1.some((e) => (e.body as { machine?: string }).machine === 'evil')).toBe(false);

    // Query session.info after turn 1.
    const info1 = await w.client.sessionInfo({ sessionKey: key });
    expect(info1.sessionKey).toBe(key);
    expect(info1.machine).toBe('local');
    expect(info1.running).toBe(true);
    expect(info1.launch.harness).toMatchObject({
      kind: 'claude-code',
      instance: 'cc',
      version: '2.4.1',
      client: 'sdk-ts',
    });
    expect(info1.launch.basis['harness.version']).toBe('reported');
    expect(info1.launch.modelId).toBe('demo-sonnet-2026');
    expect(info1.launch.basis.modelId).toBe('reported');
    expect(info1.launch.effort).toBe('high');
    expect(info1.launch.hosting).toBe('headless');
    expect(info1.launch.startedBy).toBe('host');
    expect(info1.launch).not.toHaveProperty('adopted');
    expect(info1.launch.tab).toBe('none');
    expect(info1.launch.flags).toEqual(['--permission-mode', '--setting-sources']);
    expect(info1.launch.envKeys).toEqual(['DEMO_TOKEN']);
    expect(info1.launch.catalog).toBe('none');
    expect(info1.launch.launchMaterial).toBe('none');
    expect(info1.now).toBeUndefined();
    expect(info1.counts).toEqual({ messages: 1, turns: 1, steps: 2, requests: 0, subagents: 1 });

    // Secret env value & non-allowlisted flag NEVER appear in log, index, or session.info answer.
    expect(JSON.stringify(events1)).not.toContain(secretValue);
    expect(JSON.stringify(info1)).not.toContain(secretValue);
    expect(JSON.stringify(events1)).not.toContain('secret-token');
    expect(JSON.stringify(info1)).not.toContain('raw-positional');

    // KernelContext.sessions.info returns the same answer.
    expect(capturedKernel).toBeDefined();
    const viaMod = await capturedKernel!.sessions.info({ sessionKey: key }, { kind: 'human', principal: { id: 'fake:alice' }, evidence: 'platform_signed', via: 'info-probe', adapter: 'info-probe' });
    expect(viaMod.ok).toBe(true);
    if (viaMod.ok) expect(viaMod.value).toEqual(info1);

    // Record lastAt before idle close + reopen with unchanged settings.
    const lastAtBefore = w.gw.sessions().find((s) => s.sessionKey === key)!.lastAt;
    expect(lastAtBefore).toBeDefined();

    // Force-close idle lane, then send another message from alice with identical settings: NO second session.started.
    const closeActiveLane = async (k: string) => {
      const lane = (w.gw as unknown as { lanes: Map<string, unknown> }).lanes.get(k);
      if (lane) await (w.gw as unknown as { closeLane(sk: string, l: unknown, r: string): Promise<void> }).closeLane(k, lane, 'idle');
    };
    await closeActiveLane(key);
    await w.chat.inject({ ...dm, sender: alice, text: 'hello same settings' });
    await until(() => w.chat.sent.some((s) => s.finalized && (s.edits.at(-1)?.text ?? s.msg.text) === 'reply 2'));
    const startedEventsAfterSame = w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'session.started');
    expect(startedEventsAfterSame).toHaveLength(1);

    // Change model and effort, close lane, prewarm → writes a 2nd session.started (restart: true) and does NOT advance lastAt.
    await w.client.setSessionConfig(key, { model: 'id:demo-opus-2026', effort: 'low' });
    await closeActiveLane(key);
    const lastAtBeforeRestart = w.gw.sessions().find((s) => s.sessionKey === key)!.lastAt;
    const host = await LocalClient.connect(w.config.socketPath);
    cleanups.push(() => host.close());
    await host.hello({ token: readTokenFile(tokenPath(w.config.socketPath)), name: 'info-test-host' });
    await host.sessionPrewarm({ sessionKey: key });
    const startedEvents2 = w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'session.started');
    expect(startedEvents2).toHaveLength(2);
    expect(startedEvents2[1]!.body).toMatchObject({ t: 'session.started', restart: true });
    expect(w.gw.sessions().find((s) => s.sessionKey === key)!.lastAt).toBe(lastAtBeforeRestart);

    // Run turn 3 with the new model & effort → now shows ONLY the changed fields; launch keeps original.
    await w.chat.inject({ ...dm, sender: alice, text: 'hello third' });
    await until(() => w.chat.sent.some((s) => s.finalized && (s.edits.at(-1)?.text ?? s.msg.text) === 'reply 3'));

    const info2 = await w.client.sessionInfo({ sessionKey: key });
    expect(info2.launch.modelId).toBe('demo-sonnet-2026');
    expect(info2.launch.effort).toBe('high');
    expect(info2.now).toMatchObject({ modelId: 'demo-opus-2026', effort: 'low' });
    expect(info2.now?.mode).toBeUndefined();
    expect(info2.counts).toEqual({ messages: 3, turns: 3, steps: 4, requests: 0, subagents: 1 });

    // #SI-6: LaunchRecord / session.started / Started: metadata is NEVER injected into harness open args or turn inputs.
    for (const openArg of h.seenOpens) {
      const s = JSON.stringify(openArg);
      expect(s).not.toContain('session.started');
      expect(s).not.toContain('LaunchRecord');
      expect(s).not.toContain('Started:');
      expect(s).not.toContain('sdk-ts');
      expect(s).not.toContain('2.4.1');
    }
    for (const inputs of h.seenInputs) {
      const s = JSON.stringify(inputs);
      expect(s).not.toContain('session.started');
      expect(s).not.toContain('LaunchRecord');
      expect(s).not.toContain('Started:');
      expect(s).not.toContain('2.4.1');
    }

    // Chat /status shows "Started:" line once opened.
    const beforeStatus = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/status' });
    await until(() => w.chat.sent.length > beforeStatus);
    const statusText = w.chat.sent.at(-1)!.msg.text ?? '';
    expect(statusText).toContain('Started: claude-code 2.4.1 · model demo-sonnet-2026 · effort high (asked) · headless');
  });

  it('records who started a session the same way for one the host started and a terminal a person opened: a recorded principal reads as its kind, none falls back to whose session it is (decision 68) #SI-3', async () => {
    const w = await startDaemon();
    const status = { level: 'detail', audience: 'status', durability: 'durable', visibility: 'operators', generation: 1 } as const;
    const seed = (key: string, o: { observed: boolean; by?: string }) => {
      const ts = 1_765_200_000_000;
      w.gw.hub.append(key, { ...status, ts, harness: 'claude-code', body: { t: 'session.placed', machine: 'local', kind: 'claude-code', cwd: '/tmp/demo' } });
      w.gw.hub.append(key, {
        ...status,
        ts: ts + 1,
        harness: 'claude-code',
        body: { t: 'session.started', machine: 'local', kind: 'claude-code', hosting: o.observed ? 'terminal' : 'headless', adopted: o.observed, ...(o.by !== undefined ? { by: o.by } : {}) },
      });
      if (o.observed) {
        w.gw.hub.append(key, {
          ...status,
          ts: ts + 2,
          harness: 'observe',
          body: { t: 'session.bound', nativeId: key.slice('observe:'.length), observe: { origin: 'terminal', input: 'pane', answers: 'none', interrupt: 'none' } },
        });
      }
    };
    // (a) A terminal a person opened, whose lane an input from the owner opened: its recorded principal, not `person`.
    seed('observe:m1/by-owner', { observed: true, by: 'fake:alice' });
    // (b) A terminal a person opened with nothing recorded: the owner's (it is on the owner's machine), inferred.
    seed('observe:m1/by-none', { observed: true });
    // (c) A session the host started, by the same owner: the same answer as (a).
    seed('s:hosted-by-owner', { observed: false, by: 'fake:alice' });
    // (d) Another principal's start reads as its kind for a terminal as for a hosted session.
    seed('observe:m1/by-agent', { observed: true, by: 'agent:s:other' });

    const a = await w.client.sessionInfo({ sessionKey: 'observe:m1/by-owner' });
    // An older log's `adopted` reads as who started it (display only).
    expect(a.launch.startedBy).toBe('person');
    expect([a.launch.by, a.launch.basis.by]).toEqual(['owner', 'recorded']);
    const b = await w.client.sessionInfo({ sessionKey: 'observe:m1/by-none' });
    expect([b.launch.by, b.launch.basis.by]).toEqual(['owner', 'inferred']);
    const c = await w.client.sessionInfo({ sessionKey: 's:hosted-by-owner' });
    expect(c.launch.startedBy).toBe('host');
    expect([c.launch.by, c.launch.basis.by]).toEqual([a.launch.by, a.launch.basis.by]);
    const d = await w.client.sessionInfo({ sessionKey: 'observe:m1/by-agent' });
    expect([d.launch.by, d.launch.basis.by]).toEqual(['agent', 'recorded']);
  });

  it('migrates pre-session.started logs cleanly (synthesizes unknown version/flags/launchMaterial without writing) and preserves origin across restart #SI-3 #PL-6', async () => {
    const dir = tmp('aio-info-mig-');
    // Pre-populate a SQLite log without any `session.started` event.
    const log = new SqliteSessionLog({ path: join(dir, 'log.sqlite') });
    const key = 's:helper:legacy-1';
    log.append(key, { ts: 1_700_000_000_000, level: 'detail', audience: 'status', durability: 'durable', harness: 'cc', body: { t: 'session.placed', agent: 'helper', machine: 'local', cwd: dir, kind: 'claude-code', instance: 'cc' } });
    log.append(key, { ts: 1_700_000_001_000, level: 'detail', audience: 'status', durability: 'durable', harness: 'cc', body: { t: 'session.ready', model: 'legacy-model-1' } });
    log.append(key, { ts: 1_700_000_002_000, level: 'detail', audience: 'status', durability: 'durable', harness: 'cc', body: { t: 'permission.mode', mode: 'acceptEdits', previous: 'default', trigger: 'turn_start' } });
    log.append(key, { ts: 1_700_000_003_000, level: 'detail', audience: 'status', durability: 'durable', harness: 'cc', body: { t: 'turn.started', turnId: 't_1', inputIds: ['i_1'], replyRoute: null } });
    log.close();

    const w = await startDaemon({ dir });
    const info = await w.client.sessionInfo({ sessionKey: key });
    expect(info.launch.machine).toBe('local');
    expect(info.launch.harness.kind).toBe('claude-code');
    expect(info.launch.harness.version).toBe('unknown');
    expect(info.launch.basis['harness.version']).toBe('unknown');
    // Legacy log without `session.started`: launch does not claim latest model/permissionMode as original launch.
    expect(info.launch.modelId).toBe('unknown');
    expect(info.launch.permissionMode).toBe('unknown');
    expect(info.now).toMatchObject({ modelId: 'legacy-model-1', permissionMode: 'acceptEdits' });
    expect(info.launch.flags).toBe('unknown');
    expect(info.launch.launchMaterial).toBe('unknown');
    expect(info.counts).toEqual({ messages: 0, turns: 1, steps: 0, requests: 0, subagents: 0 });

    // Reopening a legacy session after upgrade writes `restart: true` and does NOT overwrite origin_json.
    const host = await LocalClient.connect(w.config.socketPath);
    cleanups.push(() => host.close());
    await host.hello({ token: readTokenFile(tokenPath(w.config.socketPath)), name: 'mig-host' });
    await host.sessionPrewarm({ sessionKey: key });
    const afterReopen = await w.client.sessionInfo({ sessionKey: key });
    expect(afterReopen.launch.modelId).toBe('unknown');
    expect(afterReopen.launch.harness.version).toBe('unknown');
  });

  it('extracts native Claude Code and Codex metadata within 64 KiB head/tail bounds and never stores native reads #SI-3 #PL-10 #OV-8', async () => {
    // 1. Made-up Claude Code transcript fixture with >64 KiB padding in the middle.
    const claudeHome = tmp('aio-claude-home-');
    const projDir = join(claudeHome, 'projects', '-work-demo');
    mkdirSync(projDir, { recursive: true });
    const claudeId = '11111111-2222-3333-4444-555555555555';
    const bigPad = JSON.stringify({ type: 'progress', data: 'x'.repeat(80 * 1024) });
    const claudeLines = [
      JSON.stringify({ type: 'user', sessionId: claudeId, cwd: '/work/demo', version: '2.9.0-demo', entrypoint: 'cli', gitBranch: 'feat/demo-branch', timestamp: '2026-01-02T03:04:05.000Z', message: { role: 'user', content: 'Fix the demo build' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'skip' }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'demo-claude-sonnet', content: [{ type: 'text', text: 'Working on it' }] } }),
      bigPad,
      JSON.stringify({ type: 'custom-title', customTitle: 'Demo Custom Title' }),
    ];
    writeFileSync(join(projDir, `${claudeId}.jsonl`), claudeLines.join('\n') + '\n');

    const ccMeta = await claudePastInfo(claudeHome, claudeId);
    expect(ccMeta).toBeDefined();
    expect(ccMeta).toMatchObject({
      kind: 'claude-code',
      nativeId: claudeId,
      cwd: '/work/demo',
      version: '2.9.0-demo',
      client: 'cli',
      model: 'demo-claude-sonnet',
      gitBranch: 'feat/demo-branch',
      title: 'Demo Custom Title',
      titleSource: 'native',
    });

    // 2. Made-up Codex transcript fixture with >64 KiB padding after head.
    const codexHome = tmp('aio-codex-home-');
    const sessDir = join(codexHome, 'sessions', '2026', '01', '02');
    mkdirSync(sessDir, { recursive: true });
    const codexId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const codexLines = [
      JSON.stringify({
        timestamp: '2026-01-02T04:05:06.000Z',
        type: 'session_meta',
        payload: { id: codexId, timestamp: '2026-01-02T04:05:06.000Z', cwd: '/work/codex-demo', cli_version: '0.99.0-demo', originator: 'codex_cli_rs', source: 'cli', git: { branch: 'feat/codex-demo' } },
      }),
      JSON.stringify({
        timestamp: '2026-01-02T04:05:07.000Z',
        type: 'turn_context',
        payload: { model: 'demo-codex-5', effort: 'medium' },
      }),
      bigPad,
    ];
    writeFileSync(join(sessDir, `rollout-2026-01-02T04-05-06-${codexId}.jsonl`), codexLines.join('\n') + '\n');

    const cxMeta = await codexPastInfo(codexHome, codexId);
    expect(cxMeta).toBeDefined();
    expect(cxMeta).toMatchObject({
      kind: 'codex',
      nativeId: codexId,
      cwd: '/work/codex-demo',
      version: '0.99.0-demo',
      client: 'codex_cli_rs/cli',
      model: 'demo-codex-5',
      effort: 'medium',
      gitBranch: 'feat/codex-demo',
    });

    // 3. Query native session via Gateway; verify auth (non-owner rejected without calling pastInfo) and non-storage (#PL-10, #OV-8).
    let pastInfoCalls = 0;
    const h = new InspectableHarness();
    h.pastInfoFn = async (id) => {
      pastInfoCalls++;
      return id === claudeId ? ccMeta : undefined;
    };
    const w = await startDaemon({
      harness: h,
      raw: {
        identities: [{ channel: 'fake', channelUserId: 'bob', principal: 'fake:bob', labels: ['member'] }],
        bindings: [{ id: 'bob-dm', match: { channel: 'fake' }, on: 'dispatch', agent: 'helper' }],
      },
    });

    // Non-owner gets not_allowed WITHOUT calling pastInfo.
    const denied = await w.gw.sessionInfoQuery(
      { machine: 'local', kind: 'claude-code', nativeId: claudeId },
      { kind: 'human', principal: { id: 'fake:bob' }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('not_allowed');
    expect(pastInfoCalls).toBe(0);

    // Owner gets the full native LaunchRecord, never stored in sessions.sqlite.
    const ans = await w.client.sessionInfo({ machine: 'local', kind: 'claude-code', nativeId: claudeId });
    expect(pastInfoCalls).toBe(1);
    expect(ans.nativeId).toBe(claudeId);
    expect(ans.sessionKey).toBeUndefined();
    expect(ans.launch.harness.version).toBe('2.9.0-demo');
    expect(ans.launch.basis['harness.version']).toBe('transcript');
    expect(ans.launch.modelId).toBe('demo-claude-sonnet');
    expect(ans.launch.hosting).toBe('terminal');
    expect(ans.launch.basis.hosting).toBe('inferred');
    expect(ans.gitBranch).toBe('feat/demo-branch');
    expect(ans.counts).toBe('unknown');

    // Verify native metadata was NOT stored in the daemon's SQLite database (#OV-8, #PL-10).
    const db = new DatabaseSync(join(w.dir, 'log.sqlite'), { readOnly: true });
    try {
      const allEvents = db.prepare('SELECT json FROM events').all() as { json: string }[];
      expect(allEvents.some((r) => r.json.includes(claudeId) || r.json.includes('Demo Custom Title'))).toBe(false);
    } finally {
      db.close();
    }

    // Backend key gets forbidden (#PB-1).
    const backendDenied = await w.gw.sessionInfoQuery(
      { sessionKey: 'fake:default:c-alice' },
      { kind: 'backend', principal: { id: 'backend:b1' }, evidence: 'platform_signed', via: 'backend', adapter: 'backend' },
    );
    expect(backendDenied.ok).toBe(false);
    if (!backendDenied.ok) expect(backendDenied.code).toBe('forbidden');

    // Non-owner holder querying their own hosted session does NOT trigger native pastInfo reads (#SI-3 #PL-10).
    const callsBeforeHolder = pastInfoCalls;
    await w.chat.inject({ conversation: { id: 'c-bob', kind: 'dm' }, sender: { channelUserId: 'bob', evidence: 'platform_signed' }, text: 'bob hi' });
    const bobSession = await until(() => w.gw.sessions().find((s) => s.sessionKey.includes('c-bob')));
    const holderAns = await w.gw.sessionInfoQuery(
      { sessionKey: bobSession.sessionKey },
      { kind: 'human', principal: { id: 'fake:bob' }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
    );
    expect(holderAns.ok).toBe(true);
    expect(pastInfoCalls).toBe(callsBeforeHolder);

    // Mixed target frame (`sessionKey: null` + native fields) is rejected at schema validation.
    const mixed = await w.client.request({ type: 'session.info', sessionKey: null, machine: 'local', kind: 'claude-code', nativeId: claudeId } as never);
    expect(mixed.ok).toBe(false);
    expect(mixed.error?.code).toBe('invalid_frame');
  });

  it('CLI aio info prints human output, --json, and stable exit codes (0, 2, 65, 69 on older daemon) #SI-3', async () => {
    const h = new InspectableHarness();
    h.startedInfo = { client: 'sdk-ts', permissionMode: 'default', flags: ['--permission-mode'] };
    h.script = async (t) => {
      t.emit({ t: 'session.ready', model: 'demo-cli-model', version: '3.0.0' });
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };
    const claudeId = '99999999-8888-7777-6666-555555555555';
    h.pastInfoFn = async (id) =>
      id === claudeId
        ? { kind: 'claude-code', nativeId: claudeId, cwd: '/work/cli', createdAt: 1_700_000_000_000, lastAt: 1_700_000_005_000, version: '3.1.0', client: 'cli', model: 'demo-native-model', gitBranch: 'main' }
        : undefined;

    const w = await startDaemon({
      harness: h,
      raw: {
        identities: [{ channel: 'fake', channelUserId: 'bob', principal: 'fake:bob', labels: ['member'] }],
        bindings: [{ id: 'bob-dm', match: { channel: 'fake' }, on: 'dispatch', agent: 'helper' }],
      },
    });
    await w.chat.inject({ ...dm, sender: alice, text: 'cli hello' });
    await until(() => w.chat.sent.some((s) => s.finalized && (s.edits.at(-1)?.text ?? s.msg.text) === 'ok'));
    const key = 'fake:default:c-alice';

    // Human output (exit 0)
    const cap1 = captureCli();
    try {
      const code = await cliMain(['info', key, '--socket', w.config.socketPath]);
      expect(code).toBe(0);
      expect(cap1.out.join('\n')).toContain(`session    ${key}`);
      expect(cap1.out.join('\n')).toContain('version 3.0.0');
      expect(cap1.out.join('\n')).toContain('demo-cli-model');
    } finally {
      cap1.restore();
    }

    // --json output (exit 0)
    const cap2 = captureCli();
    try {
      const code = await cliMain(['info', key, '--json', '--socket', w.config.socketPath]);
      expect(code).toBe(0);
      const parsed = JSON.parse(cap2.out.join('\n')) as SessionInfoAnswer;
      expect(parsed.sessionKey).toBe(key);
      expect(parsed.launch.harness.version).toBe('3.0.0');
    } finally {
      cap2.restore();
    }

    // --native --json (exit 0)
    const cap3 = captureCli();
    try {
      const code = await cliMain(['info', '--native', 'local', 'claude-code', claudeId, '--json', '--socket', w.config.socketPath]);
      expect(code).toBe(0);
      const parsed = JSON.parse(cap3.out.join('\n')) as SessionInfoAnswer;
      expect(parsed.nativeId).toBe(claudeId);
      expect(parsed.launch.modelId).toBe('demo-native-model');
      expect(parsed.gitBranch).toBe('main');
    } finally {
      cap3.restore();
    }

    // Missing key → exit 65
    const cap4 = captureCli();
    try {
      const code = await cliMain(['info', 'no-such-session', '--socket', w.config.socketPath]);
      expect(code).toBe(65);
    } finally {
      cap4.restore();
    }

    // Missing args → ConfigError (usage exit 2)
    await expect(cliMain(['info', '--socket', w.config.socketPath])).rejects.toThrow(/usage: aio info/);

    // Older daemon without feature `session.info` → exit 69
    const oldDir = tmp('aio-info-old-');
    const oldSock = join(oldDir, 'old.sock');
    const srv = createServer((sock) => {
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
          const frame = JSON.parse(buf.slice(0, nl)) as { id: string; type: string };
          buf = buf.slice(nl + 1);
          if (frame.type === 'client.features') {
            sock.write(`${JSON.stringify({ v: 1, type: 'result', id: frame.id, ok: true, value: { features: ['session.rename'] } })}\n`);
          } else {
            sock.write(`${JSON.stringify({ v: 1, type: 'result', id: frame.id, ok: false, error: { code: 'invalid_frame', message: 'unknown frame type' } })}\n`);
          }
        }
      });
    });
    await new Promise<void>((done) => srv.listen(oldSock, done));
    cleanups.push(() => new Promise<void>((done) => srv.close(() => done())));
    const cap5 = captureCli();
    try {
      const code = await cliMain(['info', key, '--socket', oldSock]);
      expect(code).toBe(69);
      expect(cap5.err.join('\n')).toContain('no session.info');
    } finally {
      cap5.restore();
    }
  });
});
