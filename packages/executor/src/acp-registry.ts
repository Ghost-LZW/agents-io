import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AcpHarness, flavorFor, type AcpHarnessLaunch, type AcpInspection } from '@agents-io/harness-acp';
import { declaresOf } from '@agents-io/harness-jsonl-bridge';
import { ensurePrivateDir, readPrivateFile, writePrivateFile, type ProbeResult } from '@agents-io/protocol';
import type { ExecutorConfig, Instance } from './config.js';
import { resolveCwd } from './open-args.js';
import { Login } from './acp-account.js';
import { catalogRow, installTool, parseRegistry, registryPlatform, registryUrl, withRegistryRequest, SetupError, type RegistryAgent, type Tool } from './acp-tools.js';

type Fields = Record<string, unknown>;
interface Saved {
  name: string;
  displayName: string;
  id?: string;
  version?: string;
  tool: Tool;
  env: Record<string, string>;
  flavor?: string;
  authMethod?: string;
  executionEnvironment?: string;
  at: number;
  info?: AcpInspection;
  probe?: ProbeResult;
}
interface Operation {
  host: string;
  id: string;
  name: string;
  action: string;
  at: number;
  done?: number;
  error?: string;
  result?: Fields;
  login?: Login;
  adapter?: AcpHarness;
}

const string = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const valid = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name) && !name.startsWith('observe-');
function environment(value: unknown, base: Record<string, string>) {
  const vars = { ...base };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return vars;
  for (const [k, v] of Object.entries(value)) {
    if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(k)) throw new SetupError('Invalid environment name.');
    if (v === null) delete vars[k];
    else if (typeof v === 'string' && !v.includes('\0')) vars[k] = v;
    else throw new SetupError('Invalid environment value.');
  }
  return vars;
}
function publicOp(op: Operation) {
  return { operation: op.id, action: op.action, name: op.name, at: op.at, pending: !op.done, error: op.error,
    ...(!op.done && op.login?.interaction ? { interaction: op.login.interaction } : {}), ...op.result };
}

/** One manager per executor config. The serialized launch data is private to the machine.
 * Install and login run independently of short-lived host queries and survive client reconnects. */
export class AcpRegistry {
  private entries = new Map<string, Saved>();
  private configured = new Map<string, AcpInspection>();
  private ops = new Map<string, Operation>();
  private changes = new Set<(name: string) => void>();
  private catalog?: { at: number; agents: RegistryAgent[] };
  private fetching?: Promise<RegistryAgent[]>;
  constructor(private root: string, private instances: Map<string, Instance>,
    private make: (name: string, entry: Fields) => Promise<Instance>, private env: NodeJS.ProcessEnv, private request?: typeof fetch) {}

  private file(name: string) {
    if (!valid(name)) throw new SetupError('Invalid instance name.');
    return join(this.root, 'installed', name + '.json');
  }

