// A stand-in for Claude Code's terminal UI in the pane e2e: it records what it was started with
// (argv, the variables the test looks at, its pid and directory), writes its registry file naming
// its --session-id, then the initial prompt's turn in its transcript, as Claude Code would, and
// stays until the test lets it go. What is typed into its pane and entered (the fake herdr's
// `pane-<n>.typed`) becomes a turn of its transcript too: the user line, `echo: <text>`, its end.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('2.1.322 (Claude Code)\n');
  process.exit(0);
}
const flag = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : undefined);
// A start again after an exit resumes the conversation (`--resume <id>`, session-placement §5.6 step 1c): the same transcript.
const id = flag('--session-id') ?? flag('--resume');
const prompt = argv.includes('--') ? argv[argv.indexOf('--') + 1] : undefined;
const dir = process.env.CLAUDE_CONFIG_DIR;
const record = process.env.STUB_RECORD;
let currentModel = flag('--model') ?? 'none';
const env = Object.fromEntries(['ANTHROPIC_MODEL', 'E2E_SECRET', 'TERM', 'HERDR_PANE_ID', 'HTTPS_PROXY', 'CLAUDE_CONFIG_DIR'].map((k) => [k, process.env[k] ?? null]));
appendFileSync(record, JSON.stringify({ argv, env, pid: process.pid, cwd: process.cwd() }) + '\n');
mkdirSync(join(dir, 'sessions'), { recursive: true });
const reg = join(dir, 'sessions', `${process.pid}.json`);
// Its process's start, as Claude Code writes it (`ps lstart` text in UTC): how a restarted executor knows the registry file is this process's.
let procStart;
try {
  procStart = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } }).trim();
} catch {}
const writeReg = (status) =>
  writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: id, cwd: process.cwd(), kind: 'interactive', entrypoint: 'cli', status, procStart }));

const paneNum = process.env.HERDR_PANE_ID ? process.env.HERDR_PANE_ID.split('p')[1] : undefined;
const typed = paneNum ? join(dirname(record), `pane-${paneNum}.typed`) : undefined;
const keysFile = paneNum ? join(dirname(record), `pane-${paneNum}.keys`) : undefined;
const screenFile = paneNum ? join(dirname(record), `pane-${paneNum}.screen`) : undefined;
const agentFile = paneNum ? join(dirname(record), `pane-${paneNum}.agent.json`) : undefined;
const setAgent = (agent_status) => {
  if (agentFile && (process.env.STUB_WRITE_AGENT === '1' || existsSync(agentFile))) {
    writeFileSync(agentFile, JSON.stringify({ agent: 'claude', agent_status }));
  }
};

const addDirArg = flag('--add-dir');
let pendingAddDir = null;
const renderAddDir = (template, dirPath, cursor) => {
  const withPath = template.replace('/home/demo/.local/share/agents-io-exec/state/session-files/attachments/b_session01', dirPath);
  if (cursor === 1) return withPath;
  return withPath.replace(' ❯ No, exit', '   No, exit').replace('   Yes, add it', ' ❯ Yes, add it');
};
if (process.env.STUB_ADD_DIR_SCREEN && screenFile && (process.env.STUB_ADD_DIR_PATH || addDirArg)) {
  const template = readFileSync(process.env.STUB_ADD_DIR_SCREEN, 'utf8');
  const dirPath = process.env.STUB_ADD_DIR_PATH || addDirArg;
  pendingAddDir = { template, dirPath, cursor: 1 };
  writeFileSync(screenFile, renderAddDir(template, dirPath, 1));
  if (agentFile) writeFileSync(agentFile, JSON.stringify({ agent: 'claude', agent_status: 'blocked' }));
} else {
  writeReg('busy');
}

const folder = join(dir, 'projects', process.cwd().replace(/[^A-Za-z0-9-]/g, '-'));
const transcript = join(folder, `${id}.jsonl`);
let k = 0;
try {
  // Resumed: its turns go on after the ones the transcript has.
  k = readFileSync(transcript, 'utf8').split('\n').filter((l) => l.includes('"type":"user"')).length;
} catch {}
const appendLines = (lines) => {
  mkdirSync(folder, { recursive: true });
  appendFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};

