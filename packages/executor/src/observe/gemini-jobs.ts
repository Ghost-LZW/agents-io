import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { NativeRecord } from './native-records.js';

// Gemini may write the result only to a process log. Derive its fixed name from
// the bound transcript and the provider's launch record, never from a prompt.
export function geminiOutput(path: string, job: NativeRecord, limit: number) {
  if (!job.pid || !job.ts || !Number.isSafeInteger(job.pid) || job.pid < 1) return;
  const chats = dirname(path);
  const tmp = dirname(dirname(chats));
  if (basename(chats) !== 'chats' || basename(tmp) !== 'tmp' || basename(dirname(tmp)) !== '.gemini') return;
  const dir = join(tmp, 'background-processes');
  let fd;
  try {
    if (!lstatSync(dir).isDirectory()) return;
    fd = openSync(join(dir, 'background-' + job.pid + '.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    // Another run can reuse the PID and replace the log.
    if (!st.isFile() || st.nlink !== 1 || !st.birthtimeMs || Math.abs(st.birthtimeMs - job.ts) > 2500) return;
    const buf = Buffer.allocUnsafe(Math.min(limit, st.size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.toString('utf8', 0, n).replace(/\r\n/g, '\n'), ts: Math.max(Math.floor(st.mtimeMs), job.ts) };
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** In silent mode the transcript is not changed on exit. Keep the PID local
 * and correlate public job ids with tool call ids, even when a PID is reused. */
export class GeminiJobs {
  private active = new Map<number, { launch: NativeRecord; absent?: number }>();
  private next = 0;
  constructor(private path: string) {}
  get due() {
    return this.active.size > 0 && Date.now() >= this.next;
  }
  rows(batch: NativeRecord[], initial: boolean) {
    const out: NativeRecord[] = [];
    const finish = (launch: NativeRecord, wake?: NativeRecord) => {
      const log = geminiOutput(this.path, launch, 32 * 1024);
      const text = log?.text || wake?.text;
      const { text: _ack, ...rest } = launch;
      out.push({
        ...rest,
        key: launch.key + ':ended',
        status: wake?.status ?? 'completed',
        ts: wake?.ts ?? log?.ts ?? launch.ts,
        ...(text ? { text } : {}),
      });
      this.active.delete(launch.pid!);
    };
    for (const r of batch) {
      if (r.pid && r.k === 'job') {
        const before = this.active.get(r.pid);
        if (before && before.launch.call !== r.call) finish(before.launch);
        this.active.set(r.pid, { launch: r });
      } else if (r.pid && r.k === 'wake') {
        const job = this.active.get(r.pid);
        if (job && r.ts >= job.launch.ts && gone(r.pid)) finish(job.launch, r);
      }
      out.push(r);
    }
    const now = Date.now();
    if (this.due || initial) {
      this.next = now + 500;
      for (const [pid, job] of this.active) {
        if (!gone(pid)) continue;
        // Give a delayed provider notification priority over an observed exit.
        if (!initial && now - (job.absent ??= now) < 1000) continue;
        finish(job.launch);
      }
    }
    return out;
  }
}
