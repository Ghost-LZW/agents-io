// A fake `herdr` for the pane e2e (docs/design/session-placement §5.5): never the machine's own.
// State in the JSON file $FAKE_HERDR_STATE (one call per process). `tab create` starts a pane: a
// "shell" (pane-shell.mjs) in the tab's directory with herdr's variables and what a person's rc
// files might set; `pane run` hands it the line; `pane process-info` reports it at its prompt;
// `pane list` gives each tab's pane with its terminal.
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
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
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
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
  out({ sessions: [{ name: 'default', default: true, running: true }] });
  done();
}
if (!state.running) done(1);
const here = dirname(fileURLToPath(import.meta.url));
switch (verb) {
  case 'tab create': {
    if (state.tabFail) done(1);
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
  case 'agent list':
    out({ id: '1', result: { agents: [] } });
    done();
  case 'pane list':
    out({ id: '1', result: { panes: (state.panes ?? []).map((p) => ({ pane_id: p.pane, terminal_id: p.terminal })) } });
    done();
  default:
    done(2);
}
