import { createHash } from 'node:crypto';
import { constants as fsc, existsSync, promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { runOwnerCommand } from './model-runner.js';
import { redactLine, secretLooking, secretValueLooking } from './model-source.js';
import type { HarnessOpenArgs, HarnessSession } from './harness.js';
import type { HarnessEvent } from './events.js';

/*
 * Launch material (docs/design/launch-material; INVARIANTS PL-12): a command or a file the owner
 * configures on the machine that runs the harness (`launchMaterial` in an executor's config, and in
 * the daemon's for the sessions it runs in its own process). At each launch of a Claude Code or
 * Codex session that is not isolated, it is asked, with the harness kind, the model id (when there is
 * one), the working directory, its git root and the machine, for `{ v: 1, rev, instructions }`. The
 * instructions go after the session's own (`withLaunchMaterial` → `prepareLaunch`, the one function
 * every launch path calls); `rev` and the names of the answer's fields this slice does not take
 * (`ignored`) are what is recorded and shown. The text itself stays in the memory of the process that
 * opens the harness (and its 10 s cache) and goes only into that harness: never into a log line, a
 * frame, an event, a notice, an error or a file agents-io writes. Node-only, like `model-runner.ts`.
 */

export const LAUNCH_MATERIAL_LIMITS = {
  /** The command's or the file read's budget (default, bounds): an open waits for it. */
  timeoutMs: 2_000,
  minTimeoutMs: 100,
  maxTimeoutMs: 5_000,
  /** The command's stdout, or a `.json` file. */
  outputBytes: 64 * 1024,
  /** The `instructions` (UTF-8), or a plain file. */
  instructionsBytes: 32 * 1024,
  /** A pane's `--append-system-prompt` element: the session's own and the material together (Linux takes 128 KiB per argv element). */
  paneTextBytes: 96 * 1024,
  revChars: 128,
  ignoredNames: 16,
  nameChars: 64,
  messageChars: 300,
  /** How long one answer is reused for the same request (a daemon start resumes many sessions at once). */
  cacheMs: 10_000,
  /** At most this many commands or reads at a time, per source (one per daemon, one per host runtime of an executor); a wait for a turn counts in the budget. */
  concurrent: 4,
} as const;

/**
 * How a harness kind takes launch material (`HarnessModule.launchMaterial`; Claude Code's and
 * Codex's modules declare it): a kind without it is left as it is and nothing is asked for it.
 */
export interface LaunchMaterialSupport {
  /** Its session's environment takes `LAUNCH_MATERIAL_REV` at open (a child environment per session); false: the rev is on the record only. */
  readonly revEnv: boolean;
  /**
   * The instance's own text that an open's `instructions` replace when the session gives none (a
   * headless open; a pane reads no adapter options): `{ text }` (`{}`: none), or `'replaced'` when
   * its options replace the harness's prompt in a way material may not go into (`prompt_replaced`).
   */
  native?(options: Readonly<Record<string, unknown>>): { text?: string } | 'replaced';
}

/** The variable a Claude Code session's environment gets: the rev of the material it started with. */
export const LAUNCH_MATERIAL_REV_ENV = 'LAUNCH_MATERIAL_REV';

/** The stable code of an open refused under `onFail: "refuse"`. */
export const LAUNCH_MATERIAL_FAILED = 'launch_material_failed';

/**
 * The config section: exactly one of `command` (argv, no shell; its first element an absolute path,
 * never looked up on PATH; elements exactly `{harness}`, `{model}`, `{cwd}`, `{repository}` or
 * `{machine}` are replaced by the value as one element) and `file` (an absolute path or `~/…`; a
 * `.json` file is an answer, any other is plain text); `timeoutMs` (100 to 5000, default 2000);
 * `onFail` (`skip`, the default: the session starts without it and a notice says so; `refuse`: the
 * open fails `launch_material_failed`).
 */
export const LaunchMaterialSection = Type.Object(
  {
    command: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 64 })),
    file: Type.Optional(Type.String({ minLength: 1 })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: LAUNCH_MATERIAL_LIMITS.minTimeoutMs, maximum: LAUNCH_MATERIAL_LIMITS.maxTimeoutMs })),
    onFail: Type.Optional(Type.Union([Type.Literal('skip'), Type.Literal('refuse')])),
  },
  { additionalProperties: false },
);
export type LaunchMaterialSection = Static<typeof LaunchMaterialSection>;

