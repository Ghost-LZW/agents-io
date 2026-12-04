import { Type, type Static } from '@sinclair/typebox';
import type { HarnessModule } from '@agents-io/protocol';
import { MACHINE_NAME } from './enroll.js';
import { REMOTE_SESSION_ENV, RemoteHarness, type RemoteLaunch } from './session.js';

/*
 * The harness kind `remote` (docs/design/host-executor §9.1): an instance names an approved machine
 * and a harness of that machine's executor config. Paths, binaries, sign-ins and env values live
 * there, so the keys the host would resolve on its own machine are refused (phase-2 limits): `cwd`
 * (use `remoteCwd`, sent as written), `env` (set it in the executor config, where `env:NAME`
 * resolves against that machine's environment), `options` and `profiles` (the executor's instance
 * has its own). Not probed at start: a machine that is away never fails the daemon's start.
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
    if (nonEmpty(x.profiles)) ctx.fail(`${ctx.where}.profiles: a remote harness takes no profiles; its executor config on ${x.machine} has them`);
    return { launch: { machine: x.machine, target: x.target, ...(x.remoteCwd !== undefined ? { remoteCwd: x.remoteCwd } : {}) } };
  },

  create(init) {
    return new RemoteHarness({ name: init.name, launch: init.launch, ...(init.kernel ? { kernel: init.kernel } : {}), log: init.log });
  },
};
