import { createInterface } from 'node:readline';
import { terminalCommandOf, type SessionCaps, type SessionEvent, type Tier } from '@agents-io/protocol';
import { CommandError, capsColumn, capsLine, type LocalClient } from '@agents-io/kernel';
import { EventRenderer } from './render.js';
import { formatNotice, formatWait } from './wait-format.js';
import { WatchSpecError, formatWatch, parseWatchSpec } from './watch-spec.js';

export type AttachAction =
  | { kind: 'input'; text: string }
  | { kind: 'steer'; text: string }
  | { kind: 'interrupt'; cancelQueue: boolean }
  | { kind: 'approve'; requestId: string; always: boolean }
  | { kind: 'deny'; requestId: string; message?: string }
  | { kind: 'choose'; choiceId: string; selected: number[] }
  | { kind: 'sessions' }
  | { kind: 'watch'; op: 'add'; tokens: string[] }
  | { kind: 'watch'; op: 'list'; all: boolean }
  | { kind: 'watch'; op: 'remove'; id: string }
  | { kind: 'waits'; op: 'list' }
  | { kind: 'waits'; op: 'stop' | 'resume'; id: string }
  | { kind: 'help' }
  | { kind: 'quit' }
  | { kind: 'none' }
  | { kind: 'error'; message: string };

export const ATTACH_HELP = [
  'text            queue an input (a new turn, or after the current one)',
  '/steer <text>   fold into the running turn (degrades to queue when not allowed)',
  '/interrupt      stop the running turn (/interrupt --clear also drops the queue)',
  '/approve <id>   allow a pending request (/approve <id> always: for the session)',
  '/deny <id> [why]',
  '/choose <id> <n>[,<n>…]  answer an ask_choice question (numbers as listed)',
  '/sessions       list sessions',
  '/watch add k=v… watch inputs into this session (e.g. channel=lark-bot conversation=oc_1 mode=digest every=30m)',
  '/watch list     watches into this session (/watch list all: every watch); /watch remove <id>',
  '/waits          the sessions and runs you wait on, and your unread notices (aio notify reads them)',
  '/waits stop <id> | /waits resume <id>   stop telling you about one; tell again from where it stopped',
  '/quit           detach (Ctrl-D too); //text sends text starting with /',
].join('\n');

/** The `/interrupt` line for a session that cannot be stopped: clearing the queue still works. */
const CLEAR_ONLY = '/interrupt --clear  drop what waits (this session cannot be stopped)';

/**
 * `ATTACH_HELP` for a session that can do what `caps` says (feature `session.caps`): without
 * `/steer` when it cannot steer, `/interrupt` only as `--clear` when it cannot be stopped; all of
 * it while its caps are unknown.
 */
export function attachHelp(caps?: SessionCaps): string {
  return ATTACH_HELP.split('\n')
    .filter((l) => !(caps?.steer === 'none' && l.startsWith('/steer')))
    .map((l) => (caps?.interrupt === false && l.startsWith('/interrupt') ? CLEAR_ONLY : l))
    .join('\n');
}

/**
 * The events after which what a session can do may have changed (`session.caps`'s first increment:
 * the client reads `sessions` again): a new binding (an observed agent's declaration comes with it;
 * `session.bound` reaches only tier `full`, so the turn it opens for, `turn.started`, on every tier),
 * its machine going away (a notice: not on `headline` or `final`), a turn ending (a terminal UI that
 * held the session leaves after one).
 */
export function capsMayChange(e: SessionEvent): boolean {
  const t = e.body.t;
  return t === 'session.bound' || t === 'turn.started' || t === 'turn.completed' || (e.body.t === 'notice' && e.body.code === 'executor_away');
}

