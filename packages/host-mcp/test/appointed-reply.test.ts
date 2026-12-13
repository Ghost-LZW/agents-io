import { describe, expect, it } from 'vitest';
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
  });
}

describe('opt-in answer_request host-mcp tool', () => {
  it('answer_request is the one opt-in answering tool (the token alias reply_appointed_request is gone, decision 86) and stays absent from default TOOL_NAMES and toolCatalog even when wired #CF-6 #RQ-8 #IR-3', async () => {
    expect(OPT_IN_TOOL_NAMES).toEqual(['answer_request']);
    expect(OPT_IN_TOOL_DEFS.answer_request).toBeDefined();
    expect((TOOL_NAMES as readonly string[]).includes('answer_request')).toBe(false);
    expect((TOOL_NAMES as readonly string[]).includes('reply_appointed_request')).toBe(false);

    const unwired = makeTools();
    expect(unwired.hasAnswerRequest).toBe(false);
    expect(optInToolCatalog(unwired)).toEqual([]);

    const answerOnly = makeTools({
      answerRequest: async () => ({ ok: true, action: 'pass_on', sessionKey: 's1', requestId: 'r1', escalated: true }),
    });
    expect(answerOnly.hasAnswerRequest).toBe(true);
    expect(toolCatalog(answerOnly).map((t) => t.name)).not.toContain('answer_request');
    expect(optInToolCatalog(answerOnly).map((t) => t.name)).toEqual(['answer_request']);
    await expect(
      answerOnly.call({ sessionKey: 's:delegate', generation: 1 }, 'reply_appointed_request', { review_token: 'rv_x', action: 'pass_up' }),
    ).rejects.toThrow();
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
      turn_id: 'turn-2',
      action: 'pass_on',
      note: 'Needs owner confirmation',
    });
    expect(JSON.parse(passText)).toEqual({ ok: true, action: 'pass_up', sessionKey: 's:worker', requestId: 'r2', escalated: true });
    expect(calls[1]).toEqual({
      sessionKey: 's:helper',
      args: { sessionKey: 's:worker', requestId: 'r2', turnId: 'turn-2', action: 'pass_on', note: 'Needs owner confirmation' },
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
});
