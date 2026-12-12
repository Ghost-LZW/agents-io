import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { EXEC_AGENT_TOOLS_LIMITS, type ExecAgentTools, type ExecHerdrHome, type HarnessModule, type SkillProfilePlan } from '@agents-io/protocol';
import { trustCodexHooksOf } from './session-hooks.js';
import { findInPath } from './shell-path.js';

/*
 * herdr's integration in every harness home of the machine. herdr learns which session runs in a
 * pane only from a hook it installs into the harness's own config home (`herdr integration install
 * claude|codex|antigravity-cli`, which reads the home from `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, else the
 * harness's default). A harness started with another home never reports its session to herdr unless
 * the hook is there too. So, beside the aio skill and in the same homes (`planSkillProfiles`), and in
 * the homes the machine's providers name (`ProviderService.onHomes`), the executor asks `herdr
 * integration status` with that home in the harness's variable and installs only what is not current.
 * Only where herdr is on the machine and `observe.herdr` is not `off`; never in a home another user
 * owns, nor where herdr would put the hook outside the home asked for.
 *
 * Codex runs no hook it has not been told to trust, and asks at its start ("Hooks need review") about
 * one it has not: herdr writes its hook into `hooks.json` but not the trust. So in a Codex home, once
 * herdr's integration is current there, its hook (the command that runs the script herdr names, as
 * herdr writes it) is trusted in `config.toml` where it stands (`trustCodexHooksOf`), and no other hook.
 */

/** One harness home herdr's integration should be in. */
export interface HerdrHome {
  /** The harness kind or flavor (`claude-code`, `codex`, `agy`). */
  harness: string;
  /** herdr's name for it (`SkillDirSpec.herdr`). */
  target: string;
  configDir: string;
  /** The variable that names the home to herdr (`CLAUDE_CONFIG_DIR`); absent: herdr knows only its default. */
  env?: string;
}

