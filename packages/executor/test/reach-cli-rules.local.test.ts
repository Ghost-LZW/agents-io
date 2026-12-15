import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXEC_HOST_FEATURES, FrameDecoder, PROTOCOL_VERSION, encodeFrame } from '@agents-io/protocol';
import { REACH_CLI_COMMANDS, runReachCli } from '../src/reach-cli.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function runReach(argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  try {
    const code = await runReachCli(argv, env);
    return { code, out: out.join(''), err: err.join('') };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

interface StubCall {
  type: string;
  body: Record<string, unknown>;
}

async function startReachStub(
  handler: (type: string, body: Record<string, unknown>) => { ok: true; value: unknown } | { ok: false; code: string; message: string; retryable?: boolean },
) {
  const dir = mkdtempSync(join(tmpdir(), 'aio-reach-rules-'));
  const sock = join(dir, 'reach.sock');
  const calls: StubCall[] = [];
  const server: Server = createServer((conn) => {
    const dec = new FrameDecoder();
    conn.on('data', (chunk) => {
      for (const raw of dec.push(chunk)) {
        if (!raw || typeof raw !== 'object') continue;
        const { v: _v, id, type, ...body } = raw as Record<string, unknown>;
        if (typeof id !== 'string' || typeof type !== 'string') continue;
        if (type === 'session.hello') {
          conn.write(
            encodeFrame({
              v: PROTOCOL_VERSION,
              type: 'result',
              id,
              ok: true,
              value: { session: 'worker:1', agent: 'worker', machine: 'box', scope: 'session', isolated: false },
            }),
          );
          continue;
        }
        calls.push({ type, body });
        const ans = handler(type, body);
        if (ans.ok) {
          conn.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: ans.value }));
        } else {
          conn.write(
            encodeFrame({
              v: PROTOCOL_VERSION,
              type: 'result',
              id,
              ok: false,
              error: { code: ans.code, message: ans.message, retryable: ans.retryable ?? false },
            }),
          );
        }
      }
    });
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(sock, () => {
      server.off('error', fail);
      ok();
    });
  });
  cleanups.push(async () => {
    await new Promise<void>((ok) => server.close(() => ok()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { sock, calls, env: { AIO_SOCKET: sock, AIO_SESSION_PASS: 'aios_h1_tok' } };
}

describe('executor reach-cli aio rules and aio tell owner', () => {
  it('routes aio rules list|add|remove|test over the executor reach socket with exact exit codes and advertises agent.rpc.rules #IR-6', async () => {
    expect(REACH_CLI_COMMANDS.has('rules')).toBe(true);
    expect(EXEC_HOST_FEATURES.agentRpcRules).toBe('agent.rpc.rules');

    const { calls, env } = await startReachStub((type, body) => {
      if (type === 'rules.add') {
        const draft = body.rule as Record<string, unknown>;
        if (draft.id === 'over-limit') return { ok: false, code: 'limit', message: 'limit reached' };
        if (draft.id === 'forbid-me') return { ok: false, code: 'forbidden', message: 'not allowed' };
        return {
          ok: true,
          value: {
            rule: {
              id: 'session:12345678:q-10s',
              enabled: true,
              priority: 0,
              on: ['question'],
              when: { sessions: ['worker:1'] },
              steps: [{ after: 10_000, target: { kind: 'channel', channel: 'chat-a' }, standing: 'answer' }],
              source: 'session',
              createdBy: 'session:worker:1',
              createdAt: 1000,
            },
          },
        };
      }
      if (type === 'rules.list') {
        return {
          ok: true,
          value: {
            rules: [
              {
                id: 'session:12345678:q-10s',
                enabled: true,
                priority: 0,
                on: ['question'],
                when: { sessions: ['worker:1'] },
                steps: [{ after: 10_000, target: { kind: 'channel', channel: 'chat-a' }, standing: 'answer' }],
                source: 'session',
                createdBy: 'session:worker:1',
                createdAt: 1000,
              },
            ],
          },
        };
      }
      if (type === 'rules.test') {
        return {
          ok: true,
          value: {
            matched: [{ ruleId: 'session:12345678:q-10s', source: 'session', priority: 0, specificity: 10_000 }],
            plan: {
              ownerEligible: true,
              inbox: false,
              agentAnswerSteps: [],
              agentObserveSteps: [],
              channelSteps: [
                {
                  ruleId: 'session:12345678:q-10s',
                  ruleSource: 'session',
                  stepIndex: 0,
                  stepKey: 'step:session:12345678:q-10s:0',
                  afterMs: 10_000,
                  target: { kind: 'channel', channel: 'chat-a' },
                  standing: 'answer',
                },
              ],
              steps: [
                {
                  ruleId: 'session:12345678:q-10s',
                  ruleSource: 'session',
                  stepIndex: 0,
                  stepKey: 'step:session:12345678:q-10s:0',
                  afterMs: 10_000,
                  target: { kind: 'channel', channel: 'chat-a' },
                  standing: 'answer',
                },
              ],
              skipped: [],
              allowsHeadlessUpgrade: false,
            },
          },
        };
      }
      if (type === 'rules.remove') {
        if (body.ruleId === 'owner-chat') return { ok: false, code: 'forbidden', message: 'not yours' };
        return { ok: true, value: { removed: body.ruleId === 'session:12345678:q-10s' } };
      }
      return { ok: false, code: 'unsupported', message: type };
    });

    const added = await runReach(['rules', 'add', '--id', 'q-10s', '--on', 'question', '--channel', 'chat-a', '--after', '10s', '--json'], env);
    expect(added.code, added.err).toBe(0);
    expect(calls[0]).toMatchObject({
      type: 'rules.add',
      body: {
        rule: {
          id: 'q-10s',
          on: ['question'],
          steps: [{ after: 10_000, target: { kind: 'channel', channel: 'chat-a' } }],
        },
      },
    });

    const listed = await runReach(['rules', 'list'], env);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain('session:12345678:q-10s');
    expect(listed.out).toContain('by:session:worker:1');

    const tested = await runReach(['rules', 'test', '--event', 'question', '--req-kind', 'question', '--risk', 'low'], env);
    expect(tested.code).toBe(0);
    expect(tested.out).toContain('10s channel:chat-a');

    const remOk = await runReach(['rules', 'remove', 'session:12345678:q-10s'], env);
    expect(remOk.code).toBe(0);
    expect(remOk.out).toContain('removed session:12345678:q-10s');

    const remMissing = await runReach(['rules', 'remove', 'session:12345678:missing'], env);
    expect(remMissing.code).toBe(1);

    const remForbid = await runReach(['rules', 'remove', 'owner-chat'], env);
    expect(remForbid.code).toBe(77);

    const addLimit = await runReach(['rules', 'add', '--id', 'over-limit', '--on', 'question', '--inbox'], env);
    expect(addLimit.code).toBe(75);

    const addForbid = await runReach(['rules', 'add', '--id', 'forbid-me', '--on', 'question', '--inbox'], env);
    expect(addForbid.code).toBe(77);
  });

  it('routes aio tell owner over the executor reach socket and maps refusal exit codes cleanly #IR-7', async () => {
    const { calls, env } = await startReachStub((type, body) => {
      if (type !== 'session.tell') return { ok: false, code: 'unsupported', message: type };
      const line = String(body.line ?? '');
      if (line.length > 200) return { ok: false, code: 'bad_request', message: 'letter line exceeds 200 characters' };
      if (line === 'rate-hit') return { ok: false, code: 'rate_limited', message: 'rate limited' };
      if (line === 'forbid-hit') return { ok: false, code: 'forbidden', message: 'upstream is not the owner' };
      return { ok: true, value: { delivery: 'delivered', itemId: 'tell:owner:abc' } };
    });

    const okRes = await runReach(['tell', 'owner', 'build green; see /tmp/out.log', '--json'], env);
    expect(okRes.code, okRes.err).toBe(0);
    expect(JSON.parse(okRes.out)).toEqual({ delivery: 'delivered', itemId: 'tell:owner:abc' });
    expect(calls[0]).toEqual({ type: 'session.tell', body: { target: 'owner', line: 'build green; see /tmp/out.log' } });

    const tooLong = await runReach(['tell', 'owner', 'x'.repeat(201)], env);
    expect(tooLong.code).toBe(65);

    const rateHit = await runReach(['tell', 'owner', 'rate-hit'], env);
    expect(rateHit.code).toBe(75);

    const forbidHit = await runReach(['tell', 'owner', 'forbid-hit'], env);
    expect(forbidHit.code).toBe(77);
  });
});

it('sends quiet only on explicit replies and prints the result', async () => {
  const { calls, env } = await startReachStub(() => ({ ok: true, value: { delivery: 'delivered', reason: 'quiet' } }));
  const target = 'reply:li_123456789012';
  const args = ['tell', target, 'done', '--quiet', '--id', '1', '--body', 'report'];
  expect((await runReach([...args, '--urgent'], env)).code).toBe(2);
  expect((await runReach(['tell', 'owner', 'done', '--quiet'], env)).code).toBe(2);
  expect((await runReach(args, env)).out).toContain('(quiet)');
  expect(calls).toEqual([{ type: 'session.tell', body: { target, line: 'done', expect: 'quiet', clientId: '1', body: 'report' } }]);
});
