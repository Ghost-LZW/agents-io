import { basename, dirname, join } from 'node:path';
import { escapeOwnLines, preface as harnessPreface } from '@agents-io/harness-claude-code';
import { safeAttachmentLabel, safeAttachmentMime, terminalCommandOf, type ContentBlock, type HarnessEvent, type InputRecord, type MediaBlock, type RunSpec } from '@agents-io/protocol';
import { ensurePrivateDirectory } from '../blobs.js';
import type { PaneControlCommands } from '../pane/drivers.js';
import { nativeKind } from './native-kind.js';
import { claudeInputLine, type ClaudeInputLine } from './parse-claude.js';
import { codexDigest as messageDigest, codexInputLine, codexOpensTurn, CodexReceipts } from './parse-codex.js';
import type { InputPane } from './pane.js';
import { agyModelCompletion, agyOffersSendNow, boxHolds, CODEX_PASTE_LINES, exactTallCodexPaste, isCollapsed, isFeedbackPrompt, readScreen, SCREEN_LINES, typeableBox, TYPES_WHILE_WORKING, type PaneScreen, type ScreenKind } from './screen.js';

/*
 * Typed input into a terminal agent's pane (docs/design/observe-only §5.3, §5.4, increment 4; herdr
 * and Claude Code), for an adopted terminal agent and for a pane-hosted session alike
 * (docs/design/session-placement §5.6 step 2). One host-dispatched turn:
 *
 *   1. render: the inputs' text as typed (`/compact` works), control characters but `\n` and `\t`
 *      removed, `ESC[201~` too; over 16 KiB: `input_too_long`; an image or file is staged into the
 *      session's attachments directory and typed as `[Attached image (mime): path]` (`attachmentStager`,
 *      the same for a pane-hosted and an observed session); a media block without a stager, or text
 *      starting with `!` (Claude Code's bash mode: a shell command run without its permission prompt)
 *      or `#` (its memory mode): `input_unavailable`, nothing typed;
 *   2. read the screen: herdr's state must be `idle` or `done` (when it detected the agent) and the
 *      bottom the idle input box, empty; the pane must still hold the agent this session bound
 *      (`holds`: its process, and its terminal under that pane id); else `agent_blocked` with the
 *      reason, nothing typed (OV-4). These reads take at most `startBudgetMs` (past it: `agent_blocked`,
 *      nothing typed, so the paste never lands after the host's deadline), and a session closed
 *      meanwhile types nothing;
 *   3. journal the intent (fsync): the turn, the fingerprint (first 64 normalised characters), the
 *      transcript offset before;
 *   4. the bracketed paste (`ESC[200~ … ESC[201~` around it: herdr's `send-text` is literal), then
 *      journal `pasted`; `startTurn` answers here (accepted);
 *   5. after 300 ms (550 above 1.5 KB, 800 above 4 KB) read again: Enter only if herdr confirmed the
 *      paste, the pane still holds the bound agent, no dialog shows and the box holds exactly our
 *      text (or the collapsed `[Pasted text #N +M lines]`): journal `entered` (fsync), then Enter.
 *      Else no Enter: the turn ends `failed agent_blocked` (not retried: our text may be in its box)
 *      and says so;
 *   6. the receipt: the first typed user line after the offset whose text starts with the
 *      fingerprint, or for `/x` its `<command-name>/x</command-name>` line (for `/compact` also the
 *      compaction). Found: that native turn is the host's turn (its events carry the host's turn id,
 *      `input.consumed` names the inputs), so its answer goes to the sender;
 *   7. not found in 8 s: read again; only while the box still holds exactly our text, no dialog
 *      shows and the pane still holds the bound agent, a second `entered` and one more Enter, 6 s more. Still nothing: `turn.completed
 *      ambiguous delivery_unconfirmed`; never typed again.
 *
 * A refusal at step 2 arms a readiness watch: the screen is read again every second for 10 s, then
 * every 5 s (for at most 10 minutes; off the session's loop, one read at a time), and once it would take a paste the session says `session.state idle` (at most three
 * times, 3 s apart, until the next input: one that crosses the refusal on the link is not lost), the
 * host's signal to try the input once more.
 *
 * At most once (§5.4): intent, `pasted` and `entered` are journaled (fsync) before their bytes; the
 * receipt's result rides on the event it came with (`native.input`, journaled right after it, so a
 * restart that reads the line again finds the same receipt and the host sees nothing twice). After a
 * restart a delivery journaled without a result is never pasted or entered again: its receipt is
 * looked for from its offset; not found, the turn ends `ambiguous delivery_unconfirmed` (without
 * `entered`: "our message may still be in its input box": a crash between the paste and its
 * `pasted` record leaves only the intent, so the intent alone does not prove nothing was pasted).
 */

export const INPUT_MAX = 16 * 1024;
const FP_CHARS = 64;

export type InputResState = 'accepted' | 'unconfirmed' | 'blocked' | 'failed' | 'done';

/** A step journaled before its bytes (fsync). */
export type InputStep =
  | { step: 'intent'; turnId: string; fp: string; offset: number; inputIds: string[]; nativeId?: string; nativeRpc?: true; slash?: string; steer?: CodexSteer; agy?: AgyDelivery; nativeDelivery?: NativeDelivery }
  | { step: 'pasted'; turnId: string }
  | { step: 'entered'; turnId: string; n: number; offset?: number; alternate?: true };

interface AgyDelivery {
  digest: string;
  deadline: number;
}

interface NativeDelivery extends AgyDelivery {
  turn: string;
}

interface CodexSteer {
  turn: string;
  digest: string;
  deadline?: number;
}

const PANE_STEER_BUDGET_MS = 9 * 60_000;
const CODEX_CONSUMED_NOTICE_END_SLOTS = 3;

function matchesSteer(steer: CodexSteer, offset: number, receipt: ReturnType<CodexReceipts['read']>): boolean {
  if (!receipt || receipt.digest !== steer.digest) return false;
  if (!receipt.opening) return receipt.turn === steer.turn && receipt.startedAt < offset;
  return receipt.startedAt >= offset && receipt.turn !== steer.turn && (receipt.previous === undefined || receipt.previous === steer.turn);
}

/** A receipt's or a delivery's result: journaled right after the event it rides on (`native.input`). */
export interface InputRes {
  step: 'res';
  turnId: string;
  state: InputResState;
  /** The native turn that became the host's. */
  nativeTurn?: string;
  /** It became the host's after a slash command's record (whose `input.consumed` went out then). */
  slash?: boolean;
}

/** What the journal knows of one delivery (restored after a restart). */
export interface InputState {
  turnId: string;
  fp: string;
  offset: number;
  inputIds: string[];
  nativeId?: string;
  nativeRpc?: true;
  slash?: string;
  step: 'intent' | 'pasted' | 'entered';
  steer?: CodexSteer;
  agy?: AgyDelivery;
  nativeDelivery?: NativeDelivery;
  /** Older journals named this for the first supported provider. */
  opencode?: NativeDelivery;
  res?: { state: InputResState; nativeTurn?: string; slash?: boolean };
}

export interface InputPace {
  /** Step 5's delays by size. */
  delayMs: [small: number, mid: number, large: number];
  receiptMs: number;
  secondMs: number;
  /** The readiness watch: how often, how far apart the (at most three) idle signals are, for how long. */
  readyEveryMs: number;
  readyRepeatMs: number;
  readyForMs: number;
  /** A slash command that opened no turn and printed nothing ends once the agent is idle this long after its receipt. */
  slashIdleMs: number;
  /** A restarted delivery's receipt window after the replay. */
  resumeMs: number;
  /** Steps 1-2's reads at most this long; past it nothing is typed (the host's `startTurn` deadline is 10 s, the paste up to 3 s). */
  startBudgetMs: number;
  /** Retries when `readScreen` sees `unknown` (e.g. mid-redraw at turn's end) during `start()`. */
  unknownRetries: number;
  /** Delay (ms) between `unknown` screen retries during `start()`. */
  unknownRetryMs: number;
  /** Delay (ms) after attempting to dismiss a feedback survey during `start()`. */
  feedbackDismissMs: number;
}

export const INPUT_PACE: InputPace = { delayMs: [300, 550, 800], receiptMs: 8000, secondMs: 6000, readyEveryMs: 1000, readyRepeatMs: 3000, readyForMs: 600_000, slashIdleMs: 1500, resumeMs: 8000, startBudgetMs: 6000, unknownRetries: 4, unknownRetryMs: 350, feedbackDismissMs: 250 };

/** The media kinds typed input stages and types as a path (`ObserveDeclaration.attachments`). */
export const STAGED_KINDS: readonly string[] = ['image', 'file', 'audio'];

export type StageAttachmentFn = (block: MediaBlock) => Promise<{ path: string; mime: string; name?: string }>;

