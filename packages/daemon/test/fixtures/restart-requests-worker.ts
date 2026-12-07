import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ChannelCaps, HarnessEvent, HarnessOpenArgs, HarnessSession, InputRecord } from '@agents-io/protocol';
import { AsyncQueue, FakeChannel, FakeHarness, defaultChannelCaps, fakeHarnessCaps } from '@agents-io/testkit';
import { Gateway, InstanceHarness, resolveConfig } from '../../src/defaults.js';

const dir = process.env.WORKER_DIR!;
const mode = process.env.WORKER_MODE ?? 'plain'; // 'adopting' | 'plain' | 'idle'
const logFile = process.env.WORKER_LOG!;
const sockPath = process.env.WORKER_CODEX_SOCK ?? '';
const stateDir = process.env.WORKER_CODEX_STATE ?? '';
const expiresInMs = process.env.WORKER_EXPIRES_IN_MS ? Number(process.env.WORKER_EXPIRES_IN_MS) : undefined;

function record(entry: Record<string, unknown>): void {
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

const CARD_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: true,
  buttons: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

const TEXT_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: false,
  buttons: false,
  approvals: 'none',
  defaultTier: 'final',
};

const cardBot = new FakeChannel('card-bot', CARD_CAPS);
const textBot = new FakeChannel('text-bot', TEXT_CAPS);

for (const ch of [cardBot, textBot]) {
  const origSend = ch.send.bind(ch);
  ch.send = async (route, msg, opts) => {
    const res = await origSend(route, msg, opts);
    record({
      kind: 'channel_send',
      channel: ch.id,
      providerMessageId: res.providerMessageId,
      conversationId: route.conversationId,
      text: msg.text,
      actions: msg.actions,
      sections: msg.sections,
    });
    return res;
  };
  ch.edit = async (route, messageId, msg) => {
    record({
      kind: 'channel_edit',
      channel: ch.id,
      messageId,
      conversationId: route.conversationId,
      text: msg.text,
      actions: msg.actions,
      sections: msg.sections,
    });
  };
}

let idleSession: { push: (e: HarnessEvent) => void } | undefined;

const feed = {
  routes: [
    { id: 'r-card', when: ['request'], to: { channel: 'card-bot', account: 'default', conversationId: 'dm-card' } },
    { id: 'r-text', when: ['request'], to: { channel: 'text-bot', account: 'default', conversationId: 'dm-text' } },
  ],
};

let gw: Gateway;

