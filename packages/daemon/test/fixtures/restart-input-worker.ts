import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { Gateway, InstanceHarness, resolveConfig } from '../../src/defaults.js';

const dir = process.env.WORKER_DIR!;
const mode = process.env.WORKER_MODE ?? 'plain';
const blockText = process.env.WORKER_BLOCK_TEXT ?? '';
const logFile = process.env.WORKER_LOG!;
const sockPath = process.env.WORKER_CODEX_SOCK ?? '';
const stateDir = process.env.WORKER_CODEX_STATE ?? '';

function record(entry: Record<string, unknown>): void {
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

const chat = new FakeChannel('fake');
const origSend = chat.send.bind(chat);
chat.send = async (route, msg) => {
  record({ kind: 'chat_send', route, text: msg.text });
  return origSend(route, msg);
};

let gw: Gateway;

if (mode === 'adopting') {
  const raw = {
    dataDir: dir,
    policy: { owners: ['fake:alice', 'local:me'] },
    local: { principal: 'me' },
    cwd: dir,
    harnesses: {
      cx: {
        use: 'codex',
        transport: { kind: 'unix', spawn: 'none', path: sockPath, stateDir },
      },
    },
    defaultHarness: 'cx',
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
  gw = await Gateway.start({
    config,
    channels: [{ adapter: chat }],
    logger: () => {},
  });
} else {
  const harness = new FakeHarness(async (t) => {
    const texts = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : ''));
    const joined = texts.join(' ');
    record({ kind: 'turn_run', turnId: t.turnId, inputIds: t.inputs.map((i) => i.inputId), texts });
    if (blockText && joined.includes(blockText)) {
      await new Promise<void>((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    t.emit({ t: 'text.snapshot', text: `done: ${joined}`, final: true }, { audience: 'answer' });
  });
  const raw = {
    dataDir: dir,
    policy: { owners: ['fake:alice', 'local:me'] },
    local: { principal: 'me' },
    cwd: dir,
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
  gw = await Gateway.start({
    config,
    buildHarness: (i) => new InstanceHarness(i, harness),
    channels: [{ adapter: chat }],
    logger: () => {},
  });
}

process.on('SIGTERM', () => {
  void gw.stop().finally(() => process.exit(0));
});

process.stdout.write('READY\n');
