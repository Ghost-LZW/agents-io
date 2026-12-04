import { hostname } from 'node:os';
import { createConnection } from 'node:net';
import { Type } from '@sinclair/typebox';
import { encodeFrame, PROTOCOL_VERSION, type KernelContext, type KernelOutcome, type ModuleCliArgs, type ModuleManifest } from '@agents-io/protocol';
import { EnrollError, type MachineView } from './enroll.js';
import { ExecutorHost } from './host.js';
import { ExecutorListener, type ListenerOptions } from './listener.js';
import { OBSERVE_AGENT, observeAdapter, observeCli, observeCommand, reopenAdopted, type ObserveCommand } from './observe.js';

/*
 * The feature module `executors` (docs/design/host-executor §3, §4.1): off unless the config has
 * its section. It runs the listener (join endpoint and links) and answers the owner's commands:
 * `aio executor invite <name> [--approved]`, `approve <name>`, `reject <name>`, `list`. Those run
 * in the CLI's process and reach the daemon through its local socket (`module.connect`), so they
 * act on the running host (an approval wakes the waiting join at once).
 *
 * Not yet (§12.3 (3)): the approve/reject card on the owner's route (`onAction`) and the console
 * buttons, `revoke`, `rename`, `aio session move-machine`, TLS, the dialer for machines that listen.
 *
 * Terminal agents (docs/design/observe-only §2.3, §8.1): it provides the agent `observe`, keeps the
 * machines' `observed` lists, answers `aio observe [follow|adopt|forget]`, and reopens the adopted
 * sessions at start (`observe.ts`).
 */

export const EXECUTORS_MODULE_ID = 'executors';
export const DEFAULT_EXECUTORS_PORT = 7443;

/** `executors` as written. */
export interface ExecutorsSection {
  enabled?: boolean;
  listen?: { host?: string; port?: number };
  /** Put into invite links; default `http://<this host's name>:<port>`. */
  publicUrl?: string;
}

/** `executors` resolved. */
export interface ExecutorsConfig {
  listen: { host: string; port: number };
  publicUrl?: string;
}

const Keys = {
  /** Where executors connect; default all interfaces, port 7443 (an internal network, §14 Q4). */
  listen: Type.Optional(Type.Object({ host: Type.Optional(Type.String({ minLength: 1 })), port: Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })) }, { additionalProperties: false })),
  /** The URL invite links carry (`http(s)://host[:port][/prefix]`): this listener as executors reach it. */
  publicUrl: Type.Optional(Type.String({ pattern: '^https?://[^/?#]+(/[^?#]*)?$' })),
};

/** What `aio executor …` sends (`module.connect`'s `hello`). */
export type ExecutorCommand = { op: 'invite'; name: string; approved?: boolean } | { op: 'approve'; name: string } | { op: 'reject'; name: string } | { op: 'list' };

export const executorsModule: ModuleManifest<ExecutorsConfig> = {
  id: EXECUTORS_MODULE_ID,
  kind: 'feature',
  config: {
    section: 'executors',
    schema: Keys,
    defaultEnabled: false,
    resolve: (raw) => {
      const s = (raw ?? {}) as Omit<ExecutorsSection, 'enabled'>;
      return { listen: { host: s.listen?.host ?? '0.0.0.0', port: s.listen?.port ?? DEFAULT_EXECUTORS_PORT }, ...(s.publicUrl ? { publicUrl: s.publicUrl.replace(/\/+$/, '') } : {}) };
    },
  },
  cli: {
    executor: {
      usage: 'invite <machine> [--approved] | approve <machine> | reject <machine> | list   (machines whose executor, aio exec on that machine, runs this daemon\'s remote harnesses)',
      options: { approved: 'boolean' },
      run: (a) => executorCli(a),
    },
    observe: {
      usage: "[--machine <m>] | follow <#|ref> | adopt <#|ref> | forget <session>   (claude sessions started by hand on an executor's machine: list them, follow one read only)",
      options: { machine: 'string' },
      run: (a) => observeCli(a, (socket, cmd) => ask(socket, cmd)),
    },
  },
  setup: (kernel, cfg) => executorsInstance(kernel, cfg),
};

