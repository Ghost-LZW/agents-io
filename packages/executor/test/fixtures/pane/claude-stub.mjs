// A stand-in for Claude Code's terminal UI in the pane e2e: it records what it was started with
// (argv, the variables the test looks at, its pid and directory), writes its registry file naming
// its --session-id, then the initial prompt's turn in its transcript, as Claude Code would, and
// stays until the test lets it go.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('2.1.322 (Claude Code)\n');
  process.exit(0);
}
const flag = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : undefined);
const id = flag('--session-id');
const prompt = argv.includes('--') ? argv[argv.indexOf('--') + 1] : undefined;
const dir = process.env.CLAUDE_CONFIG_DIR;
const record = process.env.STUB_RECORD;
const env = Object.fromEntries(['ANTHROPIC_MODEL', 'E2E_SECRET', 'TERM', 'HERDR_PANE_ID', 'HTTPS_PROXY', 'CLAUDE_CONFIG_DIR'].map((k) => [k, process.env[k] ?? null]));
appendFileSync(record, JSON.stringify({ argv, env, pid: process.pid, cwd: process.cwd() }) + '\n');
mkdirSync(join(dir, 'sessions'), { recursive: true });
const reg = join(dir, 'sessions', `${process.pid}.json`);
writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: id, cwd: process.cwd(), kind: 'interactive', entrypoint: 'cli', status: 'busy' }));
if (prompt) {
  const folder = join(dir, 'projects', process.cwd().replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(folder, { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { type: 'user', message: { role: 'user', content: prompt }, uuid: 'u-1', promptId: `p-${id.slice(0, 8)}`, timestamp: ts, sessionId: id, cwd: process.cwd(), isSidechain: false, entrypoint: 'cli' },
    { type: 'assistant', message: { id: 'msg_1', role: 'assistant', model: flag('--model') ?? 'none', content: [{ type: 'text', text: `echo: ${prompt}` }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: 'a-1', timestamp: ts, sessionId: id, isSidechain: false },
    { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: 's-1', timestamp: ts, sessionId: id, isSidechain: false },
  ];
  writeFileSync(join(folder, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: id, cwd: process.cwd(), kind: 'interactive', entrypoint: 'cli', status: 'idle' }));
const quit = `${record}.quit`;
const t = setInterval(() => {
  if (!existsSync(quit)) return;
  clearInterval(t);
  rmSync(reg, { force: true });
  process.exit(0);
}, 100);
setTimeout(() => process.exit(0), 120_000);
