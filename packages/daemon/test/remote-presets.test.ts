import { describe, expect, it } from 'vitest';
import {
  ClientResultFrame,
  ModelsAnswer,
  SessionConfig,
  SessionCreateAnswer,
  errors,
  type HarnessAdapter,
  type HarnessOpenArgs,
  type HarnessPlace,
  type ModuleManifest,
  type Origin,
  type PlacementMachine,
  type SessionEvent,
  type KernelContext,
} from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { ConfigError, ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { resolveConfig } from '../src/defaults.js';
import { daemon, until, type World } from './helpers.js';

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const GUEST_DISPLAY: Origin = { kind: 'human', principal: { id: 'external:display', labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' };
const STRANGER = { channelUserId: 'stranger-carol', evidence: 'platform_signed' as const };
const ALICE = { channelUserId: 'alice', evidence: 'platform_signed' as const };

function remoteBoxModule(o: {
  name?: string;
  state?: 'ready' | 'away';
  instances?: { target: string; kind: string }[];
  enrolled?: boolean;
  extraMachines?: PlacementMachine[];
} = {}) {
  const machineName = o.name ?? 'box-a';
  const opened: HarnessOpenArgs[] = [];
  const fake = new FakeHarness(async (t) => {
    t.emit({ t: 'session.bound', nativeId: 'native-on-box-a' });
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  });
  let state: 'ready' | 'away' = o.state ?? 'ready';
  let instances = o.instances ?? [
    { target: 'cc', kind: 'claude-code' },
    { target: 'cx', kind: 'codex' },
  ];
  let enrolled = o.enrolled ?? true;
  const extra = o.extraMachines ?? [];
  let kernel: KernelContext | undefined;
  const module: ModuleManifest = {
    id: `box-${machineName}`,
    kind: 'feature',
    needs: ['kernel:lanes', 'kernel:runConfig'],
    setup: (k) => {
      kernel = k;
      return {
      placement: {
        machines: (): PlacementMachine[] => [
          ...(enrolled
            ? [
                {
                  name: machineName,
                  self: false,
                  hostname: `${machineName}.example`,
                  state,
                  ...(state === 'away' ? { lastSeen: 1764900000000 } : {}),
                  kinds: [...new Set(instances.map((i) => i.kind))],
                  defaultCwd: '~',
                  features: ['query'],
                  instances,
                  observed: [],
                },
              ]
            : []),
          ...extra,
        ],
        adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined }): HarnessAdapter => {
          const allMachines = [
            ...(enrolled ? [{ name: machineName, instances }] : []),
            ...extra.map((e) => ({ name: e.name, instances: e.instances ?? [] })),
          ];
          const found = allMachines.find((x) => x.name === m)?.instances.find((i) => i.target === target);
          return {
            id: `@${m}/${target}`,
            probe: () => fake.probe(),
            open: (args) => {
              opened.push(args);
              return fake.open(args);
            },
            placeOf: (key: string): HarnessPlace => ({
              machine: m,
              machineId: 'm_aaaaaaaaaaaaaaaaaaaa',
              hostname: `${m}.example`,
              target,
              kind: found?.kind ?? 'claude-code',
              ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}),
            }),
          };
        },
        query: async (_m: string, _op: 'place.check', args: Record<string, unknown>) => ({
          cwd: typeof args.cwd === 'string' ? args.cwd : '~',
          ...(typeof args.target === 'string' ? { target: args.target } : {}),
          ...(typeof args.kind === 'string' ? { kind: args.kind } : {}),
        }),
      },
    };
    },
  };
  return {
    module,
    opened,
    fake,
    kernel: () => kernel!,
    setState(next: 'ready' | 'away') {
      state = next;
    },
    setInstances(next: { target: string; kind: string }[]) {
      instances = next;
    },
    setEnrolled(next: boolean) {
      enrolled = next;
    },
  };
}

