import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import type { ChannelModule, KernelContext, ModuleManifest } from '@agents-io/protocol';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { ChannelRegistry, ModuleRegistry, type HarnessInstance } from '@agents-io/kernel';
import { Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';
import { cleanups, daemon, tmp, until } from './helpers.js';

/*
 * The kernel seams the agent mailbox needs (docs/design/agent-mailbox §9.2, §9.4, §9.5), each
 * usable by any module or channel type: `KernelContext.causeOf`, the composition root's implicit
 * channel entries (`ChannelRegistryOptions.implicit`), and module tools on by default
 * (`ModuleToolDef.defaultOn`).
 */

/** A channel type `chat` whose adapters are FakeChannels, kept in `made`; tenantSafe as asked. */
function chatType(o: { tenantSafe?: boolean } = {}) {
  const made: { entry: Record<string, unknown>; adapter: FakeChannel }[] = [];
  const m: ChannelModule = {
    type: 'chat',
    ids: ['chat'],
    ...(o.tenantSafe ? { tenantSafe: true } : {}),
    entry: { mode: Type.Optional(Type.String()) },
    resolve: (e) => ({ ...e, mode: (e as { mode?: string }).mode ?? 'idle' }),
    create: (entry) => {
      const adapter = new FakeChannel('chat');
      made.push({ entry: entry as Record<string, unknown>, adapter });
      return { adapter };
    },
  };
  return { m, made };
}

const resolve = (raw: Record<string, unknown>, registry: ChannelRegistry, extra: Record<string, unknown> = {}) =>
  resolveConfig({ dataDir: '/data', ...raw }, { env: {}, baseDir: '/base', cwd: '/work', channelRegistry: registry, ...extra });

describe('implicit channel entries, given by the composition root (§9.4)', () => {
  it('an implicit entry runs when no entry of its type is written, is replaced by a written one, and is absent with channels: false #CF-4', async () => {
    const chat = chatType();
    const registry = new ChannelRegistry([chat.m], { implicit: { chat: { account: 'me' } } });
    expect(registry.implicitEntries()).toEqual([{ type: 'chat', account: 'me' }]);
    // None written: one with the account and every key at its default (the type's resolve ran).
    expect(resolve({}, registry).channels).toEqual([{ type: 'chat', account: 'me', mode: 'idle' }]);
    // A written entry of the type replaces it, whatever its account.
    expect(resolve({ channels: [{ type: 'chat', account: 'other', mode: 'on' }] }, registry).channels).toEqual([{ type: 'chat', account: 'other', mode: 'on' }]);
    // A config resolved without channels gets none.
    expect(resolve({}, registry, { channels: false }).channels).toEqual([]);
    // A tenant not trusted like the operator gets none of a type that is not tenantSafe (TN-3); a tenantSafe type's it gets.
    const tenant = (r: ChannelRegistry) => resolveConfig({ harnesses: { main: { use: 'remote', machine: 'laptop', target: 'claude-code' } } }, { env: {}, baseDir: '/srv/aio/tenants/carol', tenant: { name: 'carol', local: false }, channelRegistry: r }).channels;
    expect(tenant(registry)).toEqual([]);
    const safe = chatType({ tenantSafe: true });
    expect(tenant(new ChannelRegistry([safe.m], { implicit: { chat: { account: 'me' } } }))).toEqual([{ type: 'chat', account: 'me', mode: 'idle' }]);
    // Only a registered type may be implicit; the account is not optional.
    expect(() => new ChannelRegistry([chat.m], { implicit: { nope: { account: 'me' } } })).toThrow(/implicit: channel type "nope" is not registered/);
    expect(() => new ChannelRegistry([chat.m], { implicit: { chat: { account: '' } } })).toThrow(/needs a non-empty account/);

    // The gateway builds and runs it as any configured channel.
    const dir = tmp('aio-implicit-');
    mkdirSync(join(dir, 'work'), { recursive: true });
    const config = resolveConfig({ dataDir: dir, cwd: join(dir, 'work') }, { env: {}, baseDir: dir, cwd: dir, channelRegistry: registry });
    // An embedder's channelAdapter builds the written entries only: the implicit one is its type's.
    const asked: string[] = [];
    const gw = await Gateway.start({ config: { ...config, socketPath: join(dir, 'run', 'aio.sock') }, buildHarness: (i: HarnessInstance) => new InstanceHarness(i, new FakeHarness()), channelRegistry: registry, channelAdapter: (c) => void asked.push(c.type) as undefined, logger: () => {}, listen: false });
    cleanups.push(() => gw.stop());
    await until(() => gw.adminStatus().channels.find((c) => c.id === 'chat' && c.state === 'running'));
    expect(gw.adminStatus().channels.filter((c) => c.id === 'chat').map((c) => c.account)).toEqual(['me']);
    expect(chat.made.map((x) => x.entry)).toEqual([{ type: 'chat', account: 'me', mode: 'idle' }]);
    expect(asked).toEqual([]);
  });
});

describe('module tools on by default (§9.5)', () => {
  const mod: ModuleManifest = {
    id: 'letters',
    kind: 'feature',
    mcpTools: [
      { name: 'letters_send', description: 'Send a letter.', input: Type.Object({}), defaultOn: true },
      { name: 'letters_admin', description: 'Not on by default.', input: Type.Object({}) },
    ],
    setup: () => ({ tools: { letters_send: () => null, letters_admin: () => null } }),
  };
  const modules = new ModuleRegistry([mod]);
  const agents = (raw: Record<string, unknown>) => {
    const c = resolveConfig({ dataDir: '/data', ...raw }, { env: {}, baseDir: '/base', cwd: '/work', moduleRegistry: modules });
    return Object.fromEntries(Object.values(c.agents).map((a) => [a.name, { tools: a.tools, ...(a.toolNames ? { toolNames: a.toolNames } : {}) }]));
  };

  it('a defaultOn module tool is offered to an agent with tools unset and outputTools false, not with tools: false, and with a list only when named #CF-6', () => {
    // No agents: the default agent's tools are unset.
    expect(agents({})).toEqual({ default: { tools: true, toolNames: ['letters_send'] } });
    const harnesses = { harnesses: { h: { use: 'claude-code' } } };
    expect(
      agents({
        ...harnesses,
        agents: { unset: { harness: 'h' }, off: { harness: 'h', tools: false }, named: { harness: 'h', tools: ['send_message', 'letters_send'] }, other: { harness: 'h', tools: ['send_message'] }, all: { harness: 'h', tools: true } },
      }),
    ).toEqual({
      unset: { tools: true, toolNames: ['letters_send'] },
      off: { tools: false },
      named: { tools: true, toolNames: ['send_message', 'letters_send'] },
      other: { tools: true, toolNames: ['send_message'] },
      all: { tools: true },
    });
    // outputTools true: every tool for an agent with tools unset, as before.
    expect(agents({ outputTools: true })).toEqual({ default: { tools: true } });
    // With the module off (no registry has it), nothing changes: tools stay off.
    expect(Object.values(resolveConfig({ dataDir: '/data' }, { env: {}, baseDir: '/base', cwd: '/work', moduleRegistry: new ModuleRegistry([]) }).agents).map((a) => a.tools)).toEqual([false]);
    // The flag is a boolean or the module does not register.
    expect(() => new ModuleRegistry([{ ...mod, id: 'bad', mcpTools: [{ name: 'bad_tool', description: 'x', input: Type.Object({}), defaultOn: 'yes' as never }] }])).toThrow(/defaultOn are booleans/);
  });
});

describe('KernelContext.causeOf (§9.2)', () => {
  it('causeOf equals the cause the outbox gives that turn\'s send; undefined for a turn the lane does not know #EX-5', async () => {
    let k: KernelContext | undefined;
    const ended: { sessionKey: string; turnId: string }[] = [];
    const probe: ModuleManifest = {
      id: 'probe',
      kind: 'feature',
      needs: ['kernel:causeOf'],
      setup: (kernel) => {
        k = kernel;
        return { hooks: { onTurnCompleted: (a) => void ended.push(a) } };
      },
    };
    const w = await daemon({ moduleRegistry: new ModuleRegistry([probe]) });
    await w.chat.inject({ sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi' });
    const t = await until(() => ended[0]);
    const sent = await until(() => w.chat.sent.find((s) => s.op.cause));
    expect(sent.op.cause).toEqual({ hop: 1, chain: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(k!.causeOf(t.sessionKey, t.turnId)).toEqual(sent.op.cause);
    expect(k!.causeOf(t.sessionKey, 'turn_nope')).toBeUndefined();
    expect(k!.causeOf('no-such-session', t.turnId)).toBeUndefined();
  });
});