/** What typed input needs of the executor's blob client (`ExecutorBlobClient`) to stage attachments. */
export interface AttachmentStore {
  /** The connected host serves blobs. */
  readonly available: boolean;
  /** Copy a media block into a session's attachments directory (0600); its path, mime and name. */
  stageForSession(attachDir: string, block: MediaBlock): Promise<{ path: string; mime: string; name?: string }>;
  /** Remove a session's attachments directory. */
  cleanupSessionAttachments(attachDir: string): void;
  /**
   * Put bytes read on this machine (an image in a prompt typed in a terminal) into the host's blob
   * store (exec-wire `blob.put`, HX-13): its `sha256:` ref at once, the bytes on their way; undefined
   * when the host takes no pushes or the bytes cannot go (too large).
   */
  put?(bytes: Uint8Array, mime: string, name?: string): string | undefined;
}

export const isAttachmentStore = (v: unknown): v is AttachmentStore =>
  !!v && typeof v === 'object' && typeof (v as AttachmentStore).stageForSession === 'function' && typeof (v as AttachmentStore).cleanupSessionAttachments === 'function';

/** A session's attachments directory: `<sessionFiles>/attachments/<sessionKey>` (the key as a safe file name). */
export const attachDirOf = (sessionFiles: string, sessionKey: string): string => join(sessionFiles, 'attachments', sessionKey.replace(/[^A-Za-z0-9._-]/g, '_'));

/** `attachDirOf`'s directory and its root, created private (0700) where absent; returns `dir`. */
export function ensureAttachDir(dir: string): string {
  ensurePrivateDirectory(dirname(dir));
  ensurePrivateDirectory(dir);
  return dir;
}

/**
 * How typed input stages a media block, for a pane-hosted and an observed session alike: copied by
 * `store` into the session's attachments directory (`dir()`, created at first use) and typed as
 * `[Attached image (mime): path]`. Undefined without a store (media is then refused, nothing typed).
 */
export function attachmentStager(store: AttachmentStore | undefined, dir: () => string | undefined): StageAttachmentFn | undefined {
  if (!store) return undefined;
  return (block) => {
    if (!store.available) throw new Error('host does not support blob transfer');
    const d = dir();
    if (!d) throw new Error('session attachments directory is unavailable');
    return store.stageForSession(d, block);
  };
}

export interface PaneInputOptions {
  /** Which terminal UI's screen grammar to read (default `'claude-code'`). */
  kind?: ScreenKind;
  /** The observed turn accepting a native addition (OpenCode v2 or Gemini with model steering). */
  nativeTurn?: () => string | undefined;
  /** Whether the transcript parser currently has an open native turn (catches transient idle screens mid-turn). */
  turnOpen?: () => boolean;
  /** How a transcript line is read as a receipt (default `claudeInputLine`). */
  inputLine?: (value: unknown) => ClaudeInputLine | undefined;
  /** The pane now; undefined: no way to type now. */
  pane: () => InputPane | undefined;
  /** Journal a step, fsynced, before its bytes. */
  step: (s: InputStep) => void;
  /** Events no transcript line gave (a delivery's end, the idle signal). */
  emit: (events: HarnessEvent[]) => void;
  /** The native conversation now (a delivery from another one is not resumed). */
  nativeId?: () => string | undefined;
  /** Stage a media block (`image`/`file`/`audio`) into this session's private attachments directory. */
  stageAttachment?: StageAttachmentFn;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  pace?: Partial<InputPace>;
  /**
   * The slash commands its terminal UI changes its model, effort and plan mode with
   * (`PaneDriver.controlCommands`): `applyRun` types them before a message whose run changed one.
   */
  controls?: PaneControlCommands;
  /** Reads what its transcript holds now (a control command's receipt is looked for there). */
  drain?: () => void;
  rolloutOffset?: () => number | undefined;
}

/**
 * A model or effort as it may be typed after a slash command (never a second command or a flag): a model id may end in
 * a context window marker as Claude Code takes it (`gemini-4-neon[1m]`).
 */
const CONTROL_VALUE_RE = /^[A-Za-z0-9._:@/+=-]{1,128}(?:\[[0-9]{1,4}[km]\])?$/;

const coded = (code: string, message: string, detail?: Record<string, unknown>) =>
  Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

/** Strip ANSI escapes and control chars, returning at most the bottom 20 lines and 2000 chars for local diagnostics (`OV-10`). */
function formatBoundedScreenLog(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const ansiStripped = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, '');
  // eslint-disable-next-line no-control-regex
  const clean = ansiStripped.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\t/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
  const lines = clean.split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-20).join('\n').slice(-2000) || '(empty screen)';
}

/** The idle box holds exactly our text: what it shows, or (our text looking like the dim suggestion) its raw text. */
export const holdsOurs = (sc: Extract<PaneScreen, { kind: 'idle' }>, text: string): boolean => boxHolds(sc.box, text) || (sc.suggestion !== undefined && boxHolds(sc.suggestion, text));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ScreenCheckOptions {
  interactive: boolean;
  began?: number;
  startBudgetMs?: number;
  unknownRetries?: number;
  unknownRetryMs?: number;
  feedbackDismissMs?: number;
  staleFp?: string;
  closed?: () => boolean;
  /**
   * A harness whose terminal takes input while it works (`TYPES_WHILE_WORKING`, IN-11): a working
   * screen whose box shows, empty, with no menu or question, passes too (the answer says `busy`).
   */
  working?: boolean;
}

/** Attempt to dismiss a CLI feedback survey (`escape`, then literal `'0'` via `dismissFeedback`) within budget and `holds()`. */
async function tryDismissFeedbackScreen(pane: InputPane, kind: ScreenKind, raw: string, feedbackDismissMs: number, withinBudget: () => boolean, closed: () => boolean): Promise<string | undefined> {
  let cur: string | undefined = raw;
  if (withinBudget() && (await pane.holds()) && withinBudget()) {
    await pane.key('escape');
    await sleep(feedbackDismissMs);
    if (!closed()) cur = await pane.read(SCREEN_LINES);
  }
  if (cur !== undefined && isFeedbackPrompt(kind, cur) && pane.dismissFeedback && withinBudget() && (await pane.holds()) && withinBudget()) {
    await pane.dismissFeedback();
    await sleep(feedbackDismissMs);
    if (!closed()) cur = await pane.read(SCREEN_LINES);
  }
  return cur;
}

/** Shared OV-4 exact-box idle-empty screen check (`PaneInput`'s messages and its control commands, `applyRun`). */
export async function checkPaneIdleEmpty(
  kind: ScreenKind,
  pane: InputPane,
  opts: ScreenCheckOptions,
): Promise<{ why?: string; raw?: string; logKind?: 'unknown' | 'feedback'; busy?: boolean } | undefined> {
  const closed = opts.closed ?? (() => false);
  const startBudgetMs = opts.startBudgetMs ?? INPUT_PACE.startBudgetMs;
  const unknownRetries = opts.unknownRetries ?? INPUT_PACE.unknownRetries;
  const unknownRetryMs = opts.unknownRetryMs ?? INPUT_PACE.unknownRetryMs;
  const feedbackDismissMs = opts.feedbackDismissMs ?? INPUT_PACE.feedbackDismissMs;
  const st = await pane.status();
  if (st === 'working' && !opts.working) return { why: `${pane.where()}: it is working` };
  if (st === 'blocked' && kind !== 'agy') return { why: `${pane.where()}: it is asking a question in its terminal` };
  let raw = await pane.read(SCREEN_LINES);
  if (raw === undefined) return { why: st === 'blocked' ? `${pane.where()}: it is asking a question in its terminal` : `${pane.where()}: herdr did not show its screen` };
  if (st === 'blocked' && !isFeedbackPrompt(kind, raw)) return { why: `${pane.where()}: it is asking a question in its terminal` };
  const began = opts.began ?? Date.now();
  const withinBudget = () => !closed() && Date.now() - began <= startBudgetMs;
  let triedFeedbackDismiss = false;
  if (isFeedbackPrompt(kind, raw)) {
    if (!opts.interactive) return { why: `${pane.where()}: a feedback survey is showing in its terminal` };
    triedFeedbackDismiss = true;
    raw = await tryDismissFeedbackScreen(pane, kind, raw, feedbackDismissMs, withinBudget, closed);
    if (raw === undefined) return { why: `${pane.where()}: herdr did not show its screen` };
    if (isFeedbackPrompt(kind, raw)) return { why: `${pane.where()}: a feedback survey is showing in its terminal`, raw, logKind: 'feedback' };
  }
  let sc = readScreen(kind, raw);
  if (sc.kind === 'unknown' && opts.interactive) {
    for (let i = 0; i < unknownRetries; i += 1) {
      if (!withinBudget()) break;
      await sleep(unknownRetryMs);
      if (!withinBudget()) break;
      const nextRaw = await pane.read(SCREEN_LINES);
      if (nextRaw === undefined) {
        raw = undefined;
        break;
      }
      raw = nextRaw;
      if (isFeedbackPrompt(kind, raw)) {
        if (!triedFeedbackDismiss) {
          triedFeedbackDismiss = true;
          raw = await tryDismissFeedbackScreen(pane, kind, raw, feedbackDismissMs, withinBudget, closed);
          if (raw === undefined) break;
        }
        if (isFeedbackPrompt(kind, raw)) return { why: `${pane.where()}: a feedback survey is showing in its terminal`, raw, logKind: 'feedback' };
      }
      sc = readScreen(kind, raw);
      if (sc.kind !== 'unknown') break;
    }
  }
  if (raw === undefined) return { why: `${pane.where()}: herdr did not show its screen` };
  if ((kind === 'codex' || kind === 'agy' || kind === 'opencode' || kind === 'gemini') && st === 'working' && sc.kind === 'idle') return { why: `${pane.where()}: it is working without a confirmed working composer` };
  if (sc.kind === 'dialog') return { why: `${pane.where()}: ${sc.nav ? 'its own menu or side pane is open in its terminal (close it there)' : 'it is asking a question in its terminal'}` };
  // Working: typed only where its terminal takes input then, into the box it shows, with no menu or question (IN-11).
  const box = sc.kind === 'working' && opts.working ? typeableBox(kind, raw) : sc.kind === 'idle' ? sc : undefined;
  if (sc.kind === 'working' && !box) return { why: `${pane.where()}: it is working${opts.working ? ' and its input box is not showing' : ''}` };
  if (!box) return { why: `its terminal shows an unrecognised screen; look at ${pane.where()}`, raw, logKind: 'unknown' };
  if (box.box !== '') {
    const stale = opts.staleFp !== undefined && (isCollapsed(box.box) || fingerprint(box.box).startsWith(opts.staleFp.slice(0, 16)));
    return { why: `${pane.where()}: ${stale ? 'our earlier message is still in its input box; press Enter there or clear it' : 'someone is typing in the terminal'}` };
  }
  return sc.kind === 'working' || (st === 'working' && opts.working) ? { busy: true } : undefined;
}

