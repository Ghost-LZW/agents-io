import { describe, expect, it } from 'vitest';
import type { AppointedReplyArgs } from '@agents-io/protocol';
import { Hub, MemorySessionLog, Outbox, defaultPolicy } from '@agents-io/session';
import {
  HostTools,
  MemoryBlobStore,
  OPT_IN_TOOL_DEFS,
  OPT_IN_TOOL_NAMES,
  TOOL_NAMES,
  optInToolCatalog,
  toolCatalog,
} from '../src/index.js';

function makeTools(replyAppointedRequest?: (sessionKey: string, args: AppointedReplyArgs) => Promise<{ ok: true; action: 'answer' | 'pass_up'; sessionKey: string; requestId: string; settled?: boolean; escalated?: boolean }>) {
  const hub = new Hub(new MemorySessionLog());
  return new HostTools({
    hub,
    outbox: new Outbox({ hub }),
    policy: defaultPolicy({ owners: ['fake:alice'] }),
    turn: () => undefined,
    adapter: () => undefined,
    blobs: new MemoryBlobStore(),
    cwd: () => '/',
    ...(replyAppointedRequest ? { replyAppointedRequest } : {}),
  });
}

describe('opt-in reply_appointed_request host-mcp tool', () => {
  it('stays absent from default TOOL_NAMES and toolCatalog even when wired, preserving #CF-6 #RQ-8', () => {
    expect(OPT_IN_TOOL_NAMES).toEqual(['reply_appointed_request']);
    expect(OPT_IN_TOOL_DEFS.reply_appointed_request).toBeDefined();
    expect((TOOL_NAMES as readonly string[]).includes('reply_appointed_request')).toBe(false);

    const unwired = makeTools();
    expect(unwired.hasAppointedReply).toBe(false);
    expect(optInToolCatalog(unwired)).toEqual([]);

    const wired = makeTools(async () => ({ ok: true, action: 'pass_up', sessionKey: 's1', requestId: 'r1', escalated: true }));
    expect(wired.hasAppointedReply).toBe(true);
    expect(toolCatalog(wired).map((t) => t.name)).not.toContain('reply_appointed_request');
    expect(optInToolCatalog(wired).map((t) => t.name)).toEqual(['reply_appointed_request']);
  });

  it('validates arguments, rejects allow_session and native, and forwards valid replies to replyAppointedRequest #RQ-8 #CF-6', async () => {
    const calls: Array<{ sessionKey: string; args: AppointedReplyArgs }> = [];
    const tools = makeTools(async (sessionKey, args) => {
      calls.push({ sessionKey, args });
      return {
        ok: true,
        action: args.action,
        sessionKey: 's:worker',
        requestId: 'r1',
        ...(args.action === 'answer' ? { settled: true } : { escalated: true }),
      };
    });
    const binding = { sessionKey: 's:delegate', generation: 1 };

    const ansText = await tools.call(binding, 'reply_appointed_request', {
      review_token: 'rv_abc123',
      action: 'answer',
      decision: { kind: 'allow_once' },
      note: 'Scoped edit verified',
    });
    expect(JSON.parse(ansText)).toEqual({ ok: true, action: 'answer', sessionKey: 's:worker', requestId: 'r1', settled: true });
    expect(calls[0]).toEqual({
      sessionKey: 's:delegate',
      args: { reviewToken: 'rv_abc123', action: 'answer', decision: { kind: 'allow_once' }, note: 'Scoped edit verified' },
    });

    const passText = await tools.call(binding, 'reply_appointed_request', {
      review_token: 'rv_def456',
      action: 'pass_up',
      note: 'Unsure about impact',
    });
    expect(JSON.parse(passText)).toEqual({ ok: true, action: 'pass_up', sessionKey: 's:worker', requestId: 'r1', escalated: true });

    await expect(
      tools.call(binding, 'reply_appointed_request', {
        review_token: 'rv_x',
        action: 'answer',
        decision: { kind: 'allow_session' },
      }),
    ).rejects.toThrow(/decision_not_allowed/);

    await expect(
      tools.call(binding, 'reply_appointed_request', {
        review_token: 'rv_x',
        action: 'answer',
        decision: { kind: 'native', payload: {} },
      }),
    ).rejects.toThrow(/decision_not_allowed/);

    await expect(
      tools.call(binding, 'reply_appointed_request', {
        review_token: 'rv_x',
        action: 'pass_up',
        decision: { kind: 'allow_once' },
      }),
    ).rejects.toThrow(/must not be provided/);

    const unwired = makeTools();
    await expect(
      unwired.call(binding, 'reply_appointed_request', {
        review_token: 'rv_x',
        action: 'pass_up',
      }),
    ).rejects.toThrow(/not available/);
  });
});
