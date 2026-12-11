import type { KernelContext, KernelRunConfigChange, KernelSessionRun, ModuleCommandCall, ModuleCommandDef, ModuleCommandHandler, ModuleManifest, RunConfigApplies, SessionsPastQuery } from '@agents-io/protocol';
import { FIXED_SESSION, modelLines, pastPartialLine, pastState, pastWhen } from '@agents-io/kernel';
import { OWNER_LABEL } from '@agents-io/session';

/*
 * The owner's run-config chat commands, as a built-in feature module (core-slimming G6 step 5;
 * `bundle.ts` registers it, nothing else in the daemon imports it): `/agent` (which agent a flat
 * conversation talks to), `/preset`, `/model`, `/effort` (what the session's next turns run),
 * `/plan`, `/bypass` (Plan mode, the profile of the owner's turns: where the harness declares them,
 * `HarnessAdapter.modes` / `ownerProfileSwitch`) and `/compact` (the harness's own compaction
 * command, `HarnessAdapter.compact`), and their line of `/status`. A host-level feature (decision
 * 16): on unless `ownerCommands: { enabled: false }`; off, these `/names` are ordinary messages and
 * `/status` has no Plan line. What is set stays the kernel's (`KernelContext.runConfig`: kept in its
 * records, applied over the agent's policy's plan, also while this module is off), and so do the
 * IO-control commands (`/help`, `/status`, `/stop`, `/steer`, `/answer`, `/new`, `/topics`,
 * `/switch`, `/tui`). The presets are the presets module's (`presets.ts`: named run defaults,
 * `ModuleManifest.runDefaults`): `/preset` lists them and sets one through `runConfig`
 * (`presets()`, `set`), which asks that module what a name gives; in a build without it there are
 * none. Every reply is as it was when the kernel answered these commands (CT-2), but what feature
 * `session.config` adds: `/model <name>` and `/effort <level>` go through the function the
 * `session.config.set` frame goes through (`runConfig.change`: the same name gives the same result,
 * a refusal is said instead of storing what would never apply), a bare name that is not listed is
 * passed as a model id and the reply says so, a name of another harness kind needs `--new`, and the
 * reply says when it applies (PL-4). `/preset`, `/plan`, `/bypass` and `/model instance:` set through
 * `runConfig.set` as the owner, which checks the same and writes the same `config.changed`. `/past`
 * (feature `sessions.past`) lists earlier sessions, hosted and this machine's harnesses' own, for an
 * owner in a one-to-one chat only (their titles are other conversations' content). `/archive`
 * (feature `session.archive`) puts the chat's current topic session away through
 * `KernelContext.sessions.archive` as the sender (the owner, or one who holds the session); the
 * topic stays, and the next message there brings the session back; its herdr tab agents-io opened
 * closes too unless `--keep-open` (feature `session.close`). `/close [--force]` ends that agent in the
 * terminal it runs in without archiving (`KernelContext.sessions.close`), and closes that tab only
 * when agents-io opened it (decision 68: a person's terminal stays theirs).
 */

/** The `ownerCommands` section of the config file: only `enabled` (the daemon's). */
export interface OwnerCommandsSection {
  enabled?: boolean;
}

/** What the section resolves to: nothing of its own. */
export type OwnerCommandsConfig = Record<string, never>;