let pendingHold = null;
let pendingApproval = null;
let keysTaken = 0;

/** One turn in the transcript, as Claude Code writes it for a prompt or slash command. */
const handleText = (text) => {
  const ts = new Date().toISOString();
  if (text === '/compact') {
    k += 1;
    appendLines([
      { type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>' }, uuid: `u-${k}-cmd`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 1200 }, uuid: `cb-${k}`, timestamp: ts, sessionId: id, isSidechain: false },
      { type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' }, uuid: `u-${k}-out`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    ]);
    return;
  }
  if (text.startsWith('/model ')) {
    currentModel = text.slice('/model '.length).trim();
    k += 1;
    appendLines([
      { type: 'user', message: { role: 'user', content: '<command-name>/model</command-name>' }, uuid: `u-${k}-cmd`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
      { type: 'user', message: { role: 'user', content: `<local-command-stdout>Set model to ${currentModel}</local-command-stdout>` }, uuid: `u-${k}-out`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    ]);
    return;
  }
  if (text.startsWith('/effort ')) {
    const eff = text.slice('/effort '.length).trim();
    k += 1;
    appendLines([
      { type: 'user', message: { role: 'user', content: '<command-name>/effort</command-name>' }, uuid: `u-${k}-cmd`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
      { type: 'user', message: { role: 'user', content: `<local-command-stdout>Set effort to ${eff}</local-command-stdout>` }, uuid: `u-${k}-out`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    ]);
    return;
  }
  if (text === '/plan') {
    k += 1;
    appendLines([
      { type: 'user', message: { role: 'user', content: '<command-name>/plan</command-name>' }, uuid: `u-${k}-cmd`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
      { type: 'user', message: { role: 'user', content: '<local-command-stdout>Entered plan mode</local-command-stdout>' }, uuid: `u-${k}-out`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    ]);
    return;
  }
  k += 1;
  if (text.includes('HOLD_MID_TURN')) {
    writeReg('busy');
    setAgent('working');
    appendLines([
      { type: 'user', message: { role: 'user', content: text }, uuid: `u-${k}`, promptId: `p-${id.slice(0, 8)}-${k}`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    ]);
    pendingHold = { k, text };
    return;
  }
  if (text.includes('trigger-approval') && process.env.STUB_APPROVAL_SCREEN && screenFile) {
    writeReg('busy');
    appendLines([
      { type: 'user', message: { role: 'user', content: text }, uuid: `u-${k}`, promptId: `p-${id.slice(0, 8)}-${k}`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
      { type: 'assistant', message: { id: `msg_${k}_pre`, role: 'assistant', model: currentModel, content: [{ type: 'tool_use', id: `tu_${k}`, name: 'Bash', input: { command: 'ls -la /etc/hosts' } }], stop_reason: 'tool_use' }, uuid: `a-${k}-pre`, timestamp: ts, sessionId: id, isSidechain: false },
    ]);
    writeFileSync(screenFile, readFileSync(process.env.STUB_APPROVAL_SCREEN, 'utf8'));
    if (agentFile) writeFileSync(agentFile, JSON.stringify({ agent: 'claude', agent_status: 'blocked' }));
    pendingApproval = { k, text };
    return;
  }
  appendLines([
    { type: 'user', message: { role: 'user', content: text }, uuid: `u-${k}`, promptId: `p-${id.slice(0, 8)}-${k}`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    { type: 'assistant', message: { id: `msg_${k}`, role: 'assistant', model: currentModel, content: [{ type: 'text', text: `echo: ${text}` }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: `a-${k}`, timestamp: ts, sessionId: id, isSidechain: false },
    { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: `s-${k}`, timestamp: ts, sessionId: id, isSidechain: false },
  ]);
};

if (!pendingAddDir) {
  if (prompt) handleText(prompt);
  if (!pendingHold && !pendingApproval) {
    writeReg('idle');
    setAgent('idle');
  }
}
let taken = 0;
const quit = `${record}.quit`;
// SIGTERM (a close, session-placement §5.7) ends it as /exit would: its registry file removed, the
// last line written, exit 0, unless the test said to ignore it (`.ignore-term`). `.crash-<pid>` ends it at
// once without cleaning up (a crash: its registry file stays).
process.on('SIGTERM', () => {
  if (existsSync(`${record}.ignore-term`)) return;
  appendFileSync(`${record}.ended`, JSON.stringify({ ended: 'SIGTERM', pid: process.pid }) + '\n');
  rmSync(reg, { force: true });
  process.exit(0);
});
const t = setInterval(() => {
  if (pendingAddDir && keysFile && existsSync(keysFile)) {
    const lines = readFileSync(keysFile, 'utf8').split('\n').filter(Boolean);
    const newKeys = lines.slice(keysTaken).flatMap((l) => JSON.parse(l));
    keysTaken = lines.length;
    for (const k of newKeys) {
      if (!pendingAddDir) break;
      if (k === 'down') {
        pendingAddDir.cursor = 2;
        writeFileSync(screenFile, renderAddDir(pendingAddDir.template, pendingAddDir.dirPath, 2));
      } else if (k === 'up') {
        pendingAddDir.cursor = 1;
        writeFileSync(screenFile, renderAddDir(pendingAddDir.template, pendingAddDir.dirPath, 1));
      } else if (k === 'escape' || (k === 'enter' && pendingAddDir.cursor === 1)) {
        rmSync(screenFile, { force: true });
        process.exit(0);
      } else if (k === 'enter' && pendingAddDir.cursor === 2) {
        pendingAddDir = null;
        rmSync(screenFile, { force: true });
        writeReg('busy');
        if (prompt) handleText(prompt);
        if (!pendingHold && !pendingApproval) {
          writeReg('idle');
          setAgent('idle');
        }
      }
    }
  }
  if (pendingAddDir) {
    if (existsSync(`${record}.crash-${process.pid}`)) process.exit(1);
    if (!existsSync(quit)) return;
    clearInterval(t);
    rmSync(reg, { force: true });
    process.exit(0);
  }
  if (pendingHold && existsSync(`${record}.release`)) {
    const h = pendingHold;
    pendingHold = null;
    const ts = new Date().toISOString();
    appendLines([
      { type: 'assistant', message: { id: `msg_${h.k}`, role: 'assistant', model: currentModel, content: [{ type: 'text', text: `echo: ${h.text}` }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: `a-${h.k}`, timestamp: ts, sessionId: id, isSidechain: false },
      { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: `s-${h.k}`, timestamp: ts, sessionId: id, isSidechain: false },
    ]);
    writeReg('idle');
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
      writeReg('idle');
      const denied = newKeys.includes('escape') || newKeys.includes('4');
      const ts = new Date().toISOString();
      appendLines([
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu_${a.k}`, content: denied ? 'Denied' : 'ok', is_error: denied }] }, uuid: `tr-${a.k}`, timestamp: ts, sessionId: id, isSidechain: false },
        { type: 'assistant', message: { id: `msg_${a.k}`, role: 'assistant', model: currentModel, content: [{ type: 'text', text: denied ? 'denied bash' : 'approved bash' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: `a-${a.k}`, timestamp: ts, sessionId: id, isSidechain: false },
        { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: `s-${a.k}`, timestamp: ts, sessionId: id, isSidechain: false },
      ]);
    }
  }
  if (!pendingHold && !pendingApproval && typed && existsSync(typed)) {
    const all = readFileSync(typed, 'utf8').split('\n').filter(Boolean);
    for (const line of all.slice(taken)) handleText(JSON.parse(line));
    taken = all.length;
  }
  if (existsSync(`${record}.crash-${process.pid}`)) process.exit(1);
  if (!existsSync(quit)) return;
  clearInterval(t);
  rmSync(reg, { force: true });
  process.exit(0);
}, 60);
setTimeout(() => process.exit(0), 120_000);
