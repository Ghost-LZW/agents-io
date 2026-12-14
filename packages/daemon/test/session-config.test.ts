import { describe, expect, it } from 'vitest';
import { ClientResultFrame, SessionConfig, SessionEvent as SessionEventSchema, errors, type HarnessCaps, type KernelContext, type ModuleManifest, type Origin, type SessionEvent } from '@agents-io/protocol';
import { FEATURES, ModuleRegistry } from '@agents-io/kernel';
import { fakeHarnessCaps, type FakeTurnScript } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { daemon, until, type World } from './helpers.js';

/*
 * Reading and changing a session's model and effort (feature `session.config`; INVARIANTS PL-3,
 * PL-4; docs/HOSTS.md §4.22): the `session.config` frame says what the next turn runs, and
 * `session.config.set`, `control` `set_model` / `set_effort`, `KernelContext.runConfig` and the
 * chat's `/model` go through one function: checked now, applied from the next turn (never inside
 * one), logged as `config.changed`; the caps say beforehand whether a change applies per turn, by
 * reopening the same native session, or not at all.
 */

const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const raw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'sonnet' } }, cx: { use: 'codex' } },
  presets: { fast: { harness: 'cc', model: 'haiku-x', effort: 'low' }, deep: { harness: 'cx', model: 'gpt-x', effort: 'high' } },
  agents: { coder: { harness: 'cc' } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

/** Binds its native session (as a real harness does), then echoes; waits on `gate` while it is set. */
function script(o: { gate?: { wait?: Promise<void> } } = {}): FakeTurnScript {
  return async (t) => {
    t.emit({ t: 'session.bound', nativeId: 'native-1' });
    if (o.gate?.wait) await o.gate.wait;
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  };
}

/** A harness whose probe says `caps` (what the adapter it stands in for would). */
const probing = (caps: Partial<HarnessCaps>) => ({ probe: async () => ({ version: '0.0.0', caps: { ...fakeHarnessCaps, ...caps } }) }) as never;

const settled = (w: World, key: string) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
const changes = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'config.changed');
const runs = (w: World, key: string) => w.gw.hub.log.read(key, 0).flatMap((e) => (e.body.t === 'turn.started' ? [e.body.run] : []));

async function frame(c: { exchange(f: Record<string, unknown>): Promise<ClientResultFrame> }, f: Record<string, unknown>): Promise<ClientResultFrame> {
  const r = await c.exchange(f);
  expect(errors(ClientResultFrame, { ...r, v: 1 })).toEqual([]);
  if (r.ok) expect(errors(SessionConfig, r.value)).toEqual([]);
  return r;
}

