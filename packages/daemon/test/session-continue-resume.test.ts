import { describe, expect, it } from 'vitest';
import type { HarnessAdapter, HarnessOpenArgs, HarnessPlace, ModuleManifest, Origin, PlacementMachine } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { daemon, until, type World } from './helpers.js';

/*
 * Continuing a session on another provider of the same harness kind (feature `session.continue`; docs/HOSTS.md §4.22): the
 * new session resumes the old one's own conversation (no brief), where the executor can carry its transcript to the other
 * provider's home (`resume.carry`); another kind, an older executor or `resume: false` gets a new conversation with the
 * brief, said in the answer; the old session's agent is never resumed while it still runs, unless `retire` closes it first.
 */

const raw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'sonnet' } } },
  agents: { coder: { harness: 'cc' } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});
const ownerOf = (w: World): Origin => ({ kind: 'human', principal: { id: (w.gw as unknown as { ownerPrincipals(): string[] }).ownerPrincipals()[0] ?? 'local', labels: ['owner'] }, evidence: 'daemon', via: 'local' });
const READY_PROVIDERS = [
  { id: 'claude-code:~/.claude', kind: 'claude-code', home: '~/.claude', via: ['home'], access: 'subscription' },
  { id: 'claude-code:~/.config/claude', kind: 'claude-code', home: '~/.config/claude', via: ['found'], access: 'gateway' },
  { id: 'codex:~/.codex', kind: 'codex', home: '~/.codex', via: ['home'], access: 'subscription' },
];

/** `box-a`: Claude Code and Codex, its executor's features as given, a fake harness that binds a native session per open. */
function boxA(features: string[]) {
  const opened: HarnessOpenArgs[] = [];
  let n = 0;
  const fake = new FakeHarness(async (t) => {
    t.emit({ t: 'session.bound', nativeId: `native-${++n}` });
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    t.emit({ t: 'text.snapshot', text: `echo: ${text.slice(0, 40)}`, final: true }, { audience: 'answer' });
  });
  const machine: PlacementMachine = {
    name: 'box-a',
    self: false,
    hostname: 'box-a.example',
    state: 'ready',
    kinds: ['claude-code', 'codex'],
    defaultCwd: '~',
    features,
    instances: [{ target: 'claude', kind: 'claude-code' }, { target: 'cx', kind: 'codex' }],
    observed: [],
  };
  const module: ModuleManifest = {
    id: 'box',
    kind: 'feature',
    setup: () => ({
      placement: {
        machines: () => [machine],
        adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined }): HarnessAdapter => ({
          id: `@${m}/${target}`,
          probe: () => fake.probe(),
          open: (args) => {
            opened.push(args);
            return fake.open(args);
          },
          placeOf: (key: string): HarnessPlace => ({ machine: m, machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target, kind: target === 'cx' ? 'codex' : 'claude-code', ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}) }),
        }),
        query: async (_m: string, op: string, args: Record<string, unknown>) => {
          if (op === 'providers.list') return { at: 1, providers: READY_PROVIDERS };
          if (op === 'models.list') return { source: { state: 'ok' }, models: [] };
          const kind = typeof args.kind === 'string' ? args.kind : 'claude-code';
          return { cwd: '~/src/app', target: kind === 'codex' ? 'cx' : 'claude', kind };
        },
      },
    }),
  };
  return { module, opened };
}

async function start(features: string[]) {
  const box = boxA(features);
  const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
  const c = await w.client();
  const old = (await c.createSession({ machine: 'box-a', cwd: '~/src/app', provider: 'claude-code:~/.claude', input: { content: [{ type: 'text', text: 'Fix the README' }] } })).sessionKey;
  await until(() => w.gw.hub.log.read(old, 0).some((e) => e.body.t === 'turn.completed'));
  return { box, w, c, old };
}
const FULL = ['query', 'run.settings', 'run.provider', 'providers', 'resume.carry'];
const bodies = (w: World, key: string) => w.gw.hub.log.read(key, 0).map((e) => JSON.stringify(e.body)).join('\n');