/** One stdin line → what the attach end does with it. */
export function parseAttachLine(line: string): AttachAction {
  const s = line.trim();
  if (!s) return { kind: 'none' };
  if (s.startsWith('//')) return { kind: 'input', text: s.slice(1) };
  const token = terminalCommandOf(s);
  if (!token) return { kind: 'input', text: s };
  const cmd = token.slice(1);
  const arg = s.slice(token.length).trim();
  const rest = arg ? arg.split(/\s+/) : [];
  switch (cmd) {
    case 'steer':
      return arg ? { kind: 'steer', text: arg } : { kind: 'error', message: 'usage: /steer <text>' };
    case 'interrupt':
    case 'stop':
      if (rest.length > 1 || (rest[0] && rest[0] !== '--clear')) return { kind: 'error', message: 'usage: /interrupt [--clear]' };
      return { kind: 'interrupt', cancelQueue: rest[0] === '--clear' };
    case 'approve':
    case 'allow':
      if (!rest[0] || rest.length > 2 || (rest[1] && rest[1] !== 'always')) return { kind: 'error', message: 'usage: /approve <requestId> [always]' };
      return { kind: 'approve', requestId: rest[0], always: rest[1] === 'always' };
    case 'deny': {
      if (!rest[0]) return { kind: 'error', message: 'usage: /deny <requestId> [reason]' };
      const message = rest.slice(1).join(' ');
      return { kind: 'deny', requestId: rest[0], ...(message ? { message } : {}) };
    }
    case 'choose': {
      const nums = rest.slice(1).join(',').split(/[,\s]+/).filter(Boolean).map(Number);
      if (!rest[0] || !nums.length || nums.some((n) => !Number.isInteger(n) || n < 1)) return { kind: 'error', message: 'usage: /choose <choiceId> <n>[,<n>…]' };
      return { kind: 'choose', choiceId: rest[0], selected: nums };
    }
    case 'sessions':
      return { kind: 'sessions' };
    case 'watch': {
      const [op = 'list', ...more] = rest;
      if (op === 'add') return more.length ? { kind: 'watch', op: 'add', tokens: more } : { kind: 'error', message: 'usage: /watch add channel=<ch> … (see /help)' };
      if (op === 'list' || op === 'ls') return { kind: 'watch', op: 'list', all: more[0] === 'all' };
      if ((op === 'remove' || op === 'rm') && more[0]) return { kind: 'watch', op: 'remove', id: more[0] };
      return { kind: 'error', message: 'usage: /watch add k=v… | /watch list [all] | /watch remove <id>' };
    }
    case 'waits': {
      const [op = 'list', id] = rest;
      if (op === 'list' || op === 'ls') return { kind: 'waits', op: 'list' };
      if ((op === 'stop' || op === 'remove' || op === 'rm') && id) return { kind: 'waits', op: 'stop', id };
      if (op === 'resume' && id) return { kind: 'waits', op: 'resume', id };
      return { kind: 'error', message: 'usage: /waits | /waits stop <id> | /waits resume <id>' };
    }
    case 'help':
    case '?':
      return { kind: 'help' };
    case 'quit':
    case 'exit':
      return { kind: 'quit' };
    default:
      return { kind: 'error', message: `unknown command /${cmd} (try /help)` };
  }
}

export interface AttachOptions {
  client: LocalClient;
  sessionKey: string;
  tier: Tier;
  fromSeq?: number;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  color?: boolean;
  verbose?: boolean;
}

/**
 * An interactive terminal end: prints the session stream and turns stdin lines
 * into commands. Any number of attach processes can share a session; each sees
 * every event and each can talk.
 */
