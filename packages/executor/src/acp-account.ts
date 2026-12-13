import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AcpAuthHooks } from '@agents-io/harness-acp';
import { SetupError } from './acp-tools.js';

type Interaction = { type: 'browser'; url: string; message?: string; opened?: true } | { type: 'terminal'; output: string; keys: true };
const terminalKeys: Record<string, string> = {
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', tab: '\t',
  enter: '\r', escape: '\x1b', space: ' ', backspace: '\x7f',
};
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** An isolated, short-lived sign-in. No URL, response or terminal output is persisted or logged. */
export class Login implements AcpAuthHooks {
  interaction?: Interaction;
  private finish?: (accepted: boolean) => void;
  private proc?: ChildProcessWithoutNullStreams;
  private replies: string[] = [];
  cancelled = false;
  constructor(private program: string, private args: string[], private cwd: string, private env: NodeJS.ProcessEnv) {}

  url(url: string, signal: AbortSignal, message?: string): Promise<boolean> {
    if (signal.aborted || this.cancelled) return Promise.resolve(false);
    this.finish?.(false);
    this.interaction = { type: 'browser', url, ...(message ? { message } : {}) };
    return new Promise(resolve => {
      const abort = () => this.finish?.(false);
      this.finish = yes => {
        // The user may need the code again after switching to the browser. Keep
        // the challenge in this live operation until authentication settles.
        this.interaction = yes && message ? { type: 'browser', url, message, opened: true } : undefined;
        this.finish = undefined;
        signal.removeEventListener('abort', abort);
        resolve(yes);
      };
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  reply(text?: string, key?: string) {
    if (this.interaction?.type === 'browser') this.finish?.(true);
    else if (this.proc && key && Object.hasOwn(terminalKeys, key)) {
      this.proc.stdin.write(terminalKeys[key]!);
    } else if (this.proc && typeof text === 'string') {
      if (text) this.replies.push(text);
      this.proc.stdin.write(text + (process.platform === 'win32' ? '\n' : '\r'));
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

  async terminal(extra: string[], env: Record<string, string>, replaceAcp = false): Promise<void> {
    if (this.cancelled) throw new SetupError('Sign-in cancelled.');
    const { default: xterm } = await import('@xterm/headless');
    if (this.cancelled) throw new SetupError('Sign-in cancelled.');
    const screen = new xterm.Terminal({ allowProposedApi: true, cols: 64, rows: 20, scrollback: 60, convertEol: true, logLevel: 'off' });
    const argv = [this.program, ...(replaceAcp ? [] : this.args), ...extra];
    // A real pty lets a provider prompt for a device code on a remote server. Disable tty echo.
    // Node's stdin "pipe" is a Unix socket. BSD script only accepts a real pipe
    // or terminal. The substitution uses a pipe and exec preserves script's status.
    const command = process.platform === 'win32' ? this.program : process.platform === 'darwin' ? '/bin/bash' : 'script';
    const args = process.platform === 'darwin'
      ? ['-c', 'exec /usr/bin/script -q /dev/null "$@" < <(cat)', 'login', '/bin/sh', '-c', 'stty rows 20 cols 64 -echo; exec "$@"', 'login', ...argv]
      : process.platform === 'linux' ? ['-qefc', 'stty rows 20 cols 64 -echo; exec ' + argv.map(quote).join(' '), '/dev/null'] : argv.slice(1);
    const child = this.proc = spawn(command, args, { cwd: this.cwd, env: { ...this.env, ...env, TERM: 'xterm-256color', LINES: '20', COLUMNS: '64', NO_COLOR: '1' }, detached: process.platform !== 'win32', stdio: 'pipe' });
    child.stdin.on('error', () => {});
    child.once('exit', () => child.stdin.end());
    this.interaction = { type: 'terminal', output: '', keys: true };
    // A menu redraw moves the cursor rather than appending lines. Send the
    // plain-text screen and bounded scrollback. Never persist the control stream.
    const output = (chunk: string) => screen.write(chunk, () => {
      const state = this.interaction;
      if (state?.type !== 'terminal' || child !== this.proc) return;
      const buffer = screen.buffer.active;
      const rows: string[] = [];
      for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i);
        if (!line) continue;
        const text = line.translateToString(true);
        if (line.isWrapped && rows.length) rows[rows.length - 1] += text;
        else rows.push(text);
      }
      let body = rows.join('\n').trimEnd();
      for (const secret of this.replies) body = body.replaceAll(secret, '…');
      state.output = body.slice(-8192);
    });
    child.stdout.setEncoding('utf8').on('data', output);
    child.stderr.setEncoding('utf8').on('data', output);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', () => reject(new SetupError('Unable to open the sign-in terminal.')));
        child.once('close', code => code === 0 ? resolve() : reject(new SetupError('The sign-in command did not complete.')));
      });
    } finally {
      screen.dispose();
      this.proc = undefined;
      this.interaction = undefined;
      this.replies = [];
    }
  }
}
