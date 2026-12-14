// A stand-in for Antigravity CLI (`agy`) in the pane e2e: records argv/env/pid/cwd, mints a
// conversation id post-launch (unless `--conversation`), writes `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl`,
// supports in-place transcript rewrites (triggering `JsonlTail` `rewritten: 'lost'`), real captured
// trust/question screens, `/compact` (`CHECKPOINT`), foreign human-typed turns via in-place rewrite, and SIGTERM.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('1.5.26\n');
  process.exit(0);
}
// Provider discovery runs before the pane starts. Listing models never opens a conversation.
if (argv.length === 1 && argv[0] === 'models') {
  process.stdout.write('gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\n');
  process.exit(0);
}
if (argv[0] === 'acp') {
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
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'agy-stub', version: '1.5.26' } },
        }) + '\n',
      );
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
    }
  });
  rl.on('close', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  setTimeout(() => process.exit(0), 120_000).unref();
  await new Promise(() => {});
}
const flag = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : undefined);
const conv = flag('--conversation');
const id = conv ?? randomUUID();
const prompt = flag('--prompt-interactive');

const agyHome = process.env.ANTIGRAVITY_CLI_CONFIG_DIR;
const record = process.env.STUB_RECORD;
const env = Object.fromEntries(['TERM', 'HERDR_PANE_ID', 'ANTIGRAVITY_CLI_CONFIG_DIR'].map((k) => [k, process.env[k] ?? null]));
appendFileSync(record, JSON.stringify({ argv, env, pid: process.pid, cwd: process.cwd(), id }) + '\n');

const paneNum = process.env.HERDR_PANE_ID ? process.env.HERDR_PANE_ID.split('p')[1] : undefined;
const typed = paneNum ? join(dirname(record), `pane-${paneNum}.typed`) : undefined;
const keysFile = paneNum ? join(dirname(record), `pane-${paneNum}.keys`) : undefined;
const screenFile = paneNum ? join(dirname(record), `pane-${paneNum}.screen`) : undefined;
const agentFile = paneNum ? join(dirname(record), `pane-${paneNum}.agent.json`) : undefined;

const logDir = join(agyHome, 'brain', id, '.system_generated', 'logs');
mkdirSync(logDir, { recursive: true });
const transcriptPath = join(logDir, 'transcript.jsonl');

const steps = [];
if (existsSync(transcriptPath)) {
  for (const line of readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean)) {
    try {
      steps.push(JSON.parse(line));
    } catch {}
  }
}

const flushRewrite = () => {
  writeFileSync(transcriptPath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
};
const appendSteps = (items) => {
  steps.push(...items);
  appendFileSync(transcriptPath, items.map((s) => JSON.stringify(s)).join('\n') + '\n');
};

const setAgent = (agent_status) => {
  if (agentFile) {
    writeFileSync(agentFile, JSON.stringify({ agent: 'agy', agent_status, agent_session: { kind: 'path', value: transcriptPath, agent: 'agy' } }));
  }
};

let stepIdx = steps.length ? Math.max(...steps.map((s) => (typeof s.step_index === 'number' ? s.step_index : 0))) : 0;
let keysTaken = 0;
let taken = 0;
let pendingTrust = false;
let pendingQuestion = null;
let handledForeign = false;

const handleText = (text, opts = {}) => {
  const ts = new Date().toISOString();
  if (text === '/compact') {
    stepIdx += 1;
    appendSteps([
      { type: 'CHECKPOINT', step_index: stepIdx, status: 'DONE', content: 'Compacted context', created_at: ts },
    ]);
    return;
  }
  if (text.includes('trigger-question') && process.env.STUB_QUESTION_SCREEN && screenFile) {
    setAgent('blocked');
    const uStep = ++stepIdx;
    const pStep = ++stepIdx;
    appendSteps([
      { type: 'USER_INPUT', step_index: uStep, source: 'USER_EXPLICIT', content: text, created_at: ts },
      {
        type: 'PLANNER_RESPONSE',
        step_index: pStep,
        status: 'RUNNING',
        model: flag('--model') ?? 'gemini-3',
        tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }] } }],
        created_at: ts,
      },
    ]);
    writeFileSync(screenFile, readFileSync(process.env.STUB_QUESTION_SCREEN, 'utf8'));
    pendingQuestion = { uStep, pStep, text };
    return;
  }
  const uStep = ++stepIdx;
  const pStep = ++stepIdx;
  const entryUser = { type: 'USER_INPUT', step_index: uStep, source: 'USER_EXPLICIT', content: text, created_at: ts };
  const entryPlanner = { type: 'PLANNER_RESPONSE', step_index: pStep, status: 'DONE', model: flag('--model') ?? 'gemini-3', content: `agy-echo: ${text}`, created_at: ts };
  if (opts.rewriteInPlace && steps.length > 0) {
    // Mutate an earlier step's created_at slightly and rewrite the entire file in place so JsonlTail verifyTail triggers `rewritten: 'lost'`.
    steps[0] = { ...steps[0], rewritten_tick: Date.now() };
    steps.push(entryUser, entryPlanner);
    flushRewrite();
  } else {
    appendSteps([entryUser, entryPlanner]);
  }
};

if (process.env.STUB_TRUST_SCREEN && screenFile && !conv) {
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
  if (pendingQuestion && keysFile && existsSync(keysFile)) {
    const lines = readFileSync(keysFile, 'utf8').split('\n').filter(Boolean);
    const newKeys = lines.slice(keysTaken).flatMap((l) => JSON.parse(l));
    keysTaken = lines.length;
    if (newKeys.length) {
      const q = pendingQuestion;
      pendingQuestion = null;
      rmSync(screenFile, { force: true });
      setAgent('idle');
      const skipped = newKeys.includes('escape');
      const reply = skipped ? 'agy skipped question' : 'agy answered: Red';
      const ts = new Date().toISOString();
      // Update the RUNNING step in place (rewrite!) + append final planner response.
      const idx = steps.findIndex((s) => s.step_index === q.pStep);
      if (idx >= 0) {
        steps[idx] = { ...steps[idx], status: 'DONE' };
      }
      steps.push({ type: 'PLANNER_RESPONSE', step_index: ++stepIdx, status: 'DONE', model: flag('--model') ?? 'gemini-3', content: reply, created_at: ts });
      flushRewrite();
    }
  }
  if (!handledForeign && existsSync(`${record}.foreign`)) {
    handledForeign = true;
    const text = readFileSync(`${record}.foreign`, 'utf8').trim() || 'typed by human in agy tab';
    handleText(text, { rewriteInPlace: true });
  }
  if (!pendingTrust && !pendingQuestion && typed && existsSync(typed)) {
    const all = readFileSync(typed, 'utf8').split('\n').filter(Boolean);
    for (const line of all.slice(taken)) handleText(JSON.parse(line));
    taken = all.length;
  }
  if (existsSync(`${record}.crash-${process.pid}`)) process.exit(1);
  if (!existsSync(quit)) return;
  clearInterval(t);
  process.exit(0);
}, 60);
setTimeout(() => process.exit(0), 120_000);
