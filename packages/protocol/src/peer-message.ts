/*
 * A message another agent sent, as it reaches an agent's conversation: the sender's name and the
 * words it sent, without the wrapper the harness or agents-io put around them (ItemSummary.from).
 * Plain, no TypeBox.
 *
 * agents-io's own shapes, each as its producer writes it (a harness's own wrapper around a message,
 * one session's to another, is read by that harness's parser, which hands its words to `peerBodyOf`):
 * - agents-io's own stamp on a message it carries between terminal sessions (native-dispatch,
 *   `stampOutboundPeerMessage`): `[agents-io peer message | from=<sender> | hop=… | …]` then the words.
 * - agents-io's wake of a hosted session (`formatListenSystemInput`): `[agents-io wake: N items (…)]`,
 *   one `- [NOTICE (tell, …)] from=<sender>: <line>` per item, its body as `  | ` lines.
 * - agents-io's wake line typed into a terminal (`formatListenLine`): `[aio notice] from <sender>:
 *   "<line>" — run aio listen --once [--item <id>]`.
 */

/** A message from another agent: who (as the message names it) and what. */
export interface PeerMessage {
  /** The sender's name as the message gives it (agents-io's `from=`, or the name the harness's wrapper gives). */
  name?: string;
  /** The words sent, without the wrapper. */
  body: string;
}

/** The longest sender name kept. */
const NAME_MAX = 120;

const STAMP = /^\[agents-io peer message \| ([^\]\n]*)\][ \t]*\r?\n?([\s\S]*)$/;
const WAKE_HEAD = /^\[agents-io wake: \d+ items? \([^\n]*\)\]$/;
const WAKE_ITEM = /^- \[(?:NOTICE|REQUEST) \((\w[\w.-]*)[^\]]*\)\] from=(.*?): (.*)$/;
const PANE_LINE = /^\[aio (?:notice|request)\] (?:from (.+?)|\d+ items \(latest from (.+?)\)): "([\s\S]*)" — run aio listen --once(?: --item [\w.:-]+)?(?: --json)?$/; // `--json`: lines typed before the id
/** The listen items that are a message from an agent (not a timer, a session's end, a rule's request). */
const LETTER_KINDS = new Set(['tell', 'ask', 'answer', 'mail']);

const nameOf = (raw: string | undefined): string | undefined => {
  const n = raw?.replace(/\s+/g, ' ').trim();
  if (!n) return undefined;
  return n.length > NAME_MAX ? `${n.slice(0, NAME_MAX - 1)}…` : n;
};

/** The sender and words of agents-io's stamp (`[agents-io peer message | from=… | …]`), else undefined. */
function stamped(text: string): PeerMessage | undefined {
  const m = STAMP.exec(text);
  if (!m) return undefined;
  const from = m[1]!
    .split('|')
    .map((p) => p.trim())
    .find((p) => p.startsWith('from='));
  const name = nameOf(from?.slice('from='.length));
  return { ...(name ? { name } : {}), body: m[2]!.trim() };
}

/** The items of agents-io's wake (`[agents-io wake: …]`) when every one is a message from an agent. */
function wake(text: string): PeerMessage | undefined {
  const lines = text.split(/\r?\n/);
  if (!WAKE_HEAD.test(lines[0] ?? '')) return undefined;
  const items: { name?: string; line: string; body: string[] }[] = [];
  for (const l of lines.slice(1)) {
    const m = WAKE_ITEM.exec(l);
    if (m) {
      if (!LETTER_KINDS.has(m[1]!)) return undefined;
      const name = nameOf(m[2]);
      items.push({ ...(name ? { name } : {}), line: m[3]!.trim(), body: [] });
      continue;
    }
    const last = items[items.length - 1];
    if (!last) return undefined;
    if (l.startsWith('  | ')) last.body.push(l.slice(4));
    else if (l === '  |') last.body.push('');
    // A child line (`  child: …`) says which session it was about: not the message's words.
  }
  if (!items.length) return undefined;
  const one = (i: (typeof items)[number]) => (i.body.length ? i.body.join('\n').trim() : i.line);
  const names = new Set(items.map((i) => i.name));
  if (names.size === 1) {
    const name = items[0]!.name;
    return { ...(name ? { name } : {}), body: items.map(one).join('\n\n') };
  }
  // From several agents: each says who.
  return { body: items.map((i) => `${i.name ?? '?'}: ${one(i)}`).join('\n\n') };
}

/**
 * The message from another agent a text is, in any of the shapes above; undefined for any other
 * text (a person's prompt, a timer's wake, a system prompt).
 */
export function peerMessageOf(text: string | undefined): PeerMessage | undefined {
  if (!text) return undefined;
  const t = text.trim();
  const stamp = stamped(t);
  if (stamp) return stamp;
  const woke = wake(t);
  if (woke) return woke;
  const pane = PANE_LINE.exec(t);
  if (pane) {
    const name = nameOf(pane[1] ?? pane[2]);
    return { ...(name ? { name } : {}), body: pane[3]!.trim() };
  }
  return undefined;
}

/**
 * A body already taken out of its wrapper by the harness (the words and the name it gives): the same
 * message, with agents-io's stamp read when it carries one (the stamp's sender wins: the relay session
 * that delivered it is not the sender).
 */
export function peerBodyOf(body: string, name: string | undefined): PeerMessage {
  const inner = stamped(body.trim());
  if (inner) return inner;
  const n = nameOf(name);
  return { ...(n ? { name: n } : {}), body: body.trim() };
}
