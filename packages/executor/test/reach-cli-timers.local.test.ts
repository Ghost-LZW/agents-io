import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameDecoder, PROTOCOL_VERSION, encodeFrame, type ListenTimer } from '@agents-io/protocol';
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
  const dir = mkdtempSync(join(tmpdir(), 'aio-reach-cli-'));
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
          conn.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: { session: 's:remote', agent: 'main', machine: 'box', scope: 'session', isolated: false } }));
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

function timer(over: Partial<ListenTimer> = {}): ListenTimer {
  return {
    id: 'lt_1',
    target: 's:remote',
    fireAt: Date.parse('2026-12-08T12:00:00.000Z'),
    note: 'check',
    state: 'armed',
    createdAt: Date.parse('2026-12-08T10:00:00.000Z'),
    madeBy: 'session:s:remote',
    ...over,
  };
}

describe('executor reach-cli timer subcommands and exit-code mapping', () => {
  it('supports timer set (single/compound duration, --at, positional ISO), list, cancel, pause, resume, and rejects negative/garbage timestamps', async () => {
    expect(REACH_CLI_COMMANDS.has('timer')).toBe(true);

    const { calls, env } = await startReachStub((type, body) => {
      if (type === 'listen.timer.add') {
        return {
          ok: true,
          value: timer({
            id: 'lt_new',
            fireAt: typeof body.fireAt === 'number' ? body.fireAt : Date.now() + Number(body.delayMs ?? 0),
            note: String(body.note ?? ''),
            ...(typeof body.clientId === 'string' ? { clientId: body.clientId } : {}),
          }),
        };
      }
      if (type === 'listen.timer.list') return { ok: true, value: [timer({ id: 'lt_new' })] };
      if (type === 'listen.timer.pause') return { ok: true, value: timer({ id: String(body.timerId), state: 'paused', pausedAt: 1000, pauseReason: 'owner' }) };
      if (type === 'listen.timer.resume') return { ok: true, value: timer({ id: String(body.timerId), state: 'armed' }) };
      if (type === 'listen.timer.cancel') return { ok: true, value: timer({ id: String(body.timerId), state: 'cancelled' }) };
      return { ok: false, code: 'unsupported', message: `unknown ${type}` };
    });

    // Compound duration without session key -> omits `target` on the wire
    const setCompound = await runReach(['timer', 'set', '1h30m', 'build', 'check', '--id', 'c1', '--json'], env);
    expect(setCompound.code, setCompound.err).toBe(0);
    expect(calls.at(-1)).toEqual({ type: 'listen.timer.add', body: { delayMs: 5_400_000, note: 'build check', clientId: 'c1' } });

    // Explicit `--at` ISO timestamp
    const atIso = '2026-12-08T14:30:00.000Z';
    const setAt = await runReach(['timer', 'add', '--at', atIso, 'deploy', '--json'], env);
    expect(setAt.code, setAt.err).toBe(0);
    expect(calls.at(-1)).toEqual({ type: 'listen.timer.add', body: { fireAt: Date.parse(atIso), note: 'deploy' } });

    // Positional ISO timestamp
    const posIso = '2026-12-08T15:00:00Z';
    const setPosIso = await runReach(['timer', 'set', posIso, 'pos', 'iso', '--json'], env);
    expect(setPosIso.code, setPosIso.err).toBe(0);
    expect(calls.at(-1)).toEqual({ type: 'listen.timer.add', body: { fireAt: Date.parse(posIso), note: 'pos iso' } });

    // Pause, resume, list, cancel
    const pause = await runReach(['timer', 'pause', 'lt_new', '--json'], env);
    expect(pause.code, pause.err).toBe(0);
    expect(JSON.parse(pause.out)).toMatchObject({ id: 'lt_new', state: 'paused', pauseReason: 'owner' });
    expect(calls.at(-1)).toEqual({ type: 'listen.timer.pause', body: { timerId: 'lt_new' } });

    const resume = await runReach(['timer', 'resume', 'lt_new', '--json'], env);
    expect(resume.code, resume.err).toBe(0);
    expect(JSON.parse(resume.out)).toMatchObject({ id: 'lt_new', state: 'armed' });
    expect(calls.at(-1)).toEqual({ type: 'listen.timer.resume', body: { timerId: 'lt_new' } });

    const list = await runReach(['timer', 'ls', '--all', '--json'], env);
    expect(list.code, list.err).toBe(0);
    expect(calls.at(-1)).toEqual({ type: 'listen.timer.list', body: { includeEnded: true } });

    const cancel = await runReach(['timer', 'rm', 'lt_new', '--json'], env);
    expect(cancel.code, cancel.err).toBe(0);
    expect(JSON.parse(cancel.out)).toMatchObject({ id: 'lt_new', state: 'cancelled' });

    // Reject negative / garbage strings instead of permissive Date.parse year-2001 coercion
    for (const bad of ['-10', '-5', 'foo-1', 'a:1', '-60s']) {
      const rPos = await runReach(['timer', 'set', '--json', '--', bad, 'note'], env);
      expect(rPos.code).toBe(2);
      expect(JSON.parse(rPos.out)).toMatchObject({ ok: false, error: { code: 'usage' } });

      const rAt = await runReach(['timer', 'set', `--at=${bad}`, 'note', '--json'], env);
      expect(rAt.code).toBe(2);
      expect(JSON.parse(rAt.out)).toMatchObject({ ok: false, error: { code: 'usage' } });
    }
  });

  it('maps self_wake_limit, expired, ambiguous to exit 65; limit to 75; forbidden/shared_session to 77', async () => {
    let nextCode = 'self_wake_limit';
    const { env } = await startReachStub(() => ({ ok: false, code: nextCode, message: `failed: ${nextCode}` }));

    const cases: Array<[string, number]> = [
      ['self_wake_limit', 65],
      ['expired', 65],
      ['ambiguous', 65],
      ['bad_request', 65],
      ['limit', 75],
      ['forbidden', 77],
      ['shared_session', 77],
    ];
    for (const [errCode, expectedExit] of cases) {
      nextCode = errCode;
      const r = await runReach(['timer', 'resume', 'lt_1', '--json'], env);
      expect(r.code, `code=${errCode}`).toBe(expectedExit);
      expect(JSON.parse(r.out)).toMatchObject({ ok: false, error: { code: errCode } });
    }
  });
});