/** Their `/help` lines come before `/tui`'s, where they always were. */
const COMMANDS: readonly ModuleCommandDef[] = [
  { name: 'agent', help: '/agent [name] — which agent this chat talks to; with a name, switch (new turns go to its current topic)', helpBefore: 'tui' },
  { name: 'preset', help: '/preset [name] — list the presets (harness, model, effort), or switch this session to one from the next turn (/preset default to undo)', helpBefore: 'tui' },
  { name: 'model', aliases: ['effort'], help: '/model [name] [--new], /effort [level] — show, or set for this session from the next turn (/model default to undo; --new: a model of another harness, in a new conversation); /model list [--on <machine>]: the names there', helpBefore: 'tui' },
  { name: 'plan', help: '/plan [on|off] — show or set Codex Plan mode from the next turn', helpBefore: 'tui' },
  { name: 'bypass', help: '/bypass [on|off|default] — show or set Codex permissions for owner turns', helpBefore: 'tui' },
  { name: 'compact', help: '/compact — compact the harness context (Claude Code)', helpBefore: 'tui' },
  { name: 'past', help: '/past [--on <machine>] [--cwd <dir> [--under]] [--agent <a>] [--kind <k>] — earlier sessions, newest first (owner, one-to-one chat)', helpBefore: 'tui' },
  { name: 'archive', help: '/archive [--keep-open] — put this topic’s session away (out of the session lists, nothing deleted; its agent ends too, and a herdr tab agents-io opened closes, unless --keep-open); your next message here brings it back', helpBefore: 'tui' },
  { name: 'rename', help: '/rename <title> | --clear — set or clear this session’s title', helpBefore: 'tui' },
  { name: 'close', help: '/close [--force] — end this topic’s agent in the terminal it runs in, closing that tab only if agents-io opened it (nothing deleted); your next message here starts it again in a new tab', helpBefore: 'tui' },
];

export const ownerCommandsModule: ModuleManifest<OwnerCommandsConfig> = {
  id: 'owner-commands',
  kind: 'feature',
  // Kernel logic only: spawns, binds and reads nothing on the host (docs/design/tenants §2.5).
  tenantSafe: true,
  needs: ['kernel:runConfig', 'kernel:agents', 'kernel:router', 'kernel:models', 'kernel:sessions'],
  config: {
    section: 'ownerCommands',
    schema: {},
    // On, as the commands were before they were a module: a file without the section has them.
    defaultEnabled: true,
    resolve: () => ({}),
  },
  commands: COMMANDS,
  setup: (k) => ({
    commands: ownerCommandHandlers(k),
    hooks: { statusLines: (sessionKey) => [planLine(k.runConfig.get(sessionKey))] },
  }),
};

/** `/status`'s line: `Plan mode off · bypass default (agent policy)`. */
const planLine = (run: KernelSessionRun) =>
  `Plan mode ${run.plan ? (run.mode === 'plan' ? 'on' : 'off') : 'unavailable'} · bypass ${run.profile ?? 'default (agent policy)'}`;

/** `claude (claude-code) · model opus · effort high` */
const runLine = (r: { harness: string; kind: string; model?: string; effort?: string }) =>
  `${r.harness} (${r.kind}) · model ${r.model ?? 'default'}${r.effort ? ` · effort ${r.effort}` : ''}`;

/** `/plan is available only on Codex (this session runs claude-code).`: the harnesses that declare it. */
const onlyOn = (command: string, names: string[], kind: string) =>
  names.length ? `${command} is available only on ${names.join(' or ')} (this session runs ${kind}).` : `${command} is not available on any harness configured here (this session runs ${kind}).`;

const ok = (reply: string) => ({ ok: true, reply });
const no = (reply: string) => ({ ok: false, reply });

/** When a change applies (`applies`), as the reply says it: `from the next turn` and what happens then. */
const whenLine = (applies: RunConfigApplies, kind: string) =>
  applies === 'next_turn_reopen' ? `from the next turn, restarting ${kind} on the same conversation` : applies === 'next_turn_new_context' ? `from the next turn, in a new ${kind} conversation` : 'from the next turn';

/** A refused `/model` or `/effort` (`runConfig.change`): one line; another harness kind says how to take it anyway. */
function refused(r: Extract<KernelRunConfigChange, { ok: false }>, name: string): { ok: boolean; reply: string } {
  if (r.code === 'model_other_harness') {
    const kind = String(r.detail?.kind ?? 'another harness');
    // The same kind on another instance, which has no conversation of this session.
    if (r.detail?.sessionKind === r.detail?.kind)
      return no(`Not set: ${name} runs on ${String(r.detail?.harness ?? 'another instance')}, which does not have this conversation. /model ${name} --new starts it fresh, in a new ${kind} conversation.`);
    return no(`Not set: ${name} runs on ${kind}; this session runs ${String(r.detail?.sessionKind ?? 'another')}, whose conversation ${kind} cannot continue. /model ${name} --new starts it fresh, in a new ${kind} conversation.`);
  }
  return no(`Not set: ${r.message}`);
}

