import { existsSync, watch, type FSWatcher } from 'node:fs';
import type { HarnessEvent } from '@agents-io/protocol';
import { readConfigFile } from '../config.js';
import { expandHome } from '../paths.js';
import { Discovery, fileKeyOf, type DiscoverOptions, type ObservedLocal } from './discover.js';
import { AGY_PLAN_HINT, AgyTranscriptParser, agyIsPlan, agyKey, agyOpensTurn } from './parse-agy.js';
import { CLAUDE_PLAN_HINT, ClaudeTranscriptParser, claudeIsPlan, claudeOpensTurn, onceKey } from './parse-claude.js';
import { CodexTranscriptParser, codexKey, codexOpensTurn } from './parse-codex.js';
import { nativeKind } from './native-kind.js';
import { NativeParser } from './parse-native.js';
import { NativeTail } from './native-tail.js';
import { whereLine } from './session.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, findOpening, JsonlTail } from './tail.js';

/*
 * `aio-exec observe [--follow <ref>] [--json]` (docs/design/observe-only §8.1, increment 1a): the
 * terminal agents on this machine, read from the machine directly (no host, no link), and the parsed
 * events of one of them. Read only: nothing is written, signalled or sent anywhere.
 *
 * Output: the list as a table, or with `--json` one object `{"list":[ObservedEntry…]}`. `--follow`
 * prints the events as text, or with `--json` one `HarnessEvent` per line; the last line, when the
 * terminal agent exits, is a `notice` "the terminal agent exited".
 */

export interface ObserveCliOptions {
  follow?: string;
  json?: boolean;
  configPath?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Tests: discovery options, and a stop signal for `--follow`. */
  discover?: DiscoverOptions;
  signal?: AbortSignal;
  /** Between polls while a turn runs, and while idle. */
  pace?: { runningMs: number; idleMs: number; scanMs: number };
  /** Tests: whether a pid is still there (default: signal 0). */
  alive?: (pid: number) => boolean;
}

export async function observeCommand(o: ObserveCliOptions): Promise<number> {
  const out = o.out ?? ((s) => void process.stdout.write(s));
  const err = o.err ?? ((s) => void process.stderr.write(s));
  const d = new Discovery({ ...configured(o.configPath, err), ...(o.discover ?? {}) });
  let list: ObservedLocal[];
  try {
    list = await d.scan();
  } catch (e) {
    return (err(`aio exec observe: could not list processes: ${(e as Error).message}\n`), 1);
  }
  if (o.follow === undefined) {
    if (o.json) out(JSON.stringify({ list: list.map((l) => l.entry) }) + '\n');
    else out(table(list, d.outside));
    return 0;
  }
  const target = pick(list, o.follow);
  if (typeof target === 'string') return (err(`aio exec observe: ${target}\n`), 1);
  if (!target.path || !target.entry.nativeId) return (err(`aio exec observe: ${target.entry.ref} is not bound to a conversation: ${target.entry.note ?? 'unknown'}\n`), 1);
  return follow(d, target, o, out, err);
}

/**
 * From the executor config, when there is one: its `cwdRoots` (the same boundary as for what a host
 * may run) and its `observe` settings (config dirs, herdr).
 */
function configured(configPath: string | undefined, err: (s: string) => void): DiscoverOptions {
  if (!configPath || !existsSync(configPath)) return {};
  try {
    const f = readConfigFile(configPath);
    const o = f.observe ?? {};
    return {
      codexApp: o.enabled === false || (o.harnesses && !o.harnesses.includes('codex')) ? 'off' : o.input === 'none' ? 'read' : 'native',
      ...(f.cwdRoots ? { cwdRoots: f.cwdRoots.map(expandHome) } : {}),
      ...(o.claudeConfigDirs ? { claudeConfigDirs: o.claudeConfigDirs.map(expandHome) } : {}),
      ...(o.codexHomes ? { codexHomes: o.codexHomes.map(expandHome) } : {}),
      ...(o.agyHomes ? { agyHomes: o.agyHomes.map(expandHome) } : {}),
      ...(o.herdr ? { herdr: o.herdr } : {}),
      ...(o.herdrPath ? { herdrPath: o.herdrPath } : {}),
    };
  } catch (e) {
    err(`aio exec observe: ${(e as Error).message}; listing every directory\n`);
    return {};
  }
}

