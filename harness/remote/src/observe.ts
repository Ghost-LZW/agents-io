import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { KernelContext, ModuleCliArgs } from '@agents-io/protocol';
import { EnrollError } from './enroll.js';
import { observeSessionKey, type ExecutorHost, type ObservedView } from './host.js';
import { RemoteHarness } from './session.js';

/*
 * Terminal agents a person started by hand on an executor's machine, on the host (docs/design/
 * observe-only §2.3, §8.1, increment 1b): the `executors` feature keeps each machine's last
 * `observed` list, provides the agent `observe` (one remote adapter for every machine, its launch
 * per session from the adoption's row), adopts with one command, reopens the adopted sessions at
 * start, and forgets one on the owner's word. Adopting opens (idempotently) the session
 * `observe:<machineId>/<nativeId>` through `lanes.open` with `resume`, eagerly: a read-only session
 * gets no turn that would open it.
 *
 *   aio observe [--machine <m>]          the terminal agents of every machine, numbered
 *   aio observe follow <n|ref>           adopt, then attach to it
 *   aio observe adopt <n|ref>            adopt (it shows in `aio sessions`)
 *   aio observe forget <session>         stop following; the log stays
 *
 * A number is never trusted alone: it names the `ref` the last `aio observe` in this terminal
 * showed, and the command refuses when that entry is gone ("list changed").
 */

export const OBSERVE_AGENT = 'observe';

export type ObserveCommand = { op: 'observed'; machine?: string } | { op: 'adopt'; ref: string; machine?: string } | { op: 'forget'; session: string };

/** The `observe` agent's adapter: one for every machine; each session's machine and observe instance come from its adoption. */
export function observeAdapter(kernel: KernelContext, host: () => ExecutorHost): RemoteHarness {
  return new RemoteHarness({
    name: OBSERVE_AGENT,
    launch: { machine: '', target: '' },
    kernel: { db: kernel.db, events: (k, from) => kernel.events(k, from) },
    log: (l, m, d) => kernel.log(l, m, d),
    observe: {
      launchFor: (sessionKey) => {
        const row = host().observeRow(sessionKey);
        const m = row ? host().enroll.machineById(row.machine_id) : undefined;
        return row && m ? { machine: m.name, target: row.harness } : undefined;
      },
    },
  });
}

/** Reopen the adopted sessions' lanes (eagerly: their events flow without a turn), at the feature's start. */
export function reopenAdopted(kernel: KernelContext, host: ExecutorHost): void {
  for (const row of host.observeRows()) {
    void kernel.lanes.open(row.session_key, OBSERVE_AGENT, { eager: true }).catch((e: unknown) => kernel.log('warn', `observe: reopening ${row.session_key}: ${(e as Error).message}`));
  }
}

const fail = (code: string, message: string): never => {
  throw new EnrollError(code, message);
};

/** One `aio observe …` command in the daemon (`module.connect`). */
export async function observeCommand(kernel: KernelContext, host: ExecutorHost, c: ObserveCommand): Promise<unknown> {
  switch (c.op) {
    case 'observed':
      return host.observedLists(c.machine);
    case 'adopt': {
      const list = host.observedLists(c.machine);
      const hits = list.filter((e) => e.ref === c.ref || (e.nativeId !== undefined && e.nativeId === c.ref));
      if (hits.length > 1) fail('ambiguous', `${c.ref} is listed on ${hits.length} machines: give --machine`);
      const e = hits[0] ?? fail('gone', `no terminal agent ${c.ref} in the observed lists now (list changed? run aio observe again)`);
      if (!e.bound || e.nativeId === undefined) fail('unbound', `${e.ref} on ${e.machine} is not bound to a conversation: ${e.note ?? 'unknown'}`);
      if (!e.machineLive) fail('away', `machine ${e.machine} is away; its list is from ${new Date(e.at).toISOString()}`);
      // Already followed (also under an earlier id of the same terminal, before a `/clear`): that session, never a second one.
      const sessionKey = e.session ?? observeSessionKey(e.machineId, e.nativeId!);
      host.adoptObserved({ sessionKey, machineId: e.machineId, harness: e.harness, nativeId: e.nativeId!, by: 'owner (cli)' });
      try {
        await kernel.lanes.open(sessionKey, OBSERVE_AGENT, { eager: true, resume: `${e.machineId}/${e.nativeId}` });
      } catch (err) {
        host.observeEnded(sessionKey, 'ended');
        fail((err as { code?: string }).code ?? 'refused', `${e.machine}: ${(err as Error).message}`);
      }
      return { sessionKey, machine: e.machine, nativeId: e.nativeId };
    }
    case 'forget': {
      const row = host.observeRow(c.session) ?? fail('unknown', `${c.session} is not an observed session (aio observe lists them)`);
      const m = host.enroll.machineById(row.machine_id);
      const open = kernel.lanes.has(c.session) && host.observeForget(c.session, OBSERVE_AGENT, m?.name ?? row.machine_id);
      if (!open) {
        host.observeEnded(c.session, 'forgotten');
        return { session: c.session };
      }
      // The lane writes `session_ended` from the binding's stream, then the binding closes.
      for (let i = 0; i < 60 && !kernel.events(c.session, 0).some((e) => e.body.t === 'notice' && e.body.code === 'session_ended' && e.ts >= row.adopted_at); i++) await new Promise((r) => setTimeout(r, 50));
      await kernel.lanes.close?.(c.session, 'forgotten (aio observe forget)');
      return { session: c.session };
    }
  }
}

