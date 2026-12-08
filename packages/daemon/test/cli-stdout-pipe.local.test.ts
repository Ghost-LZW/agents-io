import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { daemon, until } from './helpers.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');

describe('CLI stdout pipe flush and EPIPE guard', () => {
  it('flushes > 1.2 MiB --json output through OS pipe backpressure and exits 0 cleanly on early reader EPIPE', async () => {
    expect(existsSync(DAEMON_CLI_DIST), `missing built ${DAEMON_CLI_DIST}`).toBe(true);

    const payload = 'X'.repeat(1_400_000);
    const w = await daemon({
      script: async (t) => {
        t.emit({ t: 'text.snapshot', text: payload, final: true }, { audience: 'answer' });
      },
    });

    const client = await w.client();
    await client.input('local:main', 'emit large payload', 'queue', 'in_pipe_1');
    await until(async () => {
      const h = await client.sessionHistory('local:main');
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);

    // 1. Backpressure: pause reading from stdout briefly so the 64 KiB OS pipe fills and Node
    //    queues the remainder in stdout's Writable buffer before `flushAndExit(0)` runs.
    const bp = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [DAEMON_CLI_DIST, 'session', 'history', 'local:main', '--socket', w.config.socketPath, '--json'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let resumed = false;
        child.stdout.pause();
        child.stdout.once('readable', () => {
          setTimeout(() => {
            if (!resumed) {
              resumed = true;
              child.stdout.resume();
            }
          }, 150);
        });
        // Fallback resume in case `readable` fired synchronously before pause settled.
        const fallback = setTimeout(() => {
          if (!resumed) {
            resumed = true;
            child.stdout.resume();
          }
        }, 300);
        child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
        child.on('error', (err) => {
          clearTimeout(fallback);
          reject(err);
        });
        child.on('close', (code, signal) => {
          clearTimeout(fallback);
          resolve({
            code,
            signal,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
          });
        });
      },
    );

    expect(bp.signal).toBeNull();
    expect(bp.code, `stderr: ${bp.stderr}`).toBe(0);
    expect(Buffer.byteLength(bp.stdout, 'utf8')).toBeGreaterThan(1_200_000);
    const parsed = JSON.parse(bp.stdout) as { events: Array<{ body: { t: string; text?: string } }> };
    const snap = parsed.events.find((e) => e.body.t === 'text.snapshot');
    expect(snap?.body.text).toBe(payload);

    // 2. Early reader close (EPIPE): destroy parent read side after the first chunk arrives.
    const epipe = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [DAEMON_CLI_DIST, 'session', 'history', 'local:main', '--socket', w.config.socketPath, '--json'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const errChunks: Buffer[] = [];
        child.stdout.once('data', () => {
          child.stdout.destroy();
        });
        child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
        child.on('error', reject);
        child.on('close', (code, signal) => {
          resolve({
            code,
            signal,
            stderr: Buffer.concat(errChunks).toString('utf8'),
          });
        });
      },
    );

    expect(epipe.signal).toBeNull();
    expect(epipe.code).toBe(0);
    expect(epipe.stderr).not.toMatch(/EPIPE|ERR_STREAM_DESTROYED|Unhandled/i);
  }, 20_000);
});