/** `Models here: preset:fast, instance:cc (/model list)`, or nothing when there are none or the list fails. */
async function modelsHere(k: KernelContext, sessionKey: string): Promise<string> {
  try {
    const a = await k.models.list(k.sessions.known(sessionKey) ? { sessionKey } : {});
    const names = a.models.filter((m) => m.ready).map((m) => m.name);
    return names.length ? `\nModels here: ${names.join(', ')} (/model list)` : '';
  } catch {
    return '';
  }
}

/**
 * `/model list [--on <machine>]`: the model names a machine knows (`KernelContext.models.list`):
 * this session's machine, or the one named. Each name is set as listed: `/model preset:<p>`,
 * `/model instance:<i>` (or `/preset <p>`); a bare `/model <x>` passes `x` to the harness as a
 * model id, as before.
 */
async function modelList(k: KernelContext, sessionKey: string, machine: string | undefined) {
  try {
    const a = await k.models.list(machine !== undefined ? { machine } : k.sessions.known(sessionKey) ? { sessionKey } : {});
    if (!a.models.length) return ok(`No model names on ${a.machine} in this config (/model <id> sets a model id).`);
    return ok([`Models on ${a.machine}${a.stale ? ' (away: as it said last)' : ''}:`, ...modelLines(a.models).map((l) => `- ${l.trimEnd()}`), '/model <name as listed> sets one for this session from the next turn; /model <id> passes a model id to the harness.'].join('\n'));
  } catch (e) {
    return no(`No list: ${(e as Error).message}`);
  }
}

/** `/past`'s flags (`--on`, `--cwd`, `--under`, `--agent`, `--kind`, `--before`), or what was wrong. */
export function pastQuery(args: string): SessionsPastQuery | string {
  const words = args.split(/\s+/).filter(Boolean);
  const q: SessionsPastQuery = { limit: 10 };
  const take: Record<string, 'machine' | 'cwd' | 'agent' | 'kind' | 'before'> = { '--on': 'machine', '--cwd': 'cwd', '--agent': 'agent', '--kind': 'kind', '--before': 'before' };
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === '--under') q.under = true;
    else if (take[w] !== undefined) {
      const v = words[++i];
      if (v === undefined || v.startsWith('--')) return `${w} needs a value`;
      q[take[w]] = take[w] === 'agent' ? v.replace(/^@/, '') : v;
    } else return `unknown ${w} (/past [--on <machine>] [--cwd <dir> [--under]] [--agent <a>] [--kind <k>])`;
  }
  if (q.under && q.cwd === undefined) return '--under goes with --cwd';
  return q;
}

/**
 * `/past` (feature `sessions.past`): earlier sessions, ten a page, one line each (when, title, where,
 * what it is), then how to page on. Only an owner in a one-to-one chat: the titles are other
 * conversations' content (elsewhere one line says where it works). Listing only: opening one comes later.
 */
async function pastList(k: KernelContext, c: ModuleCommandCall) {
  const owner = (c.origin.principal?.labels ?? []).includes(OWNER_LABEL);
  if (!owner || c.env.conversation.kind !== 'dm') return no('/past works for an owner in a one-to-one chat with me (it shows the titles of other conversations).');
  const q = pastQuery(c.args);
  if (typeof q === 'string') return no(`Usage: ${q}`);
  const r = await k.sessions.past(q, c.origin);
  if (!r.ok) return no(`No list: ${r.message}`);
  const now = Date.now();
  const lines = r.value.sessions.map((e, i) => {
    const where = `${e.machine}${e.cwd ? ` ${e.cwd}` : ''}`;
    const what = e.hosted ? `${e.hosted.agent ? `${e.hosted.agent}, ` : ''}${e.hosted.state}` : pastState(e);
    return `${i + 1}. ${pastWhen(e.lastAt, now)} · ${e.title ?? '(no title)'} · ${where} · ${e.kind ?? '?'} (${what})`;
  });
  const flags = c.args.replace(/\s*--before\s+\S+/, '').trim();
  return ok(
    [
      lines.length ? (q.before ? 'Earlier sessions (continued):' : 'Earlier sessions, newest first:') : q.before ? 'No more earlier sessions.' : 'No earlier sessions.',
      ...lines,
      ...(r.value.partial ?? []).map((p) => `(${pastPartialLine(p)})`),
      ...(r.value.next ? [`Earlier: /past ${flags ? `${flags} ` : ''}--before ${r.value.next}`] : []),
    ].join('\n'),
  );
}

