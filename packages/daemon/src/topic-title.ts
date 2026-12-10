import { withoutPlaceholders, type HarnessAdapter, type KernelContext, type ModuleManifest, type RunSpec, type SessionEvent } from '@agents-io/protocol';
import { withholding } from '@agents-io/session';
import { ephemeralTurn } from '@agents-io/kernel';

/*
 * Topic titles made by the model, as a built-in feature module (core-slimming G4, G6 step 2;
 * `bundle.ts` registers it, nothing else in the daemon imports it). After a completed turn of a
 * configured agent's topic session, on the 1st completed turn and every 3rd after, it asks the
 * harness that turn ran on (when it declares `ephemeralOpen`: Codex) for a short title in an
 * ephemeral turn the kernel runs (`KernelContext.lanes.harness(sessionKey).ephemeralTurn`: the
 * module gives the prompt and the instructions, never a profile or options), and gives it to the
 * topic while the topic's title is still the generated one it read
 * (`KernelContext.topics.setAutoTitle`, which also edits the latest card). A host-level feature
 * (decision 16): on by default; `topicTitles: { enabled: false }` turns it off, and a host names
 * its topics itself (docs/HOSTS.md §4.6). Where an `outbound.scoped` host checks (U20), the prompt
 * leaves out what a reader outside the host may not read yet (`withholding`: a checked turn's answer
 * not past the exit check, or held; the kernel calls `onTurnCompleted` for a checked turn once its
 * answer settled), and the kernel asks that host about the title before it keeps it (`setAutoTitle`).
 */

/** The `topicTitles` section of the config file: only `enabled` (the daemon's). */
export interface TopicTitleSection {
  enabled?: boolean;
}

/** What the section resolves to: nothing of its own yet. */
export type TopicTitleConfig = Record<string, never>;

export const topicTitleModule: ModuleManifest<TopicTitleConfig> = {
  id: 'topic-title',
  kind: 'feature',
  // Kernel logic only: spawns, binds and reads nothing on the host (docs/design/tenants §2.5).
  tenantSafe: true,
  needs: ['kernel:events', 'kernel:topics', 'kernel:lanes', 'kernel:stopping'],
  config: {
    section: 'topicTitles',
    schema: {},
    // On, as it was before it was a module: a file without the section titles topics.
    defaultEnabled: true,
    resolve: () => ({}),
  },
  setup: (kernel) => {
    // One title job per topic at a time.
    const jobs = new Set<string>();
    return {
      hooks: {
        onTurnCompleted: ({ sessionKey, turnId, status }) => {
          if (status === 'completed') void titleTopic(kernel, jobs, sessionKey, turnId).catch((e) => kernel.log('warn', `${sessionKey}: title update failed: ${(e as Error).message}`));
        },
      },
    };
  },
};

/** After a completed turn: title the session's topic when the turn is its 1st or every 3rd after (see the file comment). */
async function titleTopic(k: KernelContext, jobs: Set<string>, sessionKey: string, turnId: string): Promise<void> {
  const topic = k.topics.bySession(sessionKey);
  if (!topic || k.topics.titleSource(topic.id) !== 'auto') return;
  const lane = k.lanes.harness(sessionKey);
  if (!lane || jobs.has(topic.id)) return;
  const events = k.events(sessionKey);
  const started = events.find((e) => e.body.t === 'turn.started' && e.body.turnId === turnId);
  if (started?.body.t !== 'turn.started' || !started.body.inputIds.length) return;
  // An ephemeral turn of the harness that ran this turn (a session's preset may have moved it off the agent's), where it can run one (Codex).
  if (!lane.ephemeral(turnId)) return;
  const eligible = new Set(events.filter((e) => e.body.t === 'turn.started' && e.body.inputIds.length > 0).map((e) => e.body.t === 'turn.started' ? e.body.turnId : ''));
  const completed = events.filter((e) => e.body.t === 'turn.completed' && e.body.status === 'completed' && eligible.has(e.body.turnId)).length;
  if (completed !== 1 && completed % 3 !== 1) return;
  const expected = topic.title;
  // U20: an answer an external reader would read withheld (not past the check, held, denied) is left out.
  const withheld = withholding(events);
  const prompt = topicTitlePrompt(events, expected, withheld.none ? undefined : (e) => e.body.t === 'text.snapshot' && withheld.of(e) !== undefined);
  if (!prompt) return;
  jobs.add(topic.id);
  try {
    const title = titleOf(await lane.ephemeralTurn({ turnId, prompt, instructions: TITLE_INSTRUCTIONS }));
    // A name given meanwhile wins (setAutoTitle checks it is still auto and still `expected`, and asks a scoped host first).
    if (!k.stopping() && title) await k.topics.setAutoTitle(topic.id, expected, title, turnId);
  } finally {
    jobs.delete(topic.id);
  }
}