/** What is wrong with a section the schema took (exactly one source, absolute paths); undefined: nothing. */
export function badLaunchMaterial(s: LaunchMaterialSection): string | undefined {
  if ((s.command === undefined) === (s.file === undefined)) return 'needs exactly one of command and file';
  if (s.command !== undefined && !isAbsolute(s.command[0]!)) return 'command: its first element must be an absolute path (a program is never looked up on PATH)';
  if (s.file !== undefined && !isAbsolute(s.file) && !s.file.startsWith('~/')) return 'file must be an absolute path or start with ~/';
  return undefined;
}

/** A checked copy of a section, `~/` of `file` expanded; throws the problem (`badLaunchMaterial`). */
export function launchMaterialSection(s: LaunchMaterialSection, home: string = homedir()): LaunchMaterialSection {
  const bad = badLaunchMaterial(s);
  if (bad) throw new Error(bad);
  return {
    ...(s.command !== undefined ? { command: [...s.command] } : {}),
    ...(s.file !== undefined ? { file: s.file.startsWith('~/') ? join(home, s.file.slice(2)) : s.file } : {}),
    ...(s.timeoutMs !== undefined ? { timeoutMs: s.timeoutMs } : {}),
    ...(s.onFail !== undefined ? { onFail: s.onFail } : {}),
  };
}

/** Why material was not applied. */
export const LAUNCH_MATERIAL_REASONS = ['spawn', 'timeout', 'exit', 'too_large', 'unparsable', 'invalid', 'version', 'forbidden', 'file', 'prompt_replaced', 'invalid_request'] as const;
export type LaunchMaterialReason = (typeof LAUNCH_MATERIAL_REASONS)[number];

/** What the command gets on stdin (one JSON line); its placeholders carry the same values. */
export interface LaunchMaterialRequest {
  v: 1;
  harness: string;
  /** The model id the harness is told; absent when the open names none. */
  model?: string;
  /** The session's working directory (absolute, as the open gives it; not resolved through links). */
  cwd: string;
  /** The nearest directory at or above `cwd` holding a `.git` entry; absent when there is none. */
  repository?: string;
  machine: string;
}

/** An answer taken (SECRET-like: `instructions` is never logged, sent or written). */
export interface LaunchMaterial {
  source: 'command' | 'file';
  rev: string;
  instructions: string;
  /** Top-level fields the answer offered that this slice does not take (names only, never values). */
  ignored: string[];
}

export type LaunchMaterialResult = { ok: true; value: LaunchMaterial } | { ok: false; reason: LaunchMaterialReason; message: string; stderr?: string };

/**
 * What may leave the process (the event `launch.material`, the placement, a notice): never the
 * text, only its rev, its size, the ignored names, and why it was skipped (one line, redacted).
 */
export interface LaunchMaterialOutcome {
  state: 'applied' | 'skipped';
  source: 'command' | 'file';
  rev?: string;
  bytes?: number;
  ignored?: string[];
  reason?: LaunchMaterialReason;
  message?: string;
}

const REV = /^[A-Za-z0-9._:@/+=-]+$/;
/** A model id as a request carries it: no leading `-` (it would read as an option of the owner's command). */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+[\]-]{0,199}$/;
/**
 * Top-level names an answer may never carry (the whole answer is refused): an environment, a config
 * directory or any name ending in `home` (`CODEX_HOME`, `claudeHome`), a sign-in, a credential
 * helper. Only top-level names are checked: the value of a field
 * this slice ignores is never read (a later slice raises `v` to change what is read).
 */
const FORBIDDEN_KEY = /^(env|environment|unset|unsetenv)$|token|secret|passw|api[_-]?key|credential|cookie|authori[sz]ation|bearer|helper|config[_-]?dir|home$|login|signin|sign[_-]in/i;
const TAKEN = new Set(['v', 'rev', 'instructions']);

const failed = (reason: LaunchMaterialReason, message: string, stderr?: string): { ok: false; reason: LaunchMaterialReason; message: string; stderr?: string } => ({ ok: false, reason, message, ...(stderr ? { stderr } : {}) });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nameOf = (k: string) => (secretLooking(k) ? '(a name that looks like a secret)' : k.length > LAUNCH_MATERIAL_LIMITS.nameChars ? `${k.slice(0, LAUNCH_MATERIAL_LIMITS.nameChars - 1)}…` : k);