/** The handlers, by command name (`/effort` is `model`'s alias). */
function ownerCommandHandlers(k: KernelContext): Record<string, ModuleCommandHandler> {
  const handlers: Record<string, ModuleCommandHandler> = {
    past: (c) => pastList(k, c),
    archive: async (c) => {
      const flags = c.args.trim();
      if (flags && flags !== '--keep-open' && flags !== '--force') return no('Usage: /archive [--keep-open | --force] (it puts this topic’s session away; your next message here brings it back)');
      const key = c.sessionKey;
      const r = await k.sessions.archive(key, true, c.origin, { close: flags !== '--keep-open', ...(flags === '--force' ? { force: true } : {}) });
      if (!r.ok) return no(r.code === 'not_found' ? 'Nothing to archive here yet: this topic has no session.' : `Not archived: ${r.message}`);
      // Feature `session.close`: what archiving did to its agent and the herdr tab it ran in, when it ran in one.
      const cl = r.value.close;
      const tab = cl?.pane ? `herdr ${cl.pane.id}` : 'its herdr tab';
      const kept = cl?.tab === 'kept';
      const said =
        !cl || cl.state === 'skipped' || cl.state === 'not_running'
          ? ''
          : cl.state === 'closed'
            ? kept
              ? ` Its agent in ${tab} ended; the terminal stays, it is yours.`
              : ` Its agent ended and ${tab} closed.`
            : cl.state === 'closing'
              ? ` Its agent in ${tab} was asked to end; ${kept ? 'the terminal stays' : 'the tab closes when it does'}.`
              : cl.state === 'pending'
                ? ' Its machine did not answer the close in time.'
                : ` ${tab} was left open: ${cl.message ?? cl.code} (/close${cl.code === 'session_busy' || cl.code === 'input_pending' ? ' --force' : ''} closes it).`;
      return ok(`Archived ${key}: it is out of the session lists now; nothing is deleted and the topic stays. Your next message here brings it back (or aio unarchive ${key}).${said}`);
    },
    rename: async (c) => {
      const arg = c.args.trim();
      if (!arg) return no('Usage: /rename <title> or /rename --clear');
      const clearing = arg === '--clear';
      const r = await k.sessions.rename(c.sessionKey, clearing ? null : arg, c.origin);
      if (!r.ok) return no(r.code === 'not_found' ? 'Nothing to rename here yet: this topic has no session.' : `Not renamed: ${r.message}`);
      if (clearing) return ok(r.value.title ? `Cleared title (now: ${r.value.title}).` : 'Cleared title.');
      return ok(`Renamed to: ${r.value.title}`);
    },
    close: async (c) => {
      const flags = c.args.trim();
      if (flags && flags !== '--force') return no('Usage: /close [--force] (it ends this topic’s agent in its terminal and closes the tab if agents-io opened it; nothing is deleted)');
      const key = c.sessionKey;
      const r = await k.sessions.close(key, flags === '--force' ? { force: true } : {}, c.origin);
      if (!r.ok) {
        if (r.code === 'not_found') return no('Nothing to close here yet: this topic has no session.');
        if (r.code === 'unsupported') return no(`Nothing to close: ${r.message}`);
        return no(`Not closed: ${r.message}${r.code === 'session_busy' || r.code === 'input_pending' ? ' (/close --force closes it anyway)' : ''}`);
      }
      const v = r.value;
      const tab = v.pane ? `herdr ${v.pane.id}` : 'its herdr tab';
      const kept = v.tab === 'kept';
      if (v.state === 'closed')
        return ok(kept ? `Ended the agent in ${tab}; the terminal stays, it is yours. Nothing is deleted: your next message here starts it again in a new tab.` : `Closed ${tab}: its agent ended; nothing is deleted. Your next message here starts it again in a new tab.`);
      if (v.state === 'closing') return ok(`The agent in ${tab} was asked to end; ${kept ? 'the terminal stays' : 'the tab closes when it does'}.`);
      if (v.state === 'pending') return ok('Its machine did not answer in time; aio panes clean shows what is left.');
      return ok('Its agent runs in no terminal now.');
    },
    agent: async (c) => {
      const agents = k.agents.names();
      if (!c.args) return ok(`This chat talks to ${c.agent ?? '(default)'}. Agents: ${agents.join(', ')}`);
      if (!c.conversation) return no(FIXED_SESSION);
      const wanted = (c.args.split(/\s+/)[0] ?? '').replace(/^@/, '');
      if (!agents.includes(wanted)) return no(`No agent ${wanted || '(none given)'}. Agents: ${agents.join(', ')}`);
      k.router.setConversationAgent(c.conversation, wanted);
      return ok(`This chat talks to ${wanted} now (its current topic, or a new one).`);
    },
    preset: async (c) => {
      const { sessionKey: key } = c;
      // `preset:<p>` as `/model list` shows it.
      const args = c.args.replace(/^preset:/, '');
      const cur = k.runConfig.get(key);
      const presets = k.runConfig.presets();
      const none = 'No presets configured (config `presets`).';
      if (!args) {
        if (!presets.length) return ok(`${none} This session runs ${runLine(cur)}.`);
        return ok(
          [
            `This session: ${cur.preset ? `preset ${cur.preset}, ` : ''}${runLine(cur)}${cur.overridden ? ' (set here)' : ''}`,
            ...(cur.stalePreset ? [`(preset ${cur.stalePreset} set here is no longer configured; the agent's own runs)`] : []),
            ...presets.map((p) => `- ${p.name}: ${runLine(p)}${p.description ? ` — ${p.description}` : ''}`),
            '/preset <name> switches this session from the next turn; /preset default goes back to the agent’s own.',
          ].join('\n'),
        );
      }
      if (args !== 'default' && !presets.some((p) => p.name === args)) return no(presets.length ? `No preset ${args}. Presets: ${presets.map((p) => p.name).join(', ')}` : none);
      // A preset brings its own model and effort: what /model and /effort set here goes with the old one.
      // A session created on a machine stays there (PL-3): a preset that would move it is refused.
      try {
        k.runConfig.set(key, { preset: args === 'default' ? null : args, model: null, effort: null }, c.origin);
      } catch (e) {
        return no(`Not set: ${(e as Error).message}`);
      }
      const next = k.runConfig.get(key);
      const moved =
        next.harness !== cur.harness
          ? ` The harness changes (${cur.harness} → ${next.harness}); each keeps its own context, so ${next.harness} has not seen what was said on ${cur.harness}. /new starts a clean topic.`
          : '';
      return ok(`${args === 'default' ? 'Back to the agent’s own' : `Preset ${args}`} from the next turn: ${runLine(next)}.${moved}`);
    },
    // `/model` and `/effort`.
    model: async (c) => {
      const { name, args, sessionKey: key } = c;
      // `/model list [--on <machine>]` (feature `models`): the names this session's machine (or that one) knows.
      const listing = name === 'model' ? /^list(?:\s+--on\s+(\S+))?$/.exec(args) : null;
      if (listing) return modelList(k, key, listing[1]);
      const cur = k.runConfig.get(key);
      if (!args) return ok(`${name === 'model' ? `model ${cur.model ?? '(harness default)'}` : `effort ${cur.effort ?? '(default)'}`} on ${cur.harness}${cur.overridden ? ' (set here)' : ''}${name === 'model' ? await modelsHere(k, key) : ''}`);
      // A name as `/model list` shows it: `preset:<p>` is `/preset <p>`; `instance:<i>` runs that instance with its own model; `id:<x>` is the id `x`.
      if (name === 'model' && args.startsWith('preset:')) return handlers.preset!(c);
      if (name === 'model' && args.startsWith('instance:')) {
        if (args === 'instance:') return no('Usage: /model instance:<name> (/model list shows them)');
        try {
          k.runConfig.set(key, { named: { name: args, source: 'instance' }, preset: null, model: null, effort: null }, c.origin);
        } catch (e) {
          return no(`Not set: ${(e as Error).message}`);
        }
        const next = k.runConfig.get(key);
        const moved = next.harness !== cur.harness ? ` The harness changes (${cur.harness} → ${next.harness}); each keeps its own context. /new starts a clean topic.` : '';
        return ok(`${args} from the next turn: ${runLine(next)}.${moved}`);
      }
      // `--new` (feature `session.config`): a model of another harness kind, in a new conversation of that kind.
      const fresh = name === 'model' && /\s--new$/.test(args);
      const given = fresh ? args.replace(/\s+--new$/, '') : args;
      if (name === 'model' && given === 'id:') return no('Usage: /model id:<model id>');
      // `/model default`: the model id set here goes (a preset set here stays), as before.
      if (given === 'default') {
        try {
          k.runConfig.set(key, name === 'model' ? { model: null } : { effort: null }, c.origin);
        } catch (e) {
          return no(`Not set: ${(e as Error).message}`);
        }
        return ok(`${name} back to the agent's default from the next turn.`);
      }
      // The function the session.config.set frame goes through: the same name gives the same result; a bare unlisted name is a model id.
      const r = await k.runConfig.change(key, name === 'model' ? { model: given, lenient: true, ...(fresh ? { newContext: true } : {}) } : { effort: given }, c.origin);
      if (!r.ok) return refused(r, given);
      const v = r.value;
      const when = whenLine(v.applies, v.harness.kind);
      if (name === 'effort') return ok(`effort ${given} ${when}.`);
      if (v.modelSource === 'id' || v.modelSource === undefined) return ok(`model ${v.modelId ?? given} ${when}${r.takenAsId ? ` (not a listed model name; passed to ${v.harness.kind} as its model id)` : ''}.`);
      return ok(`${given} ${when}: ${runLine(k.runConfig.get(key))}.`);
    },
    plan: async (c) => {
      const { args, sessionKey: key } = c;
      const cur = k.runConfig.get(key);
      if (!cur.plan) return no(onlyOn('/plan', k.runConfig.offering('plan'), cur.kind));
      if (!args) return ok(`Plan mode ${cur.mode === 'plan' ? 'on' : 'off'} for this session.`);
      if (args !== 'on' && args !== 'off') return no('Usage: /plan [on|off]');
      try {
        k.runConfig.set(key, { mode: args === 'on' ? 'plan' : 'default' }, c.origin);
      } catch (e) {
        return no(`Not set: ${(e as Error).message}`);
      }
      return ok(`Plan mode ${args} from the next turn.`);
    },
    bypass: async (c) => {
      const { args, sessionKey: key } = c;
      const cur = k.runConfig.get(key);
      if (!cur.ownerProfileSwitch) return no(onlyOn('/bypass', k.runConfig.offering('ownerProfileSwitch'), cur.kind));
      if (!args) return ok(`Bypass ${cur.profile ?? 'default'} for owner turns in this session.`);
      if (args !== 'on' && args !== 'off' && args !== 'default') return no('Usage: /bypass [on|off|default]');
      try {
        k.runConfig.set(key, { profile: args === 'default' ? null : args === 'on' ? 'bypass' : 'restricted' }, c.origin);
      } catch (e) {
        return no(`Not set: ${(e as Error).message}`);
      }
      return ok(args === 'default' ? 'Bypass back to the agent policy from the next turn.' : `Bypass ${args} for owner turns from the next turn.`);
    },
    compact: async (c) => {
      const cur = k.runConfig.get(c.sessionKey);
      if (cur.compact === undefined) return no(`/compact is not available on ${cur.kind} yet.`);
      const r = await c.compact();
      return r.ok ? ok('Compacting (queued behind anything running).') : no(`Not done: ${r.reason ?? 'refused'}.`);
    },
  };
  return handlers;
}
