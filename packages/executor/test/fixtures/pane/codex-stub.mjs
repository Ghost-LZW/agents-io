// A stand-in for Codex's terminal UI in the pane e2e: records argv/env/pid/cwd, mints a rollout
// nativeId post-launch (unless resuming), keeps an open FD on the rollout JSONL, reports its
// session via herdr's `agent list` (`pane-<n>.agent.json`), handles real captured approval/trust
// screens, `/compact`, mid-turn hold (`HOLD_MID_TURN`), and SIGTERM clean exit.
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.171.0\n');
  process.exit(0);
}
// The help of a codex without the shared app-server daemon (before 0.174): no `--no-daemon`.
if (argv[0] === '--help') {
  process.stdout.write('Codex CLI\n\nUsage: codex [OPTIONS] [PROMPT]\n\nOptions:\n  -m, --model <MODEL>\n  -h, --help\n');
  process.exit(0);
}
if (argv[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === 'initialize' && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex_cli_rs/0.171.0 (test)' } }) + '\n');
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
    }
  });
  rl.on('close', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  setTimeout(() => process.exit(0), 120_000).unref();
  // Keep alive until stdin closes.
  await new Promise(() => {});
}
const flag = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : undefined);
const isResume = argv[0] === 'resume';
const ddIdx = argv.indexOf('--');
const id = isResume ? argv[ddIdx + 1] : randomUUID();
const prompt = isResume ? (ddIdx >= 0 ? argv[ddIdx + 2] : undefined) : ddIdx >= 0 ? argv[ddIdx + 1] : undefined;

const codexHome = process.env.CODEX_HOME;
const record = process.env.STUB_RECORD;
const env = Object.fromEntries(['OPENAI_API_KEY', 'E2E_SECRET', 'TERM', 'HERDR_PANE_ID', 'CODEX_HOME'].map((k) => [k, process.env[k] ?? null]));
appendFileSync(record, JSON.stringify({ argv, env, pid: process.pid, cwd: process.cwd(), id }) + '\n');

const paneNum = process.env.HERDR_PANE_ID ? process.env.HERDR_PANE_ID.split('p')[1] : undefined;
const typed = paneNum ? join(dirname(record), `pane-${paneNum}.typed`) : undefined;
const keysFile = paneNum ? join(dirname(record), `pane-${paneNum}.keys`) : undefined;
const screenFile = paneNum ? join(dirname(record), `pane-${paneNum}.screen`) : undefined;
const agentFile = paneNum ? join(dirname(record), `pane-${paneNum}.agent.json`) : undefined;

const sessDir = join(codexHome, 'sessions', '2026', '12', '08');
mkdirSync(sessDir, { recursive: true });
const findExistingRollout = () => {
  if (!isResume) return undefined;
  const candidate = join(sessDir, `rollout-2026-12-08T00-00-00-${id}.jsonl`);
  return existsSync(candidate) ? candidate : undefined;
};
const rolloutPath = findExistingRollout() ?? join(sessDir, `rollout-2026-12-08T00-00-00-${id}.jsonl`);
if (!existsSync(rolloutPath)) {
  writeFileSync(
    rolloutPath,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'session_meta',
      payload: { id, cwd: process.cwd(), originator: 'codex_cli_rs', cli_version: '0.174.0' },
    }) + '\n',
  );
}
// Keep an open FD on the rollout file so FD discovery also finds it.
const rolloutFd = openSync(rolloutPath, 'a');