function renderNonMediaBlock(c: Exclude<ContentBlock, { type: 'image' | 'file' | 'audio' }>): string {
  switch (c.type) {
    case 'text':
      return c.text;
    case 'quote':
      return `> ${c.text.split('\n').join('\n> ')}`;
    case 'transcript': {
      const who = c.speaker ? `${c.speaker}: ` : '';
      return `[transcript ${Math.round(c.startMs / 1000)}s-${Math.round(c.endMs / 1000)}s${c.stable ? '' : ' unstable'}] ${who}${c.text}`;
    }
    case 'ref':
      return c.title ? `[ref ${c.title}](${c.uri})` : `[ref](${c.uri})`;
    case 'event':
      return `[event ${c.name}] ${JSON.stringify(c.data)}`;
  }
}

function formatAttachmentLine(type: MediaBlock['type'], staged: { path: string; mime: string; name?: string }): string {
  const mime = safeAttachmentMime(staged.mime);
  if (type === 'image') return `[Attached image (${mime}): ${staged.path}]`;
  const cleanLabel = safeAttachmentLabel(staged.name) ?? safeAttachmentLabel(basename(staged.path)) ?? '';
  const label = cleanLabel ? ` ${cleanLabel}` : '';
  return `[Attached ${type}${label} (${mime}): ${staged.path}]`;
}

function finalizeRenderedText(
  parts: readonly string[],
  where: string,
  kind: ScreenKind,
  opts: { maxBytes?: number; tooLongCode?: string; checkShellPrefixes?: boolean } = {},
): string {
  const text = sanitize(parts.join('\n\n')).trim();
  if (!text) throw coded('input_unavailable', `the message has no text to type into ${where}; nothing was typed`);
  if (opts.checkShellPrefixes !== false) {
    // Claude Code reads a first `!` as bash mode (the rest runs as a shell command, no permission prompt) and a first `#` as memory mode; agy and Codex also reserve `!` for shell mode.
    if (text.startsWith('!')) {
      const whose = kind === 'agy' ? "Antigravity's" : kind === 'codex' ? "Codex's" : kind === 'claude-code' ? "Claude Code's" : kind + "'s";
      throw coded('input_unavailable', `a message starting with "!" would run as a shell command in ${where} (${whose} bash mode); nothing was typed: start it with another character`);
    }
    if (kind === 'claude-code' && text.startsWith('#')) throw coded('input_unavailable', `a message starting with "#" would be saved as a memory in ${where} (Claude Code's memory mode); nothing was typed: start it with another character`);
  }
  const maxBytes = opts.maxBytes ?? INPUT_MAX;
  if (Buffer.byteLength(text) > maxBytes) {
    throw coded(opts.tooLongCode ?? 'input_too_long', `the message is longer than ${maxBytes / 1024} KiB; nothing was typed into ${where}: send a shorter one`);
  }
  return text;
}

/** A channel message carries its platform ref; only those get the hosted-session source preface. */
function isChannelInput(i: InputRecord): boolean {
  return typeof i.channelRef === 'string' && i.channelRef.length > 0;
}

/**
 * One input's rendered body as typed into the pane. Channel inputs are prefixed with the exact
 * structured preface a hosted harness writes (`[agents-io input from=… kind=… via=… …]`, plus the
 * context label for context-only inputs), so an ordinary/adopted pane session sees the source the
 * same way a hosted session does (parity, ID-2). Lines in the body that forge an agents-io preface
 * are escaped as the hosted adapter does. Local/command inputs stay raw so a leading `/`, `!` or `#`
 * keeps its terminal meaning.
 */
function withSourcePreface(i: InputRecord, body: string): string {
  if (!isChannelInput(i)) return body;
  const record = (i.channelContext ? i : { ...i, channelContext: {} }) as InputRecord;
  return `${harnessPreface(record)}\n${escapeOwnLines(body)}`;
}

const isTextBlock = (c: ContentBlock): c is Exclude<ContentBlock, { type: 'image' | 'file' | 'audio' }> =>
  c.type === 'text' || c.type === 'quote' || c.type === 'transcript' || c.type === 'ref' || c.type === 'event';

/** Step 1: the inputs' text as typed (non-media blocks). Throws `input_unavailable` (media without stager) or `input_too_long`. */
export function renderInput(inputs: readonly InputRecord[], where: string, kind: ScreenKind = 'claude-code'): string {
  const chunks = inputs.map((i) => {
    const blocks = i.content.map((c) => {
      if (isTextBlock(c)) return renderNonMediaBlock(c);
      throw coded('input_unavailable', `only text is typed into ${where} (this message has ${c.type === 'image' ? 'an image' : c.type === 'audio' ? 'an audio file' : `a ${c.type}`}); nothing was typed: send it as text`);
    });
    return withSourcePreface(i, blocks.join('\n\n'));
  });
  return finalizeRenderedText(chunks, where, kind);
}

/**
 * Render `inputs` with optional media staging (`image`, `file`, `audio`) into plain path reference lines
 * (never `@<path>`). Allows media-only messages; throws `input_unavailable` if staging is absent or fails.
 */
export async function renderInputWithAttachments(
  inputs: readonly InputRecord[],
  where: string,
  kind: ScreenKind = 'claude-code',
  stageAttachment?: StageAttachmentFn,
  opts: { maxBytes?: number; tooLongCode?: string; checkShellPrefixes?: boolean; forLaunch?: boolean } = {},
): Promise<{ text: string; imagePaths: string[] }> {
  const chunks: string[] = [];
  const imagePaths: string[] = [];
  for (const i of inputs) {
    const blocks: string[] = [];
    for (const c of i.content) {
      if (isTextBlock(c)) {
        blocks.push(renderNonMediaBlock(c));
      } else {
        if (!stageAttachment) {
          const what = c.type === 'image' ? 'an image' : c.type === 'audio' ? 'an audio file' : `a ${c.type}`;
          if (opts.forLaunch) {
            throw coded('input_unavailable', `the first message of an agent in a herdr tab is text only (this one has ${what}); nothing was started in ${where}: send it as text, the next message starts it`);
          }
          throw coded('input_unavailable', `attachments are unavailable for ${where} (this message has ${what}); nothing was typed: send it as text`);
        }
        let staged: { path: string; mime: string; name?: string };
        try {
          staged = await stageAttachment(c);
        } catch (e) {
          throw coded('input_unavailable', `cannot stage ${c.type} attachment for ${where}: ${e instanceof Error ? e.message : String(e)}`);
        }
        blocks.push(formatAttachmentLine(c.type, staged));
        if (c.type === 'image') imagePaths.push(staged.path);
      }
    }
    chunks.push(withSourcePreface(i, blocks.join('\n\n')));
  }
  const text = finalizeRenderedText(chunks, where, kind, opts);
  return { text, imagePaths };
}

/** Control characters except `\n` and `\t` removed, and every bracketed-paste end mark (a paste never ends early). */
export function sanitize(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replaceAll('\x1b[201~', '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, '');
}

/** The first 64 characters, whitespace collapsed. */
export function fingerprint(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, FP_CHARS);
}

/** Command names that expect a slash receipt. Type-ahead also holds ambiguous tokens like a lone slash. */
export function slashOf(text: string): string | undefined {
  const m = /^(\/[A-Za-z0-9][\w:.-]*)(\s|$)/.exec(text);
  return m?.[1];
}

