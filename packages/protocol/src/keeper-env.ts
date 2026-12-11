/*
 * What a keeper (`aio host keep`, `aio exec keep`; `@agents-io/keeper` supervisor.ts `spawnSlotChild`)
 * sets for the one child it controls over a Node IPC channel. They are that child's alone: a
 * process it starts in turn (a harness session, a pane's launch, a module's process, the local
 * executor) has no IPC channel to the keeper, and with `AIO_KEEPER_CONTROL=1` an `aio serve` or
 * `aio-exec run` there takes itself for a kept child and exits; `AIO_SLOTS_DIR` would point a
 * keeper it starts at the live one's slots. `AIO_SLOT`, `AIO_SLOT_VERSION` and `AIO_SLOT_DIR` are
 * not among them: they say which slot and release a process (and what it starts) comes from, and
 * the kept process and its modules read them as long as it runs.
 */

/** The variables a keeper gives only the child it controls. */
export const KEEPER_CONTROL_ENV = ['AIO_KEEPER_CONTROL', 'AIO_PREWARM', 'AIO_KEEPER_GEN', 'AIO_SLOTS_DIR'] as const;

export type KeeperControl = Partial<Record<(typeof KEEPER_CONTROL_ENV)[number], string>>;

/**
 * Take the keeper's control out of `env` (default `process.env`) and every other env given: the
 * kept process reads its values from what this returns, and every child it starts (with its
 * environment, or a copy of it) has none. Returns the values `env` had.
 */
export function takeKeeperControl(env: NodeJS.ProcessEnv = process.env, ...more: NodeJS.ProcessEnv[]): KeeperControl {
  const out: KeeperControl = {};
  for (const k of KEEPER_CONTROL_ENV) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
    for (const e of [env, ...more]) delete e[k];
  }
  return out;
}