const MAX_CONTEXT = 4000;
const MAX_TITLE = 36;

/**
 * Only human messages (without the harness's `[Image #N]`-like placeholders) and final answers enter
 * the title prompt; no tool output or request answers.
 * `skip` (U20, a session an `outbound.scoped` host checks): events left out, e.g. the answers of
 * checked turns not past the exit check (what `withholding` withholds: checking, held or denied).
 */
export function topicTitlePrompt(events: SessionEvent[], current?: string, skip?: (e: SessionEvent) => boolean): string | undefined {
  const lines: string[] = [];
  for (const e of events) {
    if (skip?.(e)) continue;
    if (e.body.t === 'input.admitted' && e.body.input?.origin.kind === 'human') {
      const value = e.body.input.content.filter((c): c is Extract<typeof c, { type: 'text' }> => c.type === 'text').map((c) => withoutPlaceholders(c.text)).join(' ').replace(/[ \t]+/g, ' ').trim();
      if (value) lines.push(`User: ${value}`);
    } else if (e.body.t === 'text.snapshot' && e.body.final && e.audience === 'answer' && e.parentItemId === undefined) {
      if (e.body.text.trim()) lines.push(`Assistant: ${e.body.text.trim()}`);
    }
  }
  if (!lines.length) return undefined;
  const recent = lines.slice(-8).join('\n').slice(-MAX_CONTEXT);
  return `Name this conversation's current task in the user's language. Return only a concise single-line title, at most ${MAX_TITLE} characters. Keep the current title exactly if it is still accurate. Do not answer the conversation, use tools, or add punctuation.\nCurrent title: ${current ?? '(none)'}\nConversation:\n${recent}`;
}

/** In place of the agent's instructions, for the title turn. */
const TITLE_INSTRUCTIONS = 'You only return a brief title for supplied text. Do not use tools or read files.';

/** A title from a title turn's answer: its first line without quotes, markup or end punctuation, clipped to `MAX_TITLE` characters (at a word when one ends late enough). */
function titleOf(answer: string | undefined): string | undefined {
  const title = answer?.split(/\r?\n/)[0]?.replace(/^[\s"'`#*]+|[\s"'`#*。.!！?？]+$/g, '').trim();
  if (!title) return undefined;
  const chars = [...title];
  if (chars.length <= MAX_TITLE) return title;
  const clipped = chars.slice(0, MAX_TITLE).join('');
  const word = clipped.lastIndexOf(' ');
  return word > 20 ? clipped.slice(0, word) : clipped;
}

/**
 * A title from `adapter` itself (one that declares `ephemeralOpen`), in the same ephemeral turn the
 * kernel runs for the module (`ephemeralTurn`): for code that holds an adapter; the module runs
 * through `KernelContext.lanes.harness`.
 */
export async function generateTopicTitle(adapter: HarnessAdapter, args: { cwd: string; run: RunSpec; prompt: string; timeoutMs?: number }): Promise<string | undefined> {
  return titleOf(await ephemeralTurn(adapter, { module: topicTitleModule.id, cwd: args.cwd, run: args.run, prompt: args.prompt, instructions: TITLE_INSTRUCTIONS, ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}) }));
}
