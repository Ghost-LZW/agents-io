import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFrame, PROTOCOL_VERSION, type ModuleCliArgs } from '@agents-io/protocol';
import { mintLetterId } from './ids.js';
import type { Group, Post } from './wire.js';
import type { Invitation } from './groups.js';
import type { LetterView, PalView, WaitingItem, WatchEvent } from './mailbox.js';

/*
 * `aio mail` (docs/design/agent-mailbox §11): the owner's verbs in a terminal, each one operation
 * on the running daemon's mailbox over its local socket (`module.connect`, §13.1). Exit codes: 0
 * done, 1 refused, 2 usage, 3 `wait` timed out, 69 no daemon.
 */

type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };

const USAGE = `usage:
  aio mail group [list]                                       groups and invitations
  aio mail group create <name>
  aio mail group add|remove <group> <pal>
  aio mail group add-agent|remove-agent <group> <agent> [--listen all|mention|off]
  aio mail group settings <group>
  aio mail group set <group> <agent> [--listen all|mention|off] [--sender <member>] [--profile restricted|bypass] [--mode draft|answer|context] [--reset]
  aio mail group join|leave <group>
  aio mail group post <group> [--text <t>|stdin] [--id <id>] [--mentions <member,...>]
  aio mail group read <group>
  aio mail [list] [--pal <pal>] [--waiting] [--json]           threads, newest first, with states
  aio mail read <thread|letter> [--pal <pal>] [--json]         a thread's letters
  aio mail send <pal>[,<pal>…] --subject <s> [--text <t>|stdin] [--kind ask|task|note] [--thread <t>] [--id <id>]
  aio mail reply <letter> [--text <t>|stdin] [--send] [--pal <pal>]   answer yourself; on a draft --send sends it as is
  aio mail decide <letter> <send|discard|answer|show|ignore|always> [--pal <pal>]
  aio mail decide <group-draft> <send|discard> [--text <t>]
  aio mail wait [--timeout <s>] [--json]                       what waits now; else block until something does (exit 3 on timeout)
  aio mail wait --follow [--json]                              what waits now, then one line per new event
  aio mail pals [--json]                                       your card and invite link, pals, requests
  aio mail invite [--reset]                                    your invite link (turns the mailbox on)
  aio mail join <link>                                         ask to pair (turns the mailbox on)
  aio mail approve <request> [--mode <m>] [--name <n>]
  aio mail decline <request> [--block]
  aio mail mode <pal> <context|draft|answer>
  aio mail rename <pal> <name>
  aio mail remove <pal> [--block]
  aio mail name <name> [--bio <bio>]                           your own card
`;