/** By ref, by conversation id, or by a prefix of either (4 characters of a ref, 6 of an id). */
export function pick(list: readonly ObservedLocal[], want: string): ObservedLocal | string {
  const exact = list.find((l) => l.entry.ref === want || l.entry.nativeId === want);
  if (exact) return exact;
  const prefix = list.filter((l) => (want.length >= 4 && l.entry.ref.startsWith(want)) || (want.length >= 6 && l.entry.nativeId?.startsWith(want)));
  if (prefix.length === 1) return prefix[0]!;
  if (prefix.length > 1) return `"${want}" names ${prefix.length} terminal agents; give more of its ref`;
  // A list position is not a name here: the list may have changed since it was shown.
  if (/^\d{1,3}$/.test(want)) return `give the ref (the d_… column of \`aio exec observe\`), not a position in the list`;
  return `no terminal agent "${want}" here now (run \`aio exec observe\` for the list)`;
}

const time = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === today.toDateString() ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
};

function table(list: ObservedLocal[], outside: number): string {
  const hiddenNote = outside ? `${outside} more outside this executor's cwdRoots ${outside === 1 ? 'is' : 'are'} not shown\n` : '';
  if (!list.length) return (outside ? 'no terminal agents to show here; ' : 'no terminal agents on this machine (Claude Code started by hand in a terminal shows here)\n') + hiddenNote;
  const rows = list.map((l) => {
    const e = l.entry;
    const where = whereLine(e.where).replace(/^its terminal$/, '-');
    return [e.ref, e.kind === 'claude-code' ? 'claude' : e.kind, where, e.cwd ?? '-', time(e.startedAt), e.state, e.input, e.bound ? 'yes' : `no  (${e.note})`];
  });
  const head = ['ref', 'harness', 'where', 'cwd', 'started', 'state', 'input', 'bound'];
  const widths = head.map((h, c) => Math.max(h.length, ...rows.map((r) => (c === head.length - 1 ? 0 : r[c]!.length))));
  const fmt = (r: string[]) => '  ' + r.map((s, c) => (c === r.length - 1 ? s : s.padEnd(widths[c]!))).join('  ');
  return [fmt(head), ...rows.map(fmt)].join('\n') + '\n' + hiddenNote + `follow one: aio exec observe --follow <ref> (a prefix of 4 or more characters is enough)\n`;
}