/** The text and its rev as one answer, checked (size, credentials). */
function checkMaterial(source: 'command' | 'file', what: string, rev: string, instructions: string, ignored: string[]): LaunchMaterialResult {
  if (Buffer.byteLength(instructions, 'utf8') > LAUNCH_MATERIAL_LIMITS.instructionsBytes) return failed('too_large', `${what}'s instructions are over ${LAUNCH_MATERIAL_LIMITS.instructionsBytes} bytes; nothing of it was used`);
  if (secretValueLooking(instructions)) return failed('forbidden', `${what}'s instructions hold what looks like a credential (a key, a bearer token, a key in a URL); nothing of it was used`);
  return { ok: true, value: { source, rev, instructions, ignored } };
}

/**
 * An answer (`{ v: 1, rev, instructions }`) checked: a forbidden top-level name refuses it whole
 * (`forbidden`); `v` other than 1 is `version`; a missing or malformed `rev` or `instructions` is
 * `invalid`; a rev that looks like a credential is `forbidden`; other top-level names are kept in
 * `ignored` (at most 16, their values never read).
 */
export function checkLaunchAnswer(raw: unknown, source: 'command' | 'file'): LaunchMaterialResult {
  const what = source === 'command' ? 'the launch material command' : 'the launch material file';
  if (!isRecord(raw)) return failed('invalid', `${what} gave no JSON object`);
  for (const k of Object.keys(raw)) if (FORBIDDEN_KEY.test(k)) return failed('forbidden', `${what} names ${nameOf(k)}, which launch material may never set (no environment, config directory, sign-in or credential helper); nothing of it was used`);
  if (raw.v !== 1) return typeof raw.v === 'number' ? failed('version', `${what} answered version ${raw.v}; this agents-io takes version 1`) : failed('invalid', `${what} gave no v: 1`);
  if (typeof raw.instructions !== 'string') return failed('invalid', `${what} gave no instructions string`);
  const rev = raw.rev;
  if (typeof rev !== 'string') return failed('invalid', `${what} gave no rev of 1 to ${LAUNCH_MATERIAL_LIMITS.revChars} characters of [A-Za-z0-9._:@/+=-]`);
  if (rev.length === 0) {
    if (raw.instructions.length > 0) return failed('invalid', `${what} gave no rev of 1 to ${LAUNCH_MATERIAL_LIMITS.revChars} characters of [A-Za-z0-9._:@/+=-]`);
  } else {
    if (rev.length > LAUNCH_MATERIAL_LIMITS.revChars || !REV.test(rev)) return failed('invalid', `${what} gave no rev of 1 to ${LAUNCH_MATERIAL_LIMITS.revChars} characters of [A-Za-z0-9._:@/+=-]`);
    if (secretValueLooking(rev)) return failed('forbidden', `${what}'s rev looks like a credential`);
  }
  const ignored = Object.keys(raw)
    .filter((k) => !TAKEN.has(k))
    .slice(0, LAUNCH_MATERIAL_LIMITS.ignoredNames)
    .map(nameOf);
  return checkMaterial(source, what, rev, raw.instructions, ignored);
}

