import { providerWindowOf, withoutWindowMarker, type ProviderModels, type RunSpec } from '@agents-io/protocol';
import type { FoundProvider } from './providers.js';

/** Claude Code's own aliases (its `--model` takes them; a gateway maps them with `ANTHROPIC_DEFAULT_<ALIAS>_MODEL`). */
const CLAUDE_ALIAS = /^(opus|sonnet|haiku|fable|best|default|opusplan)$/i;

/**
 * Whether Claude Code knows a model's window by itself: one of its own aliases, or a `claude-…` id
 * (its catalog, a cloud's `anthropic.claude-…`). Any other id (a gateway's model) it takes at a
 * default window (1M since 2.1.323) unless told (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, which it reads
 * only for such ids).
 */
export function claudeCodeKnowsModel(model: string): boolean {
  const base = withoutWindowMarker(model).toLowerCase();
  if (!base || CLAUDE_ALIAS.test(base)) return true;
  // A namespaced id (`anthropic-compat/claude-…`) is a gateway's own name: Claude Code does not read it as its model.
  return /^(claude-|(?:[a-z]{2,4}\.)?anthropic\.claude-)/.test(base);
}

/** The variable that tells Claude Code the window of a model it does not know. */
const CLAUDE_WINDOW_ENV = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';

/*
 * A gateway model's window from its provider (owner, 2026-12-12). Claude Code knows the window of its
 * own models; a model it does not know it takes at a default window (1M since 2.1.323), or at the one
 * a `[1m]` marker on the id says. When the provider the session starts with declares that model's
 * window (`ProviderModel.contextWindow`: the official endpoint's, or one a gateway marks `documented`
 * or `operator`; never a gateway's compatibility default), the launch tells Claude Code so
 * (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, which it reads only for a model it does not know), and it compacts
 * before the endpoint refuses. A value set anywhere already (the session's own, a saved default, the
 * instance's, the provider's settings file, the executor's environment) is never overridden.
 */

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Claude Code's aliases a gateway maps by a variable (`opus` → `ANTHROPIC_DEFAULT_OPUS_MODEL`). */
const MAPPED_ALIAS = /^(opus|sonnet|haiku|fable)$/i;

export interface WindowLaunch {
  /** The instance's harness kind. */
  kind: string;
  run: RunSpec;
  /** The instance's own environment. */
  instanceEnv?: Readonly<Record<string, string | undefined>>;
  /** The provider it starts with, as found here, and the models it listed last. */
  provider?: { found: Pick<FoundProvider, 'env' | 'doc'>; models?: ProviderModels };
}

/** The variable to set for this launch, and the model and window it is for; undefined when none is to be set. */
export function claudeWindowFor(l: WindowLaunch): { key: string; value: string; model: string; window: number } | undefined {
  if (l.kind !== 'claude-code' || !l.provider?.models) return undefined;
  const { run } = l;
  const { env, doc } = l.provider.found;
  const docEnv = isObject(doc.env) ? doc.env : {};
  const settings = run.settings ?? {};
  const settingsEnv = isObject(settings.env) ? settings.env : {};
  // Where the variable may be set already: each wins over what the provider says.
  const explicit = [run.env?.[CLAUDE_WINDOW_ENV], settings[`env.${CLAUDE_WINDOW_ENV}`], settingsEnv[CLAUDE_WINDOW_ENV], l.instanceEnv?.[CLAUDE_WINDOW_ENV], env[CLAUDE_WINDOW_ENV], docEnv[CLAUDE_WINDOW_ENV]];
  if (explicit.some((v) => v !== undefined && v !== null && v !== '')) return undefined;
  const variable = (k: string): string | undefined => text(run.env?.[k]) ?? text(settings[`env.${k}`]) ?? text(settingsEnv[k]) ?? text(l.instanceEnv?.[k]) ?? text(env[k]) ?? text(docEnv[k]);
  // The model as Claude Code picks it: `--model`, else `ANTHROPIC_MODEL`, else the settings' `model`.
  let model = text(run.model) ?? variable('ANTHROPIC_MODEL') ?? text(settings.model) ?? text(doc.model);
  if (!model) return undefined;
  // An alias the gateway maps to one of its models: that model (the session's own role first).
  const alias = withoutWindowMarker(model).toLowerCase();
  if (MAPPED_ALIAS.test(alias)) {
    const mapped = text(run.aliases?.[alias]) ?? variable(`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`);
    if (!mapped) return undefined;
    model = mapped;
  }
  if (claudeCodeKnowsModel(model)) return undefined;
  const window = providerWindowOf(l.provider.models, model);
  if (window === undefined) return undefined;
  return { key: CLAUDE_WINDOW_ENV, value: String(window), model, window };
}

/** `run` with the window variable `claudeWindowFor` says, else as it is. */
export function withClaudeWindow(l: WindowLaunch): RunSpec {
  const w = claudeWindowFor(l);
  return w ? { ...l.run, env: { ...(l.run.env ?? {}), [w.key]: w.value } } : l.run;
}
