// A fake `herdr` for the pane e2e (docs/design/session-placement §5.5): never the machine's own.
// State in the JSON file $FAKE_HERDR_STATE (one call per process). `tab create` starts a pane: a
// "shell" (pane-shell.mjs) in the tab's directory with herdr's variables and what a person's rc
// files might set; `pane run` hands it the line; `pane process-info` reports it at its prompt;
// `pane list` gives each tab's pane with its terminal. For typed input: `pane read` shows a Claude
// Code screen whose input box holds what `pane send-text` typed (bracketed-paste marks removed);
// `pane send-keys … enter` hands the box's text to the pane's agent (a line in `pane-<n>.typed`,
// which claude-stub.mjs reads) and empties the box. `dialog: true` on a pane shows a dialog instead.
// Closing (session-placement §5.7): `session list` says the server's identity (`serverId`), `pane
// list` says a pane `exited` once its shell's process ended (this herdr keeps such panes until
// closed), `pane close <pane>` removes it and `tab close <tab>` removes its panes (ending a process
// still running there with SIGHUP, as a closed terminal would: only processes this fake started).
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = process.env.FAKE_HERDR_STATE;
if (!file) process.exit(3);
// One process at a time reads and writes the state (the executor's own polls run herdr beside the
// test's calls): a lock directory, as the test's `setHerdr` takes it too.
const lock = `${file}.lock`;
const until = Date.now() + 10_000;
for (;;) {
  try {
    mkdirSync(lock);
    break;
  } catch {
    if (Date.now() > until) process.exit(4);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
process.on('exit', () => {
  try {
    rmdirSync(lock);
  } catch {}
});
const state = JSON.parse(readFileSync(file, 'utf8'));
// Written beside and renamed over: a test reading the state (without the lock) never sees half of it.
const save = () => {
  writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${file}.${process.pid}.tmp`, file);
};
let argv = process.argv.slice(2);
state.calls = [...(state.calls ?? []), argv];
let server = 'default';
if (argv[0] === '--session') {
  server = argv[1];
  argv = argv.slice(2);
}
const out = (v) => process.stdout.write(JSON.stringify(v) + '\n');
const verb = argv.slice(0, 2).join(' ');
const done = (code = 0) => {
  save();
  process.exit(code);
};
if (verb === 'session list') {
  if (!state.running) done(1);
  out({ sessions: [{ name: 'default', default: true, running: true, id: state.serverId ?? 'fake-server-1' }, ...(state.named ? [{ name: state.named, running: true, default: false }] : [])] });
  done();
}
if (!state.running) done(1);
const here = dirname(fileURLToPath(import.meta.url));
switch (verb) {
  case 'workspace list': {
    const workspaces = state.workspaces ?? [{ workspace_id: 'w1', label: 'default' }];
    out({ id: '1', result: { workspaces } });
    done();
  }
  case 'tab list': {
    const tabs = (state.panes ?? []).filter(p => p.server === server).map(p => ({ tab_id: p.tab ?? p.pane.replace(':p', ':t'), label: p.label }));
    out({ id: '1', result: { tabs } });
    done();
  }
  case 'tab rename': {
    const tab = state.panes.find(p => p.server === server && p.pane === argv[2].replace(':t', ':p'));
    if (!tab) done(1);
    tab.label = argv[3];
    out({ result: {} });
    done();
  }
  case 'workspace create':
  case 'tab create': {
    if (verb === 'workspace create') {
      if (server !== state.named || state.workspaces.length) done(1);
      state.workspaces = [{ workspace_id: 'w1' }];
    }
    if (state.tabFail || (Array.isArray(state.workspaces) && state.workspaces.length === 0)) done(1);
    const n = (state.next ?? 2);
    state.next = n + 1;
    const pane = `w1:p${n}`;
    const cwd = argv[argv.indexOf('--cwd') + 1];
    const label = argv[argv.indexOf('--label') + 1];
    const log = openSync(join(dirname(file), `pane-${n}.log`), 'a');
    const env = { ...process.env, HERDR_PANE_ID: pane, HERDR_TAB_ID: `w1:t${n}`, TERM: 'xterm-e2e', ANTHROPIC_MODEL: 'from-an-rc-file', CLAUDE_CONFIG_DIR: '/from/an/rc/file' };
    delete env.FAKE_HERDR_STATE;
    const child = spawn(process.execPath, [join(here, 'pane-shell.mjs'), join(dirname(file), `pane-${n}.line`)], { cwd, env, detached: true, stdio: ['ignore', log, log] });
    child.unref();
    state.panes = [...(state.panes ?? []), { pane, server, cwd, label, shellPid: child.pid, terminal: `term-${n}` }];
    out({ id: '1', result: { tab: { tab_id: `w1:t${n}` }, root_pane: { pane_id: pane, terminal_id: `term-${n}` } } });
    done();
  }
  case 'pane process-info': {
    const p = (state.panes ?? []).find((x) => x.pane === argv[argv.indexOf('--pane') + 1]);
    if (!p) done(1);
    out({ id: '1', result: { process_info: { shell_pid: p.shellPid, foreground_process_group_id: p.shellPid, foreground_processes: [] } } });
    done();
  }
  case 'pane run': {
    const p = (state.panes ?? []).find((x) => x.pane === argv[2]);
    if (!p) done(1);
    state.lines = [...(state.lines ?? []), { pane: argv[2], line: argv[3] }];
    writeFileSync(join(dirname(file), `pane-${p.pane.split('p')[1]}.line`), argv[3]);
    out({ id: '1', result: {} });
    done();
  }
  case 'agent list': {
    const agents = [];
    for (const p of state.panes ?? []) {
      const n = p.pane.split('p')[1];
      const agentFile = join(dirname(file), `pane-${n}.agent.json`);
      if (existsSync(agentFile)) {
        try {
          const meta = JSON.parse(readFileSync(agentFile, 'utf8'));
          agents.push({ pane_id: p.pane, ...meta });
        } catch {}
      }
    }
    out({ id: '1', result: { agents } });
    done();
  }
  case 'pane list':
    out({ id: '1', result: { panes: (state.panes ?? []).map((p) => ({ pane_id: p.pane, terminal_id: p.terminal, tab_id: p.tab ?? `w1:t${p.pane.split('p')[1]}`, ...(running(p.shellPid) ? {} : { exited: true }) })) } });
    done();
  case 'pane close':
  case 'tab close': {
    const id = argv[2];
    const gone = (state.panes ?? []).filter((p) => (verb === 'pane close' ? p.pane === id : (p.tab ?? `w1:t${p.pane.split('p')[1]}`) === id));
    if (!gone.length) done(1);
    for (const p of gone) {
      try {
        process.kill(p.shellPid, 'SIGHUP');
      } catch {}
    }
    state.closed = [...(state.closed ?? []), ...gone.map((p) => p.pane)];
    state.panes = (state.panes ?? []).filter((p) => !gone.includes(p));
    out({ id: '1', result: {} });
    done();
  }
  case 'pane read': {
    const p = (state.panes ?? []).find((x) => x.pane === argv[2]);
    if (!p) done(1);
    const n = p.pane.split('p')[1];
    const screenFile = join(dirname(file), `pane-${n}.screen`);
    if (existsSync(screenFile)) {
      process.stdout.write(readFileSync(screenFile, 'utf8') + '\n');
      done();
    }
    let kind = p.kind ?? 'claude-code';
    const agentFile = join(dirname(file), `pane-${n}.agent.json`);
    if (existsSync(agentFile)) {
      try {
        const meta = JSON.parse(readFileSync(agentFile, 'utf8'));
        if (meta.agent === 'codex') kind = 'codex';
        else if (meta.agent === 'agy') kind = 'agy';
      } catch {}
    }
    process.stdout.write(screenForKind(kind, p.box ?? '', p.dialog === true, p.cwd) + '\n');
    done();
  }
  case 'pane send-text': {
    const p = (state.panes ?? []).find((x) => x.pane === argv[2]);
    if (!p) done(1);
    state.sent = [...(state.sent ?? []), { pane: argv[2], text: argv[3] }];
    p.box = (p.box ?? '') + argv[3].replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '');
    out({ id: '1', result: {} });
    done();
  }
  case 'pane send-keys': {
    const p = (state.panes ?? []).find((x) => x.pane === argv[2]);
    if (!p) done(1);
    state.keys = [...(state.keys ?? []), { pane: argv[2], keys: argv.slice(3) }];
    const n = p.pane.split('p')[1];
    const screenFile = join(dirname(file), `pane-${n}.screen`);
    if (existsSync(screenFile)) {
      appendFileSync(join(dirname(file), `pane-${n}.keys`), JSON.stringify(argv.slice(3)) + '\n');
    } else if (argv.slice(3).includes('enter') && p.box && !p.dialog) {
      appendFileSync(join(dirname(file), `pane-${n}.typed`), JSON.stringify(p.box) + '\n');
      p.box = '';
    }
    out({ id: '1', result: {} });
    done();
  }
  default:
    done(2);
}

/** Whether a pane's process still runs (a zombie has ended). */
function running(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return false;
  }
}

/** Screen renderer by kind (`claude-code`, `codex`, `agy`). */
function screenForKind(kind, box, dialog, cwd) {
  if (kind === 'codex') {
    const rule = '─'.repeat(120);
    const lines = box.split('\n');
    return [
      '',
      '  >_ OpenAI Codex (v0.174.0)',
      `     ${cwd ?? '/workspace/app'}`,
      '',
      rule,
      `› ${lines[0]}`,
      ...lines.slice(1).map((l) => `  ${l}`),
      rule,
      '  stub-model default · ' + (cwd ?? '/workspace/app'),
      '  ← for agents · ? for shortcuts',
    ].join('\n');
  }
  if (kind === 'agy') {
    const rule = '─'.repeat(120);
    const lines = box.split('\n');
    return [
      '',
      '      ▄▀▀▄        Antigravity CLI 1.5.26',
      `     ▀▀▀▀▀▀       ${cwd ?? '/workspace/app'}`,
      '',
      rule,
      `> ${lines[0]}`,
      ...lines.slice(1).map((l) => `  ${l}`),
      rule,
      '? for shortcuts                                                                              auto · Sample Model · high',
    ].join('\n');
  }
  return screen(box, dialog);
}

/** A Claude Code 2.1 screen as `pane read --source visible` prints it. */
function screen(box, dialog) {
  const rule = '─'.repeat(60);
  const head = ['╭───────────────────────────────╮', '│ ✻ Welcome to Claude Code!     │', '╰───────────────────────────────╯', ''];
  if (dialog) return [...head, '╭' + '─'.repeat(40) + '╮', '│ Do you want to proceed?                │', '│ ❯ 1. Yes                               │', '╰' + '─'.repeat(40) + '╯'].join('\n');
  const lines = box.split('\n');
  return [...head, rule, `> ${lines[0]}`, ...lines.slice(1).map((l) => `  ${l}`), rule, '  ? for shortcuts'].join('\n');
}