/** Prints the parsed events of one terminal agent until it exits (or the signal fires). */
async function follow(d: Discovery, target: ObservedLocal, o: ObserveCliOptions, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const pace = o.pace ?? { runningMs: 250, idleMs: 1000, scanMs: 4000 };
  const isAlive = o.alive ?? alive;
  /** Who started each turn: a person's prompt reads "you:", a wake-up does not. */
  const initiators = new Map<string, string>();
  const print = (e: HarnessEvent) => out(o.json ? JSON.stringify(e) + '\n' : render(e, initiators));
  const seen = new Set<string>();
  /** Events are printed once, also when a rewritten transcript is read again from a turn's start. */
  const emit = (events: HarnessEvent[]) => {
    for (const e of events) {
      if (e.body.t === 'turn.started') initiators.set(e.body.turnId, e.body.initiator ?? 'host');
      const id = onceKey(e);
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      print(e);
    }
  };

  let cur = target;
  let nativeId = cur.entry.nativeId!;
  let path = cur.path!;
  const kind = cur.entry.kind;
  const newParser = () =>
    nativeKind(kind) ? new NativeParser(fileKeyOf(nativeId, path)) : kind === 'codex'
      ? new CodexTranscriptParser({ fileKey: fileKeyOf(nativeId, path) })
      : kind === 'agy'
        ? new AgyTranscriptParser({ fileKey: fileKeyOf(nativeId, path), ...(cur.cwd ? { cwd: cur.cwd } : {}) })
        : new ClaudeTranscriptParser({ fileKey: fileKeyOf(nativeId, path), ...(cur.cwd ? { cwd: cur.cwd } : {}) });
  let parser = newParser();
  const opening = (withPlan: boolean) =>
    kind === 'codex'
      ? findOpening(path, { opensTurn: codexOpensTurn })
      : kind === 'agy'
        ? findOpening(path, { opensTurn: agyOpensTurn, ...(withPlan ? { isPlan: agyIsPlan, planHint: AGY_PLAN_HINT } : {}) })
        : findOpening(path, { opensTurn: claudeOpensTurn, skipPrefixes: CLAUDE_SKIP_PREFIXES, ...(withPlan ? { isPlan: claudeIsPlan, planHint: CLAUDE_PLAN_HINT } : {}) });
  const nativeTail = () => {
    if (!nativeKind(kind)) throw new Error('not a native transcript');
    const tail = new NativeTail(kind, path);
    tail.open(1, undefined, (row) => parser.prime(row));
    return tail;
  };
  const tailFrom = (start: number) =>
    nativeKind(kind) ? nativeTail() : kind === 'codex'
      ? new JsonlTail(path, { keyOf: codexKey }, start)
      : kind === 'agy'
        ? new JsonlTail(path, { keyOf: agyKey, verifyTail: true }, start)
        : new JsonlTail(path, { skipPrefixes: CLAUDE_SKIP_PREFIXES, keyOf: claudeKey }, start);
  // A first look imports the last turn and the latest plan (§4.2); a conversation that starts under us is read whole.
  let tail: ReturnType<typeof tailFrom>;
  try {
    const first = nativeKind(kind) ? undefined : opening(true);
    tail = tailFrom(first?.start ?? 0);
    print(bound(nativeId));
    if (first?.plan) emit(parser.plan(first.plan.value));
  } catch (e) {
    return (err(`aio exec observe: cannot read its transcript: ${(e as Error).message}\n`), 1);
  }

  let wake: (() => void) | undefined;
  let watcher: FSWatcher | undefined;
  const rewatch = () => {
    watcher?.close();
    try {
      watcher = watch(path, { persistent: false }, () => wake?.());
    } catch {
      watcher = undefined;
    }
  };
  rewatch();
  o.signal?.addEventListener('abort', () => wake?.());

  const drain = () => {
    for (;;) {
      const r = tail.poll();
      if (r.rewritten === 'lost' && tail instanceof JsonlTail) {
        // Read the last turn again with a fresh parser: the same ids, so what was printed is not printed again.
        print(notice('the transcript was rewritten; reading from the start of its last turn'));
        let start = 0;
        try {
          start = opening(false).start;
        } catch {}
        parser = newParser();
        tail.reset(start);
        continue;
      }
      for (const l of r.lines) emit(parser.line(l.value));
      if (!r.lines.length) return;
    }
  };

  let lastScan = Date.now();
  try {
    for (;;) {
      drain();
      if (o.signal?.aborted) return 0;
      const gone = !isAlive(cur.pid);
      if (gone || Date.now() - lastScan >= pace.scanMs) {
        lastScan = Date.now();
        let now: ObservedLocal | undefined;
        let scanned = gone;
        if (!gone) {
          try {
            now = (await d.scan()).find((l) => l.owner === cur.owner);
            scanned = true;
          } catch {
            // `ps` failed or timed out this once: look again at the next scan.
          }
        }
        if (scanned && !now) {
          drain();
          emit(parser.end('process_exited'));
          out(o.json ? JSON.stringify(notice('the terminal agent exited')) + '\n' : '── the terminal agent exited\n');
          return 0;
        }
        if (now && now.path && now.entry.nativeId && now.entry.nativeId !== nativeId) {
          // `/clear` (or a resume) in the same process: another conversation, read from its start.
          drain();
          emit(parser.end('conversation_cleared'));
          nativeId = now.entry.nativeId;
          path = now.path;
          cur = now;
          parser = newParser();
          print(bound(nativeId));
          tail = tailFrom(0);
          rewatch();
        } else if (now?.entry.state === 'idle' && !(tail instanceof NativeTail && tail.waitingForTools)) {
          emit(parser.idle());
        }
        if (now) cur = now;
      }
      await new Promise<void>((done) => {
        const t = setTimeout(done, parser.turnOpen ? pace.runningMs : pace.idleMs);
        wake = () => (clearTimeout(t), done());
      });
      wake = undefined;
    }
  } finally {
    watcher?.close();
  }
}

