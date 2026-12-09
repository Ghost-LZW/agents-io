import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyLaunchMaterial,
  badLaunchMaterial,
  checkLaunchAnswer,
  checkLaunchRecord,
  fetchLaunchMaterial,
  launchCommandEnv,
  launchMaterialEvents,
  launchMaterialRequest,
  launchMaterialSection,
  LaunchMaterialSource,
  prepareLaunch,
  repositoryOf,
  runModelCommand,
  sessionWithEvents,
  type HarnessEvent,
  type HarnessSession,
  type LaunchMaterial,
  type LaunchMaterialSection,
} from '@agents-io/protocol';
import { CLAUDE_CODE_LAUNCH_MATERIAL as CLAUDE } from '@agents-io/harness-claude-code';
import { CODEX_LAUNCH_MATERIAL as CODEX } from '@agents-io/harness-codex';

/*
 * Launch material (docs/design/launch-material; INVARIANTS PL-12): a command or a file the owner
 * configures, asked at each launch for `{ v: 1, rev, instructions }`. Every text here is made up; a
 * marker in the instructions must appear nowhere but in the open arguments.
 */

const tmp = (name = 'aio-launch-') => realpathSync(mkdtempSync(join(tmpdir(), name)));
const keyLike = (prefix: string) => [prefix, 'ant', 'api03', 'Qx7'.repeat(10)].join('-');

