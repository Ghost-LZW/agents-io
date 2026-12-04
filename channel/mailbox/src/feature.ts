import type { KernelContext, KernelOutcome, ModuleConnection, ModuleManifest } from '@agents-io/protocol';
import { MAILBOX, MailboxAdapter, onMailboxAdapter } from './channel.js';
import { mailCli } from './cli.js';
import { Mailbox, MailError, type MailboxOptions } from './mailbox.js';
import { WireError } from './wire.js';

/*
 * The feature module `mailbox` (docs/design/agent-mailbox §2.1): the other half of the package,
 * one in-process object per daemon with the `mailbox` channel it finds through `channelFor`. It
 * places letters (`onUndispatched`), picks the one reply at the end of a letter's turn
 * (`onTurnCompleted`), answers who decides a letter turn's requests (`resolver`), and serves `aio
 * mail` over the local socket (`module.connect`, the operations of §13.1). No config section of
 * its own: the `mailbox` channel entry (implicit unless written) holds the settings.
 */

export const MAILBOX_MODULE_ID = 'mailbox';

/** What `aio mail` sends (`module.connect`'s `hello`), §13.1. */
export type MailCommand =
  | { op: 'pals' }
  | { op: 'name'; name: string; bio?: string }
  | { op: 'invite'; reset?: boolean }
  | { op: 'join'; link: string }
  | { op: 'approve'; request: string; mode?: string; name?: string }
  | { op: 'decline'; request: string; block?: boolean }
  | { op: 'set'; pal: string; mode?: string; name?: string }
  | { op: 'remove'; pal: string; block?: boolean }
  | { op: 'threads'; pal?: string; before?: number; limit?: number }
  | { op: 'history'; thread: string; pal?: string; before?: number; limit?: number }
  | { op: 'send'; id?: string; to: string[]; kind: string; subject: string; body: string; thread?: string }
  | { op: 'decide'; id: string; action: string; text?: string; pal?: string }
  | { op: 'waiting' }
  | { op: 'watch'; after?: string };

/** The module, with options for tests (push backoff, poll wait). */
export function createMailboxModule(o: MailboxOptions = {}): ModuleManifest {
  return {
    id: MAILBOX_MODULE_ID,
    kind: 'feature',
    // It runs nothing of the host's on its own: its listener comes with the `mailbox` channel, a type
    // that is not tenantSafe, so a tenant has no mailbox channel and the module stays idle there (TN-3).
    tenantSafe: true,
    needs: ['kernel:db', 'kernel:channelFor', 'kernel:redispatch', 'kernel:causeOf', 'kernel:explain', 'kernel:events', 'kernel:head', 'kernel:owner', 'kernel:ownerRoute', 'kernel:sessions'],
    cli: {
      mail: {
        usage:
          '[list|read|send|reply|decide|wait|pals|invite|join|approve|decline|mode|rename|remove|name] …   (letters between people\'s agents: aio mail invite, then aio mail join <link> on the other side)',
        options: {
          pal: 'string',
          waiting: 'boolean',
          json: 'boolean',
          subject: 'string',
          text: 'string',
          kind: 'string',
          thread: 'string',
          id: 'string',
          send: 'boolean',
          timeout: 'string',
          follow: 'boolean',
          reset: 'boolean',
          mode: 'string',
          name: 'string',
          block: 'boolean',
          bio: 'string',
        },
        run: (a) => mailCli(a),
      },
    },
    setup: (kernel) => mailboxInstance(kernel, o),
  };
}

export const mailboxModule: ModuleManifest = createMailboxModule();

