import { NATIVE_KINDS } from './native-kind.js';
import { Type } from '@sinclair/typebox';
import type { HarnessModule } from '@agents-io/protocol';
import type { ExecutorConfig, Instance, ObserveSettings } from '../config.js';
import type { PaneHerdr } from '../pane/herdr.js';
import type { LaunchedPane } from './bind.js';
import type { DiscoverOptions } from './discover.js';
import type { CardsPace } from './cards.js';
import type { HerdrExec } from './herdr.js';
import { isAttachmentStore, type InputPace } from './input.js';
import { Observer } from './observer.js';
import { ObserveHarness, type ObservePace } from './session.js';

/*
 * The observe instances an executor adds to its config (docs/design/observe-only §2.2): one per
 * observed kind, `observe-claude`, `mode: "observe"`, served like any harness (`HostRuntime`,
 * `HarnessServer`, journal, window) by an `ObserveHarness` over the executor's one `Observer`. Not
 * a kind a config names: a configured instance named `observe-…` is skipped at load.
 */

export const OBSERVE_INSTANCE: Record<ObserveSettings['kinds'][number], string> = {
  'claude-code': 'observe-claude', codex: 'observe-codex', agy: 'observe-agy',
  ...Object.fromEntries(NATIVE_KINDS.map(k => [k, 'observe-' + k])) as Record<typeof NATIVE_KINDS[number], string>,
};

/** Never built from a config entry: its adapter comes from `observeInstance`. */
const observeModule: HarnessModule<undefined> = {
  kind: 'observe',
  schema: Type.Object({}),
  create: () => {
    throw new Error('observe instances are the executor’s own; a config cannot name one');
  },
};

export function observeInstance(
  kind: ObserveSettings['kinds'][number],
  observer: Observer,
  o: { pace?: Partial<ObservePace>; alive?: (pid: number) => boolean; herdr?: PaneHerdr; inputPace?: Partial<InputPace>; cardsPace?: Partial<CardsPace>; sessionFiles?: string; promptImages?: 'store' | 'reference' } = {},
): Instance {
  const name = OBSERVE_INSTANCE[kind];
  let adapter: ObserveHarness | undefined;
  return {
    name,
    kind,
    mode: 'observe',
    module: observeModule,
    env: {},
    profiles: {},
    options: {},
    run: {},
    adapter: (log, blobs) => {
      adapter ??= new ObserveHarness({
        name,
        kind,
        observer,
        log: (level, msg) => log(level, `${name}: ${msg}`),
        ...(o.pace ? { pace: o.pace } : {}),
        ...(o.alive ? { alive: o.alive } : {}),
        ...(o.herdr ? { herdr: o.herdr } : {}),
        ...(o.inputPace ? { inputPace: o.inputPace } : {}),
        ...(o.cardsPace ? { cardsPace: o.cardsPace } : {}),
        ...(o.sessionFiles !== undefined ? { sessionFiles: o.sessionFiles } : {}),
        ...(o.promptImages ? { promptImages: o.promptImages } : {}),
      });
      // A host's blob client (one per host): its sessions' attachments are staged as a pane-hosted session's are.
      return isAttachmentStore(blobs) ? adapter.withAttachments(blobs) : adapter;
    },
  };
}

/**
 * The executor's observer for its config's `observe` settings, and its instances added to the
 * config. Undefined when observing is off. `herdr`: the client typed input goes through (increment
 * 4); used only with `observe.input: "pane"` and herdr not `off`.
 */
export function addObserveInstances(
  cfg: ExecutorConfig,
  o: {
    ps?: DiscoverOptions['ps'];
    env?: NodeJS.ProcessEnv;
    excluded?: () => Iterable<string>;
    launched?: () => Iterable<LaunchedPane>;
    claudePaneHomes?: DiscoverOptions['claudePaneHomes'];
    scanMs?: number;
    pace?: Partial<ObservePace>;
    alive?: (pid: number) => boolean;
    log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
    herdr?: PaneHerdr;
    inputPace?: Partial<InputPace>;
    cardsPace?: Partial<CardsPace>;
    /** Tests: how discovery runs herdr. */
    herdrExec?: HerdrExec;
    /** The executor's session files directory: where typed input stages a binding's attachments. */
    sessionFiles?: string;
    /** Where discovery keeps its binder's table across restarts (`DiscoverOptions.binderFile`). */
    binderFile?: string;
    /** Where the harnesses' session hooks write (`DiscoverOptions.hookRecords`). */
    hookRecords?: string;
  } = {},
): Observer | undefined {
  const s = cfg.observe;
  if (!s) return undefined;
  const herdr = o.herdr && s.herdr !== 'off' && s.input === 'pane' ? o.herdr : undefined;
  const observer = new Observer({
    kinds: s.kinds,
    ...(o.env ? { nativeEnv: o.env } : {}),
    ...(s.claudeConfigDirs ? { claudeConfigDirs: s.claudeConfigDirs } : {}),
    ...(s.codexHomes ? { codexHomes: s.codexHomes } : {}),
    ...(s.agyHomes ? { agyHomes: s.agyHomes } : {}),
    cwdRoots: cfg.cwdRoots,
    herdr: s.herdr,
    codexApp: s.kinds.includes('codex') ? s.input === 'none' ? 'read' : 'native' : 'off',
    ...(s.herdrPath ? { herdrPath: s.herdrPath } : {}),
    ...(o.ps ? { ps: o.ps } : {}),
    ...(o.excluded ? { excluded: o.excluded } : {}),
    ...(o.launched ? { launched: o.launched } : {}),
    ...(o.claudePaneHomes ? { claudePaneHomes: o.claudePaneHomes } : {}),
    ...(o.scanMs !== undefined ? { scanMs: o.scanMs } : {}),
    ...(o.log ? { log: o.log } : {}),
    ...(herdr ? { input: 'pane' as const } : {}),
    ...(o.herdrExec ? { herdrExec: o.herdrExec } : {}),
    ...(o.binderFile ? { binderFile: o.binderFile } : {}),
    ...(o.hookRecords ? { hookRecords: o.hookRecords } : {}),
  });
  for (const kind of s.kinds)
    cfg.instances.set(OBSERVE_INSTANCE[kind], observeInstance(kind, observer, { ...(o.pace ? { pace: o.pace } : {}), ...(o.alive ? { alive: o.alive } : {}), ...(herdr ? { herdr } : {}), ...(o.inputPace ? { inputPace: o.inputPace } : {}), ...(o.cardsPace ? { cardsPace: o.cardsPace } : {}), ...(o.sessionFiles !== undefined ? { sessionFiles: o.sessionFiles } : {}), ...(s.promptImages ? { promptImages: s.promptImages } : {}) }));
  return observer;
}