function baseRaw(extra: Record<string, unknown> = {}) {
  return {
    harnesses: {
      'cc-local': { use: 'claude-code', run: { model: 'local-sonnet' } },
      'cc-remote': {
        use: 'remote',
        machine: 'box-a',
        target: 'cc',
        remoteCwd: '~/proj-remote',
        run: { model: 'inst-model', effort: 'medium' },
        profiles: {
          fast: { profile: 'exec-fast', model: 'haiku-x', effort: 'low', mode: 'plan', description: 'fast plan' },
          plain: { model: 'sonnet-x' },
          restricted: { model: 'safe-x', effort: 'low' },
        },
      },
      'cx-remote': {
        use: 'remote',
        machine: 'box-a',
        target: 'cx',
        remoteCwd: '~/cx-remote',
        profiles: {
          deep: { profile: 'exec-deep', model: 'gpt-x', effort: 'high' },
        },
      },
      'cc-boxb': {
        use: 'remote',
        machine: 'box-b',
        target: 'cc',
        remoteCwd: '~/proj-b',
        profiles: { fast: { profile: 'exec-b', model: 'haiku-b' } },
      },
    },
    presets: {
      'r-fast': { harness: 'cc-remote', profile: 'fast', description: 'Remote fast' },
      'r-override-model': { harness: 'cc-remote', profile: 'fast', model: 'preset-sonnet' },
      'r-override-both': { harness: 'cc-remote', profile: 'fast', model: 'preset-sonnet', effort: 'high' },
      'r-plain': { harness: 'cc-remote', profile: 'plain' },
      'r-bypass': { harness: 'cc-remote', profile: 'bypass' },
      'r-cx': { harness: 'cx-remote', profile: 'deep' },
      'local-plain': { harness: 'cc-local' },
      'b-fast': { harness: 'cc-boxb', profile: 'fast' },
    },
    agents: {
      coder: { harness: 'cc-local' },
      'remote-agent': { preset: 'r-fast' },
      'remote-bypass-agent': { preset: 'r-bypass' },
      'override-agent': { preset: 'r-override-both' },
      'remote-agent-explicit': { preset: 'r-fast', profile: 'plain' },
      tasker: { harness: 'cc-local', mode: 'task' },
      'override-task': { preset: 'r-override-both', mode: 'task' },
    },
    defaultAgent: 'coder',
    topicTitles: { enabled: false },
    ...extra,
  };
}

async function frame(c: { exchange(f: Record<string, unknown>): Promise<ClientResultFrame> }, f: Record<string, unknown>): Promise<ClientResultFrame> {
  const r = await c.exchange(f);
  expect(errors(ClientResultFrame, { ...r, v: 1 })).toEqual([]);
  return r;
}

const turnsOf = (w: World, key: string) => w.gw.hub.log.read(key, 0).flatMap((e: SessionEvent) => (e.body.t === 'turn.started' ? [e.body.run!] : []));
const settled = (w: World, key: string, n = 1) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= n);

