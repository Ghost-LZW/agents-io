import { describe, expect, it } from 'vitest';
import { blankSessionKeyField } from '../../kernel/src/session-key-check.js';
import { legacySessions } from './legacy-sessions.js';
import { exitCodeFor } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon } from './helpers.js';

const raw = () => ({
  harnesses: { cc: { use: 'claude-code' } },
  agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [] } } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

/** The code and fields of a refusal, or 'accepted'. */
async function refusal(f: () => Promise<unknown>): Promise<{ code: string; message: string } | 'accepted'> {
  try {
    await f();
    return 'accepted';
  } catch (e) {
    return { code: (e as { code?: string }).code ?? 'error', message: (e as Error).message };
  }
}

describe('legacy session keys and new input', () => {
  it('names the field in a raw frame #SI-13', () => {
    expect(blankSessionKeyField({ type: 'session.archive', sessionKey: '' })).toBeUndefined();
    expect(blankSessionKeyField({ type: 'session.close', sessionKey: '  ' })).toBeUndefined();
    expect(blankSessionKeyField({ type: 'input', sessionKey: 'a' })).toBeUndefined();
    expect(blankSessionKeyField({ type: 'command', command: { type: 'input', sessionKey: '' } })).toBe('command.sessionKey');
    expect(blankSessionKeyField({ type: 'session.tell', target: ' ' })).toBe('target');
    expect(blankSessionKeyField({ type: 'session.read', target: { session: '' } })).toBeUndefined();
    expect(blankSessionKeyField({ type: 'session.retire', line: 'x' })).toBeUndefined();
  });

  it('returns CLI usage before connecting, even for a blank key late in a batch #SI-13', async () => {
    for (const key of ['', '\t \u3000']) {
      for (const args of [
        ['input', '--session', key, '--mode', 'steer', 'hello'], ['attach', `--session=${key}`], ['stop', '--session', key],
        ['new', '--by', key], ['tell', key, 'hello'], ['ask', 'valid', '--from', key, 'hello'], ['wait', '--waiter', key, 'valid'],
        ['listen', 'next', key], ['listen', 'add', key], ['listen', 'ls', '--session', key], ['acp', '--session', key],
        ['rules', 'test', '--session', key], ['role', 'clear', key], ['unarchive', 'valid', key],
      ]) {
        await expect(cli([...args, '--socket', '/no/such/socket']), args.join(' ')).rejects.toSatisfy((error: unknown) => exitCodeFor(error) === 2 && /blank/.test(String(error)));
      }
    }
  });

  it('rejects commands and nested keys before creation or module handoff #SI-13', async () => {
    const w = await daemon({ raw: raw() });
    const c = await w.client();
    for (const key of ['', ' \t\u3000']) {
      for (const frame of [
        { type: 'session.create', opId: 'create', sessionKey: key },
        { type: 'session.create', opId: 'create', dispatcher: { session: key } },
        { type: 'session.archive', sessionKey: key, keyEmpty: true },
        { type: 'session.close', sessionKey: key, keyEmpty: true },
        { type: 'session.ask', target: 'valid', waiter: { session: key } },
        { type: 'session.role.handover', to: key },
        { type: 'module.connect', module: 'acp-server', hello: { session: key } },
        { type: 'module.connect', module: 'example', hello: { op: 'create', sessionKey: key } },
        { type: 'watch.add', watch: { target: { sessionKey: key } } },
        { type: 'listen.add', children: ['valid', key] },
        { type: 'schedule.put', schedule: { target: { sessionKey: key } } },
        { type: 'bindings.put', table: { bindings: [{ session: { key } }] } },
        { type: 'rules.add', rule: { steps: [{ target: { sessionKey: key } }] } },
      ]) expect(await c.exchange(frame), frame.type).toMatchObject({ ok: false, error: { code: 'bad_request' } });
      for (const [name, f] of [
        ['input', () => c.input(key, 'hello', 'steer')],
        ['archive', () => c.archive(key)],
        ['close', () => c.closeSession(key)],
      ] as const) {
        const r = await refusal(f);
        expect(r, `${name} ${JSON.stringify(key)}`).not.toBe('accepted');
        if (r !== 'accepted') expect(r.code, name).toBe('bad_request');
      }
    }
    expect(w.gw.sessions().map((s) => s.sessionKey)).toEqual([]);
    expect(w.gw.hub.log.sessions()).toEqual([]);
  });

  it('validates session-token calls before defaulting a target or scheduling work #SI-13', async () => {
    const world = await daemon({ raw: raw() });
    const client = await world.client();
    await client.input('worker', 'hello');
    const { token } = world.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 'worker', agent: 'coder', machineId: null, bid: null });
    const context = { machineId: null };
    expect(await world.gw.handleSessionRpc(token, 'listen.add', { target: '  ' }, context)).toMatchObject({ ok: false, code: 'bad_request', detail: { fields: ['target'] } });
    expect(await world.gw.handleSessionRpc(token, 'schedule.put', { schedule: { target: { sessionKey: '' } } }, context)).toMatchObject({ ok: false, code: 'bad_request', detail: { fields: ['schedule.target.sessionKey'] } });
    expect(world.gw.sessions().map((session) => session.sessionKey)).toEqual(['worker']);
  });

  it('xm-hub sessions.list includes legacy blank keys alongside ordinary sessions #SI-13 #PL-11', async () => {
    const { world, keys, kernel } = await legacySessions();
    const rows = kernel.sessions.list().map(({ sessionKey }) => ({
      id: sessionKey, agent: kernel.sessions.agentOf(sessionKey), placement: kernel.placement.of(sessionKey),
      known: kernel.sessions.known(sessionKey), head: kernel.head(sessionKey),
    }));
    expect(rows.map((row) => row.id).sort()).toEqual(keys);
    expect(rows.every((row) => row.known && row.head === 1)).toBe(true);
    const client = await world.client();
    const socket = ['--socket', world.config.socketPath];
    const report = await cli(['doctor', ...socket]);
    for (const key of keys.slice(0, 2)) {
      expect(report.out).toContain(`aio archive '${key}'`);
      expect(kernel.events(key)).toHaveLength(1);
      expect((await cli(['wait', 'list', '--child', key, ...socket, '--json'])).code).toBe(0);
      expect((await cli(['listen', 'ls', key, ...socket, '--json'])).code).toBe(0);
      expect((await cli(['info', key, ...socket, '--json'])).code).toBe(0);
      expect((await cli(['session', 'read', key, ...socket, '--json'])).code).toBe(0);
      expect((await client.sessionHistory(key)).events).toHaveLength(1);
      expect(await refusal(() => client.input(key, 'hello'))).toMatchObject({ code: 'bad_request' });
      expect(await refusal(() => client.closeSession(key))).toMatchObject({ code: 'unsupported' });
      expect((await cli(['archive', key, ...socket])).code).toBe(0);
    }
    expect((await client.sessions()).map((row) => row.sessionKey)).toEqual(['valid']);
  });

  it('doctor lists archived legacy keys without touching their logs #SI-13 #PL-11', async () => {
    const world = await daemon({ raw: raw() });
    const args = ['doctor', '--socket', world.config.socketPath, '--json'];
    expect((await cli(args)).code).toBe(0);
    const log = world.gw.hub.log;
    const keys = ['', '  ', 'valid'];
    for (const key of keys) log.append(key, {
      ts: Date.now(), harness: 'cc', level: 'primary', audience: 'status', durability: 'durable',
      body: { t: 'session.archived', archived: true, by: 'me' },
    });
    const before = keys.map((key) => log.read(key, 0));
    const result = await cli(args);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ invalidSessionKeys: ['', '  '] });
    expect(keys.map((key) => log.read(key, 0))).toEqual(before);
  });
});
