#!/usr/bin/env node
// A stub agent for the README quick start: no model, no account, no network, no dependencies.
//
// It is a harness of the `bridge` kind (`{ "use": "bridge", "command": "node", "args": [this file] }`):
// the daemon starts it and speaks JSONL frames with it on stdin/stdout (`HarnessHostFrame` /
// `HarnessAdapterFrame` in @agents-io/protocol). Every turn is answered with `echo: <the text>`.
// stdout is the protocol channel; anything for a person goes to stderr.
//
// The same program in Python is harness/jsonl-bridge/examples/echo_harness.py; a harness written in
// TypeScript can use `serveHarness` from @agents-io/harness-jsonl-bridge instead of the frames.
import { createInterface } from 'node:readline';

const V = 1;
const CAPS = {
  steer: 'none',
  interrupt: true,
  approvals: false,
  questions: false,
  tokenDeltas: false,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: true,
  switchProfileMidSession: true,
};
/** sessionKey → generation of the open session. */
const sessions = new Map();

const out = (frame) => process.stdout.write(`${JSON.stringify({ v: V, ...frame })}\n`);
const result = (id, value = null) => out({ type: 'result', id, ok: true, value });
const refuse = (id, code, message) => out({ type: 'result', id, ok: false, error: { code, message } });
const event = (sessionKey, turnId, body, audience = 'status') =>
  out({
    type: 'event',
    sessionKey,
    generation: sessions.get(sessionKey),
    event: { ts: Date.now(), turnId, level: 'primary', audience, durability: 'durable', body },
  });
const textOf = (inputs) => inputs.flatMap((i) => i.content).filter((c) => c.type === 'text').map((c) => c.text).join(' ');

function startTurn(f) {
  const { sessionKey, turnId, inputs } = f;
  if (!sessions.has(sessionKey)) return refuse(f.id, 'unknown_session', `no open session ${sessionKey}`);
  result(f.id);
  const inputIds = inputs.map((i) => i.inputId);
  event(sessionKey, turnId, { t: 'turn.started', turnId, inputIds, replyRoute: inputs[0]?.replyRoute ?? null, ...(f.run ? { run: f.run } : {}) });
  event(sessionKey, turnId, { t: 'text.snapshot', text: `echo: ${textOf(inputs)}`, final: true }, 'answer');
  event(sessionKey, turnId, { t: 'input.consumed', inputIds, turnId });
  event(sessionKey, turnId, { t: 'turn.completed', turnId, status: 'completed' });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let f;
  try {
    f = JSON.parse(line);
  } catch {
    console.error(`stub-agent: not JSON from the host: ${line.slice(0, 80)}`);
    continue;
  }
  switch (f.type) {
    case 'probe':
      result(f.id, { version: 'stub-agent-1', caps: CAPS, declares: { displayName: 'Stub agent' }, methods: [] });
      break;
    case 'open':
      sessions.set(f.sessionKey, f.generation);
      result(f.id, { nativeId: f.resume ?? `stub-${f.sessionKey}` });
      break;
    case 'startTurn':
      startTurn(f);
      break;
    case 'steer':
      result(f.id, 'unsupported');
      break;
    case 'interrupt':
    case 'respond':
      result(f.id);
      break;
    case 'close':
      sessions.delete(f.sessionKey);
      result(f.id);
      break;
    case 'shutdown':
      process.exit(0);
    default:
      // Requests it does not know are refused; frames without an id (and results) are ignored.
      if (f.id !== undefined && f.type !== 'result') refuse(f.id, 'unsupported', `the stub agent has no ${f.type}`);
  }
}