describe('session.continue on another provider of the same harness kind', () => {
  it('starts a fresh brief rather than closing a role holder for a lazy resume #SI-12', async () => {
    const { w, c, old } = await start(FULL);
    await c.setSessionRole(old, 'lead');
    const result = await w.gw.continueSession({ sessionKey: old, opId: 'switch', provider: 'claude-code:~/.config/claude', retire: true }, ownerOf(w));
    expect(result).toMatchObject({ ok: true, value: { resumed: false, notResumed: { code: 'role_handover' }, handedOver: true, retired: true } });
    expect(bodies(w, w.gw.roleHolder('lead')!)).toContain('You continue the work of session');
  });

  it('resumes the same native conversation under the other provider, with no brief; while the old agent still runs it is refused session_busy, and retire closes it first #PL-13', async () => {
    const { box, w, old } = await start(FULL);
    const oldNative = w.gw.index.get(old)!.natives['@box-a/claude']!;
    expect(oldNative).toBe('native-1');
    const busy = await w.gw.continueSession({ sessionKey: old, opId: 'c1', provider: 'claude-code:~/.config/claude' }, ownerOf(w));
    expect(busy).toMatchObject({ ok: false, code: 'session_busy', detail: { sessionKey: old } });
    expect(JSON.stringify(busy)).toMatch(/close its terminal first, or continue on a new conversation/);
    expect(w.gw.sessions().filter((s) => s.sessionKey !== old && s.sessionKey.startsWith('s:coder:'))).toHaveLength(0);

    const r = await w.gw.continueSession({ sessionKey: old, opId: 'c2', provider: 'claude-code:~/.config/claude', retire: true }, ownerOf(w));
    expect(r).toMatchObject({ ok: true, value: { from: old, machine: 'box-a', resumed: true, brief: { read: false }, retired: true } });
    const to = (r as { value: { sessionKey: string } }).value.sessionKey;
    // No first message: nothing opened yet. The next message opens the harness on the old native id under the new provider.
    expect(box.opened.filter((o) => o.sessionKey === to)).toEqual([]);
    expect(bodies(w, to)).not.toMatch(/You continue the work of session/);
    await w.gw.command({ type: 'input', sessionKey: to, input: { inputId: 'in-next', content: [{ type: 'text', text: 'go on' }] }, mode: 'queue' }, ownerOf(w));
    await until(() => box.opened.some((o) => o.sessionKey === to));
    const o = box.opened.find((x) => x.sessionKey === to)!;
    expect(o.resume).toBe(oldNative);
    expect(o.run).toMatchObject({ provider: 'claude-code:~/.config/claude' });
    // The old conversation was not touched: its own native id stays its own.
    expect(w.gw.index.get(old)!.natives['@box-a/claude']).toBe(oldNative);
  });

  it('another harness kind, the same provider, an older executor, no conversation or resume: false start a new conversation with the brief, and say why #PL-13', async () => {
    const { w, old } = await start(FULL);
    const notResumed = async (opId: string, args: Record<string, unknown>, code: string) => {
      const r = await w.gw.continueSession({ sessionKey: old, opId, retire: true, ...args } as never, ownerOf(w));
      expect(r, opId).toMatchObject({ ok: true, value: { resumed: false, brief: { read: true }, ...(code ? { notResumed: { code } } : {}) } });
      const to = (r as { value: { sessionKey: string } }).value.sessionKey;
      await until(() => w.gw.hub.log.read(to, 0).some((e) => e.body.t === 'turn.started'));
      expect(bodies(w, to), opId).toMatch(/You continue the work of session/);
    };
    await notResumed('k1', { harness: 'cx', provider: 'codex:~/.codex' }, 'other_harness');
    await notResumed('k2', { provider: 'claude-code:~/.claude' }, 'same_provider');
    await notResumed('k3', { provider: 'claude-code:~/.config/claude', resume: false }, '');
    // No provider named: as before, a new conversation, no `notResumed`.
    const plain = await w.gw.continueSession({ sessionKey: old, opId: 'k4', model: 'id:opus-x' }, ownerOf(w));
    expect(plain).toMatchObject({ ok: true, value: { resumed: false } });
    expect((plain as { value: Record<string, unknown> }).value).not.toHaveProperty('notResumed');
    // An executor that does not carry transcripts: never resumed (it would find no conversation in the other home).
    const older = await start(['query', 'run.settings', 'run.provider', 'providers']);
    const r = await older.w.gw.continueSession({ sessionKey: older.old, opId: 'k5', provider: 'claude-code:~/.config/claude', retire: true }, ownerOf(older.w));
    expect(r).toMatchObject({ ok: true, value: { resumed: false, brief: { read: true }, notResumed: { code: 'executor_too_old' } } });
  });
});