// ---- the CLI ---------------------------------------------------------------------------

/** Where the CLI keeps the list it last showed in this terminal (by its parent, the shell). */
const shownFile = () => join(tmpdir(), `aio-observe-${process.getuid?.() ?? 'u'}-${process.ppid}.json`);

function remember(list: ObservedView[]): void {
  try {
    writeFileSync(shownFile(), JSON.stringify(list.map((e) => ({ ref: e.ref, machine: e.machine }))), { mode: 0o600 });
  } catch {
    // a number then needs `aio observe` again
  }
}

function shown(): { ref: string; machine: string }[] | undefined {
  try {
    return JSON.parse(readFileSync(shownFile(), 'utf8')) as { ref: string; machine: string }[];
  } catch {
    return undefined;
  }
}

const time = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const whereOf = (e: ObservedView) => [e.where.mux !== 'none' ? [e.where.mux, e.where.server, e.where.pane].filter(Boolean).join(' ') : '', e.where.terminal ?? ''].filter(Boolean).join(' · ') || '-';

export function renderObserved(list: ObservedView[]): string {
  if (!list.length) {
    return (
      'no terminal agents seen: an executor lists the claude sessions started by hand on its machine.\n' +
      'On that machine (this one too): aio exec join <invite link>   (invite it here: aio executor invite <name>)\n'
    );
  }
  const head = ['#', 'machine', 'ref', 'harness', 'where', 'cwd', 'started', 'state', 'input', 'bound'];
  const rows = list.map((e, i) => [
    String(i + 1),
    e.machine + (e.machineLive ? '' : ` (away, last seen ${time(e.at)})`),
    e.ref,
    e.kind === 'claude-code' ? 'claude' : e.kind,
    whereOf(e),
    e.cwd ?? '-',
    time(e.startedAt),
    e.state,
    e.input,
    e.session ? `yes  → ${e.session}` : e.bound ? 'yes' : `no  (${e.note ?? 'unknown'})`,
  ]);
  const widths = head.map((h, c) => Math.max(h.length, ...rows.map((r) => (c === head.length - 1 ? 0 : r[c]!.length))));
  const fmt = (r: string[]) => '  ' + r.map((s, c) => (c === r.length - 1 ? s : s.padEnd(widths[c]!))).join('  ');
  return [fmt(head), ...rows.map(fmt)].join('\n') + '\nfollow one: aio observe follow <#|ref>   (adopt without attaching: aio observe adopt <#|ref>)\n';
}

type Ask = (socket: string, cmd: ObserveCommand) => Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }>;

/** `aio observe …`: 0 done, 1 refused, 2 usage, 69 no daemon. */
export async function observeCli(a: ModuleCliArgs, ask: Ask): Promise<number> {
  const [op, arg, ...more] = a.positionals;
  const usage = () => (process.stderr.write('usage: aio observe [--machine <m>] | follow <#|ref> | adopt <#|ref> | forget <session>\n'), 2);
  const machine = typeof a.options.machine === 'string' ? a.options.machine : undefined;
  if (more.length) return usage();
  let socket: string;
  try {
    socket = a.socket();
  } catch (e) {
    process.stderr.write(`aio observe: ${(e as Error).message}\n`);
    return 2;
  }
  const refused = (r: { code: string; message: string }) => {
    process.stderr.write(`aio observe: ${r.code === 'unsupported' ? 'this daemon does not run executors (the executors section of its config)' : r.message}\n`);
    return r.code === 'unreachable' ? 69 : r.code === 'unsupported' ? 2 : 1;
  };
  if (op === undefined || op === 'list') {
    const r = await ask(socket, { op: 'observed', ...(machine ? { machine } : {}) });
    if (!r.ok) return refused(r);
    const list = r.value as ObservedView[];
    remember(list);
    process.stdout.write(renderObserved(list));
    return 0;
  }
  if ((op === 'follow' || op === 'adopt') && arg) {
    let ref = arg;
    let m = machine;
    if (/^\d{1,3}$/.test(arg)) {
      const was = shown()?.[Number(arg) - 1];
      if (!was) return (process.stderr.write(`aio observe: no #${arg} in the list this terminal was shown: run aio observe first\n`), 1);
      ref = was.ref;
      m = was.machine;
    }
    const r = await ask(socket, { op: 'adopt', ref, ...(m ? { machine: m } : {}) });
    if (!r.ok) return refused(r.code === 'gone' && ref !== arg ? { code: 'gone', message: 'list changed: run aio observe again' } : r);
    const v = r.value as { sessionKey: string; machine: string };
    process.stdout.write(`following ${v.sessionKey} (on ${v.machine}); read only: type in its terminal\n`);
    if (op === 'adopt') return 0;
    // `aio attach` to it, in this terminal.
    return new Promise((done) => {
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'attach', '--session', v.sessionKey, '--socket', socket], { stdio: 'inherit' });
      child.once('exit', (code) => done(code ?? 1));
      child.once('error', () => done(1));
    });
  }
  if (op === 'forget' && arg) {
    const r = await ask(socket, { op: 'forget', session: arg });
    if (!r.ok) return refused(r);
    process.stdout.write(`forgot ${arg}; its log stays (aio attach --session ${arg})\n`);
    return 0;
  }
  return usage();
}