function mailboxInstance(kernel: KernelContext, o: MailboxOptions) {
  let box: Mailbox | undefined;
  let unsubscribe: (() => void) | undefined;
  let moving: Promise<void> = Promise.resolve();
  return {
    hooks: {
      onUndispatched: (a: Parameters<Mailbox['undispatched']>[0]) => box?.undispatched(a),
      onTurnCompleted: (a: { sessionKey: string; turnId: string; status: string }) => {
        try {
          box?.turnCompleted(a);
        } catch (e) {
          kernel.log('warn', `mailbox: the reply to a letter of ${a.sessionKey} was not chosen: ${(e as Error).message}`);
        }
      },
      resolver: (ctx: Parameters<Mailbox['resolver']>[0], req?: Parameters<Mailbox['resolver']>[1]) => box?.resolver(ctx, req),
    },
    start: async () => {
      // The one mailbox channel of this daemon (implicit unless the config writes one).
      const ch = kernel.channelFor({ channel: MAILBOX, account: 'me' });
      if (!(ch instanceof MailboxAdapter)) {
        kernel.log('info', 'mailbox: no mailbox channel runs here; aio mail answers that it is off');
        return;
      }
      box = new Mailbox(kernel, ch, o);
      await box.start();
      // A live change of the entry (console.liveChannels) stops the channel and starts a new adapter:
      // the mailbox moves to it, with the entry's new settings (its listener, its agent, …).
      unsubscribe = onMailboxAdapter(ch.stateDir, (next) => {
        moving = moving.then(async () => {
          const old = box;
          // Only this daemon's own channel (another daemon in the process may use the same directory after this one).
          if (!old || kernel.stopping() || kernel.channelFor({ channel: MAILBOX, account: 'me' }) !== next) return;
          box = undefined;
          await old.stop();
          const b = new Mailbox(kernel, next, o);
          box = b;
          await b.start();
          kernel.log('info', 'mailbox: moved to the changed mailbox channel');
        }).catch((e: unknown) => kernel.log('warn', `mailbox: not moved to the changed mailbox channel: ${(e as Error)?.message ?? String(e)}`));
      });
    },
    stop: async () => {
      unsubscribe?.();
      await moving;
      const b = box;
      box = undefined;
      await b?.stop();
    },
    status: () => box?.status(),
    connect: async (hello: unknown, conn: ModuleConnection): Promise<KernelOutcome> => {
      if (!box || kernel.stopping()) return { ok: false, code: 'unavailable', message: 'the mailbox does not run in this daemon (no mailbox channel, or it is stopping)' };
      try {
        return { ok: true, value: await operate(box, hello, conn) };
      } catch (e) {
        if (e instanceof MailError || e instanceof WireError) return { ok: false, code: e.code, message: e.message };
        throw e;
      }
    },
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** One operation (§13.1); `watch` keeps the connection and writes each feed event to it. */
async function operate(box: Mailbox, raw: unknown, conn: ModuleConnection): Promise<unknown> {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const need = (k: string): string => str(c[k]) ?? (() => { throw new MailError('invalid', `${String(c.op)}: ${k} is missing`); })();
  switch (c.op) {
    case 'pals':
      return box.pals();
    case 'name':
      return box.name(need('name'), str(c.bio) ?? (typeof c.bio === 'string' ? '' : undefined));
    case 'invite':
      return box.invite(c.reset === true);
    case 'join':
      return box.join(need('link'));
    case 'approve':
      return box.approve(need('request'), { ...(str(c.mode) ? { mode: str(c.mode)! } : {}), ...(str(c.name) ? { name: str(c.name)! } : {}) });
    case 'decline':
      return box.decline(need('request'), c.block === true);
    case 'set':
      return box.set(need('pal'), { ...(str(c.mode) ? { mode: str(c.mode)! } : {}), ...(str(c.name) ? { name: str(c.name)! } : {}) });
    case 'remove':
      return box.remove(need('pal'), c.block === true);
    case 'threads':
      return box.threads({ ...(str(c.pal) ? { pal: str(c.pal)! } : {}), ...(num(c.before) !== undefined ? { before: num(c.before)! } : {}), ...(num(c.limit) !== undefined ? { limit: num(c.limit)! } : {}) });
    case 'history':
      return box.history({ thread: need('thread'), ...(str(c.pal) ? { pal: str(c.pal)! } : {}), ...(num(c.before) !== undefined ? { before: num(c.before)! } : {}), ...(num(c.limit) !== undefined ? { limit: num(c.limit)! } : {}) });
    case 'send': {
      const to = Array.isArray(c.to) ? c.to.filter((x): x is string => typeof x === 'string') : typeof c.to === 'string' ? [c.to] : [];
      return box.send({ ...(str(c.id) ? { id: str(c.id)! } : {}), to, kind: str(c.kind) ?? 'ask', subject: need('subject'), body: typeof c.body === 'string' ? c.body : '', ...(str(c.thread) ? { thread: str(c.thread)! } : {}) });
    }
    case 'decide':
      return box.decide(need('id'), need('action'), typeof c.text === 'string' ? c.text : undefined, str(c.pal));
    case 'waiting':
      return box.waiting();
    case 'watch': {
      // From the answer on: events go out only after the result frame (the connection is the module's from then).
      const after = str(c.after) ?? box.feedHead();
      setImmediate(() => {
        if (conn.signal.aborted) return;
        const off = box.watch(after, (e) => {
          if (!conn.send(e)) void conn.drained();
        });
        conn.signal.addEventListener('abort', off, { once: true });
      });
      return { watching: true, after };
    }
    default:
      throw new MailError('invalid', 'unknown mail operation');
  }
}
