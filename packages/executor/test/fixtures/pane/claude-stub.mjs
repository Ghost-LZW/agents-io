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
const env = Object.fromEntries(['ANTHROPIC_MODEL', 'E2E_SECRET', 'TERM', 'HERDR_PANE_ID', 'HTTPS_PROXY', 'CLAUDE_CONFIG_DIR'].map((k) => [k, process.env[k] ?? null]));
appendFileSync(record, JSON.stringify({ argv, env, pid: process.pid, cwd: process.cwd() }) + '\n');
mkdirSync(join(dir, 'sessions'), { recursive: true });
const reg = join(dir, 'sessions', `${process.pid}.json`);
// Its process's start, as Claude Code writes it (`ps lstart` text in UTC): how a restarted executor knows the registry file is this process's.
let procStart;
try {
  procStart = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } }).trim();
} catch {}
writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: id, cwd: process.cwd(), kind: 'interactive', entrypoint: 'cli', status: 'busy', procStart }));
const folder = join(dir, 'projects', process.cwd().replace(/[^A-Za-z0-9-]/g, '-'));
let k = 0;
try {
  // Resumed: its turns go on after the ones the transcript has.
  k = readFileSync(join(folder, `${id}.jsonl`), 'utf8').split('\n').filter((l) => l.includes('"type":"user"')).length;
} catch {}
/** One turn in the transcript, as Claude Code writes it for a prompt. */
const turn = (text) => {
  k += 1;
  mkdirSync(folder, { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { type: 'user', message: { role: 'user', content: text }, uuid: `u-${k}`, promptId: `p-${id.slice(0, 8)}-${k}`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    { type: 'assistant', message: { id: `msg_${k}`, role: 'assistant', model: flag('--model') ?? 'none', content: [{ type: 'text', text: `echo: ${text}` }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: `a-${k}`, timestamp: ts, sessionId: id, isSidechain: false },
    { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: `s-${k}`, timestamp: ts, sessionId: id, isSidechain: false },
  ];
  appendFileSync(join(folder, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};
if (prompt) turn(prompt);
// What the fake herdr's Enter handed this pane: each a turn.
const typed = process.env.HERDR_PANE_ID ? join(dirname(record), `pane-${process.env.HERDR_PANE_ID.split('p')[1]}.typed`) : undefined;
let taken = 0;
writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: id, cwd: process.cwd(), kind: 'interactive', entrypoint: 'cli', status: 'idle', procStart }));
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
  if (typed && existsSync(typed)) {
    const all = readFileSync(typed, 'utf8').split('\n').filter(Boolean);
    for (const line of all.slice(taken)) turn(JSON.parse(line));
    taken = all.length;
  }
  if (existsSync(`${record}.crash-${process.pid}`)) process.exit(1);
  if (!existsSync(quit)) return;
  clearInterval(t);
  rmSync(reg, { force: true });
  process.exit(0);
}, 100);
setTimeout(() => process.exit(0), 120_000);
