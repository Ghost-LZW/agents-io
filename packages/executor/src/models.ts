import { spawn } from 'node:child_process';
import {
  applyModelArgs,
  checkCatalog,
  checkModelEnv,
  checkResolved,
  MODEL_NAME_PLACEHOLDER,
  MODEL_SOURCE_LIMITS,
  redactLine,
  resolvedView,
  type CatalogEntry,
  type HarnessDeclares,
  type ModelProcessSettings,
  type ModelSourceError,
  type ModelSourceResult,
} from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import type { ExecutorConfig, Instance } from './config.js';

/*
 * This machine's model resolver (docs/design/session-placement §2.3, executor feature `models`;
 * INVARIANTS PL-2, PL-8): the `models` section's commands, run here, in the environment the
 * harness would get (the executor's own, the instance's `env` over it, its `null` ones removed), so
 * a sign-in check sees the variables the harness would see. Its list says which names exist and
 * whether they are ready; a name is resolved only when the list has it (an unknown one is
 * `model_unknown` without running `resolve`). The settings it prints stay in this process: they
 * become the harness's environment, unset list and allowlisted arguments, nothing else; no log
 * line, frame or file holds them (the resolver's stderr is said only when it fails, one line,
 * every secret-looking word redacted). The list is kept in memory a short while; a resolution is
 * kept per binding by the caller, never on disk.
 */

/** A name resolved for one instance: the settings for its process (SECRET: `settings.env` values), the run fields, the display view. */
export interface Resolution {
  name: string;
  /** The instance it was resolved for (its env is part of what the resolver judged). */
  instance: string;
  harness: string;
  settings: ModelProcessSettings;
  model?: string;
  effort?: string;
  profile?: string;
  warn: string[];
  /** What may leave the machine (PL-2): names, display fields, env keys. */
  view: Record<string, unknown>;
}

/** How long the list's answer is reused for the name checks of opens and queries. */
const LIST_TTL_MS = 10_000;
/** A `models.list` query asks again only when the last answer is older than this (and never twice at once). */
const LIST_FRESH_MS = 1_000;

/**
 * Run one resolver command (no shell) in `env` and parse its stdout as JSON. `{name}` is replaced
 * by `name` as one element. A timeout, a non-zero exit, a spawn error, output over 64 KiB or
 * unparsable output is `model_source_failed` with `detail.source`, `detail.reason` and its last
 * stderr line, redacted (`detail.stderr`; the stdout is never kept). The command runs in a process
 * group of its own: at the deadline the whole group is killed and the answer is given at once, so a
 * child it started that keeps its output open does not hold the open or the query.
 */
