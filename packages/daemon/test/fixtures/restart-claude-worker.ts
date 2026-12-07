import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeChannel } from '@agents-io/testkit';
import { Gateway, resolveConfig } from '../../src/defaults.js';

const dir = process.env.WORKER_DIR!;
const logFile = process.env.WORKER_LOG!;
const fakeCli = process.env.WORKER_FAKE_CLI!;
const holdEnabled = process.env.WORKER_HOLD_ENABLED === '1';
const holdSpawn = (process.env.WORKER_HOLD_SPAWN as 'own' | 'daemon' | 'none' | undefined) ?? 'own';
const holdStateDir = process.env.WORKER_HOLD_STATE_DIR ?? '';
const holdSocketPath = process.env.WORKER_HOLD_SOCKET_PATH ?? '';
const fakeClaudeLog = process.env.FAKE_CLAUDE_LOG ?? '';
const fakeFinishFile = process.env.FAKE_CLAUDE_FINISH_FILE ?? '';

function record(entry: Record<string, unknown>): void {
  appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry })}\n`);
}

const chat = new FakeChannel('fake');
const origSend = chat.send.bind(chat);
chat.send = async (route, msg, op) => {
  record({ kind: 'chat_send', route, text: msg.text, opId: op.operationId });
  return origSend(route, msg, op);
};

const raw = {
  dataDir: dir,
  policy: { owners: ['fake:alice', 'local:me'] },
  local: { principal: 'me' },
  cwd: dir,
  feed: {
    routes: [
      {
        id: 'owner-dm',
        when: ['failed', 'notice', 'request'],
        to: { channel: 'fake', account: 'default', conversationId: 'dm-alice' },
      },
    ],
  },
  harnesses: {
    cc: {
      use: 'claude-code',
      executable: fakeCli,
      profiles: {
        bypass: { permissionMode: 'default' },
        default: { permissionMode: 'default' },
      },
      env: {
        FAKE_CLAUDE_LOG: fakeClaudeLog,
        ...(fakeFinishFile ? { FAKE_CLAUDE_FINISH_FILE: fakeFinishFile } : {}),
        // Verify CLAUDE_CODE_RESUME_INTERRUPTED_TURN stays scrubbed even if configured!
        CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
      },
      mcpServers: {
        user_ext: { type: 'http', url: 'http://127.0.0.1:19999/mcp' },
      },
      ...(holdEnabled
        ? {
            hold: {
              enabled: true,
              spawn: holdSpawn,
              ...(holdStateDir ? { stateDir: holdStateDir } : {}),
              ...(holdSocketPath ? { socketPath: holdSocketPath } : {}),
              exitGraceMs: 60_000,
            },
          }
        : {}),
    },
  },
  defaultHarness: 'cc',
  agents: {
    coder: { harness: 'cc', tools: true },
  },
  defaultAgent: 'coder',
};

const config = {
  ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }),
  socketPath: join(dir, 'run', 'aio.sock'),
};

const gw = await Gateway.start({
  config,
  policy: {
    resolve: () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: ['fake:default:dm-alice'] }),
  },
  channels: [{ adapter: chat }],
  logger: (level, msg) => record({ kind: 'gw_log', level, msg }),
});

// Allow test to inject a channel message from owner DM via env on first boot if requested.
const autoInjectText = process.env.WORKER_INJECT_TEXT;
if (autoInjectText) {
  await chat.inject({
    sender: { channelUserId: 'alice', evidence: 'platform_signed' },
    conversation: { id: 'dm-alice', kind: 'dm' },
    text: autoInjectText,
  });
}

process.on('SIGTERM', () => {
  void gw.stop().finally(() => process.exit(0));
});

process.stdout.write(`READY ${JSON.stringify({ socketPath: config.socketPath, pid: process.pid })}\n`);
