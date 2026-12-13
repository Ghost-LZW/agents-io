import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import type { AcpAuthHooks } from '@agents-io/harness-acp';
import { SetupError } from './acp-tools.js';

type Interaction = { type: 'browser'; url: string } | { type: 'terminal'; output: string };
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** An isolated, short-lived sign-in. No URL, response or terminal output is persisted or logged. */
export class Login implements AcpAuthHooks {
  interaction?: Interaction;
  private finish?: (accepted: boolean) => void;
  private proc?: ChildProcessWithoutNullStreams;
  private replies: string[] = [];
  cancelled = false;
  constructor(private program: string, private args: string[], private cwd: string, private env: NodeJS.ProcessEnv) {}

  url(url: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.cancelled) return Promise.resolve(false);
    this.finish?.(false);
    this.interaction = { type: 'browser', url };
    return new Promise(resolve => {
      const abort = () => this.finish?.(false);
      this.finish = yes => {
        this.interaction = undefined;
        this.finish = undefined;
        signal.removeEventListener('abort', abort);
        resolve(yes);
      };
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  reply(text?: string) {
    if (this.interaction?.type === 'browser') this.finish?.(true);
    else if (this.proc && typeof text === 'string') {
      if (text) this.replies.push(text);
      this.proc.stdin.write(text + '\n');
    }
  }

  cancel() {
    this.cancelled = true;
    this.finish?.(false);
    const p = this.proc;
    if (p) {
      if (process.platform !== 'win32' && p.pid) {
        try { process.kill(-p.pid, 'SIGTERM'); } catch { p.kill(); }
      } else p.kill();
    }
    this.interaction = undefined;
  }

  async terminal(extra: string[], env: Record<string, string>): Promise<void> {
    if (this.cancelled) throw new SetupError('Sign-in cancelled.');
    const argv = [this.program, ...this.args, ...extra];
    // A real pty lets a provider prompt for a device code on a remote server. Disable tty echo.
    // Node's stdin "pipe" is a Unix socket. BSD script only accepts a real pipe
    // or terminal. The substitution uses a pipe and exec preserves script's status.
    const command = process.platform === 'win32' ? this.program : process.platform === 'darwin' ? '/bin/bash' : 'script';
    const args = process.platform === 'darwin'
      ? ['-c', 'exec /usr/bin/script -q /dev/null "$@" < <(cat)', 'login', '/bin/sh', '-c', 'stty -echo; exec "$@"', 'login', ...argv]
      : process.platform === 'linux' ? ['-qefc', 'stty -echo; exec ' + argv.map(quote).join(' '), '/dev/null'] : argv.slice(1);
    const child = this.proc = spawn(command, args, { cwd: this.cwd, env: { ...this.env, ...env, NO_COLOR: '1' }, detached: process.platform !== 'win32', stdio: 'pipe' });
    child.stdin.on('error', () => {});
    child.once('exit', () => child.stdin.end());
    this.interaction = { type: 'terminal', output: '' };
    const output = (chunk: string) => {
      const state = this.interaction;
      if (state?.type !== 'terminal') return;
      let body = stripVTControlCharacters(state.output + chunk).replace(/\r\n?/g, '\n').slice(-8192);
      for (const secret of this.replies) body = body.replaceAll(secret, '…');
      state.output = body;
    };
    child.stdout.setEncoding('utf8').on('data', output);
    child.stderr.setEncoding('utf8').on('data', output);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', () => reject(new SetupError('Unable to open the sign-in terminal.')));
        child.once('close', code => code === 0 ? resolve() : reject(new SetupError('The sign-in command did not complete.')));
      });
    } finally {
      this.proc = undefined;
      this.interaction = undefined;
      this.replies = [];
    }
  }
}