/** The module's instance; `listener` options for tests. */
export function executorsInstance(kernel: KernelContext, cfg: ExecutorsConfig, o: Partial<ListenerOptions> = {}) {
  let host: ExecutorHost | undefined;
  let listener: ExecutorListener | undefined;
  let url: string | undefined;
  return {
    start: async () => {
      host = ExecutorHost.of(kernel.db, { events: (k: string, from: number) => kernel.events(k, from) });
      // The module's log, also when a remote harness's open created the host first.
      host.log = (l, m, d) => kernel.log(l, m, d);
      host.audit = (machineId, what, data) => {
        try {
          kernel.appendNative(`executors:${machineId || 'unknown'}`, { name: `executors.${what}`, native: data, level: 'debug', audience: 'internal', visibility: 'operators' });
        } catch {
          // an audit row that cannot be written does not stop the link
        }
      };
      listener = new ExecutorListener(host, { ...cfg.listen, ...o });
      const a = await listener.listen();
      url = cfg.publicUrl ?? `http://${hostname()}:${a.port}`;
      host.publicUrl = url;
      kernel.log('info', `executors: listening on ${a.address}:${a.port}; invite links use ${url} (host ${host.hostId}, epoch ${host.hostEpoch})`);
      // Terminal agents adopted from the machines' lists run on the agent `observe` (observe-only §2.3).
      const h = host;
      try {
        kernel.agents.provide?.(OBSERVE_AGENT, observeAdapter(kernel, () => h));
        reopenAdopted(kernel, h);
      } catch (e) {
        kernel.log('warn', `executors: terminal agents cannot be followed here: ${(e as Error).message}`);
      }
    },
    stop: async () => {
      host?.stop();
      if (host) host.publicUrl = undefined;
      await listener?.close();
    },
    status: () => (host ? { url, ...host.status() } : undefined),
    connect: (hello: unknown): KernelOutcome | Promise<KernelOutcome> => {
      if (!host || kernel.stopping()) return { ok: false, code: 'unavailable', message: 'the executors module is not running' };
      const refused = (e: unknown): KernelOutcome => {
        if (e instanceof EnrollError) return { ok: false, code: e.code, message: e.message };
        throw e;
      };
      try {
        const op = (hello as { op?: unknown } | null)?.op;
        if (op === 'observed' || op === 'adopt' || op === 'forget') return observeCommand(kernel, host, observeArgs(hello)).then((value): KernelOutcome => ({ ok: true, value }), refused);
        return { ok: true, value: command(host, hello) };
      } catch (e) {
        return refused(e);
      }
    },
  };
}

/** An `aio observe` command as the socket brought it (unchecked JSON). */
function observeArgs(raw: unknown): ObserveCommand {
  const c = (raw ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof c[k] === 'string' && c[k] !== '' ? (c[k] as string) : undefined);
  const machine = s('machine');
  switch (c.op) {
    case 'observed':
      return { op: 'observed', ...(machine ? { machine } : {}) };
    case 'adopt': {
      const ref = s('ref');
      if (!ref) throw new EnrollError('invalid', 'adopt: which terminal agent (ref)');
      return { op: 'adopt', ref, ...(machine ? { machine } : {}) };
    }
    default: {
      const session = s('session');
      if (!session) throw new EnrollError('invalid', 'forget: which session');
      return { op: 'forget', session };
    }
  }
}

function command(host: ExecutorHost, raw: unknown): unknown {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Partial<ExecutorCommand> & { name?: unknown };
  const name = typeof c.name === 'string' ? c.name : '';
  switch (c.op) {
    case 'invite':
      return host.enroll.invite(name, { approved: (c as { approved?: unknown }).approved === true, by: 'owner (cli)' });
    case 'approve':
      return host.enroll.approve(name, 'owner (cli)');
    case 'reject':
      return host.enroll.reject(name, 'owner (cli)');
    case 'list':
      return host.enroll.list().map((m) => ({ ...m, live: host.isLive(m.machineId) }));
    default:
      throw new EnrollError('invalid', 'unknown executor command');
  }
}

// ---- aio executor -----------------------------------------------------------------------