/** Signal 0: is the pid there (the start is checked by the next scan). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const bound = (nativeId: string): HarnessEvent => ({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId } });
const notice = (message: string): HarnessEvent => ({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } });

function render(e: HarnessEvent, initiators: ReadonlyMap<string, string>): string {
  const b = e.body;
  const at = time(e.ts);
  switch (b.t) {
    case 'session.bound':
      return `── conversation ${b.nativeId}\n`;
    case 'turn.started':
      return `\n── turn ${b.turnId} (${b.initiator === 'foreign' ? 'typed in the terminal' : 'by itself'}, ${at})\n`;
    case 'turn.completed':
      return `── ${b.status}${b.error ? ` (${b.error.code}${b.error.message ? `: ${b.error.message}` : ''})` : ''}\n`;
    case 'item.started':
      return `  ▸ ${b.item.title}${b.item.inputSummary && !b.item.title.includes(b.item.inputSummary) ? `  ${b.item.inputSummary}` : ''}\n`;
    case 'item.completed': {
      const i = b.item;
      if (i.type === 'user_message') return `  ${e.turnId && initiators.get(e.turnId) === 'harness' ? 'woken by' : 'you'}: ${i.title}\n`;
      if (i.type === 'reasoning') return `  … ${i.title}\n`;
      if (i.type === 'compaction') return `  ⇣ ${i.title}\n`;
      const mark = i.status === 'failed' ? '✗' : i.status === 'skipped' ? '-' : '✓';
      const first = i.result?.preview.split('\n').find((l) => l.trim()) ?? '';
      return `  ${mark} ${i.title}${first ? `  → ${first.length > 100 ? first.slice(0, 99) + '…' : first}` : ''}\n`;
    }
    case 'plan.updated':
      return `  plan: ${b.steps.map((s) => `${s.status === 'completed' ? '[x]' : s.status === 'in_progress' ? '[>]' : '[ ]'} ${s.text}`).join('  ')}\n`;
    case 'text.snapshot':
      return b.final ? `  answer:\n${indent(b.text)}\n` : '';
    case 'permission.mode':
      return `  mode: ${b.mode}\n`;
    case 'session.compacted': {
      if (b.status === 'running') return `  ⇣ compacting context…\n`;
      if (b.status === 'failed') return `  ✗ compaction failed${b.error ? `: ${b.error}` : ''}\n`;
      const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
      const sizes = b.preTokens !== undefined ? ` (${fmtTok(b.preTokens)}${b.postTokens !== undefined ? ` → ${fmtTok(b.postTokens)}` : ''} tokens)` : '';
      const sum = b.summaryChars !== undefined ? ` · summary ${b.summaryChars} chars` : '';
      return `  ── context compacted${sizes}${sum}\n`;
    }
    case 'notice':
      if (e.level === 'detail' && e.turnId && initiators.get(e.turnId) === 'harness') return `  woken by: ${b.message}\n`;
      return `  ! ${b.message}\n`;
    default:
      return '';
  }
}

const indent = (s: string) =>
  s
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n');