export interface HerdrRunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type HerdrRun = (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<HerdrRunResult>;

/** Where herdr is, or why none is used. */
export type HerdrLocation = { path: string } | { note: string };

const RUN_MS = 15_000;

const defaultRun: HerdrRun = (bin, args, env) =>
  new Promise((done) => {
    execFile(bin, args, { env, timeout: RUN_MS, maxBuffer: 1 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
      done({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (err && code === 1 && !stdout ? err.message : '') });
    });
  });

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isProgram = (p: string): boolean => {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The herdr this executor uses: `observe.herdrPath`, else `herdr` on the service's PATH or the login
 * shell's (`paths`); none when `observe.herdr` is `off` or herdr is not on the machine.
 */
export function locateHerdr(o: { herdr?: unknown; herdrPath?: unknown; paths: readonly (string | undefined)[]; home?: string }): HerdrLocation {
  if (o.herdr === 'off') return { note: 'observe.herdr is off' };
  if (typeof o.herdrPath === 'string' && o.herdrPath.trim()) {
    const raw = o.herdrPath.trim();
    if (!raw.includes('/')) {
      for (const p of o.paths) {
        const found = findInPath(raw, p);
        if (found) return { path: found };
      }
      return { note: `${raw} (observe.herdrPath) is not on PATH` };
    }
    const abs = raw.startsWith('~/') && o.home ? join(o.home, raw.slice(2)) : isAbsolute(raw) ? raw : resolve(raw);
    return isProgram(abs) ? { path: abs } : { note: `${abs} (observe.herdrPath) is not a program` };
  }
  for (const p of o.paths) {
    const found = findInPath('herdr', p);
    if (found) return { path: found };
  }
  return { note: 'herdr is not installed on this machine' };
}

/** The homes of the skill's plan that get herdr's integration: every one the skill goes in, of a harness herdr knows. */
export function herdrHomesOfPlans(plans: readonly SkillProfilePlan[]): HerdrHome[] {
  return plans
    .filter((p) => p.install && p.herdr)
    .map((p) => ({ harness: p.harness, target: p.herdr!.target, configDir: p.configDir, ...(p.herdr!.env ? { env: p.herdr!.env } : {}) }));
}

/** The homes the machine's providers name (`FoundProvider.homeAbs` by kind), of a harness herdr knows. */
export function herdrHomesOfProviders(found: readonly { kind: string; homeAbs: string }[], modules: readonly Pick<HarnessModule, 'kind' | 'defaults'>[]): HerdrHome[] {
  const out: HerdrHome[] = [];
  for (const f of found) {
    for (const mod of modules) {
      const spec = (mod.defaults?.skillDirs ?? []).find((s) => (s.flavor ?? mod.kind) === f.kind && s.herdr);
      if (spec) out.push({ harness: f.kind, target: spec.herdr!, configDir: f.homeAbs, ...(spec.env?.[0] ? { env: spec.env[0] } : {}) });
    }
  }
  return out;
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether `command` is herdr's hook running `script` (`bash '<script>' session`, as herdr writes it; the
 * script given as herdr names it or canonical, quoted or not, a plain shell before it, plain words after).
 */
export function isHerdrHookCommand(command: string, script: string): boolean {
  const paths = [...new Set([script, realpathSafe(script)])].map(reEscape).join('|');
  return new RegExp(`^(?:(?:/usr/bin/env\\s+)?(?:/usr/bin/|/bin/)?(?:ba|z)?sh\\s+)?(?:'(?:${paths})'|"(?:${paths})"|(?:${paths}))(?:\\s+[A-Za-z0-9_-]+)*\\s*$`).test(command);
}

/** A line of `herdr integration status`: `codex: current (v8) (/h/.codex/herdr-agent-state.sh)`. */
export function parseHerdrStatus(text: string): Map<string, { state: string; path: string }> {
  const out = new Map<string, { state: string; path: string }>();
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9][\w.-]*)(?: \([^()]*\))?: (.+) \(([^()]+)\)\s*$/.exec(line.trim());
    if (m) out.set(m[1]!, { state: m[2]!.trim(), path: m[3]! });
  }
  return out;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const firstLine = (s: string) => s.trim().split('\n').find((l) => l.trim())?.trim() ?? '';

/**
 * herdr's integration kept in every harness home the executor finds. One per executor: the start
 * (`keepAgentTools`) and the providers' homes (`ProviderService.onHomes`) both ask it, one after the
 * other; a home already current or installed in this run is not asked again.
 */
export class HerdrIntegrations {
  private readonly results = new Map<string, ExecHerdrHome>();
  private chain: Promise<void> = Promise.resolve();
  private where: Promise<HerdrLocation> | undefined;
  private readonly run: HerdrRun;
  private readonly uid: number | undefined;

  constructor(
    private readonly o: {
      /** The environment herdr runs with (the home's variable set over it). */
      env: NodeJS.ProcessEnv;
      /** Where herdr is (asked once, at the first `ensure`). */
      locate: () => Promise<HerdrLocation> | HerdrLocation;
      run?: HerdrRun;
      /** Tests: the user whose homes these are (default: this process's). */
      uid?: number;
    },
  ) {
    this.run = o.run ?? defaultRun;
    this.uid = o.uid ?? process.getuid?.();
  }

  /** Check each home and install where not current; never throws (a failure is in the report). Resolves with the homes newly decided. */
  ensure(homes: readonly HerdrHome[]): Promise<ExecHerdrHome[]> {
    const next = this.chain.then(() => this.ensureNow(homes));
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next.catch(() => []);
  }

  /** The report (`agentTools.herdr`); undefined before the first `ensure`. */
  async report(): Promise<ExecAgentTools['herdr'] | undefined> {
    if (!this.where) return undefined;
    const where = await this.where;
    const L = EXEC_AGENT_TOOLS_LIMITS;
    return {
      ...('path' in where ? { path: cut(where.path, L.pathChars) } : { note: cut(where.note, L.textChars) }),
      homes: [...this.results.values()].slice(0, L.maxProfiles),
    };
  }