export function runModelCommand(
  argv: readonly string[],
  o: { name?: string; env: Readonly<Record<string, string | undefined>>; timeoutMs: number; source?: string },
): Promise<ModelSourceResult<unknown>> {
  const source = o.source ?? 'catalog';
  const args = argv.map((a) => (a === MODEL_NAME_PLACEHOLDER ? (o.name ?? '') : a));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env)) if (v !== undefined) env[k] = v;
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
    const finish = (r: ModelSourceResult<unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    const lastLine = () => {
      const lines = errTail.split('\n').map((l) => l.trim()).filter(Boolean);
      return redactLine(lines[lines.length - 1] ?? '').slice(0, MODEL_SOURCE_LIMITS.stderrLine);
    };
    const failed = (why: string, message: string) => {
      const line = lastLine();
      finish({ ok: false, error: { code: 'model_source_failed', message: `the model resolver ${message}${line ? `: ${line}` : ''}`, detail: { source, reason: why, ...(line ? { stderr: line } : {}) } } });
    };
    try {
      child = spawn(args[0]!, args.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: process.platform !== 'win32' });
    } catch (e) {
      return failed('spawn', `could not start (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
    }
    timer = setTimeout(() => {
      failed('timeout', `did not answer within ${o.timeoutMs} ms`);
      killGroup();
    }, o.timeoutMs);
    child.stdout!.on('data', (d: Buffer) => {
      if (settled) return;
      outBytes += d.length;
      if (outBytes > MODEL_SOURCE_LIMITS.outputBytes) {
        failed('too_large', `printed more than ${MODEL_SOURCE_LIMITS.outputBytes} bytes`);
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
      const text = Buffer.concat(out).toString('utf8');
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return failed('unparsable', 'printed something that is not JSON');
      }
      finish({ ok: true, value });
    });
  });
}

export class ModelSource {
  /** The list's last answer per environment (`''`: the executor's own; else an instance's name). */
  private readonly listed = new Map<string, { at: number; result: ModelSourceResult<CatalogEntry[]> }>();
  private readonly listing = new Map<string, Promise<ModelSourceResult<CatalogEntry[]>>>();
  /** Every command run (tests: a cached resolution runs none). */
  runs = 0;

  constructor(
    private readonly cfg: ExecutorConfig,
    private readonly log: ExecLog,
    private readonly procEnv: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  get configured(): boolean {
    return this.cfg.models !== undefined;
  }

  /** The budget of one resolution (`timeoutMs`, at most 9 s). */
  private get budgetMs(): number {
    return Math.min(this.cfg.models?.timeoutMs ?? MODEL_SOURCE_LIMITS.timeoutMs, MODEL_SOURCE_LIMITS.maxTimeoutMs);
  }

  /** The environment the harness of `inst` would get here (the resolver runs in it). */
  private envFor(inst: Instance | undefined): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...this.procEnv };
    for (const [k, v] of Object.entries(inst?.env ?? {})) env[k] = v;
    return env;
  }

  /**
   * The resolver's names, as its list command prints them, in the environment of `inst` (none: the
   * executor's own, for `models.list`). Reused while younger than `maxAgeMs`; one run at a time per
   * environment.
   */
  async list(inst?: Instance, maxAgeMs = LIST_TTL_MS, timeoutMs = this.budgetMs): Promise<ModelSourceResult<CatalogEntry[]>> {
    const m = this.cfg.models;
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
      this.listed.set(key, { at: Date.now(), result });
      return result;
    })().finally(() => this.listing.delete(key));
    this.listing.set(key, p);
    return p;
  }

  /** `models.list`: asked again unless the last answer is under a second old. */
  listNow(): Promise<ModelSourceResult<CatalogEntry[]>> {
    return this.list(undefined, LIST_FRESH_MS);
  }

  /** The entry of `name` in the list (in `inst`'s environment), or why there is none (`model_unknown`, or the list's failure). */
  async entry(name: string, inst?: Instance, timeoutMs?: number): Promise<ModelSourceResult<CatalogEntry>> {
    if (!this.cfg.models) return unknown(name, []);
    const l = await this.list(inst, LIST_TTL_MS, timeoutMs);
    if (!l.ok) return l;
    const e = l.value.find((x) => x.name === name);
    return e ? { ok: true, value: e } : unknown(name, ['catalog']);
  }

  /**
   * `name` for instance `inst`, whose adapter declares `declares` (its `modelLaunch` and allowlist):
   * the list (in the instance's environment) must have it, ready, of the instance's kind; the
   * resolve command's answer must have the right shape, only variables a resolver may set and only
   * allowlisted arguments (PL-8). The list and the resolve share one budget (`timeoutMs`).
   */
  async resolve(name: string, inst: Instance, declares: HarnessDeclares): Promise<ModelSourceResult<Resolution>> {
    const until = Date.now() + this.budgetMs;
    const e = await this.entry(name, inst);
    if (!e.ok) return e;
    if (e.value.ready === false) return unavailable(`${name} is not ready on this machine: ${e.value.why ?? 'its catalog says so'}`, { model: name, why: e.value.why ?? 'not ready' });
    if (e.value.harness !== inst.kind) return unavailable(`${name} runs on ${e.value.harness}, and ${inst.name} on this machine is ${inst.kind}`, { model: name, harness: e.value.harness, kind: inst.kind });
    if (!declares.modelLaunch) return unavailable(`${inst.kind} on this machine (${inst.name}) cannot take a resolved model's settings`, { model: name, kind: inst.kind, reason: 'model_launch' });
    const m = this.cfg.models!;
    const left = until - Date.now();
    if (left < 100) return { ok: false, error: { code: 'model_source_failed', message: `the model resolver did not answer within ${this.budgetMs} ms`, detail: { source: 'catalog', reason: 'timeout' } } };
    this.runs += 1;
    const raw = await runModelCommand(m.resolve, { name, env: this.envFor(inst), timeoutMs: left });
    if (!raw.ok) return this.refused(raw);
    const r = checkResolved(raw.value);
    if (!r.ok) return this.refused(r);
    if (r.value.harness !== inst.kind) return this.refused({ ok: false, error: { code: 'model_source_invalid', message: `the model resolver printed harness ${r.value.harness} for ${name}, which its list says runs on ${e.value.harness}`, detail: { source: 'catalog', field: 'harness' } } });
    const env = checkModelEnv(r.value);
    if (!env.ok) return this.refused(env);
    const mapped = applyModelArgs(declares.modelArgs ?? [], r.value.args ?? []);
    if (!mapped.ok) return this.refused(mapped);
    const settings: ModelProcessSettings = { env: { ...(r.value.env ?? {}) }, unset: [...(r.value.unset ?? [])], launchArgs: mapped.value.launchArgs };
    // `bypassModels` trusts a model id; a resolution that changes the process may send that id elsewhere (PL-8).
    if (hasProcessSettings(settings) && bypassesByModel(inst))
      return unavailable(`${inst.name} on this machine bypasses permissions by model id (bypassModels), which a resolved model's settings could send to another endpoint`, { model: name, reason: 'bypass_models' });
    const model = mapped.value.model ?? r.value.model;
    const effort = mapped.value.effort ?? r.value.effort;
    return {
      ok: true,
      value: {
        name,
        instance: inst.name,
        harness: r.value.harness,
        settings,
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(r.value.profile !== undefined ? { profile: r.value.profile } : {}),
        warn: [...(r.value.warn ?? [])],
        view: resolvedView(name, r.value, { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }),
      },
    };
  }

  private refused<T>(r: { ok: false; error: ModelSourceError }): ModelSourceResult<T> {
    this.log('warn', `model resolver: ${r.error.message}`);
    return r;
  }
}

/** Whether a profile of the instance bypasses permissions on named model ids (`bypassModels`, Claude Code HC-5). */
function bypassesByModel(inst: Instance): boolean {
  const profiles = [...Object.values(inst.profiles ?? {}), ...Object.values((inst.options?.profiles as Record<string, Record<string, unknown>> | undefined) ?? {})];
  return profiles.some((p) => Array.isArray(p?.bypassModels) && p.bypassModels.length > 0);
}

function unknown(name: string, sources: string[]): { ok: false; error: ModelSourceError } {
  return { ok: false, error: { code: 'model_unknown', message: sources.length ? `no model ${name} in this machine's catalog` : `no model resolver on this machine knows ${name} (aio exec models set configures one)`, detail: { model: name, sources, ...(sources.length ? {} : { catalog: 'none' }) } } };
}

function unavailable(message: string, detail: Record<string, unknown>): { ok: false; error: ModelSourceError } {
  return { ok: false, error: { code: 'model_unavailable', message, detail } };
}

/** Whether a resolution sets anything of the process (env, unset, arguments). */
export const hasProcessSettings = (s: ModelProcessSettings | undefined): boolean => !!s && (Object.keys(s.env).length > 0 || s.unset.length > 0 || s.launchArgs.length > 0);
