import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { ClientFeatures, METHODS, type KernelContext, type ModuleManifest, type Origin } from '@agents-io/protocol';
import { ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { daemon } from './helpers.js';

const owner: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', by: { user: 'alice' } };
const peer: Origin = { kind: 'peer', principal: { id: 'external:display', labels: [] }, evidence: 'shared_secret', via: 'module:display', adapter: 'display' };

async function withModule() {
  let ctx!: KernelContext;
  const probe: ModuleManifest<Record<string, unknown>> = {
    id: 'methods-probe',
    kind: 'feature',
    config: {
      section: 'methodsProbe',
      defaultEnabled: true,
      schema: { ownerBy: Type.Optional(Type.Array(Type.Object({ user: Type.Optional(Type.String()) }))) },
      resolve: (raw) => raw as Record<string, unknown>,
    },
    setup(k) {
      ctx = k;
      return {};
    },
  };
  const registry = new ModuleRegistry([...builtinModules.modules.map((m) => m.manifest), probe]);
  const w = await daemon({ raw: { methodsProbe: { ownerBy: [{ user: 'alice' }] } }, moduleRegistry: registry });
  return { w, ctx };
}

describe('the method catalog', () => {
  it('client.features publishes the catalog; a module reads it and calls any method as an origin through the client wire\'s checks #CL-1 #ID-10', async () => {
    const { w, ctx } = await withModule();
    const c = await w.client();
    expect(await c.methods()).toEqual(METHODS);
    const raw = await c.exchange({ type: 'client.features' });
    expect(raw).toMatchObject({ ok: true });
    expect(Value.Check(ClientFeatures, (raw as { value: unknown }).value)).toBe(true);

    expect(ctx.methods!()).toEqual(METHODS);
    expect(await ctx.call!('no.such', {}, peer)).toMatchObject({ ok: false, code: 'unknown_method' });
    expect(await ctx.call!('command', {}, owner)).toMatchObject({ ok: false, code: 'unknown_method' });
    // The schema is the wire's: a missing field is invalid_frame, before any handler.
    expect(await ctx.call!('session.files', {}, peer)).toMatchObject({ ok: false, code: 'invalid_frame' });
    // An owner method is for the owner: a peer is refused, the owner (ownerBy) answered.
    expect(await ctx.call!('sessions', {}, peer)).toMatchObject({ ok: false, code: 'forbidden' });
    const listed = await ctx.call!('sessions', {}, owner);
    expect(listed.ok && Array.isArray(listed.value)).toBe(true);
    expect(await ctx.call!('rules.list', {}, owner)).toMatchObject({ ok: true });
    // A client method answers a peer, the kernel deciding by its origin.
    const feats = await ctx.call!('client.features', {}, peer);
    expect(feats).toMatchObject({ ok: true });
    expect((feats as { value: { methods: unknown } }).value.methods).toEqual(METHODS);
    expect(await ctx.call!('sessions.past', {}, peer)).toMatchObject({ ok: true });
    // The origin is checked as for every view: never an owner through a link, never a peer carrying the owner label.
    expect(await ctx.call!('sessions', {}, { ...owner, by: { user: 'alice', via: 'link:far' } } as Origin)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await ctx.call!('sessions.past', {}, { ...peer, principal: { id: 'fake:alice', labels: ['owner'] } })).toMatchObject({ ok: false, code: 'forbidden' });
    // An owner method's answer is the kernel's: refused before it for a peer.
    expect(await ctx.call!('session.adopt', { ref: 'x' }, peer)).toMatchObject({ ok: false, code: 'forbidden' });
  });
});