if (mode === 'adopting') {
  const raw = {
    dataDir: dir,
    policy: { owners: ['card-bot:alice', 'text-bot:alice', 'local:me'] },
    local: { principal: 'me' },
    cwd: dir,
    feed,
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
    policy: {
      owners: ['card-bot:alice', 'text-bot:alice', 'local:me'],
      resolve: () => ({ kind: 'human', principals: ['card-bot:alice', 'text-bot:alice', 'local:me'], routes: [] }),
    },
    channels: [{ adapter: cardBot }, { adapter: textBot }],
    logger: () => {},
  });
} else if (mode === 'idle') {
  const manualAdapter = {
    id: 'manual-idle',
    async probe() {
      return { version: '0', caps: fakeHarnessCaps };
    },
    async open(_args: HarnessOpenArgs): Promise<HarnessSession> {
      const q = new AsyncQueue<HarnessEvent>();
      const session: HarnessSession = {
        events: q,
        nativeId: () => 'idle-native-1',
        async startTurn(turnId: string, inputs: InputRecord[]) {
          q.push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'input.consumed', turnId, inputIds: inputs.map((i) => i.inputId) } });
          q.push({ ts: Date.now(), turnId, level: 'primary', audience: 'answer', durability: 'durable', body: { t: 'text.snapshot', text: 'ready', final: true } });
          q.push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId, status: 'completed' } });
        },
        async steer() {
          return 'not_steerable' as const;
        },
        async interrupt() {},
        async respond() {},
        async close() {
          q.close();
        },
      };
      idleSession = { push: (e) => q.push(e) };
      return session;
    },
  };
  const raw = {
    dataDir: dir,
    policy: { owners: ['card-bot:alice', 'text-bot:alice', 'local:me'] },
    local: { principal: 'me' },
    cwd: dir,
    feed,
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
  gw = await Gateway.start({
    config,
    policy: {
      owners: ['card-bot:alice', 'text-bot:alice', 'local:me'],
      resolve: () => ({ kind: 'human', principals: ['card-bot:alice', 'text-bot:alice', 'local:me'], routes: [] }),
    },
    buildHarness: (i) => new InstanceHarness(i, manualAdapter),
    channels: [{ adapter: cardBot }, { adapter: textBot }],
    logger: () => {},
  });
} else {
  const harness = new FakeHarness(async (t) => {
    const reqId = `req_${t.turnId}`;
    t.emit({
      t: 'request.opened',
      requestId: reqId,
      kind: 'tool_approval',
      title: 'Run destructive command',
      risk: { writes: true, elevated: true },
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: true,
      ...(expiresInMs !== undefined ? { expiresAt: Date.now() + expiresInMs } : {}),
    });
    const d = await t.waitDecision(reqId);
    t.emit({ t: 'text.snapshot', text: `decided: ${d.kind}`, final: true }, { audience: 'answer' });
  });
  const raw = {
    dataDir: dir,
    policy: { owners: ['card-bot:alice', 'text-bot:alice', 'local:me'] },
    local: { principal: 'me' },
    cwd: dir,
    feed,
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
  gw = await Gateway.start({
    config,
    policy: {
      owners: ['card-bot:alice', 'text-bot:alice', 'local:me'],
      resolve: () => ({ kind: 'human', principals: ['card-bot:alice', 'text-bot:alice', 'local:me'], routes: [] }),
    },
    buildHarness: (i) => new InstanceHarness(i, harness),
    channels: [{ adapter: cardBot }, { adapter: textBot }],
    logger: () => {},
  });
}

// Stdin control loop so the parent e2e test can inject channel clicks/replies or idle requests.
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd: Record<string, unknown>;
  try {
    cmd = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const cmdId = String(cmd.id ?? '');
  void (async () => {
    try {
      if (cmd.t === 'click') {
        const ch = cmd.channel === 'text-bot' ? textBot : cardBot;
        const res = await ch.inject({
          id: `click_${cmdId}`,
          sender: { channelUserId: String(cmd.userId ?? 'alice'), evidence: 'platform_signed' },
          conversation: { kind: 'dm', id: String(cmd.conversationId ?? 'dm-card') },
          content: [{ type: 'event', name: 'action', data: { actionId: String(cmd.actionId), ...(cmd.actionData as Record<string, unknown> | undefined) } }],
        });
        record({ kind: 'cmd_result', id: cmdId, res });
      } else if (cmd.t === 'text') {
        const ch = cmd.channel === 'card-bot' ? cardBot : textBot;
        const res = await ch.inject({
          id: `text_${cmdId}`,
          sender: { channelUserId: String(cmd.userId ?? 'alice'), evidence: 'platform_signed' },
          conversation: { kind: 'dm', id: String(cmd.conversationId ?? 'dm-text') },
          text: String(cmd.text ?? ''),
        });
        record({ kind: 'cmd_result', id: cmdId, res });
      } else if (cmd.t === 'open_idle_req') {
        idleSession?.push({
          ts: Date.now(),
          level: 'primary',
          audience: 'approval',
          durability: 'durable',
          body: {
            t: 'request.opened',
            requestId: String(cmd.requestId ?? 'req_idle_1'),
            kind: 'elicitation',
            title: 'Confirm idle prompt',
            risk: {},
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: true,
          },
        });
        record({ kind: 'cmd_result', id: cmdId, ok: true });
      }
    } catch (err) {
      record({ kind: 'cmd_result', id: cmdId, error: err instanceof Error ? err.message : String(err) });
    }
  })();
});

process.on('SIGTERM', () => {
  void gw.stop().finally(() => process.exit(0));
});

process.stdout.write('READY\n');
