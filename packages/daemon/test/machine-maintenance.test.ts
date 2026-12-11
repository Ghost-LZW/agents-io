import { describe, expect, it } from 'vitest';
import type { IoItemRecord, PlacementMachine } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, type World } from './helpers.js';

/*
 * A machine's maintenance (`machine.state.set`, `aio machine down|up`): kept, listed with the machines, its event routed
 * by the IO rules (default `default:machine-maintenance`: the sessions it concerns and the owner), a use of the machine
 * refused with why and until, ended by `up` or once the machine is back after `until`, and the default rule pausable.
 */

async function asyncUntil<T>(fn: () => Promise<T | undefined | false>, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function connectSession(w: World, sessionKey: string): Promise<LocalClient> {
  const minted = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'default', machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token: minted.token });
  cleanups.push(() => client.close());
  return client;
}

const local = (ms: PlacementMachine[]) => ms.find((m) => m.name === 'local')!;
const machineItems = async (c: LocalClient, code: string): Promise<IoItemRecord[]> =>
  (await c.itemsList({})).items.filter((i) => i.code === code);

describe('machine maintenance (aio machine down | up)', () => {
  it('keeps a maintenance, lists it, routes it by the default rule to the sessions there and the owner, and refuses a use with why and until #IR-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.createSession({ sessionKey: 's:alpha' });
    await c.createSession({ sessionKey: 's:beta' });
    expect(local(await c.machines()).state).toBe('ready');
    expect((await c.features())).toEqual(expect.arrayContaining(['machine.state', 'io.rules.pause']));

    await expect(c.machineStateSet({ machine: 'nowhere', state: 'maintenance', why: 'x' })).rejects.toMatchObject({ code: 'machine_unknown' });
    await expect(c.machineStateSet({ machine: 'local', state: 'maintenance' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(c.machineStateSet({ machine: 'local', state: 'maintenance', why: 'x', until: Date.now() - 1000 })).rejects.toMatchObject({ code: 'bad_request' });

    const until = Date.now() + 3_600_000;
    const set = await c.machineStateSet({ machine: 'local', state: 'maintenance', why: 'kernel upgrade', until });
    expect(set).toMatchObject({ machine: 'local', state: 'maintenance', changed: true, maintenance: { why: 'kernel upgrade', until, by: 'owner' } });
    expect(local(await c.machines())).toMatchObject({ state: 'maintenance', connectionState: 'connected', maintenance: { why: 'kernel upgrade', until, by: 'owner' } });
    // The same again changes nothing and tells nobody again.
    expect(await c.machineStateSet({ machine: 'local', state: 'maintenance', why: 'kernel upgrade', until })).toMatchObject({ changed: false });

    // One item, decided by the default rule alone: the sessions on the machine, and the owner's inbox.
    const [item] = await asyncUntil(async () => {
      const got = await machineItems(c, 'machine.maintenance');
      return got.length > 0 && got.some((i) => i.destinations.some((d) => d.kind === 'inbox')) ? got : undefined;
    });
    expect(await machineItems(c, 'machine.maintenance')).toHaveLength(1);
    expect(item!.rules).toEqual(['default:machine-maintenance']);
    expect(item!.from).toMatchObject({ machine: 'local', sourceKind: 'machine', principal: 'owner' });
    expect(item!.summary).toContain('kernel upgrade');
    const agents = item!.destinations.flatMap((d) => (d.kind === 'agent' ? [d.sessionKey] : [])).sort();
    expect(agents).toEqual(['s:alpha', 's:beta']);
    const inbox = (await c.noticesRead({ all: true })).notices.filter((n) => n.block.event === 'notice' && n.block.code === 'machine.maintenance');
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.block.event === 'notice' && inbox[0]!.block.text).toBe(`local is in maintenance: kernel upgrade; expected back ${new Date(until).toISOString()} (set by owner)`);

    // A use of the machine: refused, saying why and until when.
    await expect(c.createSession({ sessionKey: 's:gamma', machine: 'local' })).rejects.toMatchObject({
      code: 'machine_away',
      message: expect.stringContaining(`kernel upgrade; expected back ${new Date(until).toISOString()}`),
    });

    // `aio machines` says it; `aio machine up` ends it, and the default rule tells nobody of the end.
    const listed = await cli(['machines', '--socket', w.config.socketPath]);
    expect(listed.out).toContain('maintenance (connected): kernel upgrade');
    const up = await cli(['machine', 'up', 'local', '--json', '--socket', w.config.socketPath]);
    expect(up.code).toBe(0);
    expect(JSON.parse(up.out)).toMatchObject({ machine: 'local', state: 'ready', changed: true });
    expect(local(await c.machines()).state).toBe('ready');
    expect(local(await c.machines()).maintenance).toBeUndefined();
    const ended = await asyncUntil(async () => (await machineItems(c, 'machine.ready'))[0]);
    expect(ended.rules).toEqual([]);
    expect(ended.destinations.filter((d) => d.kind !== 'nobody')).toEqual([]);
    await c.createSession({ sessionKey: 's:gamma', machine: 'local' });
  });

  it('an agent of the owner sets and ends it (named as who did); once its until passed and the machine is back it ends by itself #IR-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.createSession({ sessionKey: 's:alpha' });
    const agent = await connectSession(w, 's:alpha');
    const until = Date.now() + 60_000;
    expect(await agent.machineStateSet({ machine: 'local', state: 'maintenance', why: 'host reboot', until })).toMatchObject({
      state: 'maintenance',
      maintenance: { why: 'host reboot', by: 's:alpha' },
    });
    // Kept with who set it.
    expect(local(await c.machines()).maintenance).toMatchObject({ by: 's:alpha' });

    // Before until: kept. After it, with the machine connected: ended, as a `machine.ready` event.
    w.gw.sweepMaintenance(until - 1);
    expect(local(await c.machines()).state).toBe('maintenance');
    w.gw.sweepMaintenance(until + 1);
    expect(local(await c.machines()).state).toBe('ready');
    await asyncUntil(async () => (await machineItems(c, 'machine.ready'))[0]);

    // Set again and ended by the agent.
    await agent.machineStateSet({ machine: 'local', state: 'maintenance', why: 'again' });
    expect(await agent.machineStateSet({ machine: 'local', state: 'ready' })).toMatchObject({ changed: true });
    expect(local(await c.machines()).state).toBe('ready');
  });

  it('the default rule is listed, can be paused (then nobody is told) and resumed like any rule #IR-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.createSession({ sessionKey: 's:alpha' });
    const listed = (await c.rulesList({ includeAll: true })).rules.find((r) => r.id === 'default:machine-maintenance');
    expect(listed).toMatchObject({ source: 'default', enabled: true, label: 'Machine maintenance: affected sessions and the owner' });

    expect(await c.rulesSetEnabled('default:machine-maintenance', false)).toMatchObject({ changed: true, rule: { enabled: false } });
    expect((await c.rulesList({ includeAll: true })).rules.find((r) => r.id === 'default:machine-maintenance')).toMatchObject({ enabled: false });
    expect((await c.rulesList()).rules.map((r) => r.id)).not.toContain('default:machine-maintenance');

    await c.machineStateSet({ machine: 'local', state: 'maintenance', why: 'quiet one' });
    const item = await asyncUntil(async () => (await machineItems(c, 'machine.maintenance'))[0]);
    expect(item.rules).toEqual([]);
    expect(item.destinations.filter((d) => d.kind === 'agent' || d.kind === 'inbox')).toEqual([]);
    expect((await c.noticesRead({ all: true })).notices.filter((n) => n.block.event === 'notice' && n.block.code === 'machine.maintenance')).toEqual([]);

    expect(await c.rulesSetEnabled('default:machine-maintenance', true)).toMatchObject({ changed: true, rule: { enabled: true } });
    expect((await c.rulesList()).rules.map((r) => r.id)).toContain('default:machine-maintenance');
    // A default rule is still not removable.
    await expect(c.rulesRemove('default:machine-maintenance')).rejects.toMatchObject({ code: 'forbidden' });
  });
});