describe('remote harness presets and profiles', () => {
  it('validates preset.profile against target harness profiles + BUILTIN_PROFILES and propagates to agents #HX-2 #RN-2', () => {
    const c = resolveConfig(baseRaw(), { env: {}, baseDir: '/base', cwd: '/work' });
    expect(c.agents['remote-agent']).toMatchObject({ harness: 'cc-remote', preset: 'r-fast', presetProfile: 'fast' });
    expect(c.agents['remote-agent']?.profile).toBeUndefined();
    expect(c.agents['remote-agent-explicit']).toMatchObject({ harness: 'cc-remote', preset: 'r-fast', profile: 'plain', presetProfile: 'fast' });

    // Built-in profiles (bypass, restricted) are allowed on any harness without listing them.
    expect(c.presets?.['r-bypass']).toMatchObject({ harness: 'cc-remote', profile: 'bypass' });

    // Unknown profile on target harness fails config load.
    expect(() =>
      resolveConfig(
        {
          harnesses: { 'cc-remote': { use: 'remote', machine: 'box-a', target: 'cc', profiles: { fast: {} } } },
          presets: { bad: { harness: 'cc-remote', profile: 'missing-prof' } },
        },
        { env: {}, baseDir: '/base', cwd: '/work' },
      ),
    ).toThrowError(ConfigError);

    expect(() =>
      resolveConfig(
        {
          harnesses: { 'cc-remote': { use: 'remote', machine: 'box-a', target: 'cc', profiles: { fast: {} } } },
          presets: { bad: { harness: 'cc-remote', profile: 'missing-prof' } },
        },
        { env: {}, baseDir: '/base', cwd: '/work' },
      ),
    ).toThrow(/presets\.bad\.profile: profile "missing-prof" is not defined on harness instance cc-remote \(its profiles: fast; built in: bypass, restricted\)/);

    // Whitespace / empty profile token in presets section fails cleanly.
    expect(() =>
      resolveConfig(
        {
          harnesses: { 'cc-remote': { use: 'remote', machine: 'box-a', target: 'cc' } },
          presets: { bad: { harness: 'cc-remote', profile: 'bad space' } },
        },
        { env: {}, baseDir: '/base', cwd: '/work' },
      ),
    ).toThrow(/presets\.bad\.profile:/);
  });

  it('models / configNames reports remote presets unready on local and away/missing-target, and ready with real target kind when connected #PL-3', async () => {
    const boxA = remoteBoxModule({ name: 'box-a', state: 'ready' });
    const w = await daemon({
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules.filter((m) => m.id !== 'executors'), boxA.module]),
    });
    const c = await w.client();

    // On local: remote presets MUST be ready: false with PL-3 reason.
    const localModels = await frame(c, { type: 'models', machine: 'local' });
    expect(localModels.ok).toBe(true);
    const localAns = localModels.value as ModelsAnswer;
    expect(errors(ModelsAnswer, localAns)).toEqual([]);
    expect(localAns.models.find((m) => m.name === 'preset:r-fast')).toMatchObject({
      name: 'preset:r-fast',
      source: 'preset',
      harness: 'claude-code',
      model: 'haiku-x',
      effort: 'low',
      profile: 'fast',
      ready: false,
      why: 'its harness "cc-remote" runs on box-a',
    });

    // On box-a while ready with targets cc (claude-code) and cx (codex): ready: true with real kinds!
    const boxModels = await frame(c, { type: 'models', machine: 'box-a' });
    expect(boxModels.ok).toBe(true);
    const boxAns = boxModels.value as ModelsAnswer;
    expect(boxAns.models.find((m) => m.name === 'preset:r-fast')).toMatchObject({
      name: 'preset:r-fast',
      source: 'preset',
      harness: 'claude-code',
      model: 'haiku-x',
      effort: 'low',
      profile: 'fast',
      ready: true,
    });
    expect(boxAns.models.find((m) => m.name === 'preset:r-cx')).toMatchObject({
      name: 'preset:r-cx',
      source: 'preset',
      harness: 'codex',
      model: 'gpt-x',
      effort: 'high',
      profile: 'deep',
      ready: true,
    });
    // box-b preset on box-a is ready: false.
    expect(boxAns.models.find((m) => m.name === 'preset:b-fast')).toMatchObject({
      ready: false,
      why: 'its harness "cc-boxb" runs on box-b',
    });

    // Missing target on box-a -> ready: false with target reason.
    boxA.setInstances([{ target: 'cc', kind: 'claude-code' }]);
    const missingTarget = (await frame(c, { type: 'models', machine: 'box-a' })).value as ModelsAnswer;
    expect(missingTarget.models.find((m) => m.name === 'preset:r-fast')?.ready).toBe(true);
    expect(missingTarget.models.find((m) => m.name === 'preset:r-cx')).toMatchObject({
      ready: false,
      why: 'target harness "cx" is not available on box-a',
    });

    // Box-a away -> ready: false with state reason.
    boxA.setState('away');
    const awayAns = (await frame(c, { type: 'models', machine: 'box-a' })).value as ModelsAnswer;
    expect(awayAns.models.find((m) => m.name === 'preset:r-fast')).toMatchObject({
      ready: false,
      why: 'machine "box-a" is away',
    });

    // Box-a not enrolled -> machine_unknown on models frame.
    boxA.setEnrolled(false);
    const unEnrolled = await frame(c, { type: 'models', machine: 'box-a' });
    expect(unEnrolled).toMatchObject({ ok: false, error: { code: 'machine_unknown' } });
  });

  it('session.create with a remote preset infers machine, refuses conflicting machine, defaults remoteCwd, and enforces sessionParams grants #PL-3 #PL-5 #ID-6', async () => {
    const boxA = remoteBoxModule({ name: 'box-a', state: 'ready' });
    const raw = baseRaw({
      agents: {
        coder: { harness: 'cc-local' },
        'restricted-caller': { harness: 'cc-local', sessionParams: { cwdRoots: ['/tmp'], envKeys: [], models: ['preset:r-fast'] } },
        'granted-caller': { harness: 'cc-local', sessionParams: { cwdRoots: ['/tmp'], envKeys: [], machines: ['box-a'], models: ['preset:r-fast'] } },
      },
    });
    const w = await daemon({
      raw,
      moduleRegistry: new ModuleRegistry([...builtinModules.modules.filter((m) => m.id !== 'executors'), boxA.module]),
    });
    const c = await w.client();

    // Conflicting explicit machine is refused machine_mismatch.
    const mismatch = await frame(c, { type: 'session.create', opId: 'op-mismatch', machine: 'local', model: 'preset:r-fast' });
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'machine_mismatch' } });

    // Non-owner without sessionParams.machines grant for box-a is refused when inferring machine.
    const deniedMachine = await w.gw.createSession({ opId: 'op-no-m', agent: 'restricted-caller', model: 'preset:r-fast' }, GUEST_DISPLAY);
    expect(deniedMachine).toMatchObject({ ok: false, code: 'launch_not_allowed', detail: { machine: 'box-a', fields: ['machine'] } });

    // Owner create with inferred machine (omitted args.machine) succeeds, defaults cwd to launch.remoteCwd, and applies RemoteProfile defaults.
    const created = await frame(c, {
      type: 'session.create',
      opId: 'op-inferred',
      model: 'preset:r-fast',
      input: { content: [{ type: 'text', text: 'hello remote' }] },
    });
    expect(created.ok).toBe(true);
    const ans = created.value as SessionCreateAnswer;
    expect(errors(SessionCreateAnswer, ans)).toEqual([]);
    expect(ans.placement).toMatchObject({
      machine: 'box-a',
      cwd: '~/proj-remote',
      harness: { kind: 'claude-code', instance: '@box-a/cc', target: 'cc' },
      model: 'r-fast',
      modelSource: 'preset',
      profile: 'fast',
    });
    await until(() => turnsOf(w, ans.sessionKey).length === 1);
    expect(turnsOf(w, ans.sessionKey)[0]).toEqual({
      harness: '@box-a/cc',
      model: 'haiku-x',
      effort: 'low',
      mode: 'plan',
      profile: 'exec-fast',
    });

    // Non-owner with grant creates session, but guest turn MUST stay restricted (ID-6).
    const guestCreate = await w.gw.createSession(
      { opId: 'op-guest', agent: 'granted-caller', model: 'preset:r-fast', input: { content: [{ type: 'text', text: 'guest hello' }] } },
      GUEST_DISPLAY,
    );
    expect(guestCreate.ok).toBe(true);
    if (!guestCreate.ok) throw new Error('expected ok');
    const guestKey = (guestCreate.value as SessionCreateAnswer).sessionKey;
    await until(() => turnsOf(w, guestKey).length === 1);
    expect(turnsOf(w, guestKey)[0]).toMatchObject({
      harness: '@box-a/cc',
      profile: 'restricted',
    });
    expect(turnsOf(w, guestKey)[0]!.mode).not.toBe('plan');
  });

  it('enforces exact precedence (explicit override > preset > remote profile > agent/instance) and ID-6 forcedIsolated always wins last #ID-6 #PL-4', async () => {
    const boxA = remoteBoxModule({ name: 'box-a', state: 'ready' });
    const w = await daemon({
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules.filter((m) => m.id !== 'executors'), boxA.module]),
    });
    const c = await w.client();

    // 1. Preset sets model ('preset-sonnet') over remote profile's model ('haiku-x'), while effort/mode/profile come from remote profile.
    const r1 = await frame(c, {
      type: 'session.create',
      opId: 'op-prec-1',
      machine: 'box-a',
      model: 'preset:r-override-model',
      input: { content: [{ type: 'text', text: 'turn 1' }] },
    });
    const k1 = (r1.value as SessionCreateAnswer).sessionKey;
    await until(() => turnsOf(w, k1).length === 1);
    expect(turnsOf(w, k1)[0]).toEqual({
      harness: '@box-a/cc',
      model: 'preset-sonnet',
      effort: 'low',
      mode: 'plan',
      profile: 'exec-fast',
    });

    // 2. Explicit overrides (model, effort, mode) beat preset and remote profile.
    await frame(c, {
      type: 'session.config.set',
      opId: 'op-prec-2',
      sessionKey: k1,
      model: 'id:opus-explicit',
      effort: 'max',
      mode: 'default',
    });
    await c.input(k1, 'turn 2');
    await until(() => turnsOf(w, k1).length === 2);
    expect(turnsOf(w, k1)[1]).toEqual({
      harness: '@box-a/cc',
      model: 'opus-explicit',
      effort: 'max',
      mode: 'default',
      profile: 'exec-fast',
    });

    // 3. Agent configured with remote preset directly (no session.create overrides): remote profile defaults beat instance defaults.
    const rAgent = await frame(c, {
      type: 'session.create',
      opId: 'op-agent-remote',
      agent: 'remote-agent',
      input: { content: [{ type: 'text', text: 'agent turn' }] },
    });
    const kAgent = (rAgent.value as SessionCreateAnswer).sessionKey;
    await settled(w, kAgent, 1);
    expect(turnsOf(w, kAgent)[0]).toEqual({
      harness: '@box-a/cc',
      model: 'haiku-x',
      effort: 'low',
      mode: 'plan',
      profile: 'exec-fast',
    });

    // 4. ID-6: forcedIsolated MUST override to { mode: 'default', profile: 'restricted' } even when preset/profile says plan/exec-fast.
    await boxA.kernel().lanes.open(kAgent, 'remote-agent', { isolatedPosture: true, eager: true });
    await c.input(kAgent, 'isolated turn');
    await settled(w, kAgent, 2);
    expect(turnsOf(w, kAgent)[1]).toMatchObject({
      harness: '@box-a/cc',
      mode: 'default',
      profile: 'restricted',
    });

    // 5. ID-6: non-owner peer input on a session with preset: r-fast (WITHOUT forcedIsolated) must NOT escalate profile or mode via preset.profile!
    const peerOrigin: Origin = { kind: 'peer', principal: { id: 'external:display', labels: ['external'] }, evidence: 'device_only', via: 'external:display', adapter: 'external-mcp' };
    await boxA.kernel().lanes.input(k1, { inputId: 'in_peer_1', origin: peerOrigin, content: [{ type: 'text', text: 'peer msg' }], replyRoute: null, channelContext: {} });
    await settled(w, k1, 3);
    expect(turnsOf(w, k1)[2]).toMatchObject({
      harness: '@box-a/cc',
      profile: 'restricted',
    });
    expect(turnsOf(w, k1)[2]!.mode).not.toBe('plan');

    // 6. ID-6: stranger input on a chat session with /preset r-fast + forcedIsolated stays restricted.
    await w.chat.inject({ conversation: { id: 'c-stranger', kind: 'dm' }, sender: STRANGER, text: 'stranger' });
    await w.chat.inject({ conversation: { id: 'c-mixed', kind: 'dm' }, sender: ALICE, text: '/preset r-fast' });
    await until(() => w.chat.sent.length >= 1);
    const mixedSession = w.gw.sessions().find((s) => s.sessionKey.includes('c-mixed'))?.sessionKey ?? w.gw.sessions().at(-1)!.sessionKey;
    await boxA.kernel().lanes.open(mixedSession, 'coder', { isolatedPosture: true, eager: true });
    await w.chat.inject({ conversation: { id: 'c-mixed', kind: 'dm' }, sender: ALICE, text: 'owner isolated' });
    await settled(w, mixedSession, 1);
    expect(turnsOf(w, mixedSession)[0]).toMatchObject({
      mode: 'default',
      profile: 'restricted',
    });

    // 7. P0-1: non-owner peer turn on remote-agent ({ preset: 'r-fast' }) and remote-bypass-agent ({ preset: 'r-bypass' }) WITHOUT forcedIsolated MUST stay restricted!
    const rBypass = await frame(c, { type: 'session.create', opId: 'op-bypass-agent', agent: 'remote-bypass-agent' });
    const kBypass = (rBypass.value as SessionCreateAnswer).sessionKey;
    await boxA.kernel().lanes.input(kAgent, { inputId: 'in_peer_agent', origin: peerOrigin, content: [{ type: 'text', text: 'peer on remote-agent' }], replyRoute: null, channelContext: {} });
    await boxA.kernel().lanes.input(kBypass, { inputId: 'in_peer_bypass', origin: peerOrigin, content: [{ type: 'text', text: 'peer on remote-bypass' }], replyRoute: null, channelContext: {} });
    // Note: kAgent had isolatedPosture: true above, so also test a fresh un-isolated remote-agent session!
    const rFreshAgent = await frame(c, { type: 'session.create', opId: 'op-fresh-agent', agent: 'remote-agent' });
    const kFreshAgent = (rFreshAgent.value as SessionCreateAnswer).sessionKey;
    await boxA.kernel().lanes.input(kFreshAgent, { inputId: 'in_peer_fresh', origin: peerOrigin, content: [{ type: 'text', text: 'peer fresh' }], replyRoute: null, channelContext: {} });
    await settled(w, kFreshAgent, 1);
    await settled(w, kBypass, 1);
    expect(turnsOf(w, kFreshAgent)[0]).toMatchObject({ profile: 'restricted' });
    expect(turnsOf(w, kFreshAgent)[0]!.mode).not.toBe('plan');
    expect(turnsOf(w, kBypass)[0]).toMatchObject({ profile: 'restricted' });

    // 8. P0-1 secondary leak: switching remote-agent to a preset without a profile must not leak 'fast' onto it.
    await boxA.kernel().runConfig.set(kFreshAgent, { preset: 'local-plain' });
    await c.input(kFreshAgent, 'owner on local-plain');
    await settled(w, kFreshAgent, 2);
    expect(turnsOf(w, kFreshAgent)[1]).toMatchObject({ harness: '@box-a/cc', profile: 'bypass' });
    expect(turnsOf(w, kFreshAgent)[1]!.mode).not.toBe('plan');

    // 9. P0-2: agent configured with preset carrying model & effort (r-override-model) must NOT be clobbered by rp.model/rp.effort.
    const rOverrideAgent = await frame(c, {
      type: 'session.create',
      opId: 'op-override-agent',
      agent: 'override-agent',
      input: { content: [{ type: 'text', text: 'override agent turn' }] },
    });
    const kOverride = (rOverrideAgent.value as SessionCreateAnswer).sessionKey;
    await settled(w, kOverride, 1);
    expect(turnsOf(w, kOverride)[0]).toEqual({
      harness: '@box-a/cc',
      model: 'preset-sonnet',
      effort: 'high',
      mode: 'plan',
      profile: 'exec-fast',
    });
    const overrideCfg = (await frame(c, { type: 'session.config', sessionKey: kOverride })).value as SessionConfig;
    expect(overrideCfg).toMatchObject({ model: 'preset-sonnet', modelId: 'preset-sonnet', effort: 'high', mode: 'plan', preset: 'r-override-both' });
    expect(boxA.kernel().runConfig.get(kOverride)).toMatchObject({
      harness: '@box-a/cc',
      kind: 'claude-code',
      model: 'preset-sonnet',
      effort: 'high',
      mode: 'plan',
      profile: 'exec-fast',
      preset: 'r-override-both',
    });
  });

  it('chosenRun and checkStaysPlaced switch remote presets on the same machine across targets and refuse cross-machine switches #PL-3 #PL-4', async () => {
    const boxA = remoteBoxModule({
      name: 'box-a',
      state: 'ready',
      extraMachines: [
        {
          name: 'box-b',
          self: false,
          hostname: 'box-b.example',
          state: 'ready',
          kinds: ['claude-code'],
          defaultCwd: '~',
          features: ['query'],
          instances: [{ target: 'cc', kind: 'claude-code' }],
          observed: [],
        },
      ],
    });
    const w = await daemon({
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules.filter((m) => m.id !== 'executors'), boxA.module]),
    });
    const c = await w.client();

    // Create placed session on box-a with preset r-fast (@box-a/cc).
    const r = await frame(c, {
      type: 'session.create',
      opId: 'op-switch-1',
      model: 'preset:r-fast',
      input: { content: [{ type: 'text', text: 'first' }] },
    });
    const key = (r.value as SessionCreateAnswer).sessionKey;
    await settled(w, key, 1);

    // Cross-machine preset switch (r-fast -> b-fast on box-b) is refused: model_unavailable via session.config.set, machine_mismatch via checkStaysPlaced (runConfig.set).
    const crossMachine = await frame(c, {
      type: 'session.config.set',
      opId: 'op-switch-cross',
      sessionKey: key,
      model: 'preset:b-fast',
    });
    expect(crossMachine).toMatchObject({ ok: false, error: { code: 'model_unavailable' } });
    expect(() => boxA.kernel().runConfig.set(key, { preset: 'b-fast' })).toThrow(expect.objectContaining({ code: 'machine_mismatch' }));

    // Same-machine switch to another remote target/kind (r-fast -> r-cx on cx-remote) without newContext returns model_other_harness (with real kind codex), and with newContext: true switches cleanly!
    const needNewCtx = await frame(c, {
      type: 'session.config.set',
      opId: 'op-switch-cx-1',
      sessionKey: key,
      model: 'preset:r-cx',
    });
    expect(needNewCtx).toMatchObject({ ok: false, error: { code: 'model_other_harness', detail: { kind: 'codex', sessionKind: 'claude-code' } } });

    const switched = await frame(c, {
      type: 'session.config.set',
      opId: 'op-switch-cx-2',
      sessionKey: key,
      model: 'preset:r-cx',
      newContext: true,
    });
    expect(switched.ok).toBe(true);
    const cfg = switched.value as SessionConfig;
    expect(errors(SessionConfig, cfg)).toEqual([]);
    expect(cfg).toMatchObject({
      model: 'r-cx',
      modelSource: 'preset',
      profile: 'deep',
      modelId: 'gpt-x',
      effort: 'high',
      preset: 'r-cx',
      harness: { instance: '@box-a/cx', kind: 'codex' },
      machine: 'box-a',
      applies: 'next_turn_new_context',
    });
    await c.input(key, 'on codex');
    await until(() => turnsOf(w, key).length === 2);
    expect(turnsOf(w, key)[1]).toEqual({
      harness: '@box-a/cx',
      model: 'gpt-x',
      effort: 'high',
      profile: 'exec-deep',
    });

    // Local session switching to remote preset is refused: model_unavailable via session.config.set, machine_mismatch via checkStaysPlaced (runConfig.set).
    const localCreate = await frame(c, {
      type: 'session.create',
      opId: 'op-local-1',
      machine: 'local',
      input: { content: [{ type: 'text', text: 'local' }] },
    });
    const localKey = (localCreate.value as SessionCreateAnswer).sessionKey;
    const localToRemote = await frame(c, {
      type: 'session.config.set',
      opId: 'op-local-to-remote',
      sessionKey: localKey,
      model: 'preset:r-fast',
    });
    expect(localToRemote).toMatchObject({ ok: false, error: { code: 'model_unavailable' } });
    expect(() => boxA.kernel().runConfig.set(localKey, { preset: 'r-fast' })).toThrow(expect.objectContaining({ code: 'machine_mismatch' }));
  });

  it('enforces P1-1 dynamic preset.profile (no stale run.profile) and P1-2 PL-3 target/local consistency #PL-3 #PL-5', async () => {
    const boxA = remoteBoxModule({
      name: 'box-a',
      state: 'ready',
      instances: [
        { target: 'cc', kind: 'claude-code' },
        { target: 'cc2', kind: 'claude-code' },
      ],
    });
    const raw = baseRaw({
      harnesses: {
        ...baseRaw().harnesses,
        'remote-local': { use: 'remote', machine: 'local', target: 'cc-local', profiles: { fast: { model: 'haiku-x' } } },
      },
      presets: {
        ...baseRaw().presets,
        'r-local': { harness: 'remote-local', profile: 'fast' },
      },
    });
    const w = await daemon({
      raw,
      moduleRegistry: new ModuleRegistry([...builtinModules.modules.filter((m) => m.id !== 'executors'), boxA.module]),
    });
    const c = await w.client();

    // P1-2a: configNames(local) marks remote harness configured with machine: 'local' as ready: false (consistent with placePlan).
    const localModels = (await frame(c, { type: 'models', machine: 'local' })).value as ModelsAnswer;
    expect(localModels.models.find((m) => m.name === 'preset:r-local')).toMatchObject({ ready: false, why: 'its harness "remote-local" runs on local' });

    // P1-2b: session.create with --harness naming a different target of the same kind refuses instead of mismatching place vs chosenRun.
    const badHarness = await frame(c, { type: 'session.create', opId: 'op-bad-h', machine: 'box-a', model: 'preset:r-fast', harness: 'cc2' });
    expect(badHarness).toMatchObject({ ok: false, error: { code: 'harness_unavailable' } });

    // P1-1: session.create with preset:r-fast does not persist run.profile into daemon_flags, so preset.profile changes take effect dynamically.
    const created = await frame(c, { type: 'session.create', opId: 'op-dyn-prof', model: 'preset:r-fast' });
    const kDyn = (created.value as SessionCreateAnswer).sessionKey;
    const rawFlag = JSON.parse(w.gw.records.flag(`run:${kDyn}`) ?? '{}') as Record<string, unknown>;
    expect(rawFlag).not.toHaveProperty('profile');
  });

  it('run.start propagates preset.profile and resolves RemoteProfile defaults with overrides winning #RN-2', async () => {
    const boxA = remoteBoxModule({ name: 'box-a', state: 'ready' });
    const w = await daemon({
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules.filter((m) => m.id !== 'executors'), boxA.module]),
    });
    const h = await w.host();

    const r1 = await h.runStart({
      runId: 'run-remote-1',
      agent: 'tasker',
      input: [{ type: 'text', text: 'go' }],
      overrides: { preset: 'r-fast' },
    });
    expect(r1.run).toEqual({
      harness: 'cc-remote',
      model: 'haiku-x',
      effort: 'low',
      mode: 'plan',
      profile: 'exec-fast',
    });

    const r2 = await h.runStart({
      runId: 'run-remote-2',
      agent: 'tasker',
      input: [{ type: 'text', text: 'go' }],
      overrides: { preset: 'r-fast', model: 'opus-x', effort: 'max', profile: 'restricted' },
    });
    expect(r2.run).toEqual({
      harness: 'cc-remote',
      model: 'opus-x',
      effort: 'max',
      profile: 'restricted',
    });

    await expect(
      h.runStart({
        runId: 'run-remote-bad',
        agent: 'tasker',
        input: [{ type: 'text', text: 'go' }],
        overrides: { preset: 'r-fast', profile: 'nope' },
      }),
    ).rejects.toMatchObject({ code: 'bad_override' });

    // P0-2: task agent configured with preset carrying model & effort runs preset-sonnet / high without overrides.preset.
    const rTask = await h.runStart({
      runId: 'run-override-task',
      agent: 'override-task',
      input: [{ type: 'text', text: 'go' }],
    });
    expect(rTask.run).toEqual({
      harness: 'cc-remote',
      model: 'preset-sonnet',
      effort: 'high',
      mode: 'plan',
      profile: 'exec-fast',
    });
  });
});