/** Step 5's delay. */
export function delayFor(text: string, pace: Pick<InputPace, 'delayMs'> = INPUT_PACE): number {
  const n = Buffer.byteLength(text);
  return n > 4096 ? pace.delayMs[2] : n > 1536 ? pace.delayMs[1] : pace.delayMs[0];
}

interface Delivery {
  turnId: string;
  inputIds: string[];
  /** Absent for a delivery an earlier process journaled (its text is not kept). */
  text?: string;
  fp: string;
  slash?: string;
  offset: number;
  found: boolean;
  done: boolean;
  /** Typed while the agent worked (IN-11): its terminal's own queue line (`enqueued`) is a receipt too. */
  busy?: boolean;
  steer?: CodexSteer;
  agy?: AgyDelivery;
  nativeDelivery?: NativeDelivery;
  entered?: boolean;
  interrupted?: boolean;
  steerBoundary?: boolean;
  wake?: () => void;
}

interface Mapped {
  host: string;
  inputIds: string[];
  /** `input.consumed` went out after its `turn.started`. */
  consumed: boolean;
}

const ev = (body: HarnessEvent['body'], turnId?: string, extra: Partial<HarnessEvent> = {}): HarnessEvent =>
  ({ ts: Date.now(), ...(turnId !== undefined ? { turnId } : {}), level: 'primary', audience: body.t === 'text.snapshot' ? 'answer' : 'status', durability: 'durable', ...extra, body }) as HarnessEvent;

const withRes = (e: HarnessEvent, res: InputRes): HarnessEvent => ({ ...e, native: { ...((e.native as Record<string, unknown> | undefined) ?? {}), input: res } });

export class PaneInput {
  private codex: CodexReceipts | undefined;
  codexReceiptCursorPadding = 0;
  private readonly kind: ScreenKind;
  private readonly inputLine: (value: unknown) => ClaudeInputLine | undefined;
  private readonly pace: InputPace;
  private delivery: Delivery | undefined;
  /** Native turn → the host turn it is. */
  private readonly map = new Map<string, Mapped>();
  /** A slash command's receipt was seen: the next turn the terminal opens is its, or its output ends it. */
  private awaitTurn: { host: string; inputIds: string[]; since: number } | undefined;
  /** The pane session's first message (its initial prompt): the first turn the transcript opens. */
  private first: { host: string; inputIds: string[] } | undefined;
  /** Our text left in the box (no Enter): its fingerprint, so a later refusal says so. */
  private staleFp: string | undefined;
  /** The readiness watch after a refusal. */
  private ready: { since: number; until: number; next: number; last: number; said: number } | undefined;
  /** The readiness watch's read in flight (one at a time, off the session's loop). */
  private polling = false;
  private closed = false;
  /**
   * What the host last asked of its terminal (`applyRun`): the launch's run where agents-io started
   * it (`launched`); else (a terminal a person started, or resumed by hand) the run it was followed
   * with (`followed`), taken as it is with nothing typed for it, so a person's terminal never gets
   * the agent's default, and a model or effort chosen after is typed, the first one too. Its mode:
   * as the terminal says when the first change is looked at (`mode` unset until then).
   */
  private asked: { model?: string; effort?: string; mode?: string } | undefined;
  /** The mode its transcript last said (`permission.mode`); undefined while it said none. */
  private terminalMode: string | undefined;
  private planExitNoticed = false;
  /** A control command typed now: its record and its output in the transcript are its receipt. */
  private control: { slash: string; sawCommand: boolean; sawStdout: boolean } | undefined;

  constructor(private readonly o: PaneInputOptions) {
    this.kind = o.kind ?? 'claude-code';
    if (this.kind === 'codex') this.codex = new CodexReceipts();
    this.inputLine = o.inputLine ?? (this.codex ? codexInputLine : claudeInputLine);
    this.pace = { ...INPUT_PACE, ...o.pace };
  }

  /** A delivery is in flight (the session reads its transcript at its running pace then). */
  get busy(): boolean {
    return (this.delivery !== undefined && !this.delivery.done) || this.awaitTurn !== undefined;
  }

  rolloutRewritten(lost: boolean): void {
    if (lost && this.delivery?.agy && !this.delivery.done) {
      this.settle(this.delivery, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'the transcript changed during delivery; the message is not sent again');
    }
    if (!this.codex) return;
    if (lost) this.codex = new CodexReceipts();
    const delivery = this.delivery;
    if (delivery && !delivery.entered) delivery.interrupted = true;
    if (delivery?.steer && !delivery.done) this.settle(delivery, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'the rollout changed while delivering the message; it is not sent again');
  }

  /** Rebase an in-flight delivery offset after a seamless transcript continuation (`continued-in`). */
  transcriptContinued(resumeOffset: number): void {
    if (this.delivery && !this.delivery.done && !this.delivery.found) {
      this.delivery.offset = Math.min(this.delivery.offset, resumeOffset);
    }
  }

  /** The host turn a native turn became, if it did. */
  hostOf(nativeTurn: string | undefined): string | undefined {
    return nativeTurn !== undefined ? this.map.get(nativeTurn)?.host : undefined;
  }

  /** The pane session's first message: the first turn the transcript opens is `host`. */
  expectFirst(host: string, inputIds: string[]): void {
    this.first = { host, inputIds };
  }