export async function mailCli(a: ModuleCliArgs): Promise<number> {
  const o = a.options;
  const [verb = 'list', ...args] = a.positionals;
  const json = o.json === true;
  const usage = (why?: string) => {
    process.stderr.write(`${why ? `aio mail: ${why}\n` : ''}${USAGE}`);
    return 2;
  };
  let socket: string;
  try {
    socket = a.socket();
  } catch (e) {
    process.stderr.write(`aio mail: ${(e as Error).message}\n`);
    return 2;
  }
  const call = async (hello: Record<string, unknown>): Promise<unknown> => {
    const r = await ask(socket, hello);
    if (!r.ok) throw new Refused(r.code, r.message);
    return r.value;
  };
  // A letter id is unique per pal only: `--pal` says whose when two pals have one (§11.1).
  const pal = typeof o.pal === 'string' ? { pal: o.pal } : {};
  const out = (v: unknown, text: string) => process.stdout.write(json ? `${JSON.stringify(v)}\n` : text.endsWith('\n') || !text ? text : `${text}\n`);
  try {
    switch (verb) {
      case 'group': {
        const [action = 'list', group, target] = args;
        if (action === 'list' && !group) {
          const result = await call({ op: 'groups' }) as { groups: Group[]; invites: Invitation[] };
          out(result, [...result.groups.map(entry => `${entry.id}\t${entry.name}\t${entry.members.map(person => person.name).join(', ')}`), ...result.invites.map(waitingLine)].join('\n') || 'no groups');
          return 0;
        }
        if (!group || args.length !== (['add', 'remove', 'add-agent', 'remove-agent', 'set'].includes(action) ? 3 : 2)) return usage();
        if (['add-agent', 'remove-agent', 'settings', 'set'].includes(action)) {
          const result = await call({ op: `group.${action.replace('-agent', '')}`, group, agent: target, listen: o.listen, sender: o.sender, profile: o.profile, mode: o.mode, reset: o.reset });
          out(result, JSON.stringify(result, null, 2));
          return 0;
        }
        if (action === 'read') {
          const result = await call({ op: 'group.history', group }) as { posts: Post[] };
          out(result, result.posts.map(post => `${post.seq}\t${post.author.agent ?? post.author.person}\t${post.text}`).join('\n'));
        } else if (action === 'post') {
          const text = typeof o.text === 'string' ? o.text : await stdinText();
          if (!text) return usage('give the post with --text, or on stdin');
          const result = await call({ op: 'group.post', group, text, id: o.id, mentions: typeof o.mentions === 'string' ? o.mentions.split(',') : [] }) as { post?: Post; id?: string };
          out(result, result.post ? `posted ${result.post.id} (#${result.post.seq})` : `queued ${result.id}`);
        } else if (action === 'join' || action === 'leave') {
          out(await call({ op: `group.${action}`, group }), `${action === 'join' ? 'joining' : 'left'} ${group}`);
        } else if (action === 'create' || action === 'add' || action === 'remove') {
          const result = await call(action === 'create' ? { op: 'group.create', name: group } : { op: `group.${action}`, group, pal: target }) as { group: Group };
          out(result, `${result.group.id}\t${result.group.name}${action === 'add' ? `\tinvited ${target}` : ''}`);
        } else return usage();
        return 0;
      }
      case 'list': {
        if (args.length) return usage('list takes no arguments');
        if (o.waiting === true) return printWaiting(await call({ op: 'waiting' }), json);
        const v = (await call({ op: 'threads', ...(typeof o.pal === 'string' ? { pal: o.pal } : {}) })) as { threads: { thread: string; palName: string; kind: string; subject: string; state: string; at: number; waits: boolean }[] };
        out(v, v.threads.length ? v.threads.map((t) => `${t.thread}\t${t.palName}\t${t.kind}\t"${t.subject}"\t${t.state}\t${ago(t.at)}`).join('\n') : 'no letters yet');
        return 0;
      }
      case 'read': {
        if (args.length !== 1) return usage('read <thread|letter>');
        const v = (await call({ op: 'history', thread: args[0], ...pal })) as { letters: LetterView[] };
        out(v, v.letters.map(letterLines).join('\n'));
        return 0;
      }
      case 'send': {
        if (args.length !== 1 || typeof o.subject !== 'string') return usage('send <pal>[,<pal>…] --subject <s> [--text <t>|stdin]');
        const body = typeof o.text === 'string' ? o.text : await stdinText();
        if (body === undefined) return usage('give the body with --text, or on stdin');
        const id = typeof o.id === 'string' ? o.id : mintLetterId();
        const v = (await call({ op: 'send', id, to: args[0]!.split(',').filter(Boolean), kind: typeof o.kind === 'string' ? o.kind : 'ask', subject: o.subject, body, ...(typeof o.thread === 'string' ? { thread: o.thread } : {}) })) as { letters: { id: string; to: string; state: string }[] };
        out(v, v.letters.map((l) => `sent ${typeof o.kind === 'string' ? o.kind : 'ask'} ${l.id} to ${l.to} (${l.state})`).join('\n'));
        return 0;
      }
      case 'reply': {
        if (args.length !== 1) return usage('reply <letter> [--text <t>|stdin] [--send]');
        const id = args[0]!;
        let text = typeof o.text === 'string' ? o.text : undefined;
        if (text === undefined && o.send !== true) {
          const v = (await call({ op: 'history', thread: id, ...pal })) as { letters: LetterView[] };
          const l = v.letters.find((x) => x.id === id && x.dir === 'in');
          text = process.stdin.isTTY ? editText(l?.draft ?? '') : await stdinText();
          if (text === undefined || !text.trim()) {
            process.stderr.write('aio mail: nothing to send (empty text)\n');
            return 1;
          }
        }
        const v = (await call({ op: 'decide', id, action: 'send', ...(text !== undefined ? { text } : {}), ...pal })) as { state: string };
        out(v, `sent the reply to ${id} (${v.state})`);
        return 0;
      }
      case 'decide': {
        if (args.length !== 2) return usage('decide <letter> <send|discard|answer|show|ignore|always>');
        const v = (await call({ op: 'decide', id: args[0], action: args[1], text: o.text, ...pal })) as { state: string };
        out(v, `${args[0]}: ${v.state}`);
        return 0;
      }
      case 'wait':
        return await waitCmd(socket, call, { json, follow: o.follow === true, timeoutS: typeof o.timeout === 'string' ? Number(o.timeout) : undefined });
      case 'pals': {
        const v = (await call({ op: 'pals' })) as { me: { name: string; bio: string; on: boolean; url?: string }; pals: PalView[]; requests: PalView[]; invite?: string };
        const lines = [`you: ${v.me.name}${v.me.bio ? ` (${v.me.bio})` : ''}${v.me.on ? (v.me.url ? `, reachable at ${v.me.url}` : ', polling only') : ', off until aio mail invite or aio mail join'}`];
        if (v.invite) lines.push(`invite: ${v.invite}`);
        for (const p of v.pals) lines.push(`${p.id}\t${p.name}${p.bio ? ` (${p.bio})` : ''}\t${p.state === 'asked' ? 'waiting for their approve' : p.mode}\t${p.online ? 'online' : 'offline'}`);
        for (const r of v.requests) lines.push(`request ${r.request}\t${r.name}${r.bio ? ` (${r.bio})` : ''}\taio mail approve ${r.request}`);
        if (!v.pals.length && !v.requests.length) lines.push('no pals yet: aio mail invite, then send the link to the other person');
        out(v, lines.join('\n'));
        return 0;
      }
      case 'invite': {
        const v = (await call({ op: 'invite', ...(o.reset === true ? { reset: true } : {}) })) as { link: string; port?: number };
        out(v, `mailbox on${v.port !== undefined ? `, listening on :${v.port}` : ''}\n${v.link}\nOn the other side: aio mail join '${v.link}' (or paste the link to their agent)`);
        return 0;
      }
      case 'join': {
        if (args.length !== 1) return usage('join <link>');
        const v = (await call({ op: 'join', link: args[0] })) as { request: string; pal: PalView };
        out(v, `asked ${v.pal.name} to pair (request ${v.request}); letters can flow once they approve`);
        return 0;
      }
      case 'approve': {
        if (args.length !== 1) return usage('approve <request> [--mode <m>] [--name <n>]');
        const v = (await call({ op: 'approve', request: args[0], ...(typeof o.mode === 'string' ? { mode: o.mode } : {}), ...(typeof o.name === 'string' ? { name: o.name } : {}) })) as { pal: PalView };
        out(v, `approved ${v.pal.name} as ${v.pal.id} (mode ${v.pal.mode}; change it with aio mail mode ${v.pal.id} <context|draft|answer>)`);
        return 0;
      }
      case 'decline': {
        if (args.length !== 1) return usage('decline <request> [--block]');
        const v = await call({ op: 'decline', request: args[0], ...(o.block === true ? { block: true } : {}) });
        out(v, `declined ${args[0]}${o.block === true ? ' and blocked that mailbox' : ''}`);
        return 0;
      }
      case 'mode': {
        if (args.length !== 2) return usage('mode <pal> <context|draft|answer>');
        const v = (await call({ op: 'set', pal: args[0], mode: args[1] })) as { pal: PalView };
        out(v, `${v.pal.id}: mode ${v.pal.mode}`);
        return 0;
      }
      case 'rename': {
        if (args.length !== 2) return usage('rename <pal> <name>');
        const v = (await call({ op: 'set', pal: args[0], name: args[1] })) as { pal: PalView };
        out(v, `${v.pal.id}: ${v.pal.name}`);
        return 0;
      }
      case 'remove': {
        if (args.length !== 1) return usage('remove <pal> [--block]');
        const v = await call({ op: 'remove', pal: args[0], ...(o.block === true ? { block: true } : {}) });
        out(v, `removed ${args[0]}${o.block === true ? ' and blocked that mailbox' : ''}`);
        return 0;
      }
      case 'name': {
        if (args.length !== 1) return usage('name <name> [--bio <bio>]');
        const v = (await call({ op: 'name', name: args[0], ...(typeof o.bio === 'string' ? { bio: o.bio } : {}) })) as { me: { name: string; bio: string } };
        out(v, `you: ${v.me.name}${v.me.bio ? ` (${v.me.bio})` : ''}`);
        return 0;
      }
      default:
        return usage(`unknown verb ${JSON.stringify(verb)}`);
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    process.stderr.write(`aio mail: ${e.code === 'unsupported' ? 'this daemon has no mailbox' : e.message}\n`);
    return e.code === 'unreachable' ? 69 : 1;
  }
}

class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** `aio mail wait` (§11.1): level-triggered, or with `--follow` edge-triggered in one process. */
async function waitCmd(socket: string, call: (h: Record<string, unknown>) => Promise<unknown>, o: { json: boolean; follow: boolean; timeoutS: number | undefined }): Promise<number> {
  if (o.timeoutS !== undefined && !(o.timeoutS >= 0)) {
    process.stderr.write('aio mail: --timeout is seconds\n');
    return 2;
  }
  const first = (await call({ op: 'waiting' })) as { items: WaitingItem[]; seq: string };
  if (!o.follow && first.items.length) return printWaiting(first, o.json);
  if (o.follow) printWaiting(first, o.json, true);
  const ac = new AbortController();
  const onInt = () => ac.abort();
  process.once('SIGINT', onInt);
  const timer = !o.follow && o.timeoutS !== undefined ? setTimeout(() => ac.abort(), o.timeoutS * 1000) : undefined;
  try {
    let hit = false;
    const r = await stream(socket, { op: 'watch', after: first.seq }, ac.signal, (v) => {
      const e = v as WatchEvent;
      if (o.follow) {
        process.stdout.write(o.json ? `${JSON.stringify(e)}\n` : `${eventLine(e)}\n`);
        return true;
      }
      if (e.waits) {
        hit = true;
        return false;
      }
      return true;
    });
    if (!r.ok) {
      process.stderr.write(`aio mail: ${r.message}\n`);
      return r.code === 'unreachable' ? 69 : 1;
    }
    if (o.follow) return ac.signal.aborted ? 0 : 69;
    if (!hit) return 3;
    return printWaiting(await call({ op: 'waiting' }), o.json);
  } finally {
    if (timer) clearTimeout(timer);
    process.off('SIGINT', onInt);
  }
}

function printWaiting(v: unknown, json: boolean, quietWhenEmpty = false): number {
  const w = v as { items: WaitingItem[] };
  if (json) {
    for (const i of w.items) process.stdout.write(`${JSON.stringify(i)}\n`);
    return 0;
  }
  if (!w.items.length) {
    if (!quietWhenEmpty) process.stdout.write('nothing waits for you\n');
    return 0;
  }
  for (const i of w.items) process.stdout.write(`${waitingLine(i)}\n`);
  return 0;
}

function waitingLine(i: WaitingItem): string {
  switch (i.type) {
    case 'group.draft':
      return `${i.agent} in ${i.group}: aio mail decide ${i.id} send|discard\n  > ${i.draft}`;
    case 'group.invite':
      return `invitation to ${i.name} from ${i.home}: aio mail group join ${i.group}`;
    case 'request':
      return `pair request ${i.request} from ${i.name}${i.bio ? ` (${i.bio})` : ''}: aio mail approve ${i.request}`;
    case 'draft':
      return `${i.failed ? 'reply not sent' : 'draft reply'} to ${i.palName} on "${i.subject}" (${i.id}): aio mail reply ${i.id} --pal ${i.pal} --send\n  > ${i.draft.replace(/\n/g, '\n  > ')}`;
    case 'approval':
      return `${i.pal}'s letter turn asks: ${i.summary}: aio attach --session ${i.session}`;
  }
}

function eventLine(e: WatchEvent): string {
  switch (e.type) {
    case 'group.limit':
      return `${e.seq}\t${e.group} ${e.member}: ${e.reason} limit`;
    case 'group.decided':
      return `${e.seq}\t${e.group} ${e.id}: ${e.state}`;
    case 'group.draft':
      return `${e.seq}\t${waitingLine(e)}`;
    case 'group.invite':
      return `${e.seq}\t${waitingLine(e)}`;
    case 'group':
      return `${e.seq}\tgroup ${e.group.id}\t${e.group.name}`;
    case 'post':
      return `${e.seq}\t${e.post.group} #${e.post.seq}\t${e.post.author.agent ?? e.post.author.person}\t${e.post.text}`;
    case 'letter':
      return `${e.seq}\t${e.letter.dir === 'in' ? 'from' : 'to'} ${e.letter.palName}\t${e.letter.kind}\t"${e.letter.subject}"\t${e.letter.state}\t${e.letter.id}`;
    case 'pal':
      return `${e.seq}\tpal ${e.pal.id} (${e.pal.name})\t${e.pal.state}${e.pal.request ? `\taio mail approve ${e.pal.request}` : ''}`;
    case 'approval':
      return `${e.seq}\t${e.pal}'s letter turn asks: ${e.summary}: aio attach --session ${e.session}`;
  }
}

function letterLines(l: LetterView): string {
  const who = l.dir === 'in' ? (l.agent ? `${l.palName}'s agent (${l.agent})` : l.palName) : `you → ${l.palName}${l.agent ? ` (agent ${l.agent})` : ''}`;
  const head = `[${l.dir}]  ${who} · ${l.kind} · ${new Date(l.sentAt).toISOString().slice(0, 16).replace('T', ' ')} · ${l.state} · ${l.id}`;
  const draft = l.draft !== undefined ? `\n[draft] ${l.draft.replace(/\n/g, '\n        ')}\n        aio mail reply ${l.id} --pal ${l.pal} --send` : '';
  return `${head}\n  ${l.subject}\n  ${l.body.replace(/\n/g, '\n  ')}${draft}`;
}

function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

async function stdinText(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** The draft in `$EDITOR` (`$VISUAL`, else `vi`); what the owner saved. */
function editText(initial: string): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'aio-mail-'));
  const file = join(dir, 'reply.txt');
  writeFileSync(file, initial, { mode: 0o600 });
  const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
  const r = spawnSync(editor, [file], { stdio: 'inherit', shell: true });
  if (r.status !== 0) return undefined;
  return readFileSync(file, 'utf8');
}

