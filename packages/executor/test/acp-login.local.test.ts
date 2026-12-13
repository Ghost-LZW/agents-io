import { it, expect, vi } from 'vitest';
import { Login } from '../src/acp-account.js';

it.skipIf(process.platform === 'win32')('renders the sign-in screen, sends keys independently, and discards typed replies', async () => {
  const app = String.raw`
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    const draw = text => process.stdout.write('\r\x1b[2K' + text);
    draw('First');
    let text = '';
    process.stdin.on('data', data => {
      if (data === '\x1b[B') return draw('Second');
      if (data === '\r' && text) process.exit(0);
      text += data;
      if (text.endsWith('\r')) draw('Echo: ' + text.trim() + ' (sent)');
    });
  `;
  const login = new Login(process.execPath, ['-e', app], process.cwd(), process.env);
  const done = login.terminal([], {});
  // Surface a spawn failure even when no screen was drawn.
  const screen = (output: string) => Promise.race([
    vi.waitFor(() => expect(login.interaction).toEqual({ type: 'terminal', keys: true, output }), { timeout: 3000 }),
    done.then(() => { throw new Error('The sign-in menu closed before receiving a reply'); }),
  ]);
  try {
    await screen('First');
    login.reply(undefined, 'down');
    await screen('Second');
    login.reply('synthetic-value');
    await screen('Echo: … (sent)');
    login.reply('');
    await done;
    expect(login.interaction).toBeUndefined();
  } finally {
    login.cancel();
    await done.catch(() => {});
  }
});