describe('session.config', () => {
  it('sets and clears the Claude gateway window as one session variable, including on resume #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    await c.input('s', 'first');
    await settled(w, 's');
    const set = (opId: string, contextWindow: number | null) => frame(c, { type: 'session.config.set', opId, sessionKey: 's', contextWindow });
    expect((await set('limit', 524288)).value).toMatchObject({ window: { override: 524288, applies: 'resume' } });
    expect((await frame(c, { type: 'session.config', sessionKey: 's' })).value).toMatchObject({ window: { override: 524288 } });
    await c.input('s', 'second');
    await until(() => runs(w, 's').length === 2);
    expect(w.harness.sessions.at(-1)?.startedRuns.at(-1)?.env).toEqual({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '524288' });
    await settled(w, 's');
    expect((await set('auto', null)).value).not.toHaveProperty('window.override');
    await c.input('s', 'third');
    await until(() => runs(w, 's').length === 3);
    expect(w.harness.sessions.at(-1)?.startedRuns.at(-1)?.env).toBeUndefined();
  });

  it('restores the inherited window on clear and keeps other session variables #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    const variable = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';
    expect((await c.exchange({ type: 'settings.defaults.set', scope: {}, kind: 'claude-code', in: 'env', key: variable, value: '200000' })).ok).toBe(true);
    const created = await c.exchange({ type: 'session.create', opId: 'create', env: { EXTRA: '1' }, input: { content: [{ type: 'text', text: 'first' }] } });
    expect(created.ok).toBe(true);
    const { sessionKey } = created.value as { sessionKey: string };
    await settled(w, sessionKey);
    const set = (opId: string, contextWindow: number | null) => frame(c, { type: 'session.config.set', opId, sessionKey, contextWindow });
    expect((await set('limit', 100000)).value).toMatchObject({ window: { override: 100000, inherited: 200000 } });
    const cleared = await set('clear', null);
    expect(cleared.value).toMatchObject({ window: { inherited: 200000 } });
    expect(cleared.value).not.toHaveProperty('window.override');
    await c.input(sessionKey, 'second');
    await until(() => runs(w, sessionKey).length === 2);
    expect(w.harness.sessions.at(-1)?.startedRuns.at(-1)?.env).toMatchObject({ [variable]: '200000', EXTRA: '1' });
  });

  it('checks window support on the harness selected by the same request #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    await c.input('s', 'first');
    await settled(w, 's');
    const r = await frame(c, { type: 'session.config.set', sessionKey: 's', opId: 'switch', model: 'preset:deep', contextWindow: 100000 });
    expect(r.error).toMatchObject({ code: 'unsupported', message: 'this harness does not accept a Claude Code context window' });
    expect(changes(w, 's')).toHaveLength(0);
  });

  it('says what the next turn runs (harness, model id, effort, mode, preset, the presets) and how a change applies; client.features lists session.config #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    expect(await c.features()).toContain('session.config');
    expect(FEATURES).toContain('session.config');
    await c.input('s', 'hi');
    await settled(w, 's');
    const r = await frame(c, { type: 'session.config', sessionKey: 's' });
    expect(r.value).toMatchObject({ model: 'sonnet', modelId: 'sonnet', effort: null, mode: 'default', preset: null, overridden: false, harness: { instance: 'cc', kind: 'claude-code', plan: false }, caps: { modelSwitch: 'turn' }, machine: 'local' });
    expect((r.value as SessionConfig).presets.map((p) => p.name)).toEqual(['fast', 'deep']);
    // What the next turn runs is what the frame said.
    const set = await frame(c, { type: 'session.config.set', opId: 'op-1', sessionKey: 's', model: 'id:opus-x', effort: 'high' });
    expect(set.value).toMatchObject({ model: 'opus-x', modelSource: 'id', modelId: 'opus-x', effort: 'high', overridden: true, applies: 'next_turn' });
    await c.input('s', 'again');
    await until(() => runs(w, 's').length === 2);
    expect(runs(w, 's')[1]).toMatchObject({ harness: 'cc', model: 'opus-x', effort: 'high' });
    // An unknown session is not found.
    expect(await frame(c, { type: 'session.config', sessionKey: 'nobody' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await frame(c, { type: 'session.config.set', opId: 'op-2', sessionKey: 'nobody', model: 'id:x' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('a change applies from the next turn, never inside one: the running turn keeps its model, a queued input takes the new one; config.changed is logged once and a subscriber sees it; the same opId again is the kept answer #PL-4', async () => {
    let release!: () => void;
    const gate: { wait?: Promise<void> } = { wait: new Promise<void>((r) => (release = r)) };
    const w = await daemon({ raw: raw(), script: script({ gate }) });
    const c = await w.client();
    await c.input('s', 'first');
    await until(() => runs(w, 's').length === 1);
    await c.input('s', 'queued');
    const sub = await c.subscribe({ sessionKey: 's', tier: 'card', fromSeq: 0 });
    const seen: SessionEvent[] = [];
    void (async () => {
      for await (const e of sub) seen.push(e);
    })();
    const f = { type: 'session.config.set', opId: 'op-run', sessionKey: 's', model: 'id:opus-x' };
    const r = await frame(c, f);
    expect(r).toMatchObject({ ok: true, opId: 'op-run', seq: expect.any(Number), value: { modelId: 'opus-x', applies: 'next_turn' } });
    gate.wait = undefined;
    release();
    await until(() => runs(w, 's').length === 2 && w.gw.sessions().find((s) => s.sessionKey === 's')?.state === 'idle');
    expect(runs(w, 's').map((x) => x?.model)).toEqual(['sonnet', 'opus-x']);
    // Logged once, valid, card tier: the subscriber saw it.
    const logged = changes(w, 's');
    expect(logged).toHaveLength(1);
    expect(errors(SessionEventSchema, logged[0])).toEqual([]);
    expect(logged[0]!.body).toEqual({ t: 'config.changed', model: 'opus-x', modelSource: 'id', modelId: 'opus-x', effort: null, mode: 'default', preset: null, applies: 'next_turn', by: 'me' });
    expect(logged[0]!.seq).toBe(r.seq);
    await until(() => seen.some((e) => e.body.t === 'config.changed'));
    await sub.close();
    // A retry: the kept answer, nothing done again.
    expect(await frame(c, f)).toMatchObject({ ok: true, replayed: true, value: { modelId: 'opus-x' } });
    expect(changes(w, 's')).toHaveLength(1);
    // A change that changes nothing (another op, a module setting the same each message): answered, nothing written.
    expect(await frame(c, { ...f, opId: 'op-same' })).toMatchObject({ ok: true, value: { modelId: 'opus-x', applies: 'next_turn' } });
    expect(changes(w, 's')).toHaveLength(1);
  });

  it('a harness that cannot switch says so in caps, and a change is refused unsupported; an effort outside the declared levels is effort_unknown; nothing is stored or logged #PL-4 #CL-1', async () => {
    const w = await daemon({ raw: raw(), script: script(), declares: probing({ switchModelMidSession: false, resume: false, switchEffortMidSession: false }) });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    expect(w.gw.sessionCaps('s')).toMatchObject({ modelSwitch: 'none', effortSwitch: 'none' });
    expect((await frame(c, { type: 'session.config', sessionKey: 's' })).value).toMatchObject({ caps: { modelSwitch: 'none', effortSwitch: 'none' } });
    expect(await frame(c, { type: 'session.config.set', opId: 'a', sessionKey: 's', model: 'id:opus-x' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(await frame(c, { type: 'session.config.set', opId: 'b', sessionKey: 's', effort: 'high' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(changes(w, 's')).toHaveLength(0);
    expect(w.gw.sessions().find((s) => s.sessionKey === 's')!.placement).not.toHaveProperty('model');

    const levels = await daemon({ raw: raw(), script: script(), declares: probing({ switchEffortMidSession: true, efforts: ['low', 'high'] }) });
    const c2 = await levels.client();
    await c2.input('s', 'hi');
    await settled(levels, 's');
    expect(levels.gw.sessionCaps('s')).toMatchObject({ modelSwitch: 'turn', effortSwitch: 'turn', efforts: ['low', 'high'] });
    expect(await frame(c2, { type: 'session.config.set', opId: 'c', sessionKey: 's', effort: 'max' })).toMatchObject({ ok: false, error: { code: 'effort_unknown', detail: { efforts: ['low', 'high'] } } });
    expect(await frame(c2, { type: 'session.config.set', opId: 'd', sessionKey: 's', effort: 'high' })).toMatchObject({ ok: true, value: { effort: 'high' } });
  });

  it('a name of another harness kind is refused model_other_harness on a session that has a native session; with newContext it runs on that kind from the next turn, a new native session under the same key #PL-4 #PL-3', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const no = await frame(c, { type: 'session.config.set', opId: 'x1', sessionKey: 's', model: 'preset:deep' });
    expect(no).toMatchObject({ ok: false, error: { code: 'model_other_harness', detail: { kind: 'codex', sessionKind: 'claude-code' } } });
    expect(changes(w, 's')).toHaveLength(0);
    const yes = await frame(c, { type: 'session.config.set', opId: 'x2', sessionKey: 's', model: 'preset:deep', newContext: true });
    expect(yes.value).toMatchObject({ model: 'deep', modelSource: 'preset', profile: 'deep', modelId: 'gpt-x', effort: 'high', preset: 'deep', harness: { instance: 'cx', kind: 'codex' }, applies: 'next_turn_new_context' });
    await c.input('s', 'on codex');
    await until(() => runs(w, 's').length === 2);
    expect(runs(w, 's')[1]).toMatchObject({ harness: 'cx', model: 'gpt-x', effort: 'high' });
    // A new native session: the codex instance's open resumes nothing.
    await settled(w, 's');
    expect(w.harness.sessions.at(-1)!.args.resume).toBeUndefined();
    // A name of the same kind needs no new context; an unknown one is refused now, not at the next turn.
    expect(await frame(c, { type: 'session.config.set', opId: 'x3', sessionKey: 's', model: 'nope' })).toMatchObject({ ok: false, error: { code: 'model_unknown' } });
  });

  it.each(['claude-code', 'codex'])('resumes the native conversation on another %s instance #PL-4', async (use) => {
    const w = await daemon({ raw: { ...raw(), harnesses: { ...raw().harnesses, cc: { use }, cc2: { use } } }, script: script(), declares: probing({ resume: true }) });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    expect(await frame(c, { type: 'session.config.set', opId: 'i1', sessionKey: 's', model: 'instance:cc2' })).toMatchObject({ ok: true, value: { applies: 'next_turn_reopen' } });
    await c.input('s', 'on cc2');
    await until(() => runs(w, 's').length === 2);
    await settled(w, 's');
    expect(w.harness.sessions.at(-1)!.args.resume).toBe('native-1');
    // cc has a native session of s: going back resumes it, no new context needed.
    expect(await frame(c, { type: 'session.config.set', opId: 'i3', sessionKey: 's', model: 'instance:cc' })).toMatchObject({ ok: true, value: { applies: 'next_turn_reopen' } });
  });

  it('refuses an instance known not to resume before changing the active configuration #PL-4', async () => {
    const w = await daemon({ raw: { ...raw(), harnesses: { ...raw().harnesses, cc2: { use: 'claude-code' } } }, script: script(), declares: probing({ resume: false }) });
    const c = await w.client();
    const other = await c.createSession({ model: 'instance:cc2' });
    await c.input(other.sessionKey, 'probe');
    await settled(w, other.sessionKey);
    await c.input('s', 'hi');
    await settled(w, 's');
    expect(await frame(c, { type: 'session.config.set', opId: 'refuse', sessionKey: 's', model: 'instance:cc2' })).toMatchObject({ ok: false, error: { code: 'resume_refused' } });
    expect(changes(w, 's')).toHaveLength(0);
  });

  it('until the next turn binds a preset\'s instance, its caps check a change and session.config says them #PL-4 #CL-1', async () => {
    const w = await daemon({ raw: raw(), script: script(), declares: probing({ switchEffortMidSession: true, efforts: ['low', 'high'] }) });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    // Not probed yet: nothing is claimed.
    expect(await frame(c, { type: 'session.config.set', opId: 'p0', sessionKey: 's', model: 'preset:deep', newContext: true })).toMatchObject({ ok: true, value: { harness: { instance: 'cx' }, caps: {} } });
    expect(await frame(c, { type: 'session.config.set', opId: 'p0b', sessionKey: 's', model: null, newContext: true })).toMatchObject({ ok: true });
    // Another session's lane probed cx: its caps check a change of s that runs on cx next.
    const t = await c.createSession({ model: 'preset:deep' });
    await c.input(t.sessionKey, 'hi');
    await settled(w, t.sessionKey);
    expect(await frame(c, { type: 'session.config.set', opId: 'p1', sessionKey: 's', model: 'preset:deep', newContext: true })).toMatchObject({ ok: true, value: { harness: { instance: 'cx' }, caps: { modelSwitch: 'turn', efforts: ['low', 'high'] } } });
    expect(await frame(c, { type: 'session.config.set', opId: 'p2', sessionKey: 's', effort: 'max' })).toMatchObject({ ok: false, error: { code: 'effort_unknown' } });
    expect((await frame(c, { type: 'session.config', sessionKey: 's' })).value).toMatchObject({ caps: { effortSwitch: 'turn', efforts: ['low', 'high'] } });
  });

  it('a harness that resumes but cannot switch in-process reopens the same native session for a new model: caps say reopen, the answer says next_turn_reopen, the next turn opens again with resume and one runtime_restart notice, no input lost #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script(), declares: probing({ switchModelMidSession: false, resume: true, switchEffortMidSession: false }) });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    expect(w.gw.sessionCaps('s')).toMatchObject({ modelSwitch: 'reopen' });
    const r = await frame(c, { type: 'session.config.set', opId: 'r1', sessionKey: 's', model: 'id:other-model' });
    expect(r.value).toMatchObject({ modelId: 'other-model', applies: 'next_turn_reopen' });
    await c.input('s', 'after');
    await until(() => w.gw.hub.log.read('s', 0).filter((e) => e.body.t === 'turn.completed').length === 2);
    expect(w.harness.sessions).toHaveLength(2);
    expect(w.harness.sessions[1]!.args.resume).toBe('native-1');
    expect(w.harness.sessions[1]!.args.run.model).toBe('other-model');
    const restarts = w.gw.hub.log.read('s', 0).filter((e) => e.body.t === 'notice' && e.body.code === 'runtime_restart');
    expect(restarts).toHaveLength(1);
    expect(runs(w, 's').map((x) => x?.model)).toEqual(['sonnet', 'other-model']);
    // The same model again opens nothing new.
    await c.input('s', 'same');
    await until(() => w.gw.hub.log.read('s', 0).filter((e) => e.body.t === 'turn.completed').length === 3);
    expect(w.harness.sessions).toHaveLength(2);

    // A harness that does not say about effort: an effort alone reopens too (effortSwitch reopen), and the answer says so.
    const e = await daemon({ raw: raw(), script: script(), declares: probing({ switchModelMidSession: false, resume: true }) });
    const ec = await e.client();
    await ec.input('s', 'hi');
    await settled(e, 's');
    expect(e.gw.sessionCaps('s')).toMatchObject({ modelSwitch: 'reopen', effortSwitch: 'reopen' });
    expect((await frame(ec, { type: 'session.config.set', opId: 'e1', sessionKey: 's', effort: 'high' })).value).toMatchObject({ effort: 'high', applies: 'next_turn_reopen' });
    await ec.input('s', 'after');
    await until(() => e.gw.hub.log.read('s', 0).filter((x) => x.body.t === 'turn.completed').length === 2);
    expect(e.harness.sessions).toHaveLength(2);
    expect(e.harness.sessions[1]!.args.run.effort).toBe('high');

    // One whose resumed open keeps the native session as it is (resumeAppliesRun false, Persona): never reopened, none.
    const p = await daemon({ raw: raw(), script: script(), declares: { ...(probing({ switchModelMidSession: false, resume: true, switchEffortMidSession: false }) as object), resumeAppliesRun: false } as never });
    const pc = await p.client();
    await pc.input('s', 'hi');
    await settled(p, 's');
    expect(p.gw.sessionCaps('s')).toMatchObject({ modelSwitch: 'none' });
    expect(await frame(pc, { type: 'session.config.set', opId: 'p1', sessionKey: 's', model: 'id:other-model' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
  });

  it('the chat /model and the frame give the same result for the same name; a bare name that is not listed is a model id in the chat (said so) and model_unknown on the frame; /plan writes config.changed by the owner #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w.gw.sessions().some((s) => s.sessionKey !== 's' && s.state === 'idle' && w.gw.hub.log.read(s.sessionKey, 0).some((e) => e.body.t === 'turn.completed')));
    const chatKey = w.gw.sessions()[0]!.sessionKey;
    await c.input('s', 'hi');
    await settled(w, 's');
    const say = async (text: string) => {
      const before = w.chat.sent.length;
      await w.chat.inject({ sender: alice, text });
      await until(() => w.chat.sent.length > before);
      const m = w.chat.sent.at(-1)!;
      return m.edits.at(-1)?.text ?? m.msg.text ?? '';
    };
    const pick = (v: unknown) => {
      const { model, modelSource, profile, modelId, effort, preset, harness } = v as SessionConfig;
      return { model, modelSource, profile, modelId, effort, preset, harness };
    };
    for (const name of ['fast', 'preset:fast', 'id:opus-x', 'instance:cc']) {
      const viaFrame = await frame(c, { type: 'session.config.set', opId: `f-${name}`, sessionKey: 's', model: name });
      expect(viaFrame.ok, name).toBe(true);
      const reply = await say(`/model ${name}`);
      expect(reply, name).not.toMatch(/^Not set/);
      expect(pick((await frame(c, { type: 'session.config', sessionKey: chatKey })).value), name).toEqual(pick(viaFrame.value));
    }
    // Not listed: the frame refuses it; the chat passes it as an id and says so.
    expect(await frame(c, { type: 'session.config.set', opId: 'f-unlisted', sessionKey: 's', model: 'gpt-y' })).toMatchObject({ ok: false, error: { code: 'model_unknown' } });
    expect(await say('/model gpt-y')).toBe('model gpt-y from the next turn (not a listed model name; passed to claude-code as its model id).');
    // Another kind: the chat says how to take it anyway.
    expect(await say('/model deep')).toMatch(/^Not set: deep runs on codex; this session runs claude-code.*\/model deep --new/);
    expect(await say('/model deep --new')).toBe('deep from the next turn, in a new codex conversation: cx (codex) · model gpt-x · effort high.');
    const last = changes(w, chatKey).at(-1)!;
    expect(last.body).toMatchObject({ t: 'config.changed', model: 'deep', modelSource: 'preset', applies: 'next_turn_new_context', by: 'fake:alice' });
    expect(await say('/plan on')).toBe('Plan mode on from the next turn.');
    expect(changes(w, chatKey).at(-1)!.body).toMatchObject({ mode: 'plan', by: 'fake:alice' });
    // Again: nothing changes, nothing logged.
    const n = changes(w, chatKey).length;
    await say('/plan on');
    expect(changes(w, chatKey)).toHaveLength(n);
  });

  it('control set_model / set_effort are answered by the same function (no longer unsupported); a host connection is limited by the agent\'s sessionParams.models as at create #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const r = await c.exchange({ type: 'command', command: { type: 'control', sessionKey: 's', op: 'set_model', arg: 'id:opus-x' } });
    expect(r).toMatchObject({ ok: true, value: { modelId: 'opus-x', applies: 'next_turn' } });
    expect(await c.exchange({ type: 'command', command: { type: 'control', sessionKey: 's', op: 'set_effort', arg: 'high' } })).toMatchObject({ ok: true, value: { effort: 'high' } });
    expect(changes(w, 's')).toHaveLength(2);
    // An unknown session: not_found, nothing written for it.
    expect(await c.exchange({ type: 'command', command: { type: 'control', sessionKey: 'nobody', op: 'set_model', arg: 'id:opus-x' } })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(w.gw.hub.log.head('nobody')).toBe(0);
    // Without the grant a host connection chooses no model or effort; clearing back to the agent's own needs none.
    const h = await w.host();
    expect(await h.exchange({ type: 'session.config.set', opId: 'h1', sessionKey: 's', model: 'id:opus-y' })).toMatchObject({ ok: false, error: { code: 'launch_not_allowed', detail: { fields: ['model'] } } });
    expect(await h.exchange({ type: 'session.config.set', opId: 'h2', sessionKey: 's', model: null })).toMatchObject({ ok: true, value: { model: 'sonnet', overridden: true } });

    const g = await daemon({ raw: { ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], models: ['id:opus-x', 'fast'] } } } }, script: script() });
    const gc = await g.client();
    await gc.input('s', 'hi');
    await settled(g, 's');
    const gh = await g.host();
    expect(await gh.exchange({ type: 'session.config.set', opId: 'g1', sessionKey: 's', model: 'id:opus-x' })).toMatchObject({ ok: true, value: { modelId: 'opus-x' } });
    expect(await gh.exchange({ type: 'session.config.set', opId: 'g2', sessionKey: 's', model: 'fast' })).toMatchObject({ ok: true, value: { preset: 'fast' } });
    expect(await gh.exchange({ type: 'session.config.set', opId: 'g3', sessionKey: 's', model: 'preset:fast' })).toMatchObject({ ok: false, error: { code: 'launch_not_allowed', detail: { model: 'preset:fast' } } });
    expect(changes(g, 's').at(-1)!.body).toMatchObject({ by: expect.stringMatching(/^host:/) });
  });

  it('a display\'s plugin acting as its own principal changes, while idle, the model and effort of a session it holds (every turn there is its own, and it created it or has had one) within the agent\'s grant; once anyone else (the owner) had a turn there, injecting another gives it back to nobody; it survives a restart #PL-4', async () => {
    let k!: KernelContext;
    const display: ModuleManifest<undefined> = { id: 'display', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
    const grant = { ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], models: ['id:opus-x', 'fast'] } } } };
    const moduleRegistry = new ModuleRegistry([...builtinModules.modules, display]);
    let w = await daemon({ raw: grant, script: script(), moduleRegistry });
    const as = (id: string, kind: Origin['kind'] = 'human'): Origin => ({ kind, principal: { id, labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' });
    const me = as('external:display');
    const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
    const peerInput = (key: string, id: string) => k.lanes.input(key, { inputId: id, origin: as('external:display', 'peer'), content: text('psst').content, replyRoute: null, channelContext: {} });
    const turns = (key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;
    // Created through session.create: its first turn ran (its own), it is idle.
    expect(await k.sessions.create({ opId: 'd-1', sessionKey: 'display:x', input: text('hi') }, me)).toMatchObject({ ok: true, value: { created: true } });
    await settled(w, 'display:x');
    expect(await k.runConfig.change('display:x', { model: 'id:opus-x' }, me)).toMatchObject({ ok: true, value: { modelId: 'opus-x', applies: 'next_turn' } });
    expect(await k.runConfig.change('display:x', { effort: 'high' }, me)).toMatchObject({ ok: true, value: { effort: 'high' } });
    expect(changes(w, 'display:x').slice(-2).map((e) => e.body)).toMatchObject([{ modelId: 'opus-x', by: 'external:display' }, { effort: 'high', by: 'external:display' }]);
    // Outside its grant: launch_not_allowed; another principal (not the owner): forbidden; nothing written.
    const n = changes(w, 'display:x').length;
    expect(await k.runConfig.change('display:x', { model: 'id:opus-y' }, me)).toMatchObject({ ok: false, code: 'launch_not_allowed', detail: { model: 'id:opus-y' } });
    expect(await k.runConfig.change('display:x', { model: 'fast' }, as('external:other'))).toMatchObject({ ok: false, code: 'forbidden', detail: { op: 'set_model' } });
    expect(await k.runConfig.change('display:x', { effort: 'low' }, as('external:other'))).toMatchObject({ ok: false, code: 'forbidden', detail: { op: 'set_effort' } });
    expect(changes(w, 'display:x')).toHaveLength(n);
    // Created without a first message: no turn yet, its creator holds it.
    expect(await k.sessions.create({ opId: 'd-2', sessionKey: 'display:w' }, me)).toMatchObject({ ok: true, value: { created: true } });
    expect(await k.runConfig.change('display:w', { model: 'fast' }, me)).toMatchObject({ ok: true, value: { preset: 'fast' } });
    // Opened with lanes.open: nobody holds it before a turn; with its own (peer) input it owns the only turn.
    await k.lanes.open('display:y', 'coder');
    expect(await k.runConfig.change('display:y', { model: 'fast' }, me)).toMatchObject({ ok: false, code: 'forbidden' });
    await peerInput('display:y', 'p-1');
    await settled(w, 'display:y');
    expect(w.gw.hub.log.read('display:y', 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ owner: 'external:display' });
    expect(await k.runConfig.change('display:y', { model: 'fast' }, me)).toMatchObject({ ok: true, value: { preset: 'fast' } });
    expect(await k.runConfig.change('display:y', { model: 'id:opus-x' }, as('external:other'))).toMatchObject({ ok: false, code: 'forbidden' });

    // Survives a restart: the place record keeps the creator, the log the turns.
    await w.stop();
    w = await daemon({ raw: grant, script: script(), moduleRegistry, dir: w.dir });
    expect(await k.runConfig.change('display:x', { effort: 'low' }, me)).toMatchObject({ ok: true, value: { effort: 'low' } });
    expect(await k.runConfig.change('display:w', { model: 'id:opus-x' }, me)).toMatchObject({ ok: true, value: { modelId: 'opus-x' } });
    expect(await k.runConfig.change('display:y', { model: 'id:opus-x' }, me)).toMatchObject({ ok: true, value: { modelId: 'opus-x' } });

    // The owner talks in a session the plugin created, and in one it opened: neither is held any more,
    // and the plugin's next input (the last turn its own again) does not give it back.
    const c = await w.client();
    for (const key of ['display:x', 'display:y']) {
      const before = turns(key);
      await c.input(key, 'mine now');
      await until(() => turns(key) === before + 1);
      expect(await k.runConfig.change(key, { model: 'fast' }, me)).toMatchObject({ ok: false, code: 'forbidden' });
      await peerInput(key, `p-${key}`);
      await until(() => turns(key) === before + 2);
      expect(w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.started').at(-1)!.body).toMatchObject({ owner: 'external:display' });
      expect(await k.runConfig.change(key, { model: 'fast' }, me)).toMatchObject({ ok: false, code: 'forbidden' });
    }
    // The owner's own chat: closed to the plugin, also after it slips an input in; the owner changes it.
    await c.input('s', 'hi');
    await settled(w, 's');
    await peerInput('s', 'p-s');
    await until(() => turns('s') === 2);
    expect(await k.runConfig.change('s', { model: 'id:opus-x' }, me)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await k.runConfig.change('s', { effort: 'high' }, me)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await c.exchange({ type: 'session.config.set', opId: 'o-1', sessionKey: 's', model: 'id:opus-x' })).toMatchObject({ ok: true, value: { modelId: 'opus-x' } });
    await w.stop();
  });

  it('a backend key gets forbidden; a create with a model writes config.changed with the session.placed #PL-4', async () => {
    const w = await daemon({ raw: { ...raw(), backends: { web: {} } }, script: script() });
    const { c: b } = await w.backend('web');
    expect(await b.exchange({ type: 'session.config', sessionKey: 's' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const c = await w.client();
    const created = await c.createSession({ model: 'preset:fast' });
    const logged = changes(w, created.sessionKey);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.body).toMatchObject({ model: 'fast', modelSource: 'preset', modelId: 'haiku-x', effort: 'low', applies: 'next_turn', by: 'me' });
  });

  it('aio model and aio effort: without a value what the next turn runs and the names there; with one the line saying when it applies; a refusal exits 65 with its code first #PL-4', async () => {
    const w = await daemon({ raw: raw(), script: script() });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const sock = ['--socket', w.config.socketPath, '--session', 's'];
    const show = await cli(['model', ...sock]);
    expect(show.code, show.err).toBe(0);
    expect(show.out.split('\n')[0]).toBe('model sonnet on cc (claude-code) · local · changes apply from the next turn');
    expect(show.out).toContain('preset:fast');
    const set = await cli(['model', ...sock, 'preset:fast']);
    expect(set.code, set.err).toBe(0);
    expect(set.out.trim()).toBe('model fast (haiku-x) from the next turn');
    const other = await cli(['model', ...sock, 'deep']);
    expect(other.code).toBe(65);
    expect(other.err).toMatch(/^model_other_harness: /);
    const fresh = await cli(['model', ...sock, 'deep', '--new-context']);
    expect(fresh.code, fresh.err).toBe(0);
    expect(fresh.out.trim()).toBe('model deep (gpt-x) from the next turn, in a new codex conversation');
    const unknown = await cli(['model', ...sock, 'nope']);
    expect(unknown.code).toBe(65);
    expect(unknown.err).toMatch(/^model_unknown: /);
    const effort = await cli(['effort', ...sock, 'medium']);
    expect(effort.code, effort.err).toBe(0);
    expect(effort.out.trim()).toBe('effort medium from the next turn');
    const json = await cli(['effort', ...sock, '--json']);
    expect(JSON.parse(json.out)).toMatchObject({ effort: 'medium', harness: { kind: 'codex' } });
    // Back to the agent's own is another kind again: it says so, and takes it with --new-context.
    expect((await cli(['model', ...sock, 'default'])).code).toBe(65);
    const back = await cli(['model', ...sock, 'default', '--new-context']);
    expect(back.code, back.err).toBe(0);
    // Its instance had a native session: it resumes that one.
    expect(back.out.trim()).toBe("model the agent's own from the next turn, restarting claude-code on the same conversation");
  });
});