export async function runAttach(o: AttachOptions): Promise<void> {
  const { client, sessionKey } = o;
  const out = (s: string) => void (s && o.output.write(s));
  const renderer = new EventRenderer({ ...(o.color !== undefined ? { color: o.color } : {}), ...(o.verbose ? { verbose: true } : {}), tier: o.tier });
  const sub = await client.subscribe({ sessionKey, tier: o.tier, ...(o.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {}) });
  out(`attached to ${sessionKey} (tier ${o.tier}, head ${sub.head}). Type to talk, /help for commands.\n`);
  // Feature `session.caps`: what the session can do, from the subscribe answer; said once, and again when it changes.
  let quitting = false;
  let caps = sub.caps;
  let said: string | undefined;
  const sayCaps = (fresh: SessionCaps, note: string | undefined) => {
    caps = fresh;
    const line = capsLine(fresh, note);
    if (line !== said) out(`${line}\n`);
    said = line;
  };
  const info = async () => (await client.sessions({ archived: 'include' }).catch(() => undefined))?.find((s) => s.sessionKey === sessionKey);
  // A read-only session's note (why, and where to type instead) is on its `SessionInfo`.
  if (sub.caps) sayCaps(sub.caps, sub.caps.readOnly ? (await info())?.observed?.note : undefined);
  // One `sessions` read at a time; changes that come meanwhile are read once after it.
  let checking = false;
  let again = false;
  const recheck = async () => {
    if (checking) return void (again = true);
    checking = true;
    try {
      do {
        again = false;
        const i = await info();
        if (i?.caps) sayCaps(i.caps, i.observed?.note);
      } while (again && !quitting);
    } finally {
      checking = false;
    }
  };

  const rl = createInterface({ input: o.input, terminal: false });
  const events = (async () => {
    for await (const e of sub) {
      out(renderer.render(e));
      // Only for what happens from now on: the replay before it is what the subscribe answer already reflects.
      if (e.seq > sub.head && capsMayChange(e)) void recheck();
    }
    if (!quitting) out('\n[subscription ended]\n');
    rl.close();
  })();

  const report = async (what: string, p: Promise<unknown>) => {
    try {
      const v = (await p) as { disposition?: string; inputId?: string } | undefined;
      if (v?.disposition) out(`   (${what}: ${v.disposition})\n`);
    } catch (e) {
      out(`   (${what} failed: ${e instanceof CommandError ? e.code : (e as Error).message})\n`);
    }
  };

  for await (const line of rl) {
    const a = parseAttachLine(line);
    switch (a.kind) {
      case 'none':
        break;
      case 'error':
        out(`   ${a.message}\n`);
        break;
      case 'help':
        out(attachHelp(caps) + '\n');
        break;
      case 'quit':
        quitting = true;
        rl.close();
        break;
      case 'input':
        await report('input', client.input(sessionKey, a.text, 'queue'));
        break;
      case 'steer':
        // Sent as a steer all the same: the lane queues one it cannot do (and the caps read here may be stale); said first.
        if (caps?.steer === 'none') out('   this session cannot steer; the daemon queues it instead\n');
        await report('steer', client.input(sessionKey, a.text, 'steer'));
        break;
      case 'interrupt':
        await report('interrupt', client.command({ type: 'interrupt', sessionKey, ...(a.cancelQueue ? { cancelQueue: true } : {}) }));
        break;
      case 'approve':
        await report('approve', client.command({ type: 'resolve', sessionKey, requestId: a.requestId, decision: { kind: a.always ? 'allow_session' : 'allow_once' } }));
        break;
      case 'deny':
        await report('deny', client.command({ type: 'resolve', sessionKey, requestId: a.requestId, decision: { kind: 'deny', ...(a.message ? { message: a.message } : {}) } }));
        break;
      case 'watch':
        try {
          if (a.op === 'add') out(`   watch ${formatWatch(await client.watchAdd(parseWatchSpec(a.tokens, sessionKey)))}\n`);
          else if (a.op === 'remove') out(`   ${(await client.watchRemove(a.id)).removed ? `removed ${a.id}` : `no watch ${a.id}`}\n`);
          else {
            const ws = await client.watchList(a.all ? undefined : sessionKey);
            out(ws.length ? ws.map((w) => `   ${formatWatch(w)}\n`).join('') : '   (no watches)\n');
          }
        } catch (e) {
          out(`   (watch failed: ${e instanceof CommandError ? e.message : e instanceof WatchSpecError ? e.message : (e as Error).message})\n`);
        }
        break;
      case 'waits':
        try {
          if (a.op === 'list') {
            const feed = await client.noticesRead({ limit: 5 });
            const ws = (await client.waitList({ waiter: feed.person })).filter((w) => w.state !== 'done');
            out(ws.length ? ws.map((w) => `   ${formatWait(w)}\n`).join('') : '   (no active waits)\n');
            out(`   ${feed.unread} unread notice${feed.unread === 1 ? '' : 's'}${feed.unread ? ' (aio notify reads them)' : ''}\n`);
            for (const n of feed.notices) out(`   ${formatNotice(n, { textChars: 160 })}\n`);
          } else {
            const w = a.op === 'stop' ? await client.waitRemove(a.id) : await client.waitResume(a.id);
            out(`   ${w.id} ${w.state}\n`);
          }
        } catch (e) {
          out(`   (waits failed: ${e instanceof CommandError ? (e.code === 'invalid_frame' ? 'this daemon has no waits; upgrade it' : e.message) : (e as Error).message})\n`);
        }
        break;
      case 'choose':
        await report(
          'choose',
          client.command({ type: 'input', sessionKey, mode: 'queue', input: { content: [{ type: 'event', name: 'choice', data: { choiceId: a.choiceId, selected: a.selected } }] } }),
        );
        break;
      case 'sessions':
        try {
          // Every session, archived ones too (feature `session.archive`): the one attached to is listed (`*`) even when put away.
          for (const s of await client.sessions({ archived: 'include' })) {
            out(`   ${s.sessionKey === sessionKey ? '*' : ' '} ${s.sessionKey}  ${s.state}  seq ${s.head}${s.turnId ? `  turn ${s.turnId}` : ''}${s.queued ? `  ${s.queued} queued` : ''}${s.pendingRequests.length ? `  requests: ${s.pendingRequests.join(', ')}` : ''}${s.caps ? `  ${capsColumn(s.caps)}` : ''}${s.archivedAt !== undefined ? '  archived' : ''}\n`);
          }
        } catch (e) {
          out(`   (sessions failed: ${(e as Error).message})\n`);
        }
        break;
    }
    if (quitting) break;
  }
  quitting = true;
  await sub.close();
  client.close();
  await events;
}