  /**
   * After a restart (§5.4): what the journal holds of deliveries whose host turn is open. A receipt
   * found keeps mapping its native turn; one without a result is looked for again (never typed again).
   */
  resume(states: readonly InputState[]): void {
    for (const s of states) {
      if (s.nativeId !== undefined && this.o.nativeId?.() !== undefined && s.nativeId !== this.o.nativeId()) {
        // Typed into another conversation of this terminal (a `/clear` followed before the restart): its receipt is not in this
        // transcript. Its turn ends here (never typed again); left open, the binding would answer `busy` for good.
        if (s.res === undefined) this.endResumed(s, `the executor restarted while typing into ${this.o.pane()?.where() ?? 'its terminal'}, which holds another conversation now; it is not typed again`);
        continue;
      }
      if (s.res?.state === 'accepted') {
        if (s.res.nativeTurn !== undefined) this.map.set(s.res.nativeTurn, { host: s.turnId, inputIds: s.inputIds, consumed: s.res.slash === true });
        else if (s.slash !== undefined) this.awaitTurn = { host: s.turnId, inputIds: s.inputIds, since: Date.now() };
        continue;
      }
      if (s.res) continue;
      if (s.nativeRpc) {
        this.endResumed(s, 'The executor restarted before Codex App confirmed the turn. Check the chat before sending again.');
        continue;
      }
      // `intent` too: a crash between the paste and its `pasted` record leaves only the intent.
      if (s.step !== 'entered') this.staleFp = s.fp;
      const d: Delivery = { turnId: s.turnId, inputIds: s.inputIds, fp: s.fp, ...(s.slash !== undefined ? { slash: s.slash } : {}), offset: s.offset, found: false, done: false };
      if (s.nativeDelivery || s.opencode) {
        d.nativeDelivery = s.nativeDelivery ?? s.opencode;
        d.entered = s.step === 'entered';
      }
      if (s.agy) {
        d.agy = s.agy;
        d.entered = s.step === 'entered';
      }
      if (s.steer) {
        d.steer = s.steer;
        d.entered = s.step === 'entered';
      }
      this.delivery = d;
      void this.resumed(d, s.step).catch((e: unknown) => this.o.log?.('error', `input ${s.turnId}: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  /** Steps 1-4 for one host turn: resolves once pasted (accepted); throws the refusal. `offset`: the transcript read so far. */
  async start(turnId: string, inputs: readonly InputRecord[], offset: number): Promise<void> {
    const pane = this.o.pane();
    if (this.closed) throw coded('input_unavailable', 'this session has ended; nothing was typed');
    if (!pane) {
      // Its pane is not known right now (herdr did not answer, a move): that can pass.
      this.armReady();
      throw coded('agent_blocked', 'could not check its pane right now; nothing was typed');
    }
    if (this.delivery && !this.delivery.done) throw coded('agent_blocked', `our earlier message is still being delivered to ${pane.where()}`);
    const text = this.o.stageAttachment
      ? (await renderInputWithAttachments(inputs, pane.where(), this.kind, this.o.stageAttachment)).text
      : renderInput(inputs, pane.where(), this.kind);
    if (this.closed) throw coded('input_unavailable', `the session closed before the message was typed into ${pane.where()}; nothing was typed`);
    const began = Date.now();
    // A message (never a command: it would wait in its terminal's queue as text) may go in while the agent works, where its terminal takes that (IN-11).
    const active = this.codex?.active;
    const current = this.o.nativeTurn?.();
    const command = terminalCommandOf(text) !== undefined || inputs.some(i => i.channelContext?.nativeCommand === true);
    const working = !command && (nativeKind(this.kind) ? !!current : this.codex ? active !== undefined : TYPES_WHILE_WORKING[this.kind]);
    const check = await this.checkScreen(pane, { interactive: true, began, working });
    if (this.closed) throw coded('input_unavailable', `the session closed before the message was typed into ${pane.where()}; nothing was typed`);
    const why = check?.why ?? ((await pane.holds()) ? undefined : `${pane.where()}: it no longer holds the agent this session follows`);
    if (this.closed) throw coded('input_unavailable', `the session closed before the message was typed into ${pane.where()}; nothing was typed`);
    if (why) {
      if (!nativeKind(this.kind) && check?.raw !== undefined && check.logKind) {
        this.o.log?.('info', `refused ${check.logKind} (${pane.where()}):\n${formatBoundedScreenLog(check.raw)}`);
      }
      this.armReady();
      throw coded('agent_blocked', why);
    }
    // The host's deadline, a close or a stop may have come while herdr answered: then nothing is typed (finding: a late paste).
    const late = () => {
      if (this.closed) throw coded('input_unavailable', `the session closed before the message was typed into ${pane.where()}; nothing was typed`);
      if (Date.now() - began > this.pace.startBudgetMs) {
        this.armReady();
        throw coded('agent_blocked', `${pane.where()}: herdr answered too slowly to type in time; nothing was typed`);
      }
    };
    late();
    const fp = fingerprint(text);
    const slash = slashOf(text);
    const inputIds = inputs.map((i) => i.inputId);
    const nativeId = this.o.nativeId?.();
    if (this.codex && (this.codex.active !== active || (active && !check?.busy))) {
      this.armReady();
      throw coded('agent_blocked', `${pane.where()}: its working composer or turn changed; nothing was typed`);
    }
    if (nativeKind(this.kind) && current && (!check?.busy || current !== this.o.nativeTurn?.())) {
      this.armReady();
      throw coded('agent_blocked', 'the native turn or composer changed before typing');
    }
    const deadline = began + PANE_STEER_BUDGET_MS;
    const nativeDelivery = nativeKind(this.kind) && current && check?.busy && !slash
      ? { turn: current, digest: messageDigest(this.kind === 'gemini' ? text.replace(/\s+/g, ' ') : text), deadline } : undefined;
    const steer = active ? { turn: active, digest: messageDigest(text), deadline } : undefined;
    const agy = this.kind === 'agy' && check?.busy && !slash ? { digest: messageDigest(text), deadline } : undefined;
    // Step 3: on disk before any byte reaches the pane (OV-4).
    this.o.step({ step: 'intent', turnId, fp, offset, inputIds, ...(steer ? { steer } : {}), ...(agy ? { agy } : {}), ...(nativeDelivery ? { nativeDelivery } : {}), ...(nativeId !== undefined ? { nativeId } : {}), ...(slash !== undefined ? { slash } : {}) });
    late();
    const busy = Boolean(check?.busy || (working && this.o.turnOpen?.()));
    const d: Delivery = { turnId, inputIds, text, fp, ...(slash !== undefined ? { slash } : {}), offset, found: false, done: false, ...(busy ? { busy: true } : {}) };
    if (steer) d.steer = steer;
    if (agy) d.agy = agy;
    if (nativeDelivery) d.nativeDelivery = nativeDelivery;
    this.delivery = d;
    this.ready = undefined;
    this.staleFp = undefined;
    const ok = await pane.paste(text);
    try {
      this.o.step({ step: 'pasted', turnId });
    } catch (e) {
      // The bytes went out: the turn is refused, and the next input's refusal names our text in the box.
      d.done = true;
      this.staleFp = fp;
      throw coded('input_unavailable', `${e instanceof Error ? e.message : String(e)}: our message may be in the input box of ${pane.where()}, not sent: press Enter there or clear it`);
    }
    void this.deliver(d, pane, ok).catch((e: unknown) => {
      this.o.log?.('error', `input ${turnId}: ${e instanceof Error ? e.stack : String(e)}`);
      if (!d.done && !d.found) this.settle(d, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', `typed into ${pane.where()}; its delivery could not be followed (${e instanceof Error ? e.message : String(e)})`);
    });
  }

  /** Its terminal UI was started with `run` (agents-io launched it): what `applyRun` compares the next runs with. */
  launched(run: Pick<RunSpec, 'model' | 'effort' | 'mode'>): void {
    this.asked = { ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}), mode: run.mode ?? 'default' };
    this.terminalMode = run.mode ?? 'default';
    this.planExitNoticed = false;
  }

  /**
   * A terminal agents-io did not start (a person's, or one resumed by hand), followed while the
   * session's run was `run`: what that terminal runs is taken as it is (nothing typed for it); a
   * model or effort chosen from here after is typed before the next message (`applyRun`).
   */
  followed(run: Pick<RunSpec, 'model' | 'effort'> | undefined): void {
    this.asked = { ...(run?.model ? { model: run.model } : {}), ...(run?.effort ? { effort: run.effort } : {}) };
    this.planExitNoticed = false;
  }

  /**
   * Before a message: what of `run` (model, effort, plan mode) changed since the host last asked is
   * typed into the terminal as its own slash commands (`controls`), each confirmed in its input box
   * and entered as typed input is (OV-4), one at a time. Only a change is typed: the run a terminal
   * agents-io did not launch was followed with is taken as it is (`followed`; one never told, its
   * first run), its mode as the terminal says, else `default`, so nothing is typed because the
   * agent's default differs from what a person runs.
   * Throws as `start` refuses (`agent_blocked`, `input_unavailable`); what was typed stays applied.
   */
  async applyRun(run: Partial<Pick<RunSpec, 'model' | 'effort' | 'mode'>> | undefined): Promise<void> {
    if (!run) return;
    const cmds = this.o.controls;
    const asked = (this.asked ??= { ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}) });
    asked.mode ??= this.terminalMode === 'plan' ? 'plan' : 'default';
    // agy's /model also selects that model's own default effort. Reapply even the
    // same explicit level after switching, and reselect the base ID to clear it.
    const resetAgy = this.kind === 'agy' && asked.effort !== undefined && !run.effort;
    if (run.model && (run.model !== asked.model || resetAgy)) {
      if (cmds?.modelCommand) {
        if (!CONTROL_VALUE_RE.test(run.model)) throw coded('input_unavailable', `invalid model name ${JSON.stringify(run.model)} for terminal command`);
        await this.runControl(cmds.modelCommand(run.model));
      }
      asked.model = run.model;
      if (this.kind === 'agy') delete asked.effort;
    }
    if (run.effort && run.effort !== asked.effort) {
      if (cmds?.effortCommand) {
        if (!CONTROL_VALUE_RE.test(run.effort)) throw coded('input_unavailable', `invalid effort value ${JSON.stringify(run.effort)} for terminal command`);
        await this.runControl(cmds.effortCommand(run.effort));
      }
      asked.effort = run.effort;
    }
    if (run.mode === undefined || run.mode === asked.mode) return;
    if (run.mode === 'plan') {
      // Already there (a person pressed it in the terminal): nothing to type.
      if (cmds?.planEnterCommand && this.terminalMode !== 'plan') await this.runControl(cmds.planEnterCommand);
      asked.mode = 'plan';
      this.planExitNoticed = false;
    } else if (asked.mode === 'plan' && run.mode === 'default') {
      if (cmds?.planExitCommand && this.terminalMode === 'plan') {
        await this.runControl(cmds.planExitCommand);
        asked.mode = 'default';
      } else if (this.terminalMode !== 'plan') {
        asked.mode = 'default';
      } else if (!this.planExitNoticed) {
        this.planExitNoticed = true;
        this.o.emit([ev({ t: 'notice', code: 'other', message: `cannot exit plan mode from here while ${this.o.pane()?.where() ?? 'its terminal'} runs; exit plan mode in its terminal, or close and resume the session` })]);
      }
      if (asked.mode === 'default') this.planExitNoticed = false;
    } else {
      asked.mode = run.mode;
    }
  }

  /** One control command (`applyRun`): the screen check, the paste confirmed in the box, Enter, then its receipt or an empty box. */
  private async runControl(cmd: string): Promise<void> {
    const pane = this.o.pane();
    if (this.closed) throw coded('input_unavailable', `this session has ended; ${cmd} was not typed`);
    if (!pane) {
      this.armReady();
      throw coded('agent_blocked', `could not check its pane right now; ${cmd} was not typed`);
    }
    if (this.busy) throw coded('agent_blocked', `our earlier message is still being delivered to ${pane.where()}`);
    const began = Date.now();
    const check = await this.checkScreen(pane, { interactive: true, began });
    const why = check?.why ?? ((await pane.holds()) ? undefined : `${pane.where()}: it no longer holds the agent this session follows`);
    if (why) {
      this.armReady();
      throw coded('agent_blocked', why);
    }
    const closedNow = () => {
      if (this.closed) throw coded('input_unavailable', `the session closed before ${cmd} ran in ${pane.where()}`);
    };
    closedNow();
    if (Date.now() - began > this.pace.startBudgetMs) {
      this.armReady();
      throw coded('agent_blocked', `${pane.where()}: control command ${cmd} exceeded start budget before pasting`);
    }
    const pasted = await pane.paste(cmd);
    await sleep(delayFor(cmd, this.pace));
    closedNow();
    const raw = await pane.read(SCREEN_LINES);
    const box = raw !== undefined ? this.commandBox(raw, cmd) : undefined;
    if (!pasted || !box || !holdsOurs(box, cmd) || !(await pane.holds())) {
      this.staleFp = fingerprint(cmd);
      throw coded('agent_blocked', `${pane.where()}: control command ${cmd} was not confirmed in the input box`);
    }
    closedNow();
    const c = (this.control = { slash: slashOf(cmd) ?? cmd, sawCommand: false, sawStdout: false });
    const step = Math.min(100, this.pace.readyEveryMs);
    try {
      await pane.enter();
      const enteredAt = Date.now();
      await sleep(Math.min(150, this.pace.readyEveryMs));
      while (!this.closed && Date.now() < enteredAt + 4_000) {
        this.o.drain?.();
        if (c.sawStdout) break;
        const after = await pane.read(SCREEN_LINES);
        const asc = after !== undefined ? readScreen(this.kind, after) : undefined;
        if (asc?.kind === 'idle' && asc.box === '' && (c.sawCommand || Date.now() - enteredAt >= 400)) break;
        await sleep(step);
      }
    } finally {
      this.control = undefined;
    }
  }

  /**
   * Why the pane would not take a paste now (§5.3 step 2), or undefined.
   * When `interactive` is true (called from `start()`), attempts to dismiss a feedback survey and
   * retries transient `unknown` reads within `startBudgetMs`. Background `poll()` passes `interactive: false`.
   */
  private async checkScreen(pane: InputPane, opts: { interactive: boolean; began?: number; working?: boolean }): Promise<{ why?: string; raw?: string; logKind?: 'unknown' | 'feedback'; busy?: boolean } | undefined> {
    return checkPaneIdleEmpty(this.kind, pane, {
      interactive: opts.interactive,
      ...(opts.began !== undefined ? { began: opts.began } : {}),
      ...(opts.working ? { working: true } : {}),
      startBudgetMs: this.pace.startBudgetMs,
      unknownRetries: this.pace.unknownRetries,
      unknownRetryMs: this.pace.unknownRetryMs,
      feedbackDismissMs: this.pace.feedbackDismissMs,
      ...(this.staleFp !== undefined ? { staleFp: this.staleFp } : {}),
      closed: () => this.closed,
    });
  }

  private async blockedWhy(pane: InputPane): Promise<string | undefined> {
    return (await this.checkScreen(pane, { interactive: false }))?.why;
  }

  private commandBox(raw: string, command?: string): Extract<PaneScreen, { kind: 'idle' }> | undefined {
    const sc = readScreen(this.kind, raw);
    if (sc.kind === 'idle') return sc;
    if (this.kind === 'agy' && sc.kind === 'dialog' && sc.nav && command && agyModelCompletion(raw, command))
      return { kind: 'idle', box: command };
    return undefined;
  }

  /** The box `d`'s text may be in and entered from: the idle box; for a message, also a working one where its terminal takes that (IN-11). */
  private boxOf(raw: string, d: Delivery): Extract<PaneScreen, { kind: 'idle' }> | undefined {
    if (d.slash === undefined && (!this.codex || d.steer)) return typeableBox(this.kind, raw);
    return this.commandBox(raw, d.slash ? d.text : undefined);
  }

  /** Steps 5 and 7 (the receipt, step 6, comes from `lineEvents`). */
  private async deliver(d: Delivery, pane: InputPane, pasted: boolean): Promise<void> {
    const text = d.text!;
    await sleep(delayFor(text, this.pace));
    if (d.found || d.done || this.closed) return;
    const tall = pasted && this.kind === 'codex' && !d.steer && terminalCommandOf(text) === undefined && text.split('\n').length >= SCREEN_LINES - 4;
    const status = tall ? await pane.status() : undefined;
    if (d.found || d.done || this.closed) return;
    const raw = await pane.read(tall ? CODEX_PASTE_LINES : SCREEN_LINES);
    if (d.found || d.done || this.closed) return;
    const sc = raw !== undefined ? readScreen(this.kind, raw) : ({ kind: 'unknown' } as const);
    // The box to check: the idle one, or (a terminal that takes input while it works, IN-11) the box under its spinner.
    const box = raw !== undefined ? this.boxOf(raw, d) : undefined;
    if (!pasted) {
      // herdr did not confirm it (a timeout may still land it later): never an Enter on a paste we cannot vouch for.
      this.staleFp = d.fp;
      return this.settle(d, 'blocked', 'failed', 'agent_blocked', `herdr did not confirm the paste into ${pane.where()}; not sent: if our text shows in its input box, press Enter there or clear it`);
    }
    const extended = tall && (status === 'idle' || status === 'done') && sc.kind === 'unknown' && raw !== undefined && exactTallCodexPaste(raw, text);
    if (!extended && (!box || !holdsOurs(box, text))) {
      if (!nativeKind(this.kind) && raw !== undefined && sc.kind === 'unknown') {
        this.o.log?.('info', `refused unknown after paste (${pane.where()}):\n${formatBoundedScreenLog(raw)}`);
      }
      this.staleFp = d.fp;
      const why = sc.kind === 'dialog' ? 'a question showed in its terminal' : sc.kind === 'working' && !box ? 'it started working' : sc.kind === 'unknown' ? 'its screen changed' : 'its input box holds more than our message (someone typing)';
      return this.settle(d, 'blocked', 'failed', 'agent_blocked', `our message was pasted into ${pane.where()} but not sent: ${why}; our text is in its input box: press Enter there or clear it`);
    }
    if (!(await this.enter(d, pane, 1, extended))) return;
    if (d.steer) return;
    if (d.nativeDelivery) return this.awaitPaneReceipt(d);
    if (d.agy) {
      await this.promoteAgy(d, pane);
      return this.awaitPaneReceipt(d);
    }
    if (await this.waitFound(d, this.pace.receiptMs)) return;
    // Step 7: one more Enter only while exactly our text is in the box and no dialog shows.
    const again = extended ? undefined : await pane.read(SCREEN_LINES);
    if (d.found || d.done || this.closed) return;
    const box2 = again !== undefined ? this.boxOf(again, d) : undefined;
    if (box2 && holdsOurs(box2, text)) {
      if (!(await this.enter(d, pane, 2))) return;
      if (await this.waitFound(d, this.pace.secondMs)) return;
    }
    if (d.found || d.done || this.closed) return;
    this.settle(d, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', `typed into ${pane.where()}; its transcript never showed it`);
  }

  /**
   * One Enter (§5.3 steps 5 and 7): only while the pane still holds the bound agent (a pane id now
   * someone else's, or another agent in it, gets nothing), journaled (fsync) before it. False: the
   * delivery ended here (not sent, our text in the box) or meanwhile.
   */
  private async enter(d: Delivery, pane: InputPane, n: number, extended = false): Promise<boolean> {
    const status = d.steer || d.agy || d.nativeDelivery ? await pane.status() : undefined;
    const screen = d.steer || d.agy || d.nativeDelivery ? await pane.read(SCREEN_LINES) : undefined;
    const holds = await pane.holds();
    if (extended && holds && !d.done && !this.closed) this.o.drain?.();
    if (d.found || d.done || this.closed) return false;
    if (extended && (d.interrupted || this.codex?.active)) {
      this.staleFp = d.fp;
      this.settle(d, 'blocked', 'failed', 'agent_blocked', `the terminal input or turn changed in ${pane.where()}; not sent`);
      return false;
    }
    if (!holds) {
      this.settle(d, 'blocked', 'failed', 'agent_blocked', `our message was pasted into ${pane.where()} but not sent: the pane no longer holds the agent this session follows`);
      return false;
    }
    try {
      if (d.steer || d.agy || d.nativeDelivery) {
        this.o.drain?.();
        if (d.done || this.closed) return false;
        const box = screen === undefined ? undefined : this.boxOf(screen, d);
        if (status === 'blocked' || !box || !holdsOurs(box, d.text!)) throw new Error('the working composer or turn changed');
        if (d.nativeDelivery && (!boxHolds(box.box, d.text!) || this.o.nativeTurn?.() !== d.nativeDelivery.turn ||
            readScreen(this.kind, screen!).kind !== 'working')) throw new Error('the terminal left the current turn');
        if (d.steer && (!boxHolds(box.box, d.text!) || !this.codex?.canSubmit(d.steer.turn))) throw new Error('the working composer or turn changed');
        if (d.steer && this.codex?.active && readScreen('codex', screen!).kind !== 'working') throw new Error('the working composer disappeared');
        if (this.o.rolloutOffset) {
          const offset = this.o.rolloutOffset();
          if (offset === undefined || offset < d.offset) throw new Error('the rollout changed');
          d.offset = offset;
        }
      }
      this.o.step({ step: 'entered', turnId: d.turnId, n, ...(d.steer || d.agy || d.nativeDelivery ? { offset: d.offset } : {}) });
      d.entered = true;
    } catch (e) {
      this.staleFp = d.fp;
      this.settle(d, 'blocked', 'failed', 'agent_blocked', `our message was pasted into ${pane.where()} but not sent (${e instanceof Error ? e.message : String(e)}); our text is in its input box: press Enter there or clear it`);
      return false;
    }
    if (d.steer) this.watchSteer(d);
    await pane.enter();
    return true;
  }

  /**
   * Enter submits immediately in one agy configuration and queues in the other. Promote only
   * a fresh, matching queue preview. This follows the live setting, including per-session
   * --settings and /config changes. Never type another copy, even after a lost key response.
   */
  private async promoteAgy(d: Delivery, pane: InputPane): Promise<void> {
    if (!pane.sendQueuedAgy || !d.text) return;
    const over = () => d.done || d.found || this.closed || d !== this.delivery;
    for (const delay of [80, 160, 320, 640]) {
      if (over() || await this.waitFound(d, delay) || over()) return;
      const screen = await pane.read(SCREEN_LINES);
      if (over() || screen === undefined) return;
      if (!agyOffersSendNow(screen, d.text)) continue;
      if (await pane.status() === 'blocked' || over()) return;
      const latest = await pane.read(SCREEN_LINES);
      if (latest === undefined || !agyOffersSendNow(latest, d.text) || !await pane.holds() || over()) return;
      this.o.drain?.();
      if (over()) return;
      this.o.step({ step: 'entered', turnId: d.turnId, n: 2, alternate: true });
      await pane.sendQueuedAgy();
      return;
    }
  }

  /** agy may not append USER_INPUT until the current model step finishes. The preview
   * and "Sending to agent" indicate progress, not a receipt. A restart only watches. */
  private async awaitPaneReceipt(d: Delivery): Promise<void> {
    const delivery = d.agy ?? d.nativeDelivery;
    if (this.closed || d.done || d.found || !delivery) return;
    const provider = d.nativeDelivery ? (this.kind === 'gemini' ? 'Gemini' : 'OpenCode') : 'Antigravity';
    const remaining = Math.min(PANE_STEER_BUDGET_MS, delivery.deadline - Date.now());
    if (remaining > 0 && await this.waitFound(d, remaining)) return;
    if (!this.closed && !d.done && !d.found) this.settle(d, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', provider + ' did not confirm the message; it is not sent again');
  }

  private watchSteer(delivery: Delivery): void {
    const steer = delivery.steer!;
    const remaining = () => Math.max(0, (steer.deadline ?? 0) - Date.now());
    const active = () => !delivery.steerBoundary && this.codex?.active === steer.turn;
    const grace = delivery.text === undefined ? this.pace.resumeMs : this.pace.receiptMs;
    const delay = steer.deadline === undefined ? grace : active() ? remaining() : Math.min(grace, remaining());
    delivery.wake?.();
    const timer = setTimeout(() => {
      if (active() && remaining() > 0) return this.watchSteer(delivery);
      this.settle(delivery, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'the Codex rollout never confirmed the message; it is not sent again');
    }, delay);
    delivery.wake = () => {
      clearTimeout(timer);
      delivery.wake = undefined;
    };
  }

  /** A delivery an earlier process journaled without a result: only its receipt is looked for. */
  private async resumed(d: Delivery, step: InputState['step']): Promise<void> {
    if ((d.nativeDelivery || d.agy) && d.entered) return this.awaitPaneReceipt(d);
    if (d.steer && d.entered) return this.watchSteer(d);
    if (await this.waitFound(d, this.pace.resumeMs)) return;
    if (d.found || d.done || this.closed) return;
    const where = this.o.pane()?.where() ?? 'its terminal';
    const message =
      step === 'pasted'
        ? `the executor restarted while typing into ${where}; our earlier message is still in its input box: press Enter there or clear it`
        : step === 'intent'
          ? `the executor restarted while typing into ${where}; its transcript does not show the message, which may be in its input box (press Enter there or clear it); it is not typed again`
          : `the executor restarted while typing into ${where}; its transcript does not show the message; it is not typed again`;
    this.settle(d, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', message);
  }

  /** A journaled delivery this session cannot follow: its host turn ends now, never typed again. */
  private endResumed(s: InputState, message: string): void {
    const end = ev({ t: 'turn.completed', turnId: s.turnId, status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false, message } }, s.turnId);
    this.o.emit([withRes(end, { step: 'res', turnId: s.turnId, state: 'unconfirmed' })]);
  }

  private waitFound(d: Delivery, ms: number): Promise<boolean> {
    if (d.found) return Promise.resolve(true);
    return new Promise((done) => {
      const timer = setTimeout(() => {
        d.wake = undefined;
        done(d.found);
      }, ms);
      d.wake = () => {
        clearTimeout(timer);
        d.wake = undefined;
        done(d.found);
      };
    });
  }

  /** The delivery ends without a receipt: the host turn ends here, its result journaled with it. */
  private settle(d: Delivery, state: InputResState, status: 'failed' | 'ambiguous', code: string, message: string): void {
    if (d.done) return;
    d.done = true;
    d.wake?.();
    const end = ev({ t: 'turn.completed', turnId: d.turnId, status, error: { code, retryable: false, message } }, d.turnId);
    this.o.emit([withRes(end, { step: 'res', turnId: d.turnId, state })]);
  }

  /**
   * One transcript line's parsed events, with the receipt applied (§5.3 step 6): a native turn that
   * is a host turn carries the host's id (`turn.started` `initiator: "host"` and `nativeTurnId`),
   * followed by `input.consumed`; a slash command's record, its output or its compaction end the
   * host turn. Deterministic for the same line and the same journaled state, so a reopen that reads
   * the line again gives the same events (OV-6). `offset`: the line's byte offset.
   */
  lineEvents(value: unknown, offset: number, parsed: HarnessEvent[]): HarnessEvent[] {
    const d = this.delivery;
    const watching = d !== undefined && !d.done && !d.found && offset >= d.offset && (!(d.steer || d.agy || d.nativeDelivery) || d.entered);
    const il = watching || this.awaitTurn || this.control || this.codex ? this.inputLine(value) : undefined;
    const receipt = this.codex?.read(value, offset, parsed, il);
    if (watching && this.codex && !d.entered && (il || codexOpensTurn(value) || parsed.some(event =>
      event.body.t === 'turn.started' || event.body.t === 'turn.completed' || event.body.t === 'request.opened'
    ))) d.interrupted = true;
    // A control command's receipt (`applyRun`): its record, then its output.
    if (this.control && il?.k === 'command' && il.name === this.control.slash) this.control.sawCommand = true;
    else if (this.control && il?.k === 'stdout') this.control.sawStdout = true;
    for (const e of parsed) if (e.body.t === 'permission.mode') this.terminalMode = e.body.mode;
    const out: HarnessEvent[] = [];
    let res: InputRes | undefined;
    let after: HarnessEvent[] = [];
    if (watching && il) {
      // Typed while it worked (IN-11): its terminal putting the message in its own queue is a receipt too, the first of the lines it writes.
      const text = il.k === 'prompt' || il.k === 'queued' || (il.k === 'enqueued' && (d.busy === true || this.o.turnOpen?.() === true)) ? il.text : undefined;
      const hit = d.nativeDelivery
        ? text !== undefined && il.k === 'prompt' && messageDigest(text) === d.nativeDelivery.digest &&
          (this.kind !== 'gemini' || (value as { steering?: true }).steering === true) &&
          parsed.some(e => e.body.t === 'item.completed' && e.body.item.type === 'user_message' && !e.parentItemId &&
            (e.turnId === d.nativeDelivery!.turn || (this.kind === 'gemini' && parsed.some(p => p.body.t === 'turn.started' && p.turnId === e.turnId))))
        : d.steer
        ? matchesSteer(d.steer, d.offset, receipt)
        : d.slash !== undefined
          ? (il.k === 'command' && il.name === d.slash) || (d.slash === '/compact' && il.k === 'compact')
          : text !== undefined && (d.agy ? messageDigest(text) === d.agy.digest : fingerprint(text).startsWith(d.fp));
      if (hit) {
        d.found = true;
        d.wake?.();
        const opened = parsed.find((e) => e.body.t === 'turn.started');
        if (d.slash !== undefined) {
          // A command: consumed now; the turn it opens, its output or its compaction is the rest of the host turn.
          this.awaitTurn = { host: d.turnId, inputIds: d.inputIds, since: Date.now() };
          out.push(withRes(ev({ t: 'input.consumed', inputIds: d.inputIds, turnId: d.turnId }, d.turnId), { step: 'res', turnId: d.turnId, state: 'accepted' }));
        } else if (il.k === 'prompt' && opened && opened.body.t === 'turn.started') {
          this.map.set(opened.body.turnId, { host: d.turnId, inputIds: d.inputIds, consumed: false });
          res = { step: 'res', turnId: d.turnId, state: 'accepted', nativeTurn: opened.body.turnId };
        } else {
          if (d.steer || d.nativeDelivery) parsed = parsed.filter(event => event.body.t !== 'item.completed' || event.body.item.type !== 'user_message');
          // Taken into a turn already running in the terminal (`queued_command`, the edge of §5.3), or put in the
          // terminal's own queue while it worked (`enqueued`, IN-11): the host turn ends here.
          const running = d.steer?.turn ?? parsed.find(event => event.turnId !== undefined)?.turnId;
          const r: InputRes = { step: 'res', turnId: d.turnId, state: 'done' };
          const terminalHandoff = il.k === 'enqueued' ? 'queued' : 'taken';
          const said = terminalHandoff === 'queued' ? 'queued in the terminal while it worked: the agent takes it at its next step; its answer is there' : `taken into turn ${running ?? 'already running'} in the terminal; its answer is there`;
          after = [
            ev({ t: 'input.consumed', inputIds: d.inputIds, turnId: d.turnId }, d.turnId),
            ev({ t: 'notice', code: 'other', message: said, terminalHandoff }, d.turnId),
            withRes(ev({ t: 'turn.completed', turnId: d.turnId, status: 'completed' }, d.turnId), r),
          ];
        }
        d.done = true;
      }
    }
    if (watching && d.nativeDelivery && !d.done && !d.found) {
      // Gemini can promote a steering hint into the very next provider prompt when an
      // answer completed without another tool step. Only its explicit envelope counts.
      const boundary = parsed.some(e => e.body.t === 'turn.completed' && e.body.turnId === d.nativeDelivery!.turn &&
        (this.kind !== 'gemini' || e.body.status !== 'completed'));
      if (boundary || parsed.some(e => e.body.t === 'turn.started' && e.body.turnId !== d.nativeDelivery!.turn)) {
        this.settle(d, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'the native turn changed without confirming this message; it is not sent again');
      }
    }
    if (watching && d.steer && !d.done && this.codex?.active !== d.steer.turn) {
      if (this.codex?.active) {
        this.settle(d, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'another turn opened without the message; it is not sent again');
      } else if (!d.steerBoundary) {
        d.steerBoundary = true;
        this.watchSteer(d);
      }
    }
    for (const e of parsed) {
      const b = e.body;
      if (b.t === 'turn.started' && !this.map.has(b.turnId)) {
        if (this.first) {
          this.map.set(b.turnId, { host: this.first.host, inputIds: this.first.inputIds, consumed: false });
          // Journaled as a receipt (session-placement §5.6 step 1c): a restarted executor that follows the same process maps it again.
          res ??= { step: 'res', turnId: this.first.host, state: 'accepted', nativeTurn: b.turnId };
          this.first = undefined;
        } else if (this.awaitTurn) {
          this.map.set(b.turnId, { host: this.awaitTurn.host, inputIds: this.awaitTurn.inputIds, consumed: true });
          res = { step: 'res', turnId: this.awaitTurn.host, state: 'accepted', nativeTurn: b.turnId, slash: true };
          this.awaitTurn = undefined;
        }
      }
      const mapped = this.rewrite(e);
      out.push(mapped);
      if (b.t === 'turn.started') {
        const m = this.map.get(b.turnId);
        if (m && !m.consumed) {
          m.consumed = true;
          out.push(ev({ t: 'input.consumed', inputIds: m.inputIds, turnId: m.host }, m.host));
        }
      }
    }
    // A slash command's own end: its output, or the compaction it asked for.
    if (this.awaitTurn && il && (il.k === 'stdout' || il.k === 'compact') && !out.some((e) => e.body.t === 'turn.started')) {
      const a = this.awaitTurn;
      this.awaitTurn = undefined;
      for (let i = 0; i < out.length; i += 1) if (out[i]!.turnId === undefined && out[i]!.body.t !== 'input.consumed') out[i] = { ...out[i]!, turnId: a.host };
      if (il.k === 'stdout' && il.text) out.push(ev({ t: 'text.snapshot', text: il.text, final: true }, a.host));
      out.push(withRes(ev({ t: 'turn.completed', turnId: a.host, status: 'completed' }, a.host), { step: 'res', turnId: a.host, state: 'done' }));
    }
    out.push(...after);
    if (res) {
      // The receipt's result rides on the last event of its line: journaled right after it.
      const i = out.length - 1;
      if (i >= 0) out[i] = withRes(out[i]!, res);
    }
    this.codexReceiptCursorPadding = receipt ? Math.max(0, CODEX_CONSUMED_NOTICE_END_SLOTS - out.length) : 0;
    return out;
  }

  /** An event with the host's turn id where its native turn is a host turn. */
  rewrite(e: HarnessEvent): HarnessEvent {
    const b = e.body as { t: string; turnId?: string };
    const native = e.turnId ?? b.turnId;
    const m = native !== undefined ? this.map.get(native) : undefined;
    if (!m) return e;
    const body = { ...e.body } as Record<string, unknown>;
    if (body.turnId === native) body.turnId = m.host;
    if (body.t === 'turn.started') {
      body.initiator = 'host';
      body.nativeTurnId = native!.startsWith('o:') ? native!.slice(2) : native;
    }
    return { ...e, ...(e.turnId !== undefined ? { turnId: m.host } : {}), body: body as HarnessEvent['body'] };
  }

  /** The agent says it is idle (its registry, or herdr): a slash command that opened no turn and printed nothing ends. */
  idle(): void {
    const a = this.awaitTurn;
    if (!a || Date.now() - a.since < this.pace.slashIdleMs) return;
    this.awaitTurn = undefined;
    this.o.emit([withRes(ev({ t: 'turn.completed', turnId: a.host, status: 'completed' }, a.host), { step: 'res', turnId: a.host, state: 'done' })]);
  }

  /** The agent exited: a delivery without its receipt, and a command still open, end here. */
  exited(where: string): void {
    const d = this.delivery;
    if (d && !d.done && !d.found) this.settle(d, 'unconfirmed', 'ambiguous', 'process_exited', `the agent in ${where} exited before its transcript showed the message`);
    const a = this.awaitTurn;
    this.awaitTurn = undefined;
    if (a) this.o.emit([withRes(ev({ t: 'turn.completed', turnId: a.host, status: 'completed' }, a.host), { step: 'res', turnId: a.host, state: 'done' })]);
    this.close();
  }

  /** The terminal switched or left this conversation: settle any pending delivery and stop typing. */
  cleared(where: string, why: string): void {
    const d = this.delivery;
    if (d && !d.done && !d.found) {
      this.settle(d, 'unconfirmed', 'ambiguous', 'conversation_cleared', `the agent in ${where} ${why} before its transcript showed the message; nothing else will be typed`);
    }
    const a = this.awaitTurn;
    this.awaitTurn = undefined;
    if (a) this.o.emit([withRes(ev({ t: 'turn.completed', turnId: a.host, status: 'completed' }, a.host), { step: 'res', turnId: a.host, state: 'done' })]);
    this.close();
  }

  close(): void {
    this.closed = true;
    this.ready = undefined;
    if (this.delivery?.nativeDelivery && !this.delivery.done) this.settle(this.delivery, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'the session closed before its terminal confirmed the message; it is not sent again');
    if (this.delivery?.agy && !this.delivery.done) this.settle(this.delivery, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'the session closed before Antigravity confirmed the message; it is not sent again');
    if (this.delivery?.steer && !this.delivery.done) this.settle(this.delivery, 'unconfirmed', 'ambiguous', 'delivery_unconfirmed', 'the session closed before Codex confirmed the message; it is not sent again');
    this.delivery?.wake?.();
  }

  /** Watch for the pane to take a paste again (after a refusal): `poll` says `session.state idle` then. */
  armReady(): void {
    const now = Date.now();
    this.ready = { since: now, until: now + this.pace.readyForMs, next: now + this.pace.readyEveryMs, last: 0, said: 0 };
  }

  /**
   * The readiness watch (call it from the session's loop; it never waits there: the read runs on
   * its own, one at a time): `session.state idle` once a paste would be taken. Every `readyEveryMs`
   * for the first ten of them, then five times as far apart (two herdr calls a read).
   */
  poll(): Promise<void> {
    const r = this.ready;
    const now = Date.now();
    if (!r || now < r.next || this.closed || this.polling) return Promise.resolve();
    if (now > r.until) {
      this.ready = undefined;
      return Promise.resolve();
    }
    const every = this.pace.readyEveryMs;
    r.next = now + (now - r.since < 10 * every ? every : 5 * every);
    const pane = this.o.pane();
    if (!pane || (this.delivery && !this.delivery.done)) return Promise.resolve();
    this.polling = true;
    void this.blockedWhy(pane)
      .then((why) => {
        if (why !== undefined || this.closed || this.ready !== r || now - r.last < this.pace.readyRepeatMs) return;
        r.last = now;
        r.said += 1;
        if (r.said >= 3) this.ready = undefined;
        this.o.emit([ev({ t: 'session.state', state: 'idle' }, undefined, { level: 'debug' })]);
      })
      .catch((e: unknown) => this.o.log?.('debug', `readiness: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => (this.polling = false));
    return Promise.resolve();
  }
}
