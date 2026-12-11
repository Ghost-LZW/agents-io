import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import {
  acpInstanceFlavor,
  applyModelArgs,
  checkCatalog,
  checkModelEnv,
  checkResolved,
  badModelSource,
  harnessMatchesInstance,
  MODEL_NAME_PLACEHOLDER,
  MODEL_SOURCE_LIMITS,
  redactLine,
  resolvedView,
  type CatalogEntry,
  type ModelArgRule,
  type ModelLaunch,
  type ModelProcessSettings,
  type ModelSourceError,
  type ModelSourceResult,
  type ModelSourceSection,
  ModelSourceSection as ModelSourceSectionSchema,
} from './model-source.js';
import { Value } from '@sinclair/typebox/value';

/*
 * Running a model resolver (docs/design/session-placement §2.3, feature `models`; INVARIANTS PL-2,
 * PL-8): the `models` section's commands, run on the machine that runs the harness, in the
 * environment the harness would get (the process's own, the instance's `env` over it, its `null`
 * ones removed), so a sign-in check sees the variables the harness would see. Its list says which
 * names exist and whether they are ready; a name is resolved only when the list has it (an
 * unknown one is `model_unknown` without running `resolve`). The settings it prints stay in this
 * process: they become the harness's environment, unset list and allowlisted arguments, nothing
 * else; no log line, frame or file holds them (the resolver's stderr is said only when it fails,
 * one line, every secret-looking word redacted). The list is kept in memory a short while; a
 * resolution is kept per binding by the caller, never on disk.
 *
 * One implementation for both places a resolver runs: an executor's (`packages/executor/src/models.ts`
 * wraps it with its config) and the daemon's own `models` section, for the sessions it runs in its
 * own process (the gateway). Node-only, like `keyfile.ts`.
 */

/** A name resolved for one instance: the settings for its process (SECRET: `settings.env` values), the run fields, the display view. */
export interface ModelResolution {
  name: string;
  /** The instance it was resolved for (its env is part of what the resolver judged). */
  instance: string;
  harness: string;
  settings: ModelProcessSettings;
  model?: string;
  effort?: string;
  /**
   * The name of the settings the resolver says this model came from (its `profile` field, shown as
   * `profile`, e.g. `gw/fast`): a display name, never the permission profile a turn runs with
   * (`RunSpec.profile`), which stays the agent's (or the session's own).
   */
  settingsName?: string;
  /** Feature `session.context.limit` (SI-8): context window size in tokens reported by the resolver or its catalog list. */
  contextWindow?: number;
  warn: string[];
  /** What may leave the machine (PL-2): names, display fields, env keys. */
  view: Record<string, unknown>;
}

/** What a resolver needs of a harness instance: its name and kind (and explicit ACP flavor), its own `env` (the resolver runs in it; `null`: removed), its profiles (`bypassModels`). */
export interface ModelSourceInstance {
  name: string;
  kind: string;
  flavor?: string;
  launch?: unknown;
  env?: Readonly<Record<string, string | null | undefined>>;
  profiles?: Readonly<Record<string, unknown>>;
  options?: Readonly<Record<string, unknown>>;
}

export type ModelSourceLog = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string) => void;

/** How long the list's answer is reused for the name checks of opens and queries. */
const LIST_TTL_MS = 10_000;
/** A `models.list` query asks again only when the last answer is older than this (and never twice at once). */
const LIST_FRESH_MS = 1_000;

/** Why an owner's command gave no answer (`runOwnerCommand`). */
export type OwnerCommandFailure = 'spawn' | 'timeout' | 'exit' | 'too_large';

/** What `runOwnerCommand` answers: its stdout (kept only by the caller), or why not, with its last stderr line redacted. */
export type OwnerCommandResult = { ok: true; stdout: Buffer; stderr?: string } | { ok: false; reason: OwnerCommandFailure; message: string; stderr?: string };