/** The nearest directory at or above `cwd` holding a `.git` entry (a directory, or a worktree's file); read from the file system, no git process. */
export function repositoryOf(cwd: string): string | undefined {
  let dir = cwd;
  for (let i = 0; i < 256; i++) {
    try {
      if (existsSync(join(dir, '.git'))) return dir;
    } catch {
      return undefined;
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

/** The request for a launch, or why there can be none (`invalid_request`: a value that would not be safe as a placeholder). */
export function launchMaterialRequest(harness: string, model: string | undefined, cwd: string, machine: string = hostname()): { ok: true; value: LaunchMaterialRequest } | { ok: false; message: string } {
  if (model !== undefined && model !== '' && !MODEL_ID.test(model)) return { ok: false, message: 'the model id is not one a launch material command may be given' };
  if (!isAbsolute(cwd) || /[\0\n\r]/.test(cwd)) return { ok: false, message: 'the working directory is not an absolute path' };
  const repository = repositoryOf(cwd);
  return { ok: true, value: { v: 1, harness, ...(model ? { model } : {}), cwd, ...(repository !== undefined ? { repository } : {}), machine } };
}

/** The variables the command runs with: these of the process's own, nothing else (never an instance's `env`, never a key). */
const COMMAND_ENV = /^(PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z_]+|TMPDIR|TZ)$/;

export function launchCommandEnv(procEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(procEnv)) if (v !== undefined && COMMAND_ENV.test(k)) env[k] = v;
  return env;
}

/** A section's budget for one launch (`timeoutMs`, 100 to 5000 ms, default 2000): the wait for a turn, the run or read, and the checks together. */
export function launchMaterialBudget(section: LaunchMaterialSection): number {
  return Math.min(Math.max(section.timeoutMs ?? LAUNCH_MATERIAL_LIMITS.timeoutMs, LAUNCH_MATERIAL_LIMITS.minTimeoutMs), LAUNCH_MATERIAL_LIMITS.maxTimeoutMs);
}

const sha16 = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex').slice(0, 16)}`;

/**
 * The file form: a regular file (its realpath; never a FIFO or a device), its size checked before it
 * is read, at most the cap plus one byte read, within the budget. A `.json` file is an answer; any
 * other is plain text (Markdown): its content is the instructions, its rev `sha256:` and the first 16
 * hex digits of the hash of its bytes. No message quotes the file's content or its path.
 */
async function readMaterialFile(path: string, timeoutMs: number): Promise<LaunchMaterialResult> {
  const json = path.endsWith('.json');
  const cap = json ? LAUNCH_MATERIAL_LIMITS.outputBytes : LAUNCH_MATERIAL_LIMITS.instructionsBytes;
  const what = 'the launch material file';
  let fh: FileHandle | undefined;
  let timer: NodeJS.Timeout | undefined;
  let gaveUp = false;
  const work = (async (): Promise<LaunchMaterialResult> => {
    let real: string;
    try {
      real = await fsp.realpath(path);
      const st = await fsp.lstat(real);
      if (!st.isFile()) return failed('file', `${what} is not a regular file`);
      if (st.size > cap) return failed('too_large', `${what} is over ${cap} bytes; nothing of it was used`);
      fh = await fsp.open(real, fsc.O_RDONLY | (fsc.O_NONBLOCK ?? 0) | (fsc.O_NOFOLLOW ?? 0));
      if (gaveUp) return failed('timeout', `${what} could not be read within ${timeoutMs} ms`);
      if (!(await fh.stat()).isFile()) return failed('file', `${what} is not a regular file`);
      const buf = Buffer.alloc(cap + 1);
      let n = 0;
      while (n < buf.length) {
        const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
        if (bytesRead === 0) break;
        n += bytesRead;
      }
      if (n > cap) return failed('too_large', `${what} is over ${cap} bytes; nothing of it was used`);
      const bytes = buf.subarray(0, n);
      if (!json) return checkMaterial('file', what, sha16(bytes), bytes.toString('utf8'), []);
      let value: unknown;
      try {
        value = JSON.parse(bytes.toString('utf8'));
      } catch {
        // Never the parser's message: it quotes the input.
        return failed('unparsable', `${what} ends in .json and is not JSON`);
      }
      return checkLaunchAnswer(value, 'file');
    } catch (e) {
      return failed('file', `${what} cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  })();
  const deadline = new Promise<LaunchMaterialResult>((done) => {
    timer = setTimeout(() => {
      gaveUp = true;
      done(failed('timeout', `${what} could not be read within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    void work.finally(() => fh?.close().catch(() => undefined));
  }
}

/** Ask the section once: run its command (stdin and placeholders, the minimal environment, `/` as its directory) or read its file. */
export async function fetchLaunchMaterial(
  section: LaunchMaterialSection,
  request: LaunchMaterialRequest,
  procEnv: Readonly<Record<string, string | undefined>> = process.env,
  /** What is left of the budget (a source that waited for a turn); default the section's whole budget. */
  timeoutMs: number = launchMaterialBudget(section),
): Promise<LaunchMaterialResult> {
  if (section.file !== undefined) return readMaterialFile(section.file, timeoutMs);
  const r = await runOwnerCommand(section.command!, {
    vars: { harness: request.harness, model: request.model ?? '', cwd: request.cwd, repository: request.repository ?? '', machine: request.machine },
    env: launchCommandEnv(procEnv),
    timeoutMs,
    outputBytes: LAUNCH_MATERIAL_LIMITS.outputBytes,
    stdin: `${JSON.stringify(request)}\n`,
    // Never the session's directory: a program or an interpreter could load code from there.
    cwd: '/',
  });
  if (!r.ok) return failed(r.reason, `the launch material command ${r.message}`, r.stderr);
  let value: unknown;
  try {
    value = JSON.parse(r.stdout.toString('utf8'));
  } catch {
    return failed('unparsable', 'the launch material command printed something that is not JSON', r.stderr);
  }
  return checkLaunchAnswer(value, 'command');
}

/**
 * A machine's launch material (the section `section()` gives; none: nothing is ever asked). One run
 * per request at a time, the answer reused for 10 s, at most four runs at once. One deadline per
 * fetch, from its start: a wait for a turn spends the same budget, and a fetch that gets no turn
 * within it is `timeout` (not cached), so an open never waits longer than `timeoutMs` for it.
 */
export class LaunchMaterialSource {
  private readonly cache = new Map<string, { at: number; result: LaunchMaterialResult }>();
  private readonly running = new Map<string, Promise<LaunchMaterialResult>>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  /** Commands run and files read (tests: a cached answer does neither). */
  runs = 0;

  constructor(
    readonly section: () => LaunchMaterialSection | undefined,
    private readonly procEnv: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  fetch(request: LaunchMaterialRequest): Promise<LaunchMaterialResult> {
    const s = this.section();
    if (!s) return Promise.resolve(failed('file', 'no launch material is configured'));
    const key = JSON.stringify([s, request]);
    const now = Date.now();
    for (const [k, c] of this.cache) if (now - c.at >= LAUNCH_MATERIAL_LIMITS.cacheMs) this.cache.delete(k);
    const hit = this.cache.get(key);
    if (hit) return Promise.resolve(hit.result);
    const run = this.running.get(key);
    if (run) return run;
    const budget = launchMaterialBudget(s);
    const p = (async () => {
      if (!(await this.slot(budget))) return failed('timeout', `the launch material ${s.command !== undefined ? 'command' : 'file'} got no turn within ${budget} ms (at most ${LAUNCH_MATERIAL_LIMITS.concurrent} run at once)`);
      try {
        this.runs += 1;
        const left = Math.max(1, budget - (Date.now() - now));
        const result = await fetchLaunchMaterial(s, request, this.procEnv, left);
        this.cache.set(key, { at: Date.now(), result });
        return result;
      } finally {
        this.active -= 1;
        this.waiting.shift()?.();
      }
    })().finally(() => this.running.delete(key));
    this.running.set(key, p);
    return p;
  }

  /** A turn to run, within `withinMs`: false when none came (the waiter is withdrawn). */
  private slot(withinMs: number): Promise<boolean> {
    if (this.active < LAUNCH_MATERIAL_LIMITS.concurrent) {
      this.active += 1;
      return Promise.resolve(true);
    }
    return new Promise((go) => {
      const take = () => {
        clearTimeout(timer);
        this.active += 1;
        go(true);
      };
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(take);
        if (i >= 0) this.waiting.splice(i, 1);
        go(false);
      }, withinMs);
      this.waiting.push(take);
    });
  }
}

/** The open arguments launch material reads and changes. */
type LaunchArgs = Pick<HarnessOpenArgs, 'cwd' | 'run'> & Partial<Pick<HarnessOpenArgs, 'instructions' | 'env' | 'options' | 'isolatedPosture'>>;

/** What launch material may add to open arguments: the instructions, and (Claude Code) `LAUNCH_MATERIAL_REV` in `env`. */
type WithMaterial<A> = A & { instructions?: string; env?: Record<string, string> };

/**
 * `args` with the material after the session's own instructions. The base is `args.instructions`;
 * without them, on a headless open, the instance's native text as its kind reads it
 * (`LaunchMaterialSupport.native`: Codex `options.developerInstructions`, Claude Code the `append` of
 * an `options.sdk.systemPrompt` that is exactly its preset; a prompt that replaces it:
 * `prompt_replaced`, never applied). A pane reads no adapter options. A pane's text over 96 KiB is
 * `too_large`. A kind whose `revEnv` is true also gets `LAUNCH_MATERIAL_REV` in `env`; another's
 * `env` is never touched (Codex: its shared app-server refuses one).
 */
export function applyLaunchMaterial<A extends LaunchArgs>(args: A, m: LaunchMaterial, o: { support: LaunchMaterialSupport; hosting: 'headless' | 'pane' }): { ok: true; args: WithMaterial<A> } | { ok: false; reason: LaunchMaterialReason; message: string } {
  if (!m.instructions && (!o.support.revEnv || !m.rev)) return { ok: true, args };
  let base = args.instructions;
  if (base === undefined && o.hosting === 'headless' && o.support.native) {
    const n = o.support.native((args.options ?? {}) as Record<string, unknown>);
    if (n === 'replaced') return { ok: false, reason: 'prompt_replaced', message: "this instance's options replace the harness's own prompt, so nothing is added to it" };
    base = n.text;
  }
  const instructions = !m.instructions ? base : base ? `${base}\n\n${m.instructions}` : m.instructions;
  if (o.hosting === 'pane' && instructions !== undefined && Buffer.byteLength(instructions, 'utf8') > LAUNCH_MATERIAL_LIMITS.paneTextBytes)
    return { ok: false, reason: 'too_large', message: `the session's instructions and the launch material together are over ${LAUNCH_MATERIAL_LIMITS.paneTextBytes} bytes, more than one command-line argument of the terminal UI takes` };
  return {
    ok: true,
    args: {
      ...args,
      ...(instructions !== undefined ? { instructions } : {}),
      ...(o.support.revEnv && m.rev ? { env: { ...args.env, [LAUNCH_MATERIAL_REV_ENV]: m.rev } } : {}),
    },
  };
}

/** The failure of an open under `onFail: "refuse"`. */
export interface LaunchMaterialError {
  code: typeof LAUNCH_MATERIAL_FAILED;
  message: string;
  detail: { reason: LaunchMaterialReason; stderr?: string };
}

/**
 * The one function every launch path calls (headless Claude Code and Codex, a pane's Claude Code; in
 * an executor and in the daemon): without a section, `args` as they are and nothing else. With one, a
 * `LAUNCH_MATERIAL_REV` this process inherited is dropped from its own environment first (it would
 * reach a launch that got no material). For a kind that declares no support (`support`,
 * its module's `launchMaterial`), in the isolated posture or for an ephemeral turn, `args` as they are
 * and no outcome (nothing is asked). `kind` is what the request names. Else the material is
 * fetched and applied; a failure is skipped (the outcome says why) or, with `onFail: "refuse"`,
 * refused with `launch_material_failed`. `prompt_replaced` is always skipped: the owner chose that prompt.
 */
export async function prepareLaunch<A extends LaunchArgs>(
  source: LaunchMaterialSource | undefined,
  args: A,
  o: { kind: string; support: LaunchMaterialSupport | undefined; hosting: 'headless' | 'pane'; ephemeral?: boolean },
): Promise<{ ok: true; args: WithMaterial<A>; outcome?: LaunchMaterialOutcome } | { ok: false; outcome: LaunchMaterialOutcome; error: LaunchMaterialError }> {
  const section = source?.section();
  if (!source || !section) return { ok: true, args };
  // With the section, `LAUNCH_MATERIAL_REV` means "this launch got material": never one this process inherited.
  if (process.env[LAUNCH_MATERIAL_REV_ENV] !== undefined) delete process.env[LAUNCH_MATERIAL_REV_ENV];
  if (!o.support || args.isolatedPosture === true || o.ephemeral === true) return { ok: true, args };
  const support = o.support;
  const from: 'command' | 'file' = section.command !== undefined ? 'command' : 'file';
  const req = launchMaterialRequest(o.kind, args.run.model || undefined, args.cwd);
  const got: LaunchMaterialResult = req.ok ? await source.fetch(req.value) : failed('invalid_request', req.message);
  let why: { reason: LaunchMaterialReason; message: string; stderr?: string };
  if (got.ok) {
    // Explicit empty answer (`{ v: 1, rev: "", instructions: "" }`): nothing to deliver for this launch.
    if (!got.value.rev && !got.value.instructions) return { ok: true, args };
    const a = applyLaunchMaterial(args, got.value, { support, hosting: o.hosting });
    if (a.ok) {
      const m = got.value;
      return { ok: true, args: a.args, outcome: { state: 'applied', source: from, rev: m.rev, bytes: Buffer.byteLength(m.instructions, 'utf8'), ...(m.ignored.length ? { ignored: [...m.ignored] } : {}) } };
    }
    why = a;
    if (a.reason === 'prompt_replaced') return { ok: true, args, outcome: { state: 'skipped', source: from, reason: a.reason, message: a.message } };
  } else why = got;
  const message = `${why.message}${why.stderr ? `: ${why.stderr}` : ''}`.slice(0, LAUNCH_MATERIAL_LIMITS.messageChars);
  const outcome: LaunchMaterialOutcome = { state: 'skipped', source: from, reason: why.reason, message };
  if (section.onFail === 'refuse')
    return { ok: false, outcome, error: { code: LAUNCH_MATERIAL_FAILED, message: `${LAUNCH_MATERIAL_FAILED}: ${message}; nothing was started (onFail: refuse)`, detail: { reason: why.reason, ...(why.stderr ? { stderr: why.stderr } : {}) } } };
  return { ok: true, args, outcome };
}

/** The durable event body of an outcome (`launch.material`). */
export function launchMaterialBody(o: LaunchMaterialOutcome): { t: 'launch.material' } & LaunchMaterialOutcome {
  return { t: 'launch.material', ...o, ...(o.ignored ? { ignored: [...o.ignored] } : {}) };
}

/** The notice of a skipped outcome (code `launch_material`): no content, the reason and one redacted line. */
export function launchMaterialNotice(o: LaunchMaterialOutcome): string {
  return `launch material skipped (${o.reason ?? 'invalid'})${o.message ? `: ${o.message}` : ''}; the agent started without it`;
}

/**
 * A `launch.material` body as written by a writer the reader does not trust (an executor, through
 * its proxy; any adapter, in the lane): every field checked again, cut or dropped; undefined when its
 * state or source is not one this version knows (the event is dropped).
 */
export function checkLaunchRecord(b: Readonly<Record<string, unknown>>): ({ t: 'launch.material' } & LaunchMaterialOutcome) | undefined {
  if ((b.state !== 'applied' && b.state !== 'skipped') || (b.source !== 'command' && b.source !== 'file')) return undefined;
  const out: { t: 'launch.material' } & LaunchMaterialOutcome = { t: 'launch.material', state: b.state, source: b.source };
  if (typeof b.rev === 'string' && b.rev.length <= LAUNCH_MATERIAL_LIMITS.revChars && REV.test(b.rev) && !secretValueLooking(b.rev)) out.rev = b.rev;
  if (typeof b.bytes === 'number' && Number.isInteger(b.bytes) && b.bytes >= 0 && b.bytes <= LAUNCH_MATERIAL_LIMITS.instructionsBytes) out.bytes = b.bytes;
  if (Array.isArray(b.ignored)) {
    const names = b.ignored.filter((n): n is string => typeof n === 'string').slice(0, LAUNCH_MATERIAL_LIMITS.ignoredNames).map(nameOf);
    if (names.length) out.ignored = names;
  }
  if (b.state === 'skipped') {
    out.reason = (LAUNCH_MATERIAL_REASONS as readonly unknown[]).includes(b.reason) ? (b.reason as LaunchMaterialReason) : 'invalid';
    if (typeof b.message === 'string' && b.message) out.message = redactLine(b.message.replace(/[\r\n]+/g, ' ')).slice(0, LAUNCH_MATERIAL_LIMITS.messageChars);
  }
  return out;
}

/**
 * The events of a launch's outcome as the process that launched writes them: the `launch.material`
 * event, and with `notice` (the caller says one per reason) the `launch_material` notice.
 */
export function launchMaterialEvents(o: LaunchMaterialOutcome, notice: boolean, ts: number = Date.now()): HarnessEvent[] {
  const out: HarnessEvent[] = [{ ts, level: 'detail', audience: 'status', durability: 'durable', body: launchMaterialBody(o) }];
  if (notice && o.state === 'skipped') out.push({ ts, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'launch_material', message: launchMaterialNotice(o) } });
  return out;
}

/**
 * `s` whose event stream starts with `first` (an in-process launch's outcome, written through the
 * lane like the harness's own events), once: an iteration after the first gets the stream as it is.
 * Everything else of it as it is.
 */
export function sessionWithEvents(s: HarnessSession, first: readonly HarnessEvent[]): HarnessSession {
  if (!first.length) return s;
  let pending: readonly HarnessEvent[] = first;
  const events: AsyncIterable<HarnessEvent> = {
    async *[Symbol.asyncIterator]() {
      const head = pending;
      pending = [];
      yield* head;
      yield* s.events;
    },
  };
  return new Proxy(s, {
    get(t, p) {
      if (p === 'events') return events;
      const v = Reflect.get(t, p, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}
