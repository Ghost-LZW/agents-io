import { Type, type Static } from '@sinclair/typebox';
import type { HarnessModule } from '@agents-io/protocol';
import { MACHINE_NAME } from './enroll.js';
import { REMOTE_SESSION_ENV, RemoteHarness, type RemoteLaunch, type RemoteProfile } from './session.js';

/*
 * The harness kind `remote` (docs/design/host-executor §9.1): an instance names an approved machine
 * and a harness of that machine's executor config. Paths, binaries, sign-ins and env values live
 * there, so the keys the host would resolve on its own machine are refused (phase-2 limits): `cwd`
 * (use `remoteCwd`, sent as written), `env` (set it in the executor config, where `env:NAME`
 * resolves against that machine's environment), and `options`. `profiles` may declare closed
 * wire-safe defaults (`{ profile?, model?, effort?, mode?, description? }`) referencing profiles
 * or run settings on that machine's executor; host-only profile keys (`env`, `cwd`, `options`,
 * `sdk`, `mcp`, `permissionMode`, paths, etc.) are refused. Not probed at start: a machine that is
 * away never fails the daemon's start.
 */

const Instance = Type.Object({
  /** An approved machine's name (`aio executor invite <name>`). */
  machine: Type.String({ minLength: 1 }),
  /** A harness of that machine's executor config (`harnesses.<target>` there). */
  target: Type.String({ minLength: 1, maxLength: 64 }),
  /** The working directory on that machine, sent as written; `~` is that machine's home. Absent: its `defaultCwd`. */
  remoteCwd: Type.Optional(Type.String({ minLength: 1 })),
});

const nonEmpty = (v: unknown) => v !== undefined && v !== null && (typeof v !== 'object' || Object.keys(v).length > 0);
const PLAIN_TOKEN = /^[^\s\u0000-\u001f]{1,256}$/;
const REMOTE_PROFILE_KEYS = new Set(['profile', 'model', 'effort', 'mode', 'description']);

function validateRemoteProfiles(raw: unknown, machine: string, where: string, fail: (msg: string) => never): Record<string, RemoteProfile> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail(`${where}.profiles: must be an object mapping profile names to { profile?, model?, effort?, mode?, description? }`);
  }
  const profiles: Record<string, RemoteProfile> = {};
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    const pWhere = `${where}.profiles.${name}`;
    if (!PLAIN_TOKEN.test(name)) fail(`${where}.profiles: invalid profile name ${JSON.stringify(name)} (must be 1-256 characters without whitespace)`);
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      fail(`${pWhere}: must be an object { profile?, model?, effort?, mode?, description? }`);
    }
    const p = entry as Record<string, unknown>;
    const badKeys = Object.keys(p).filter((k) => !REMOTE_PROFILE_KEYS.has(k));
    if (badKeys.length > 0) {
      fail(`${pWhere}: a remote profile allows only \`profile\`, \`model\`, \`effort\`, \`mode\`, \`description\`, not ${badKeys.map((k) => `\`${k}\``).join(', ')} (paths, env, options, and host-only settings live in the executor config on ${machine})`);
    }
    if (p.profile !== undefined && (typeof p.profile !== 'string' || !PLAIN_TOKEN.test(p.profile))) {
      fail(`${pWhere}.profile: must be 1-256 characters without whitespace`);
    }
    if (p.model !== undefined && (typeof p.model !== 'string' || !p.model.trim() || /[\r\n\u0000-\u001f]/.test(p.model))) {
      fail(`${pWhere}.model: must be a non-empty string`);
    }
    if (p.effort !== undefined && (typeof p.effort !== 'string' || !PLAIN_TOKEN.test(p.effort))) {
      fail(`${pWhere}.effort: must be 1-256 characters without whitespace`);
    }
    if (p.mode !== undefined && p.mode !== 'default' && p.mode !== 'plan') {
      fail(`${pWhere}.mode: must be "default" or "plan"`);
    }
    if (p.description !== undefined && typeof p.description !== 'string') {
      fail(`${pWhere}.description: must be a string`);
    }
    if (name === 'restricted') {
      if (p.profile !== undefined && p.profile !== 'restricted') {
        fail(`${pWhere}.profile: restricted profile cannot escalate to ${JSON.stringify(p.profile)} (ID-6)`);
      }
      if (p.mode !== undefined) {
        fail(`${pWhere}.mode: restricted profile cannot set mode (ID-6)`);
      }
    }
    profiles[name] = {
      ...(p.profile !== undefined ? { profile: p.profile as string } : {}),
      ...(p.model !== undefined ? { model: p.model as string } : {}),
      ...(p.effort !== undefined ? { effort: p.effort as string } : {}),
      ...(p.mode !== undefined ? { mode: p.mode as 'default' | 'plan' } : {}),
      ...(p.description !== undefined ? { description: p.description as string } : {}),
    };
  }
  return Object.keys(profiles).length > 0 ? profiles : undefined;
}

export const remoteHarnessModule: HarnessModule<RemoteLaunch> = {
  kind: 'remote',
  // Its harnesses run on the machines' executors, never on the host (docs/design/tenants §2.5).
  tenantSafe: true,
  schema: Instance,
  declares: { sessionEnv: REMOTE_SESSION_ENV },
  needsKernel: true,

  resolve(entry, ctx) {
    const x = entry as Static<typeof Instance> & Record<string, unknown>;
    if (!MACHINE_NAME.test(x.machine)) ctx.fail(`${ctx.where}.machine: not a machine name (letters, digits, '.', '_' and '-')`);
    if (x.cwd !== undefined) ctx.fail(`${ctx.where}.cwd: a remote harness runs on ${x.machine}; give its working directory there as remoteCwd`);
    if (nonEmpty(x.env)) ctx.fail(`${ctx.where}.env: a remote harness runs on ${x.machine}; set its env in the executor config there`);
    if (nonEmpty(x.options)) ctx.fail(`${ctx.where}.options: a remote harness takes no options; its executor config on ${x.machine} has them`);
    if (x.credentials !== undefined) ctx.fail(`${ctx.where}.credentials: a remote harness runs on ${x.machine}; configure credentials in the executor config on that machine`);
    const profiles = validateRemoteProfiles(x.profiles, x.machine, ctx.where, ctx.fail);
    return {
      launch: {
        machine: x.machine,
        target: x.target,
        ...(x.remoteCwd !== undefined ? { remoteCwd: x.remoteCwd } : {}),
        ...(profiles !== undefined ? { profiles } : {}),
      },
    };
  },

  create(init) {
    return new RemoteHarness({ name: init.name, launch: init.launch, ...(init.kernel ? { kernel: init.kernel } : {}), log: init.log });
  },
};