/**
 * Run one command the owner configured (no shell): the model resolver's (`runModelCommand`) and the
 * launch material's (`launch-material.ts`). An element that is exactly `{key}` of `vars` is replaced
 * by its value as one element. It runs in `env` (only the variables given), in `cwd` when given (else
 * this process's), in a process group of its own: at the deadline the whole group is killed and the
 * answer is given at once, so a child it started that keeps its output open does not hold the caller.
 * `stdin`, when given, is written then closed (a command that exits without reading it is no error);
 * without it the command gets none. A timeout, a non-zero exit, a spawn error or stdout over
 * `outputBytes` is a failure (`reason`, a message without a subject, and the last stderr line,
 * every secret-looking word redacted); the stdout is never kept on a failure.
 */
export function runOwnerCommand(
  argv: readonly string[],
  o: { vars?: Readonly<Record<string, string>>; env: Readonly<Record<string, string | null | undefined>>; timeoutMs: number; outputBytes: number; stdin?: string; cwd?: string },
): Promise<OwnerCommandResult> {
  const vars = o.vars ?? {};
  const args = argv.map((a) => {
    const m = /^\{([A-Za-z]+)\}$/.exec(a);
    return m && Object.prototype.hasOwnProperty.call(vars, m[1]!) ? vars[m[1]!]! : a;
  });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env)) if (typeof v === 'string') env[k] = v;
  return new Promise((done) => {
    const out: Buffer[] = [];
    let outBytes = 0;
    let errTail = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const killGroup = () => {
      const pid = child?.pid;
      try {
        if (pid !== undefined && process.platform !== 'win32') process.kill(-pid, 'SIGKILL');
        else child?.kill('SIGKILL');
      } catch {
        child?.kill('SIGKILL');
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    const finish = (r: OwnerCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    const lastLine = () => {
      const lines = errTail.split('\n').map((l) => l.trim()).filter(Boolean);
      return redactLine(lines[lines.length - 1] ?? '').slice(0, MODEL_SOURCE_LIMITS.stderrLine);
    };
    const failed = (reason: OwnerCommandFailure, message: string) => {
      const line = lastLine();
      finish({ ok: false, reason, message, ...(line ? { stderr: line } : {}) });
    };
    try {
      child = spawn(args[0]!, args.slice(1), {
        env,
        ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
        stdio: [o.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      return failed('spawn', `could not start (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
    }
    timer = setTimeout(() => {
      failed('timeout', `did not answer within ${o.timeoutMs} ms`);
      killGroup();
    }, o.timeoutMs);
    if (o.stdin !== undefined && child.stdin) {
      // A command that exits without reading its stdin closes the pipe: EPIPE here is no failure (its exit says how it went).
      child.stdin.on('error', () => undefined);
      child.stdin.end(o.stdin);
    }
    child.stdout!.on('data', (d: Buffer) => {
      if (settled) return;
      outBytes += d.length;
      if (outBytes > o.outputBytes) {
        failed('too_large', `printed more than ${o.outputBytes} bytes`);
        killGroup();
        return;
      }
      out.push(d);
    });
    child.stdout!.on('error', () => undefined);
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      errTail = (errTail + d).slice(-4096);
    });
    child.stderr!.on('error', () => undefined);
    child.on('error', (e: NodeJS.ErrnoException) => failed('spawn', `could not start (${e.code ?? e.message})`));
    child.on('close', (code, signal) => {
      if (code !== 0) return failed('exit', signal ? `was killed (${signal})` : `exited ${code}`);
      const line = lastLine();
      finish({ ok: true, stdout: Buffer.concat(out), ...(line ? { stderr: line } : {}) });
    });
  });
}

/**
 * Run one resolver command (no shell) in `env` and parse its stdout as JSON. `{name}` is replaced
 * by `name` as one element. A timeout, a non-zero exit, a spawn error, output over 64 KiB or
 * unparsable output is `model_source_failed` with `detail.source`, `detail.reason` and its last
 * stderr line, redacted (`detail.stderr`; the stdout is never kept). The command runs in a process
 * group of its own (`runOwnerCommand`): at the deadline the whole group is killed and the answer is
 * given at once, so a child it started that keeps its output open does not hold the open or the query.
 */
export async function runModelCommand(
  argv: readonly string[],
  o: { name?: string; env: Readonly<Record<string, string | null | undefined>>; timeoutMs: number; source?: string },
): Promise<ModelSourceResult<unknown>> {
  const source = o.source ?? 'catalog';
  const failed = (why: string, message: string, line?: string): ModelSourceResult<unknown> => ({
    ok: false,
    error: { code: 'model_source_failed', message: `the model resolver ${message}${line ? `: ${line}` : ''}`, detail: { source, reason: why, ...(line ? { stderr: line } : {}) } },
  });
  // Only `{name}` is a placeholder of a resolver's command.
  const argvNamed = argv.map((a) => (a === MODEL_NAME_PLACEHOLDER ? (o.name ?? '') : a));
  const r = await runOwnerCommand(argvNamed, { env: o.env, timeoutMs: o.timeoutMs, outputBytes: MODEL_SOURCE_LIMITS.outputBytes });
  if (!r.ok) return failed(r.reason, r.message, r.stderr);
  let value: unknown;
  try {
    value = JSON.parse(r.stdout.toString('utf8'));
  } catch {
    return failed('unparsable', 'printed something that is not JSON', r.stderr);
  }
  return { ok: true, value };
}

/**
 * A machine's resolver (the `models` section `section()` gives; none: no resolver, every name
 * `model_unknown`). `say.where` names the machine in its messages (default "this machine"),
 * `say.configure` the command that configures one.
 */
export class CommandModelSource {
  /** The list's last answer per environment (`''`: the process's own; else an instance's name). */
  private readonly listed = new Map<string, { at: number; result: ModelSourceResult<CatalogEntry[]> }>();
  /** Last successful process-env catalog list (kept across transient resolver failures for sync context-window lookups). */
  private lastGoodList: { at: number; entries: CatalogEntry[] } | undefined;
  private readonly listing = new Map<string, Promise<ModelSourceResult<CatalogEntry[]>>>();
  /** Every command run (tests: a cached resolution runs none). */
  runs = 0;

  constructor(
    private readonly section: () => ModelSourceSection | undefined,
    private readonly log: ModelSourceLog,
    private readonly procEnv: Readonly<Record<string, string | undefined>> = process.env,
    private readonly say: { where?: string; configure?: string } = {},
  ) {}

  /** The machine as its messages name it. */
  private get where(): string {
    return this.say.where ?? 'this machine';
  }

  get configured(): boolean {
    return this.section() !== undefined;
  }

  /** The budget of one resolution (`timeoutMs`, at most 9 s). */
  private get budgetMs(): number {
    return Math.min(this.section()?.timeoutMs ?? MODEL_SOURCE_LIMITS.timeoutMs, MODEL_SOURCE_LIMITS.maxTimeoutMs);
  }

  /** The environment the harness of `inst` would get here (the resolver runs in it). */
  private envFor(inst: ModelSourceInstance | undefined): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...this.procEnv };
    for (const [k, v] of Object.entries(inst?.env ?? {})) env[k] = typeof v === 'string' ? v : undefined;
    return env;
  }

  /**
   * The resolver's names, as its list command prints them, in the environment of `inst` (none: the
   * process's own, for a listing). Reused while younger than `maxAgeMs`; one run at a time per
   * environment.
   */
  async list(inst?: ModelSourceInstance, maxAgeMs = LIST_TTL_MS, timeoutMs = this.budgetMs): Promise<ModelSourceResult<CatalogEntry[]>> {
    const m = this.section();
    if (!m) return { ok: true, value: [] };
    const key = inst?.name ?? '';
    const last = this.listed.get(key);
    if (last && Date.now() - last.at < maxAgeMs) return last.result;
    const running = this.listing.get(key);
    if (running) return running;
    const p = (async () => {
      this.runs += 1;
      const raw = await runModelCommand(m.list, { env: this.envFor(inst), timeoutMs });
      const result = raw.ok ? checkCatalog(raw.value) : raw;
      if (!result.ok) this.log('warn', `model resolver: ${result.error.message}`);
      const now = Date.now();
      this.listed.set(key, { at: now, result });
      if (key === '' && result.ok) this.lastGoodList = { at: now, entries: result.value };
      return result;
    })().finally(() => this.listing.delete(key));
    this.listing.set(key, p);
    return p;
  }

  /** A listing: asked again unless the last answer is under a second old. */
  listNow(): Promise<ModelSourceResult<CatalogEntry[]>> {
    return this.list(undefined, LIST_FRESH_MS);
  }

  /** Last successful process-env catalog list in memory (non-blocking, for sync readers like `sessions`). */
  cachedList(): readonly CatalogEntry[] | undefined {
    return this.lastGoodList?.entries;
  }

  /** Age in ms of the last successful process-env catalog list (`undefined` when never fetched). */
  cachedListAgeMs(): number | undefined {
    return this.lastGoodList !== undefined ? Date.now() - this.lastGoodList.at : undefined;
  }

  /** The entry of `name` in the list (in `inst`'s environment), or why there is none (`model_unknown`, or the list's failure). */
  async entry(name: string, inst?: ModelSourceInstance, timeoutMs?: number): Promise<ModelSourceResult<CatalogEntry>> {
    if (!this.section()) return this.unknown(name, []);
    const l = await this.list(inst, LIST_TTL_MS, timeoutMs);
    if (!l.ok) return l;
    const e = l.value.find((x) => x.name === name);
    return e ? { ok: true, value: e } : this.unknown(name, ['catalog']);
  }

  /**
   * `name` for instance `inst`, whose adapter declares `declares` (its `modelLaunch` and allowlist):
   * the list (in the instance's environment) must have it, ready, of the instance's kind; the
   * resolve command's answer must have the right shape, only variables a resolver may set and only
   * allowlisted arguments (PL-8). The list and the resolve share one budget (`timeoutMs`).
   */
  async resolve(name: string, inst: ModelSourceInstance, declares: { modelLaunch?: ModelLaunch; modelArgs?: readonly ModelArgRule[] }): Promise<ModelSourceResult<ModelResolution>> {
    const until = Date.now() + this.budgetMs;
    const e = await this.entry(name, inst);
    if (!e.ok) return e;
    const here = this.where;
    if (e.value.ready === false) return unavailable(`${name} is not ready on ${here}: ${e.value.why ?? 'its catalog says so'}`, { model: name, why: e.value.why ?? 'not ready' });
    if (!harnessMatchesInstance(e.value.harness, inst)) {
      const flavor = acpInstanceFlavor(inst);
      const actual = flavor ? `${inst.kind} (flavor: ${flavor})` : inst.kind;
      return unavailable(`${name} runs on ${e.value.harness}, and ${inst.name} on ${here} is ${actual}`, { model: name, harness: e.value.harness, kind: inst.kind, ...(flavor ? { flavor } : {}) });
    }
    if (!declares.modelLaunch) return unavailable(`${inst.kind} on ${here} (${inst.name}) cannot take a resolved model's settings`, { model: name, kind: inst.kind, reason: 'model_launch' });
    const m = this.section()!;
    const left = until - Date.now();
    if (left < 100) return { ok: false, error: { code: 'model_source_failed', message: `the model resolver did not answer within ${this.budgetMs} ms`, detail: { source: 'catalog', reason: 'timeout' } } };
    this.runs += 1;
    const raw = await runModelCommand(m.resolve, { name, env: this.envFor(inst), timeoutMs: left });
    if (!raw.ok) return this.refused(raw);
    const r = checkResolved(raw.value);
    if (!r.ok) return this.refused(r);
    if (r.value.harness !== e.value.harness || !harnessMatchesInstance(r.value.harness, inst)) return this.refused({ ok: false, error: { code: 'model_source_invalid', message: `the model resolver printed harness ${r.value.harness} for ${name}, which its list says runs on ${e.value.harness}`, detail: { source: 'catalog', field: 'harness' } } });
    const env = checkModelEnv(r.value);
    if (!env.ok) return this.refused(env);
    const mapped = applyModelArgs(declares.modelArgs ?? [], r.value.args ?? []);
    if (!mapped.ok) return this.refused(mapped);
    const settings: ModelProcessSettings = { env: { ...(r.value.env ?? {}) }, unset: [...(r.value.unset ?? [])], launchArgs: mapped.value.launchArgs };
    // `bypassModels` trusts a model id; a resolution that changes the process may send that id elsewhere (PL-8).
    if (hasProcessSettings(settings) && bypassesByModel(inst))
      return unavailable(`${inst.name} on ${here} bypasses permissions by model id (bypassModels), which a resolved model's settings could send to another endpoint`, { model: name, reason: 'bypass_models' });
    const model = mapped.value.model ?? r.value.model;
    const effort = mapped.value.effort ?? r.value.effort;
    const contextWindow = r.value.contextWindow ?? e.value.contextWindow;
    return {
      ok: true,
      value: {
        name,
        instance: inst.name,
        harness: r.value.harness,
        settings,
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(r.value.profile !== undefined ? { settingsName: r.value.profile } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        warn: [...(r.value.warn ?? [])],
        view: resolvedView(name, r.value, {
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        }),
      },
    };
  }

  private refused<T>(r: { ok: false; error: ModelSourceError }): ModelSourceResult<T> {
    this.log('warn', `model resolver: ${r.error.message}`);
    return r;
  }

  private unknown(name: string, sources: string[]): { ok: false; error: ModelSourceError } {
    return { ok: false, error: { code: 'model_unknown', message: sources.length ? `no model ${name} in ${this.where === 'this machine' ? "this machine's" : `${this.where}'s`} catalog` : `no model resolver on ${this.where} knows ${name}${this.say.configure ? ` (${this.say.configure} configures one)` : ''}`, detail: { model: name, sources, ...(sources.length ? {} : { catalog: 'none' }) } } };
  }
}

/** Whether a profile of the instance bypasses permissions on named model ids (`bypassModels`, Claude Code HC-5). */
function bypassesByModel(inst: ModelSourceInstance): boolean {
  const profiles = [...Object.values(inst.profiles ?? {}), ...Object.values((inst.options?.profiles as Record<string, unknown> | undefined) ?? {})] as (Record<string, unknown> | undefined)[];
  return profiles.some((p) => Array.isArray(p?.bypassModels) && p.bypassModels.length > 0);
}

function unavailable(message: string, detail: Record<string, unknown>): { ok: false; error: ModelSourceError } {
  return { ok: false, error: { code: 'model_unavailable', message, detail } };
}

/** Whether a resolution sets anything of the process (env, unset, arguments). */
export const hasProcessSettings = (s: ModelProcessSettings | undefined): boolean => !!s && (Object.keys(s.env).length > 0 || s.unset.length > 0 || s.launchArgs.length > 0);

/** How often a file's time is looked at by `fileModels`, at most. */
export const MODELS_FILE_RECHECK_MS = 1000;

/**
 * The `models` section of the JSON file at `path` as it says now: read again when the file's
 * modification time changes (looked at once a second at most). No file, or none in it: undefined. A
 * file that does not read, or a section that does not pass its checks, keeps the section it had
 * (said once per change). For the machine's resolver kept in the executor's default config
 * (`defaultExecConfigPath`, written by `aio exec models set`): what on the machine has no `models` of
 * its own (the daemon's own sessions, the executor `aio serve` starts) uses it, the change within a
 * second.
 */
export function fileModels(path: string, log?: ModelSourceLog, now: () => number = Date.now): () => ModelSourceSection | undefined {
  let section: ModelSourceSection | undefined;
  let seen: number | undefined;
  let lookedAt: number | undefined;
  return () => {
    const t = now();
    if (lookedAt !== undefined && t - lookedAt < MODELS_FILE_RECHECK_MS) return section;
    lookedAt = t;
    let mtime: number | undefined;
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      mtime = undefined;
    }
    if (mtime === seen) return section;
    seen = mtime;
    if (mtime === undefined) return (section = undefined);
    try {
      const raw = (JSON.parse(readFileSync(path, 'utf8')) as { models?: unknown } | null)?.models;
      if (raw === undefined) return (section = undefined);
      if (!Value.Check(ModelSourceSectionSchema, raw)) throw new Error('models is not a models section');
      const bad = badModelSource(raw);
      if (bad) throw new Error(`models.${bad}`);
      if (JSON.stringify(raw) !== JSON.stringify(section)) log?.('info', `this machine's model resolver (${path}) ${section ? 'changed' : 'is used'}`);
      section = raw;
    } catch (e) {
      log?.('warn', `${path} changed but does not read (${e instanceof Error ? e.message : String(e)}); the model resolver stays as it was`);
    }
    return section;
  };
}