const setAgent = (agent_status) => {
  if (agentFile) {
    writeFileSync(agentFile, JSON.stringify({ agent: 'codex', agent_status, agent_session: { kind: 'path', value: rolloutPath, agent: 'codex' } }));
  }
};
const appendLines = (lines) => {
  appendFileSync(rolloutPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};

let k = 0;
let keysTaken = 0;
let taken = 0;
let pendingTrust = false;
let pendingApproval = null;
let pendingHold = null;

const handleText = (text) => {
  const ts = new Date().toISOString();
  k += 1;
  const turnId = `cx_${k}`;
  if (text === '/compact') {
    appendLines([
      { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'ContextCompaction', id: `cmp_${k}` }, started_at_ms: 10, completed_at_ms: 25 } },
    ]);
    return;
  }
  if (text.includes('HOLD_MID_TURN')) {
    setAgent('working');
    appendLines([
      { timestamp: ts, type: 'event_msg', payload: { type: 'task_started', turn_id: turnId, turn_attribution: { turn_trigger: 'user' } } },
      { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage', id: `u_${k}`, content: [{ type: 'text', text }] } } },
    ]);
    pendingHold = { turnId, k, text };
    return;
  }
  if (text.includes('trigger-approval') && process.env.STUB_APPROVAL_SCREEN && screenFile) {
    setAgent('blocked');
    appendLines([
      { timestamp: ts, type: 'event_msg', payload: { type: 'task_started', turn_id: turnId, turn_attribution: { turn_trigger: 'user' } } },
      { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage', id: `u_${k}`, content: [{ type: 'text', text }] } } },
    ]);
    writeFileSync(screenFile, readFileSync(process.env.STUB_APPROVAL_SCREEN, 'utf8'));
    pendingApproval = { turnId, k, text };
    return;
  }
  const reply = `codex-echo: ${text}`;
  appendLines([
    { timestamp: ts, type: 'event_msg', payload: { type: 'task_started', turn_id: turnId, turn_attribution: { turn_trigger: 'user' } } },
    { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage', id: `u_${k}`, content: [{ type: 'text', text }] } } },
    { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'AgentMessage', id: `a_${k}`, phase: 'final_answer', content: [{ type: 'text', text: reply }] } } },
    { timestamp: ts, type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, last_agent_message: reply, duration_ms: 5 } },
  ]);
};

if (process.env.STUB_TRUST_SCREEN && screenFile && !isResume) {
  setAgent('blocked');
  writeFileSync(screenFile, readFileSync(process.env.STUB_TRUST_SCREEN, 'utf8'));
  pendingTrust = true;
} else {
  setAgent('idle');
  if (prompt) handleText(prompt);
}

const quit = `${record}.quit`;
process.on('SIGTERM', () => {
  appendFileSync(`${record}.ended`, JSON.stringify({ ended: 'SIGTERM', pid: process.pid }) + '\n');
  try {
    closeSync(rolloutFd);
  } catch {}
  process.exit(0);
});

const t = setInterval(() => {
  if (pendingTrust && keysFile && existsSync(keysFile)) {
    const lines = readFileSync(keysFile, 'utf8').split('\n').filter(Boolean);
    const newKeys = lines.slice(keysTaken).flatMap((l) => JSON.parse(l));
    keysTaken = lines.length;
    if (newKeys.length) {
      pendingTrust = false;
      rmSync(screenFile, { force: true });
      setAgent('idle');
      if (prompt) handleText(prompt);
    }
  }
  if (pendingHold && existsSync(`${record}.release`)) {
    const h = pendingHold;
    pendingHold = null;
    const ts = new Date().toISOString();
    const reply = `codex-echo: ${h.text}`;
    appendLines([
      { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: h.turnId, item: { type: 'AgentMessage', id: `a_${h.k}`, phase: 'final_answer', content: [{ type: 'text', text: reply }] } } },
      { timestamp: ts, type: 'event_msg', payload: { type: 'task_complete', turn_id: h.turnId, last_agent_message: reply, duration_ms: 5 } },
    ]);
    setAgent('idle');
  }
  if (pendingApproval && keysFile && existsSync(keysFile)) {
    const lines = readFileSync(keysFile, 'utf8').split('\n').filter(Boolean);
    const newKeys = lines.slice(keysTaken).flatMap((l) => JSON.parse(l));
    keysTaken = lines.length;
    if (newKeys.length) {
      const a = pendingApproval;
      pendingApproval = null;
      rmSync(screenFile, { force: true });
      setAgent('idle');
      const denied = newKeys.includes('escape') || newKeys.includes('3');
      const reply = denied ? 'codex denied' : 'codex approved';
      const ts = new Date().toISOString();
      appendLines([
        { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: a.turnId, item: { type: 'AgentMessage', id: `a_${a.k}`, phase: 'final_answer', content: [{ type: 'text', text: reply }] } } },
        { timestamp: ts, type: 'event_msg', payload: { type: 'task_complete', turn_id: a.turnId, last_agent_message: reply, duration_ms: 5 } },
      ]);
    }
  }
  if (!pendingTrust && !pendingHold && !pendingApproval && typed && existsSync(typed)) {
    const all = readFileSync(typed, 'utf8').split('\n').filter(Boolean);
    for (const line of all.slice(taken)) handleText(JSON.parse(line));
    taken = all.length;
  }
  if (existsSync(`${record}.crash-${process.pid}`)) process.exit(1);
  if (!existsSync(quit)) return;
  clearInterval(t);
  try {
    closeSync(rolloutFd);
  } catch {}
  process.exit(0);
}, 60);
setTimeout(() => process.exit(0), 120_000);