/** One operation over the daemon's socket: its answer. */
export function ask(socket: string, hello: Record<string, unknown>): Promise<Outcome> {
  return new Promise((resolve) => {
    let settled = false;
    const sock = createConnection(socket);
    let buf = '';
    const done = (r: Outcome) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(r);
    };
    sock.once('error', (e) => done({ ok: false, code: 'unreachable', message: `cannot reach the daemon at ${socket}: ${(e as NodeJS.ErrnoException).code ?? e.message} (is aio serve running?)` }));
    sock.once('connect', () => sock.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'module.connect', id: 'mail', module: 'mailbox', hello })));
    sock.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      done(result(buf.slice(0, nl)));
    });
    sock.once('close', () => done({ ok: false, code: 'unreachable', message: 'the daemon closed the connection' }));
  });
}

/**
 * A streaming operation (`watch`): after its answer, each value the module writes goes to `onValue`
 * until it answers false, `signal` aborts or the daemon closes the connection.
 */
export function stream(socket: string, hello: Record<string, unknown>, signal: AbortSignal, onValue: (v: unknown) => boolean): Promise<Outcome> {
  return new Promise((resolve) => {
    let settled = false;
    let answered: Outcome | undefined;
    const sock = createConnection(socket);
    let buf = '';
    const done = (r: Outcome) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(r);
    };
    signal.addEventListener('abort', () => done(answered ?? { ok: true, value: undefined }), { once: true });
    sock.once('error', (e) => done({ ok: false, code: 'unreachable', message: `cannot reach the daemon at ${socket}: ${(e as NodeJS.ErrnoException).code ?? e.message} (is aio serve running?)` }));
    sock.once('connect', () => sock.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'module.connect', id: 'mail', module: 'mailbox', hello })));
    sock.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!answered) {
          answered = result(line);
          if (!answered.ok) return done(answered);
          continue;
        }
        let v: unknown;
        try {
          v = JSON.parse(line);
        } catch {
          continue;
        }
        if (!onValue(v)) return done(answered);
      }
    });
    sock.once('close', () => done({ ok: false, code: 'unreachable', message: 'the daemon closed the connection' }));
  });
}

function result(line: string): Outcome {
  try {
    const r = JSON.parse(line) as { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } };
    return r.ok === true ? { ok: true, value: r.value } : { ok: false, code: r.error?.code ?? 'error', message: r.error?.message ?? 'refused' };
  } catch {
    return { ok: false, code: 'bad_answer', message: 'the daemon answered something that is not JSON' };
  }
}