  private async ensureNow(homes: readonly HerdrHome[]): Promise<ExecHerdrHome[]> {
    this.where ??= Promise.resolve(this.o.locate()).catch((e: unknown) => ({ note: e instanceof Error ? e.message : String(e) }));
    const where = await this.where;
    if (!('path' in where)) return [];
    const decided: ExecHerdrHome[] = [];
    for (const h of homes) {
      if (!existsSync(h.configDir)) continue;
      const key = `${h.target}\0${realpathSafe(h.configDir)}`;
      const had = this.results.get(key);
      if (had && had.state !== 'failed') continue;
      const r = await this.ensureOne(where.path, h);
      this.results.set(key, r);
      decided.push(r);
    }
    return decided;
  }

  /** In a Codex home, herdr's hook trusted where it stands: true when written, undefined when nothing to do, the reason when it could not be. */
  private trustCodex(h: HerdrHome, script: string): true | string | undefined {
    if (h.target !== 'codex') return undefined;
    try {
      return trustCodexHooksOf(h.configDir, (cmd) => isHerdrHookCommand(cmd, script)) || undefined;
    } catch (e) {
      return `Codex's trust of herdr's hook: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private async ensureOne(bin: string, h: HerdrHome): Promise<ExecHerdrHome> {
    const L = EXEC_AGENT_TOOLS_LIMITS;
    const base = { harness: cut(h.harness, 64), target: cut(h.target, 64), configDir: cut(h.configDir, L.pathChars) };
    const said = (state: ExecHerdrHome['state'], note?: string): ExecHerdrHome => ({ ...base, state, ...(note ? { note: cut(note, L.textChars) } : {}) });
    try {
      const st = statSync(realpathSafe(h.configDir));
      if (this.uid !== undefined && st.uid !== this.uid) return said('not_applicable', `owned by uid ${st.uid}, not this user`);
    } catch (e) {
      return said('failed', e instanceof Error ? e.message : String(e));
    }
    const env: NodeJS.ProcessEnv = { ...this.o.env, ...(h.env ? { [h.env]: h.configDir } : {}) };
    const status = async () => {
      const r = await this.run(bin, ['integration', 'status'], env);
      if (r.code !== 0) throw new Error(`herdr integration status: ${firstLine(r.stderr) || `exit ${r.code}`}`);
      return parseHerdrStatus(r.stdout).get(h.target);
    };
    try {
      const before = await status();
      if (!before) return said('not_applicable', `this herdr has no ${h.target} integration`);
      const dirs = [resolve(h.configDir), realpathSafe(h.configDir)];
      const inside = dirs.some((d) => resolve(before.path).startsWith(d + sep));
      if (!inside) return said('not_applicable', `herdr keeps its ${h.target} hook in ${before.path}, outside this home`);
      if (/^current\b/.test(before.state)) {
        const t = this.trustCodex(h, before.path);
        return t === undefined ? said('current') : t === true ? said('installed', "Codex's trust of its hook recorded") : said('failed', t);
      }
      const ins = await this.run(bin, ['integration', 'install', h.target], env);
      if (ins.code !== 0) return said('failed', `herdr integration install ${h.target}: ${firstLine(ins.stderr) || firstLine(ins.stdout) || `exit ${ins.code}`}`);
      const after = await status();
      if (after && /^current\b/.test(after.state)) {
        const t = this.trustCodex(h, after.path);
        return typeof t === 'string' ? said('failed', t) : said('installed', `was ${before.state}`);
      }
      return said('failed', `herdr integration install ${h.target} ran; status is still ${after?.state ?? 'unknown'}`);
    } catch (e) {
      return said('failed', e instanceof Error ? e.message : String(e));
    }
  }
}
