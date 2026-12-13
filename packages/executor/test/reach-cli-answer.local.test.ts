import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameDecoder, PROTOCOL_VERSION, encodeFrame } from '@agents-io/protocol';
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
  const dir = mkdtempSync(join(tmpdir(), 'aio-reach-answer-'));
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
          conn.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: { session: 'helper-agent:main', agent: 'helper-agent', machine: 'box', scope: 'session', isolated: false } }));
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

describe('executor reach-cli aio answer command', () => {
  it('sends command { command: { type: "resolve", ... } } for --allow, --deny, --choose, --text, and --pass-on, and rejects --always client-side #IR-3 #RQ-8 #RQ-1', async () => {
    expect(REACH_CLI_COMMANDS.has('answer')).toBe(true);

    const { calls, env } = await startReachStub((type, body) => {
      if (type === 'command') {
        const cmd = body.command as Record<string, unknown>;
        return {
          ok: true,
          value: {
            ok: true,
            action: cmd.passOn === true ? 'pass_up' : 'answer',
            sessionKey: cmd.sessionKey,
            requestId: cmd.requestId,
            ...(cmd.passOn === true ? { escalated: true } : { settled: true }),
          },
        };
      }
      return { ok: false, code: 'unsupported', message: `unknown ${type}` };
    });

    // --allow with --note
    const rAllow = await runReach(['answer', 'worker-agent:1', 'req-1', '--allow', '--note', 'safe read', '--json'], env);
    expect(rAllow.code, rAllow.err).toBe(0);
    expect(JSON.parse(rAllow.out)).toMatchObject({ ok: true, action: 'answer', sessionKey: 'worker-agent:1', requestId: 'req-1', settled: true });
    expect(calls.at(-1)).toEqual({
      type: 'command',
      body: {
        command: {
          type: 'resolve',
          sessionKey: 'worker-agent:1',
          requestId: 'req-1',
          decision: { kind: 'allow_once' },
          note: 'safe read',
        },
      },
    });

    // --deny with trailing message
    const rDeny = await runReach(['answer', 'worker-agent:1', 'req-2', '--deny', 'out', 'of', 'scope', '--note', 'denied'], env);
    expect(rDeny.code, rDeny.err).toBe(0);
    expect(rDeny.out.trim()).toBe('answer\tworker-agent:1\treq-2');
    expect(calls.at(-1)).toEqual({
      type: 'command',
      body: {
        command: {
          type: 'resolve',
          sessionKey: 'worker-agent:1',
          requestId: 'req-2',
          decision: { kind: 'deny', message: 'out of scope' },
          note: 'denied',
        },
      },
    });

    // --choose
    const rChoose = await runReach(['answer', 'worker-agent:1', 'req-3', '--choose', '1,2', '--json'], env);
    expect(rChoose.code, rChoose.err).toBe(0);
    expect(calls.at(-1)).toEqual({
      type: 'command',
      body: {
        command: {
          type: 'resolve',
          sessionKey: 'worker-agent:1',
          requestId: 'req-3',
          decision: { kind: 'answer', answers: { '*choose': '1,2' } },
        },
      },
    });

    // --text (plain and JSON object)
    const rTextPlain = await runReach(['answer', 'worker-agent:1', 'req-4', '--text', 'staging', '--json'], env);
    expect(rTextPlain.code, rTextPlain.err).toBe(0);
    expect(calls.at(-1)).toEqual({
      type: 'command',
      body: {
        command: {
          type: 'resolve',
          sessionKey: 'worker-agent:1',
          requestId: 'req-4',
          decision: { kind: 'answer', answers: { '*': 'staging' } },
        },
      },
    });

    const rTextJson = await runReach(['answer', 'worker-agent:1', 'req-5', '--text', '{"q0":"alpha","q1":["a","b"]}', '--json'], env);
    expect(rTextJson.code, rTextJson.err).toBe(0);
    expect(calls.at(-1)).toEqual({
      type: 'command',
      body: {
        command: {
          type: 'resolve',
          sessionKey: 'worker-agent:1',
          requestId: 'req-5',
          decision: { kind: 'answer', answers: { q0: 'alpha', q1: ['a', 'b'] } },
        },
      },
    });

    // --pass-on with --note
    const rPass = await runReach(['answer', 'worker-agent:1', 'req-6', '--pass-on', '--turn', 'turn-6', '--note', 'needs owner review', '--json'], env);
    expect(rPass.code, rPass.err).toBe(0);
    expect(JSON.parse(rPass.out)).toMatchObject({ ok: true, action: 'pass_up', escalated: true });
    expect(calls.at(-1)).toEqual({
      type: 'command',
      body: {
        command: {
          type: 'resolve',
          sessionKey: 'worker-agent:1',
          requestId: 'req-6',
          expectedTurnId: 'turn-6',
          passOn: true,
          note: 'needs owner review',
        },
      },
    });

    // --always rejected client-side (exit 65, never hits wire)
    const beforeCalls = calls.length;
    const rAlways = await runReach(['answer', 'worker-agent:1', 'req-7', '--allow', '--always', '--json'], env);
    expect(rAlways.code).toBe(65);
    expect(JSON.parse(rAlways.out)).toMatchObject({ ok: false, error: { code: 'decision_not_allowed' } });
    expect(calls.length).toBe(beforeCalls);

    // Usage errors (exit 2)
    const rMissing = await runReach(['answer', 'worker-agent:1', '--allow'], env);
    expect(rMissing.code).toBe(2);
    const rMulti = await runReach(['answer', 'worker-agent:1', 'req-8', '--allow', '--pass-on'], env);
    expect(rMulti.code).toBe(2);
  });

  it('maps self_resolution_forbidden to exit 77 and grant_expired/out_of_rule_scope/review_expired/out_of_appointment_scope/decision_not_allowed/high_risk_human_only to exit 65 #RQ-6 #RQ-8', async () => {
    let nextCode = 'self_resolution_forbidden';
    const { env } = await startReachStub(() => ({ ok: false, code: nextCode, message: `failed: ${nextCode}` }));

    const cases: Array<[string, number]> = [
      ['self_resolution_forbidden', 77],
      ['forbidden', 77],
      ['grant_expired', 65],
      ['out_of_rule_scope', 65],
      ['review_expired', 65],
      ['out_of_appointment_scope', 65],
      ['decision_not_allowed', 65],
      ['high_risk_human_only', 65],
    ];
    for (const [errCode, expectedExit] of cases) {
      nextCode = errCode;
      const r = await runReach(['answer', 'worker-agent:1', 'req-1', '--allow', '--json'], env);
      expect(r.code, `code=${errCode}`).toBe(expectedExit);
      expect(JSON.parse(r.out)).toMatchObject({ ok: false, error: { code: errCode } });
    }
  });
});
