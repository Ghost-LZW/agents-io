import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A hand-written transcript fixture (test/fixtures/observe/claude). */
export const fixture = (name: string): string => join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'observe', 'claude', name);

export const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'aio-observe-')));

/** `Thu Dec  3 14:01:38 2026`: how `ps -o lstart` (under TZ=UTC) and the registry's `procStart` write a start. */
export function lstart(sec: number): string {
  const d = new Date(sec * 1000);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]!;
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]!;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${day} ${mon} ${String(d.getUTCDate()).padStart(2, ' ')} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

export interface FakeProc {
  pid: number;
  ppid: number;
  tty?: string | null;
  startSec: number;
  command: string;
}

/** Fake `ps -o pid=,ppid=,tty=,lstart=,command=` output. */
export const psText = (procs: readonly FakeProc[]): string =>
  procs.map((p) => `${String(p.pid).padStart(5)} ${String(p.ppid).padStart(5)} ${p.tty === null ? '??' : (p.tty ?? 'ttys001')}   ${lstart(p.startSec)}     ${p.command}`).join('\n') + '\n';

/** A Claude config dir with registry files (and the key file Claude writes beside each), and transcripts. */
export function claudeDir(base: string) {
  const dir = join(base, 'claude');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'projects'), { recursive: true });
  return {
    dir,
    registry(pid: number, r: { sessionId: string; cwd: string; procStartSec: number; status?: string; kind?: string; entrypoint?: string }) {
      const path = join(dir, 'sessions', `${pid}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          pid,
          sessionId: r.sessionId,
          cwd: r.cwd,
          startedAt: r.procStartSec * 1000 + 500,
          procStart: lstart(r.procStartSec),
          version: '2.1.322',
          peerProtocol: 1,
          kind: r.kind ?? 'interactive',
          entrypoint: r.entrypoint ?? 'cli',
          pidDomain: 'fixture',
          messagingSocketPath: join(base, 'sock'),
          name: 'a generated title from the conversation',
          nameSource: 'derived',
          status: r.status ?? 'idle',
          updatedAt: r.procStartSec * 1000,
        }),
      );
      writeFileSync(join(dir, 'sessions', `${pid}.abcdef12.key`), 'inbox-token-never-read');
      return path;
    },
    transcript(cwd: string, id: string, lines: readonly unknown[], times?: { birthSec?: number; mtimeSec?: number }) {
      const folder = join(dir, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
      mkdirSync(folder, { recursive: true });
      const path = join(folder, `${id}.jsonl`);
      writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
      if (times?.mtimeSec !== undefined) utimesSync(path, times.mtimeSec, times.mtimeSec);
      return realpathSync(path);
    },
  };
}