/** `aio executor …`: one command to the running daemon, its answer printed. 0 done, 1 refused, 2 usage, 69 no daemon. */
async function executorCli(a: ModuleCliArgs): Promise<number> {
  const [op, name, ...more] = a.positionals;
  const usage = () => {
    process.stderr.write('usage: aio executor invite <machine> [--approved] | approve <machine> | reject <machine> | list\n');
    return 2;
  };
  if (more.length) return usage();
  let cmd: ExecutorCommand;
  if (op === 'list' && name === undefined) cmd = { op: 'list' };
  else if ((op === 'invite' || op === 'approve' || op === 'reject') && name) cmd = op === 'invite' ? { op, name, ...(a.options.approved === true ? { approved: true } : {}) } : { op, name };
  else return usage();
  let socket: string;
  try {
    socket = a.socket();
  } catch (e) {
    process.stderr.write(`aio executor: ${(e as Error).message}\n`);
    return 2;
  }
  const r = await ask(socket, cmd);
  if (!r.ok) {
    process.stderr.write(`aio executor: ${r.code === 'unsupported' ? 'this daemon does not run executors (the executors section of its config)' : r.message}\n`);
    return r.code === 'unreachable' ? 69 : r.code === 'unsupported' ? 2 : 1;
  }
  process.stdout.write(render(cmd, r.value));
  return 0;
}

function render(cmd: ExecutorCommand, v: unknown): string {
  switch (cmd.op) {
    case 'invite': {
      const x = v as { link: string; expiresAt: number; rejoin: boolean };
      const how = cmd.approved ? 'it is approved already: the first machine to join gets it' : `then approve it: aio executor approve ${cmd.name}`;
      return `${x.link}\n\nOn ${cmd.name}: aio exec join '${x.link}'\n${how}. The link is valid until ${new Date(x.expiresAt).toISOString()}${x.rejoin ? `; ${cmd.name} keeps its sessions` : ''}.\n`;
    }
    case 'approve': {
      const x = v as { hostname?: string; address?: string };
      return `approved ${cmd.name}${x.hostname ? ` (${x.hostname}${x.address ? `, ${x.address}` : ''})` : ''}\n`;
    }
    case 'reject':
      return `rejected the join waiting as ${cmd.name}; the same link works for the right machine\n`;
    case 'list': {
      const rows = v as (MachineView & { live: boolean })[];
      if (!rows.length) return 'no machines: aio executor invite <name>\n';
      return rows
        .map((m) => {
          const state = m.state === 'approved' ? (m.live ? 'connected' : 'away') : m.state;
          const where = [m.hostname, m.address].filter(Boolean).join(', ');
          // A join waits (a new machine, or a re-join of an approved one): say how to let it in.
          const waits = m.pendingSince !== undefined ? `\t(join waiting: aio executor approve ${m.name})` : '';
          return `${m.name}\t${state}${where ? `\t${where}` : ''}${waits}`;
        })
        .join('\n')
        .concat('\n');
    }
  }
}

/** Send one command over the daemon's socket and read the answer. */
export function ask(socket: string, cmd: ExecutorCommand | ObserveCommand): Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }> {
  return new Promise((resolve) => {
    const sock = createConnection(socket);
    let buf = '';
    let settled = false;
    const done = (r: { ok: true; value: unknown } | { ok: false; code: string; message: string }) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(r);
    };
    sock.once('error', (e) => done({ ok: false, code: 'unreachable', message: `cannot reach the daemon at ${socket}: ${(e as NodeJS.ErrnoException).code ?? e.message} (is aio serve running?)` }));
    sock.once('connect', () => sock.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'module.connect', id: 'executor', module: EXECUTORS_MODULE_ID, hello: cmd })));
    sock.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      let r: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } };
      try {
        r = JSON.parse(buf.slice(0, nl));
      } catch {
        return done({ ok: false, code: 'bad_answer', message: 'the daemon answered something that is not JSON' });
      }
      done(r.ok === true ? { ok: true, value: r.value } : { ok: false, code: r.error?.code ?? 'error', message: r.error?.message ?? 'refused' });
    });
    sock.once('close', () => done({ ok: false, code: 'unreachable', message: 'the daemon closed the connection' }));
  });
}
