import { describe, expect, it } from 'vitest';
import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { CLIENT_FRAME_TYPES, CLIENT_KEY_SCOPES, CONNECTION_FRAME_TYPES, ClientFeatures, ClientFrame, HOST_REQUEST_FRAME_TYPES, IoItemDestination, METHODS, MethodEntry, PROTOCOL_VERSION, methodEntry } from '../src/index.js';

/** The `type` literals a frame union accepts (unions nest: `session.info` takes two shapes). */
function frameTypes(s: TSchema): string[] {
  const any = (s as { anyOf?: TSchema[] }).anyOf;
  if (any) return any.flatMap(frameTypes);
  const t = (s as { properties?: { type?: { const?: unknown } } }).properties?.type?.const;
  return typeof t === 'string' ? [t] : [];
}

describe('the method catalog', () => {
  it('validates explicit tell metadata and paged read-only summaries on the client wire #RF-24 #CL-1', () => {
    const frame = { v: PROTOCOL_VERSION, id: 'id-1', target: 's:reader' };
    const tell = { ...frame, type: 'session.tell', line: 'progress', topic: 'task-1' };
    for (const urgent of [true, false]) expect(Value.Check(ClientFrame, { ...tell, urgent })).toBe(true);
    expect(Value.Check(ClientFrame, { ...tell, urgent: 'false' })).toBe(false);
    for (const topic of ['', '  ', 'a\nb', 't'.repeat(257)]) expect(Value.Check(ClientFrame, { ...tell, topic })).toBe(false);
    const read = { ...frame, type: 'listen.summary', topic: 'task-1', cursor: '20', limit: 100 };
    expect(methodEntry(read.type)?.access).toBe('read');
    expect(Value.Check(ClientFrame, read)).toBe(true);
    expect(Value.Check(ClientFrame, { ...read, latest: true, cursor: 'b20' })).toBe(true);
    expect(Value.Check(ClientFrame, { ...read, latest: false })).toBe(false);
    expect(Value.Check(ClientFrame, { ...read, limit: 101 })).toBe(false);
    expect(Value.Check(ClientFrame, { ...read, cursor: '-1' })).toBe(false);
    const destination = { kind: 'agent', sessionKey: frame.target, outcome: 'delivered' };
    expect(Value.Check(IoItemDestination, destination)).toBe(true);
    for (const mode of ['wake', 'pull', 'listen', 'quiet']) expect(Value.Check(IoItemDestination, { ...destination, mode })).toBe(true);
    expect(Value.Check(IoItemDestination, { ...destination, mode: 'inferred' })).toBe(false);
  });

  it('is every client frame but the connection frames, once each, and each entry is valid #CL-1 #CK-2', () => {
    const names = METHODS.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of CONNECTION_FRAME_TYPES) expect(names).not.toContain(t);
    expect(new Set(CLIENT_FRAME_TYPES)).toEqual(new Set(frameTypes(ClientFrame)));
    expect(CLIENT_FRAME_TYPES.length).toBe(new Set(CLIENT_FRAME_TYPES).size);
    const host = new Set<string>(HOST_REQUEST_FRAME_TYPES);
    for (const m of METHODS) {
      expect(Value.Check(MethodEntry, m), m.name).toBe(true);
      expect(host.has(m.name), m.name).toBe(false);
      if ('scope' in m) expect(CLIENT_KEY_SCOPES as readonly string[]).toContain(m.scope);
      expect(methodEntry(m.name)).toBe(m);
    }
    expect(methodEntry('command')).toBeUndefined();
    expect(methodEntry('nope')).toBeUndefined();
  });

  it('is what client.features publishes #CL-1', () => {
    expect(Value.Check(ClientFeatures, { features: [], methods: METHODS })).toBe(true);
    expect(Value.Check(ClientFeatures, { features: ['x'] })).toBe(true);
  });
});
