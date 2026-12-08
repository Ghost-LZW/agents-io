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
  type AnswerRequestArgs,
  type AnswerRequestResult,
} from '../src/index.js';

function makeTools(opts: {
  answerRequest?: (sessionKey: string, args: AnswerRequestArgs) => Promise<AnswerRequestResult>;
  replyAppointedRequest?: (sessionKey: string, args: AppointedReplyArgs) => Promise<{ ok: true; action: 'answer' | 'pass_up'; sessionKey: string; requestId: string; settled?: boolean; escalated?: boolean }>;
} = {}) {
  const hub = new Hub(new MemorySessionLog());
  return new HostTools({
    hub,
    outbox: new Outbox({ hub }),
    policy: defaultPolicy({ owners: ['fake:alice'] }),
    turn: () => undefined,
    adapter: () => undefined,
    blobs: new MemoryBlobStore(),
    cwd: () => '/',
    ...(opts.answerRequest ? { answerRequest: opts.answerRequest } : {}),
    ...(opts.replyAppointedRequest ? { replyAppointedRequest: opts.replyAppointedRequest } : {}),
  });
}

describe('opt-in answer_request & reply_appointed_request host-mcp tools', () => {
  it('both opt-in tools stay absent from default TOOL_NAMES and toolCatalog even when wired, preserving #CF-6 #RQ-8 #IR-3 #IR-5', () => {
    expect(OPT_IN_TOOL_NAMES).toEqual(['answer_request', 'reply_appointed_request']);
    expect(OPT_IN_TOOL_DEFS.answer_request).toBeDefined();
    expect(OPT_IN_TOOL_DEFS.reply_appointed_request).toBeDefined();
    expect((TOOL_NAMES as readonly string[]).includes('answer_request')).toBe(false);
    expect((TOOL_NAMES as readonly string[]).includes('reply_appointed_request')).toBe(false);

    const unwired = makeTools();
    expect(unwired.hasAnswerRequest).toBe(false);
    expect(unwired.hasAppointedReply).toBe(false);
    expect(optInToolCatalog(unwired)).toEqual([]);

    const answerOnly = makeTools({
      answerRequest: async () => ({ ok: true, action: 'pass_on', sessionKey: 's1', requestId: 'r1', escalated: true }),
    });
    expect(answerOnly.hasAnswerRequest).toBe(true);
    expect(answerOnly.hasAppointedReply).toBe(false);
    expect(toolCatalog(answerOnly).map((t) => t.name)).not.toContain('answer_request');
    expect(optInToolCatalog(answerOnly).map((t) => t.name)).toEqual(['answer_request']);

    const bothWired = makeTools({
      answerRequest: async () => ({ ok: true, action: 'answer', sessionKey: 's1', requestId: 'r1', settled: true }),
      replyAppointedRequest: async () => ({ ok: true, action: 'pass_up', sessionKey: 's1', requestId: 'r1', escalated: true }),
    });
    expect(bothWired.hasAnswerRequest).toBe(true);
    expect(bothWired.hasAppointedReply).toBe(true);
    expect(toolCatalog(bothWired).map((t) => t.name)).not.toContain('answer_request');
    expect(toolCatalog(bothWired).map((t) => t.name)).not.toContain('reply_appointed_request');
    expect(optInToolCatalog(bothWired).map((t) => t.name)).toEqual(['answer_request', 'reply_appointed_request']);
  });

  it('answer_request validates arguments, defaults action to answer, rejects allow_session/native, and forwards to answerRequest #IR-3 #RQ-8 #CF-6', async () => {
    const calls: Array<{ sessionKey: string; args: AnswerRequestArgs }> = [];
    const tools = makeTools({
      answerRequest: async (sessionKey, args) => {
        calls.push({ sessionKey, args });
        return {
          ok: true,
          action: args.action === 'pass_on' ? 'pass_up' : 'answer',
          sessionKey: args.sessionKey,
          requestId: args.requestId,
          ...(args.action === 'answer' ? { settled: true } : { escalated: true }),
        };
      },
    });
    const binding = { sessionKey: 's:helper', generation: 1 };

    // Default action ('answer') when omitted
    const ansText = await tools.call(binding, 'answer_request', {
      session_key: 's:worker',
      request_id: 'r1',
      decision: { kind: 'allow_once' },
      note: 'Scoped edit verified',
    });
    expect(JSON.parse(ansText)).toEqual({ ok: true, action: 'answer', sessionKey: 's:worker', requestId: 'r1', settled: true });
    expect(calls[0]).toEqual({
      sessionKey: 's:helper',
      args: { sessionKey: 's:worker', requestId: 'r1', action: 'answer', decision: { kind: 'allow_once' }, note: 'Scoped edit verified' },
    });

    // Explicit action 'pass_on'
    const passText = await tools.call(binding, 'answer_request', {
      session_key: 's:worker',
      request_id: 'r2',
      action: 'pass_on',
      note: 'Needs owner confirmation',
    });
    expect(JSON.parse(passText)).toEqual({ ok: true, action: 'pass_up', sessionKey: 's:worker', requestId: 'r2', escalated: true });
    expect(calls[1]).toEqual({
      sessionKey: 's:helper',
      args: { sessionKey: 's:worker', requestId: 'r2', action: 'pass_on', note: 'Needs owner confirmation' },
    });

    // Refuses allow_session & native & invalid pass_on+decision
    await expect(
      tools.call(binding, 'answer_request', {
        session_key: 's:worker',
        request_id: 'r3',
        action: 'answer',
        decision: { kind: 'allow_session' },
      }),
    ).rejects.toThrow(/decision_not_allowed/);

    await expect(
      tools.call(binding, 'answer_request', {
        session_key: 's:worker',
        request_id: 'r3',
        action: 'answer',
        decision: { kind: 'native', payload: {} },
      }),
    ).rejects.toThrow(/decision_not_allowed/);

    await expect(
      tools.call(binding, 'answer_request', {
        session_key: 's:worker',
        request_id: 'r3',
        action: 'pass_on',
        decision: { kind: 'allow_once' },
      }),
    ).rejects.toThrow(/must not be provided/);

    const unwired = makeTools();
    await expect(
      unwired.call(binding, 'answer_request', {
        session_key: 's:worker',
        request_id: 'r1',
        action: 'pass_on',
      }),
    ).rejects.toThrow(/not available/);
  });

  it('deprecated reply_appointed_request validates arguments, rejects allow_session and native, and forwards valid replies #IR-5 #RQ-8 #CF-6', async () => {
    const calls: Array<{ sessionKey: string; args: AppointedReplyArgs }> = [];
    const tools = makeTools({
      replyAppointedRequest: async (sessionKey, args) => {
        calls.push({ sessionKey, args });
        return {
          ok: true,
          action: args.action,
          sessionKey: 's:worker',
          requestId: 'r1',
          ...(args.action === 'answer' ? { settled: true } : { escalated: true }),
        };
      },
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