/** The stub command: what it does is its first argument; it records its argv, stdin, environment and directory. */
function stub() {
  const dir = tmp('aio-launch-stub-');
  writeFileSync(
    join(dir, 'stub.mjs'),
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const dir = ${JSON.stringify(dir)};
const [mode, ...rest] = process.argv.slice(2);
let stdin = '';
const answer = () => readFileSync(dir + '/answer.json', 'utf8');
const record = () => appendFileSync(dir + '/runs.jsonl', JSON.stringify({ mode, rest, stdin, env: process.env, cwd: process.cwd() }) + '\\n');
if (mode === 'noread') { process.stdout.write(answer()); process.exit(0); }
if (mode === 'hang') {
  const c = spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'] });
  writeFileSync(dir + '/child.pid', String(c.pid));
  setInterval(() => {}, 1000);
} else {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (stdin += d));
  process.stdin.on('end', () => {
    record();
    if (mode === 'answer') process.stdout.write(answer());
    else if (mode === 'big') process.stdout.write('x'.repeat(70 * 1024));
    else if (mode === 'junk') process.stdout.write('not json: ' + readFileSync(dir + '/marker', 'utf8'));
    else if (mode === 'exit') { process.stderr.write('the tool said no\\nrefused for token ' + ${JSON.stringify(keyLike('sk'))} + '\\n'); process.exit(3); }
  });
}
`,
  );
  const runs = () => {
    try {
      return readFileSync(join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { mode: string; rest: string[]; stdin: string; env: Record<string, string>; cwd: string });
    } catch {
      return [];
    }
  };
  const section = (mode: string, extra: Partial<LaunchMaterialSection> = {}): LaunchMaterialSection => ({ command: [process.execPath, join(dir, 'stub.mjs'), mode, '{harness}', '{model}', '{cwd}', '{repository}', '{machine}'], ...extra });
  return { dir, runs, section, answer: (a: unknown) => writeFileSync(join(dir, 'answer.json'), typeof a === 'string' ? a : JSON.stringify(a)), marker: (m: string) => writeFileSync(join(dir, 'marker'), m) };
}

const REQ = (cwd: string, model?: string) => {
  const r = launchMaterialRequest('claude-code', model, cwd, 'box-a');
  if (!r.ok) throw new Error(r.message);
  return r.value;
};

const material = (instructions: string, rev = 'r-1'): LaunchMaterial => ({ source: 'command', rev, instructions, ignored: [] });

describe('launch material: the command and its answer', () => {
  it('gets the request on stdin and as whole placeholders, in the minimal environment (no key of the process), with / as its directory; its answer is taken #PL-12', async () => {
    const s = stub();
    const repo = tmp('aio-launch-repo-');
    mkdirSync(join(repo, '.git'));
    const cwd = join(repo, 'sub');
    mkdirSync(cwd);
    const marker = `house-rule-${randomUUID()}`;
    s.answer({ v: 1, rev: 'rev-7', instructions: marker });
    const procEnv = { PATH: '/usr/bin:/bin', HOME: '/home/someone', LANG: 'C.UTF-8', LC_ALL: 'C', ANTHROPIC_API_KEY: keyLike('sk'), GW_TOKEN: 'secret-gw', OTHER: 'x' };
    const r = await fetchLaunchMaterial(s.section('answer'), REQ(cwd, 'model-x'), procEnv);
    expect(r).toEqual({ ok: true, value: { source: 'command', rev: 'rev-7', instructions: marker, ignored: [] } });
    const [run] = s.runs();
    expect(JSON.parse(run!.stdin)).toEqual({ v: 1, harness: 'claude-code', model: 'model-x', cwd, repository: repo, machine: 'box-a' });
    expect(run!.rest).toEqual(['claude-code', 'model-x', cwd, repo, 'box-a']);
    expect(run!.cwd).toBe('/');
    // Only these of the process's own variables (the child adds none of its own that matter here).
    expect(run!.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(run!.env.GW_TOKEN).toBeUndefined();
    expect(run!.env.OTHER).toBeUndefined();
    expect(run!.env).toMatchObject({ PATH: '/usr/bin:/bin', HOME: '/home/someone', LANG: 'C.UTF-8', LC_ALL: 'C' });
    expect(launchCommandEnv(procEnv)).toEqual({ PATH: '/usr/bin:/bin', HOME: '/home/someone', LANG: 'C.UTF-8', LC_ALL: 'C' });
    // No model, no repository: absent from stdin, empty placeholders.
    const bare = tmp('aio-launch-bare-');
    await fetchLaunchMaterial(s.section('answer'), REQ(bare), procEnv);
    const second = s.runs()[1]!;
    expect(JSON.parse(second.stdin)).toEqual({ v: 1, harness: 'claude-code', cwd: bare, machine: 'box-a', ...(repositoryOf(bare) ? { repository: repositoryOf(bare) } : {}) });
    expect(second.rest[1]).toBe('');
  });

  it('a timeout kills the whole group at once; output over 64 KiB, unparsable output and a non-zero exit are skipped whole, saying why without the output; a command that does not read stdin is no error #PL-12', async () => {
    const s = stub();
    const req = REQ(tmp());
    const t0 = Date.now();
    const hang = await fetchLaunchMaterial(s.section('hang', { timeoutMs: 300 }), req);
    expect(hang).toMatchObject({ ok: false, reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(3000);
    const pid = Number(readFileSync(join(s.dir, 'child.pid'), 'utf8'));
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await fetchLaunchMaterial(s.section('big'), req)).toMatchObject({ ok: false, reason: 'too_large' });
    const marker = `junk-${randomUUID()}`;
    s.marker(marker);
    const junk = await fetchLaunchMaterial(s.section('junk'), req);
    expect(junk).toMatchObject({ ok: false, reason: 'unparsable' });
    expect(JSON.stringify(junk)).not.toContain(marker);
    const exit = await fetchLaunchMaterial(s.section('exit'), req);
    expect(exit).toMatchObject({ ok: false, reason: 'exit', message: 'the launch material command exited 3' });
    expect((exit as { stderr: string }).stderr).toContain('[redacted]');
    expect(JSON.stringify(exit)).not.toContain(keyLike('sk'));
    expect(await fetchLaunchMaterial({ command: ['/nonexistent/launch-tool'] }, req)).toMatchObject({ ok: false, reason: 'spawn' });
    // EPIPE: a command that exits without reading its stdin.
    s.answer({ v: 1, rev: 'r', instructions: 'x' });
    expect(await fetchLaunchMaterial(s.section('noread'), req)).toMatchObject({ ok: true, value: { rev: 'r' } });
    expect(await fetchLaunchMaterial({ command: [process.execPath, '-e', 'process.exit(0)'] }, req)).toMatchObject({ ok: false, reason: 'unparsable' });
    // The model resolver is unchanged by the runner it now shares: no stdin, `{name}` only.
    expect(await runModelCommand([process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '{name}', '{harness}'], { name: 'fast', env: process.env, timeoutMs: 5000 })).toEqual({ ok: true, value: ['fast', '{harness}'] });
  });

  it('only v, rev and instructions are taken: a forbidden top-level name (an environment, a config directory, a sign-in, a credential helper) refuses the whole answer; other names are ignored by name; a credential in the text or the rev refuses it; a git hash is a rev #PL-12', () => {
    const ok = { v: 1, rev: 'r1', instructions: 'be brief' };
    expect(checkLaunchAnswer(ok, 'command')).toEqual({ ok: true, value: { source: 'command', rev: 'r1', instructions: 'be brief', ignored: [] } });
    for (const k of ['env', 'unset', 'CODEX_HOME', 'codexHome', 'claudeHome', 'CLAUDE_CONFIG_DIR', 'configDir', 'apiKeyHelper', 'token', 'credentials', 'authorization', 'cookie'])
      expect(checkLaunchAnswer({ ...ok, [k]: { anything: 1 } }, 'command'), k).toMatchObject({ ok: false, reason: 'forbidden' });
    // Ignored: the names, never the values (not even read), at most 16.
    const later = checkLaunchAnswer({ ...ok, plugins: ['/p'], settings: { apiKeyHelper: 'x' }, skills: 1 }, 'command');
    expect(later).toEqual({ ok: true, value: { source: 'command', rev: 'r1', instructions: 'be brief', ignored: ['plugins', 'settings', 'skills'] } });
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field${i}${'y'.repeat(70)}`, i]));
    const capped = checkLaunchAnswer({ ...ok, ...many }, 'command');
    expect(capped.ok && capped.value.ignored).toHaveLength(16);
    expect(capped.ok && capped.value.ignored.every((n) => n.length <= 64)).toBe(true);
    expect(checkLaunchAnswer({ ...ok, v: 2 }, 'command')).toMatchObject({ ok: false, reason: 'version' });
    expect(checkLaunchAnswer({ rev: 'r', instructions: 'x' }, 'command')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(checkLaunchAnswer([ok], 'command')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(checkLaunchAnswer({ ...ok, rev: 'has space' }, 'command')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(checkLaunchAnswer({ ...ok, rev: 'x'.repeat(129) }, 'command')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(checkLaunchAnswer({ ...ok, rev: '' }, 'command')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(checkLaunchAnswer({ v: 1, rev: '', instructions: '' }, 'command')).toEqual({ ok: true, value: { source: 'command', rev: '', instructions: '', ignored: [] } });
    expect(checkLaunchAnswer({ v: 1, rev: '', instructions: '', layers: [], notes: [] }, 'command')).toEqual({ ok: true, value: { source: 'command', rev: '', instructions: '', ignored: ['layers', 'notes'] } });
    expect(checkLaunchAnswer({ v: 1, rev: '', instructions: '', env: {} }, 'command')).toMatchObject({ ok: false, reason: 'forbidden' });
    expect(checkLaunchAnswer({ ...ok, instructions: 3 }, 'command')).toMatchObject({ ok: false, reason: 'invalid' });
    const sha = 'a'.repeat(8) + '0123456789abcdef0123456789abcdef';
    expect(checkLaunchAnswer({ ...ok, rev: sha }, 'command')).toMatchObject({ ok: true, value: { rev: sha } });
    expect(checkLaunchAnswer({ ...ok, rev: keyLike('sk') }, 'command')).toMatchObject({ ok: false, reason: 'forbidden' });
    for (const t of [`use ${keyLike('sk')} for the gateway`, 'send Authorization: Bearer abcdefghijklmnop0123', 'fetch https://x.example/a?token=0123456789abcdef', 'Basic dXNlcjpwYXNzd29yZA==', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0'])
      expect(checkLaunchAnswer({ ...ok, instructions: t }, 'command'), t).toMatchObject({ ok: false, reason: 'forbidden' });
    // Ordinary prose is not a credential: a plain Markdown file of house rules must pass.
    for (const t of ['Keep the basic configuration unchanged.', 'Prefer basic implementations.', 'Use Bearer authentication for the API.', 'See https://example.com/search?key=value for the query form.', 'prefer pk_unique_constraints_here naming', 'Basic ConfigurationOverview pages stay short.'])
      expect(checkLaunchAnswer({ ...ok, instructions: t }, 'command'), t).toMatchObject({ ok: true });
    // Ordinary text with a hash in it is fine.
    expect(checkLaunchAnswer({ ...ok, instructions: `pinned at ${'0123456789abcdef'.repeat(4)}` }, 'command')).toMatchObject({ ok: true });
    // Over 32 KiB: dropped whole, never cut.
    expect(checkLaunchAnswer({ ...ok, instructions: 'z'.repeat(32 * 1024 + 1) }, 'command')).toMatchObject({ ok: false, reason: 'too_large' });
    expect(checkLaunchAnswer({ ...ok, instructions: 'z'.repeat(32 * 1024) }, 'command')).toMatchObject({ ok: true });
  });

  it('the file form needs no tool: plain text is the instructions with a sha256 rev, .json is an answer; a missing file, a FIFO and an over-cap file are skipped, never read whole #PL-12', async () => {
    const dir = tmp();
    const md = join(dir, 'launch.md');
    writeFileSync(md, '# House rules\n\nAnswer in one paragraph.\n');
    const req = REQ(dir);
    const plain = await fetchLaunchMaterial({ file: md }, req);
    expect(plain).toMatchObject({ ok: true, value: { source: 'file', instructions: '# House rules\n\nAnswer in one paragraph.\n', ignored: [] } });
    const rev = plain.ok ? plain.value.rev : '';
    expect(rev).toMatch(/^sha256:[0-9a-f]{16}$/);
    writeFileSync(md, '# House rules\n\nAnswer in two paragraphs.\n');
    const edited = await fetchLaunchMaterial({ file: md }, req);
    expect(edited.ok && edited.value.rev).not.toBe(rev);
    writeFileSync(md, '');
    expect(await fetchLaunchMaterial({ file: md }, req)).toMatchObject({ ok: true, value: { instructions: '' } });
    const json = join(dir, 'launch.json');
    writeFileSync(json, JSON.stringify({ v: 1, rev: '2026-12-05.1', instructions: 'from json', later: true }));
    expect(await fetchLaunchMaterial({ file: json }, req)).toEqual({ ok: true, value: { source: 'file', rev: '2026-12-05.1', instructions: 'from json', ignored: ['later'] } });
    const marker = `bad-json-${randomUUID()}`;
    writeFileSync(json, `{ "v": 1, ${marker}`);
    const bad = await fetchLaunchMaterial({ file: json }, req);
    expect(bad).toMatchObject({ ok: false, reason: 'unparsable' });
    expect(JSON.stringify(bad)).not.toContain(marker);
    expect(await fetchLaunchMaterial({ file: join(dir, 'missing.md') }, req)).toMatchObject({ ok: false, reason: 'file' });
    writeFileSync(md, 'q'.repeat(32 * 1024 + 1));
    expect(await fetchLaunchMaterial({ file: md }, req)).toMatchObject({ ok: false, reason: 'too_large' });
    const fifo = join(dir, 'fifo.md');
    execFileSync('mkfifo', [fifo]);
    const t0 = Date.now();
    expect(await fetchLaunchMaterial({ file: fifo, timeoutMs: 500 }, req)).toMatchObject({ ok: false, reason: 'file' });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await fetchLaunchMaterial({ file: dir }, req)).toMatchObject({ ok: false, reason: 'file' });
  });

  it('the section: exactly one of command and file, an absolute program, ~/ expanded; a request refuses a model id that would read as an option #PL-12', () => {
    expect(badLaunchMaterial({})).toMatch(/exactly one/);
    expect(badLaunchMaterial({ command: ['/bin/x'], file: '/f' })).toMatch(/exactly one/);
    expect(badLaunchMaterial({ command: ['my-tool'] })).toMatch(/absolute path/);
    expect(badLaunchMaterial({ file: 'rel/launch.md' })).toMatch(/absolute path or start with ~\//);
    expect(launchMaterialSection({ file: '~/agents/launch.md', onFail: 'refuse' }, '/home/someone')).toEqual({ file: '/home/someone/agents/launch.md', onFail: 'refuse' });
    expect(launchMaterialRequest('codex', '--dangerous', '/w', 'm')).toMatchObject({ ok: false });
    expect(launchMaterialRequest('codex', 'gpt-x', 'relative', 'm')).toMatchObject({ ok: false });
    expect(launchMaterialRequest('codex', 'claude-x[1m]', '/', 'm')).toMatchObject({ ok: true, value: { model: 'claude-x[1m]' } });
  });
});

describe('launch material: applied to a launch', () => {
  const base = { cwd: '/w', run: { harness: 'h', model: 'model-x', profile: 'default' } };

  it("goes after the session's own instructions; without them after the instance's native text (Codex developerInstructions, Claude Code's preset append); a prompt that replaces Claude Code's is never touched; Codex's env never #PL-12", () => {
    const m = material('MATERIAL');
    expect(applyLaunchMaterial({ ...base, instructions: 'OWN' }, m, { support: CODEX, hosting: 'headless' })).toEqual({ ok: true, args: { ...base, instructions: 'OWN\n\nMATERIAL' } });
    expect(applyLaunchMaterial({ ...base, options: { developerInstructions: 'NATIVE' } }, m, { support: CODEX, hosting: 'headless' })).toEqual({ ok: true, args: { ...base, options: { developerInstructions: 'NATIVE' }, instructions: 'NATIVE\n\nMATERIAL' } });
    const codex = applyLaunchMaterial({ ...base, instructions: 'OWN' }, m, { support: CODEX, hosting: 'headless' });
    expect(codex.ok && codex.args).not.toHaveProperty('env');
    const sdk = { sdk: { systemPrompt: { type: 'preset', preset: 'claude_code', append: 'NATIVE' } } };
    expect(applyLaunchMaterial({ ...base, options: sdk }, m, { support: CLAUDE, hosting: 'headless' })).toEqual({ ok: true, args: { ...base, options: sdk, instructions: 'NATIVE\n\nMATERIAL', env: { LAUNCH_MATERIAL_REV: 'r-1' } } });
    expect(applyLaunchMaterial({ ...base, env: { A: '1' } }, m, { support: CLAUDE, hosting: 'headless' })).toEqual({ ok: true, args: { ...base, instructions: 'MATERIAL', env: { A: '1', LAUNCH_MATERIAL_REV: 'r-1' } } });
    for (const sp of ['my own prompt', { type: 'preset', preset: 'claude_code', append: 'x', excludeDynamicSections: true }, { type: 'preset', preset: 'other' }])
      expect(applyLaunchMaterial({ ...base, options: { sdk: { systemPrompt: sp } } }, m, { support: CLAUDE, hosting: 'headless' })).toMatchObject({ ok: false, reason: 'prompt_replaced' });
    // The session's own instructions replace a replaced prompt today: then the material follows them.
    expect(applyLaunchMaterial({ ...base, instructions: 'OWN', options: { sdk: { systemPrompt: 'mine' } } }, m, { support: CLAUDE, hosting: 'headless' })).toMatchObject({ ok: true, args: { instructions: 'OWN\n\nMATERIAL' } });
    // A pane reads no options.sdk; over 96 KiB in its one argument: too large.
    expect(applyLaunchMaterial({ ...base, options: sdk }, m, { support: CLAUDE, hosting: 'pane' })).toMatchObject({ ok: true, args: { instructions: 'MATERIAL' } });
    expect(applyLaunchMaterial({ ...base, instructions: 'o'.repeat(90 * 1024) }, material('m'.repeat(8 * 1024)), { support: CLAUDE, hosting: 'pane' })).toMatchObject({ ok: false, reason: 'too_large' });
    // Empty instructions: nothing appended, the rev still set; empty rev + empty instructions: untouched, no env set.
    expect(applyLaunchMaterial({ ...base, instructions: 'OWN' }, material(''), { support: CLAUDE, hosting: 'headless' })).toEqual({ ok: true, args: { ...base, instructions: 'OWN', env: { LAUNCH_MATERIAL_REV: 'r-1' } } });
    const untouched = { ...base, instructions: 'OWN' };
    const noMat = applyLaunchMaterial(untouched, { source: 'command', rev: '', instructions: '', ignored: [] }, { support: CLAUDE, hosting: 'headless' });
    expect(noMat).toEqual({ ok: true, args: untouched });
    expect(noMat.ok && noMat.args).toBe(untouched);
  });

  it('without the section, for another kind, the isolated posture or an ephemeral turn: the very same arguments and nothing asked; skip says why and opens as without; refuse fails launch_material_failed #PL-12', async () => {
    const s = stub();
    s.answer({ v: 1, rev: 'r9', instructions: 'MATERIAL' });
    const args = { ...base, cwd: tmp(), instructions: 'OWN' };
    const r00 = await prepareLaunch(undefined, args, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
    expect(r00).toEqual({ ok: true, args });
    expect(r00.ok && r00.args).toBe(args);
    const none = new LaunchMaterialSource(() => undefined);
    const r0 = await prepareLaunch(none, args, { kind: 'claude-code', support: CLAUDE, hosting: 'pane' });
    expect(r0.ok && r0.args).toBe(args);
    const src = new LaunchMaterialSource(() => s.section('answer'));
    for (const [a, o] of [
      [args, { kind: 'acp', support: undefined, hosting: 'headless' }],
      [{ ...args, isolatedPosture: true }, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' }],
      [args, { kind: 'codex', support: CODEX, hosting: 'headless', ephemeral: true }],
    ] as const) {
      const r = await prepareLaunch(src, a, o);
      expect(r).toEqual({ ok: true, args: a });
      expect(r.ok && r.args).toBe(a);
    }
    expect(src.runs).toBe(0);
    const applied = await prepareLaunch(src, args, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
    expect(applied).toEqual({ ok: true, args: { ...args, instructions: 'OWN\n\nMATERIAL', env: { LAUNCH_MATERIAL_REV: 'r9' } }, outcome: { state: 'applied', source: 'command', rev: 'r9', bytes: 8 } });
    // The same request again within 10 s: no second run; another request runs.
    await prepareLaunch(src, args, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
    expect(src.runs).toBe(1);
    await Promise.all([prepareLaunch(src, args, { kind: 'codex', support: CODEX, hosting: 'headless' }), prepareLaunch(src, args, { kind: 'codex', support: CODEX, hosting: 'headless' })]);
    expect(src.runs).toBe(2);
    // Skip: the same arguments, the reason; refuse: the stable code.
    const failing = new LaunchMaterialSource(() => s.section('exit'));
    const skipped = await prepareLaunch(failing, args, { kind: 'codex', support: CODEX, hosting: 'headless' });
    expect(skipped).toMatchObject({ ok: true, outcome: { state: 'skipped', source: 'command', reason: 'exit' } });
    expect(skipped.ok && skipped.args).toBe(args);
    const refusing = new LaunchMaterialSource(() => s.section('exit', { onFail: 'refuse' }));
    expect(await prepareLaunch(refusing, args, { kind: 'codex', support: CODEX, hosting: 'headless' })).toMatchObject({ ok: false, error: { code: 'launch_material_failed', detail: { reason: 'exit' } } });
    // A replaced prompt is skipped even under refuse: the owner chose that prompt.
    const replaced = await prepareLaunch(new LaunchMaterialSource(() => s.section('answer', { onFail: 'refuse' })), { ...base, cwd: args.cwd, options: { sdk: { systemPrompt: 'mine' } } }, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
    expect(replaced).toMatchObject({ ok: true, outcome: { state: 'skipped', reason: 'prompt_replaced' } });
    // A host's model id that reads as an option: never given to the command.
    const runs = s.runs().length;
    expect(await prepareLaunch(src, { ...args, run: { ...args.run, model: '-rf' } }, { kind: 'codex', support: CODEX, hosting: 'headless' })).toMatchObject({ ok: true, outcome: { state: 'skipped', reason: 'invalid_request' } });
    expect(s.runs()).toHaveLength(runs);
    // An explicit empty answer (`{ v: 1, rev: "", instructions: "" }`): nothing to deliver; neither skipped nor refused even under refuse.
    s.answer({ v: 1, rev: '', instructions: '' });
    const empty = await prepareLaunch(new LaunchMaterialSource(() => s.section('answer', { onFail: 'refuse' })), args, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
    expect(empty).toEqual({ ok: true, args });
    expect(empty.ok && empty.args).toBe(args);
  });

  it('one budget per launch: a wait for a turn (four run at once) spends it, so a fifth launch is timeout within its budget, not after a whole slot #PL-12', async () => {
    const s = stub();
    const src = new LaunchMaterialSource(() => s.section('hang', { timeoutMs: 400 }));
    const dirs = Array.from({ length: 5 }, () => tmp());
    const started = Date.now();
    const all = await Promise.all(dirs.map(async (d) => ({ r: await src.fetch(REQ(d)), ms: Date.now() - started })));
    for (const { r } of all) expect(r).toMatchObject({ ok: false, reason: 'timeout' });
    // Without the shared deadline the fifth would wait 400 ms for a turn, then run 400 ms more.
    expect(Math.max(...all.map((a) => a.ms))).toBeLessThan(700);
    expect(src.runs).toBeLessThanOrEqual(5);
  });

  it('with the section, an inherited LAUNCH_MATERIAL_REV is dropped from the process before any launch (it would reach a launch that got none); without it, the environment is untouched #PL-12', async () => {
    const was = process.env.LAUNCH_MATERIAL_REV;
    try {
      process.env.LAUNCH_MATERIAL_REV = 'inherited';
      const args = { ...base, cwd: tmp() };
      await prepareLaunch(new LaunchMaterialSource(() => undefined), args, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
      expect(process.env.LAUNCH_MATERIAL_REV).toBe('inherited');
      await prepareLaunch(new LaunchMaterialSource(() => ({ file: join(tmp(), 'absent.md') })), { ...args, isolatedPosture: true }, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
      expect(process.env.LAUNCH_MATERIAL_REV).toBeUndefined();
    } finally {
      if (was === undefined) delete process.env.LAUNCH_MATERIAL_REV;
      else process.env.LAUNCH_MATERIAL_REV = was;
    }
  });

  it('what leaves the process is names and a rev: the event and notice carry no text; a forged or malformed record is rebuilt or dropped #PL-12', async () => {
    const marker = `secret-rule-${randomUUID()}`;
    const dir = tmp();
    writeFileSync(join(dir, 'launch.md'), marker);
    const src = new LaunchMaterialSource(() => ({ file: join(dir, 'launch.md') }));
    const r = await prepareLaunch(src, { ...base, cwd: dir }, { kind: 'claude-code', support: CLAUDE, hosting: 'headless' });
    expect(r.ok && r.args.instructions).toBe(marker);
    const events = launchMaterialEvents(r.ok ? r.outcome! : ({} as never), true);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(marker);
    const skipped = launchMaterialEvents({ state: 'skipped', source: 'file', reason: 'file', message: 'the launch material file cannot be read (ENOENT)' }, true);
    expect(skipped.map((e) => e.body)).toEqual([
      { t: 'launch.material', state: 'skipped', source: 'file', reason: 'file', message: 'the launch material file cannot be read (ENOENT)' },
      { t: 'notice', code: 'launch_material', message: 'launch material skipped (file): the launch material file cannot be read (ENOENT); the agent started without it' },
    ]);
    // A record from an untrusted writer, checked field by field.
    expect(checkLaunchRecord({ t: 'launch.material', state: 'applied', source: 'command', rev: 'r1', bytes: 5, ignored: ['plugins'] })).toEqual({ t: 'launch.material', state: 'applied', source: 'command', rev: 'r1', bytes: 5, ignored: ['plugins'] });
    expect(checkLaunchRecord({ t: 'launch.material', state: 'mystery', source: 'command' })).toBeUndefined();
    expect(checkLaunchRecord({ t: 'launch.material', state: 'applied', source: 'shell' })).toBeUndefined();
    const forged = checkLaunchRecord({ t: 'launch.material', state: 'skipped', source: 'file', rev: `bad rev ${marker}`, bytes: -1, ignored: [...Array.from({ length: 30 }, (_, i) => `n${i}`), 7, keyLike('sk')], reason: 'whatever', message: `line one\n${keyLike('sk')} ${'m'.repeat(400)}`, instructions: marker, extra: 1 })!;
    expect(forged).not.toHaveProperty('rev');
    expect(forged).not.toHaveProperty('bytes');
    expect(forged).not.toHaveProperty('instructions');
    expect(forged).not.toHaveProperty('extra');
    expect(forged.ignored).toHaveLength(16);
    expect(forged.reason).toBe('invalid');
    expect(forged.message!.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(forged)).not.toContain(keyLike('sk'));
    expect(JSON.stringify(forged)).not.toContain(marker);
  });

  it('an in-process launch writes its outcome first in the session stream, the session otherwise as it was #PL-12', async () => {
    const theirs: HarnessEvent = { ts: 2, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'n1' } };
    const calls: string[] = [];
    const s = {
      nativeId: () => 'n1',
      async startTurn() {
        calls.push('startTurn');
      },
      async steer() {
        return 'unsupported' as const;
      },
      async interrupt() {},
      async respond() {},
      async close() {},
      events: (async function* () {
        yield theirs;
      })(),
    } satisfies HarnessSession;
    const w = sessionWithEvents(s, launchMaterialEvents({ state: 'applied', source: 'file', rev: 'r', bytes: 1 }, false, 1));
    const got: HarnessEvent[] = [];
    for await (const e of w.events) got.push(e);
    expect(got.map((e) => e.body.t)).toEqual(['launch.material', 'session.bound']);
    // One-shot: a second iteration never yields the outcome again.
    const again: HarnessEvent[] = [];
    for await (const e of w.events) again.push(e);
    expect(again.map((e) => e.body.t)).not.toContain('launch.material');
    expect(w.nativeId()).toBe('n1');
    await w.startTurn('t', []);
    expect(calls).toEqual(['startTurn']);
    expect(sessionWithEvents(s, [])).toBe(s);
  });
});