  async load(warnings: string[]) {
    const dir = join(this.root, 'installed');
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const name = file.slice(0, -5);
      if (this.instances.has(name)) { warnings.push('A configured harness overrides managed ' + name); continue; }
      try {
        const entry: Saved = JSON.parse(readPrivateFile(this.file(name)));
        if (entry.name !== name) throw new Error('name');
        const inst = await this.instance(entry);
        this.entries.set(name, entry);
        this.instances.set(name, inst);
      } catch { warnings.push('Unable to load managed harness ' + name + '. Check its private configuration.'); }
    }
  }

  watch(fn: (name: string) => void) {
    this.changes.add(fn);
    return () => { this.changes.delete(fn); };
  }
  private notify(name: string) {
    for (const fn of this.changes) fn(name);
  }
  options(name: string) {
    const e = this.entries.get(name);
    const info = e?.info ?? this.configured.get(name);
    if (!info) return;
    return { managed: !!e, displayName: e?.displayName ?? name, state: info.state,
      choices: info.choices.flatMap(({ kind, current, options }) => kind === 'execution' ? [] : [{ kind, current, options }]) };
  }
  snapshot(name: string) { return this.entries.get(name)?.probe; }
  private async instance(e: Saved) {
    const { command, args, env } = e.tool;
    const flavor = e.flavor ?? e.info?.flavor ?? flavorFor({ name: e.id ?? command }).name;
    const modes = e.info?.choices.find(x => x.kind === 'mode')?.options ?? [];
    return this.make(e.name, { use: 'acp', command, args, instructionFallback: 'prompt', env: { ...env, ...e.env },
      ...(flavor !== 'generic' ? { flavor } : {}), displayName: e.displayName,
      profiles: Object.fromEntries(modes.map(m => [m.value, { mode: m.value }])),
      ...(e.executionEnvironment ? { executionEnvironment: e.executionEnvironment } : {}),
      ...(e.authMethod ? { authMethod: e.authMethod } : {}) });
  }

  private list() {
    return [...this.instances.values()].filter(inst => inst.kind === 'acp' && inst.mode !== 'observe').map(inst => {
      const e = this.entries.get(inst.name);
      const launch = inst.launch as AcpHarnessLaunch;
      return { name: inst.name, displayName: e?.displayName ?? launch?.displayName ?? inst.name, source: e ? e.id ? 'registry' : 'local' : 'config',
        id: e?.id, version: e?.version, executionEnvironment: launch?.executionEnvironment, flavor: launch?.flavor, at: e?.at, env: Object.keys(e?.env ?? {}), info: e?.info ?? this.configured.get(inst.name) };
    });
  }

  private async agents(refresh: boolean) {
    if (!this.catalog && existsSync(join(this.root, 'registry.json'))) {
      try {
        const disk = JSON.parse(readPrivateFile(join(this.root, 'registry.json')));
        this.catalog = { at: Number(disk.at), agents: parseRegistry(disk) };
      } catch { /* fetch a fresh copy */ }
    }
    if (!refresh && this.catalog && Date.now() - this.catalog.at < 60 * 60_000) return this.catalog.agents;
    this.fetching ??= withRegistryRequest(this.env, this.request, async f => {
      const r = await f(registryUrl, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new SetupError('ACP registry HTTP ' + r.status);
      const agents = parseRegistry(await r.json());
      this.catalog = { at: Date.now(), agents };
      ensurePrivateDir(this.root);
      writePrivateFile(join(this.root, 'registry.json'), JSON.stringify(this.catalog));
      return agents;
    }).finally(() => { this.fetching = undefined; });
    try { return await this.fetching; } catch {
      if (this.catalog) return this.catalog.agents;
      throw new SetupError('Cannot reach the ACP registry on this machine.');
    }
  }

  manage(host: string, action: string, params: Fields, cfg: ExecutorConfig): Fields {
    const now = Date.now();
    for (const [key, op] of this.ops) if (op.done && now - op.done > 10 * 60_000) this.ops.delete(key);
    if (action === 'installed') return { installed: this.list(), platform: registryPlatform(), running: [...this.ops.values()].filter(op => !op.done && op.host === host).map(({ id, name, action, at }) => ({ operation: id, name, action, at, pending: true })) };
    if (action === 'import') {
      const op = this.ops.get(string(params.operation) ?? '');
      const items = op?.result?.sessions;
      const hit = op?.action === 'sessions' && op.name === params.name && Array.isArray(items) && items.find(item => item.id === params.nativeId);
      if (!hit || !op || op.host !== host) throw new SetupError('Refresh the native sessions before continuing.');
      const entry = this.entries.get(op.name);
      if (entry && !entry.info?.features.includes('resume')) throw new SetupError('This agent does not support resuming a session.');
      return { name: op.name, nativeId: hit.id, title: hit.title, cwd: hit.cwd };
    }
    if (action === 'status' || action === 'reply' || action === 'cancel') {
      const op = this.ops.get(string(params.operation) ?? '');
      if (!op || op.host !== host) throw new SetupError('This operation has expired. Refresh the installed list.');
      if (action === 'reply') op.login?.reply(typeof params.text === 'string' ? params.text : undefined, string(params.key));
      if (action === 'cancel' && op.login) {
        op.login.cancel();
        void op.adapter?.dispose();
      }
      return publicOp(op);
    }
    const id = string(params.id);
    const name = action === 'catalog' ? '' : string(params.name) ?? (id ? 'acp-' + id : '');
    if (action !== 'catalog' && !valid(name)) throw new SetupError('Use letters, digits, dots, dashes or underscores in the instance name.');
    const current = [...this.ops.values()].find(op => op.name === name && !op.done && (op.host === host || action !== 'catalog'));
    if (current) {
      if (action === current.action && action === 'catalog') return publicOp(current);
      throw new SetupError('Another operation is still running for this instance.');
    }
    const op: Operation = { host, id: randomUUID(), name, action, at: now };
    this.ops.set(op.id, op);
    void this.execute(op, params, cfg).then(result => { op.result = result; }, error => {
      op.error = error instanceof SetupError ? error.message : 'The agent did not initialize. Check the executable, arguments and environment on this machine.';
    }).finally(() => {
      op.done = Date.now();
      op.login = undefined;
      op.adapter = undefined;
    });
    return publicOp(op);
  }

  private async execute(op: Operation, p: Fields, cfg: ExecutorConfig): Promise<Fields> {
    const { action, name } = op;
    if (action === 'catalog') {
      const agents = await this.agents(p.refresh === true);
      return { catalog: agents.map(catalogRow), platform: registryPlatform(), checkedAt: this.catalog?.at };
    }
    const old = this.entries.get(name);
    let entry = old ? { ...old } : undefined;
    let inst = this.instances.get(name);
    if (action === 'remove') {
      if (!old) throw new SetupError('This instance is configured outside the ACP registry.');
      rmSync(this.file(name), { force: true });
      this.entries.delete(name);
      this.instances.delete(name);
      this.notify(name);
      return { installed: this.list() };
    }
    const cwd = resolveCwd(string(p.cwd), cfg);
    if (!cwd.ok) throw new SetupError(cwd.error.message);
    if (action === 'install' || action === 'update' || action === 'local') {
      if (inst && !old) throw new SetupError('A configured harness already has this name.');
      const id = action === 'update' ? old?.id : action === 'install' ? string(p.id) : undefined;
      if (old && id !== old.id) throw new SetupError('This name belongs to a different agent.');
      if (action !== 'local') {
        const a = (await this.agents(action === 'update')).find(a => a.id === id);
        if (!a) throw new SetupError('Cannot find this agent in the registry.');
        if (action === 'update' && old?.version === a.version && old.info?.state === 'ready')
          return { installed: this.list(), unchanged: true, info: old.info };
        const tool = await installTool(join(this.root, 'tools'), a, this.env, this.request);
        entry = { name, displayName: string(p.displayName) ?? old?.displayName ?? a.name, id, version: a.version, tool, executionEnvironment: old?.id === id ? old?.executionEnvironment : undefined, env: old?.env ?? {}, at: Date.now() };
      } else {
        const command = string(p.command);
        if (!command || !Array.isArray(p.args ?? []) || !(p.args as unknown[] | undefined ?? []).every(a => typeof a === 'string' && !a.includes('\0')))
          throw new SetupError('Provide a local command with literal arguments.');
        entry = { name, displayName: string(p.displayName) ?? name, tool: { command, args: (p.args ?? []) as string[], env: {} },
          flavor: string(p.flavor), env: old?.env ?? {}, at: Date.now() };
      }
    } else if (!['login', 'probe', 'sessions', 'environment', 'execution'].includes(action)) throw new SetupError('Unknown harness management action.');
    if (action === 'execution') {
      if (!entry) throw new SetupError('This instance is configured outside the ACP registry.');
      const value = string(p.value);
      if (p.value !== null && !value) throw new SetupError('Choose an execution environment or clear the setting.');
      entry.executionEnvironment = value;
    }
    if (entry) {
      entry.env = environment(p.env, entry.env);
      inst = await this.instance(entry);
    } else if (p.env !== undefined || action === 'environment') throw new SetupError('Change this instance’s environment in the executor configuration.');
    if (!inst || inst.kind !== 'acp') throw new SetupError('Unknown ACP instance.');
    const launch = inst.launch as AcpHarnessLaunch;
    const env = { ...this.env, ...inst.env };
    const method = action === 'login' ? string(p.methodId) : undefined;
    if (method) op.login = new Login(launch.command, launch.args ?? [], cwd.value, env);
    const adapter = op.adapter = new AcpHarness({ ...launch, id: name, cwd: cwd.value, env, login: op.login,
      authMethod: method ? undefined : launch.authMethod, requestTimeoutMs: 45_000 });
    const timer = setTimeout(() => { op.login?.cancel(); void adapter.dispose(); }, method ? 5 * 60_000 : 100_000);
    timer.unref();
    try {
      if (action === 'sessions') return await adapter.listNativeSessions(cwd.value, string(p.cursor));
      const info = await adapter.inspect(cwd.value, method);
      if (op.login?.cancelled) throw new SetupError('Sign-in cancelled.');
      if (entry) {
        if (entry.executionEnvironment && (action === 'execution' || action === 'update') &&
          !info.choices.some(c => c.kind === 'execution' && c.options.some(o => o.value === entry!.executionEnvironment)))
          throw new SetupError('The agent does not offer this execution environment.');
        if (old?.info?.state === 'ready' && info.state !== 'ready' && ['update', 'install', 'local'].includes(action))
          throw new SetupError('The new package could not open a session. The previous version is still active.');
        entry.at = Date.now();
        entry.info = info;
        // A successful provider-side login normally persists credentials itself.
        // Restart the *probe* to learn whether this provider needs authenticate on each launch.
        if (method && info.state === 'ready' && info.methods.some(m => m.id === method && m.type === 'agent')) {
          const fresh = new AcpHarness({ ...launch, id: name, cwd: cwd.value, env, authMethod: undefined });
          try { entry.authMethod = (await fresh.inspect(cwd.value)).state === 'login' ? method : undefined; }
          finally { await fresh.dispose(); }
        }
        entry.probe = info.state === 'login' && info.flavor === 'fx' ? undefined :
          { ...await adapter.probe(), declares: declaresOf(adapter), methods: [] };
        const next = await this.instance(entry);
        ensurePrivateDir(join(this.root, 'installed'));
        writePrivateFile(this.file(name), JSON.stringify(entry));
        this.entries.set(name, entry);
        this.instances.set(name, next);
        this.notify(name);
      } else {
        this.configured.set(name, info);
        this.notify(name);
      }
      return { installed: this.list(), info };
    } finally {
      clearTimeout(timer);
      await adapter.dispose();
    }
  }
}
