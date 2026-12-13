import type { HerdrStatus } from './herdr.js';
import { holdsPid, type PaneHerdr, type PaneServer } from '../pane/herdr.js';

/*
 * The pane an input is typed into (docs/design/observe-only §2.2 `observe/pane.ts`, increment 4):
 * herdr first, over the executor's own herdr client (OV-9): the screen (`pane read`), herdr's state
 * of the agent there (`agent list`), the paste (`pane send-text`, wrapped in bracketed-paste marks
 * here, since herdr's `send-text` is literal and Claude Code turns bracketed paste on) and Enter
 * (`pane send-keys … enter`); for cards and stop (increment 5) one key at a time (`key`: Escape, an
 * arrow, Enter). tmux comes later. Nothing here decides whether to type or press: `input.ts` and
 * `cards.ts` do.
 */

/** The keys a card or a stop presses (herdr's names, `PANE_KEYS`): one per call. */
export type PaneKey = 'enter' | 'escape' | 'up' | 'down' | 'left' | 'right' | 'shift-left' | 'shift-right' | 'paste';

export interface InputPane {
  /** `herdr w1:p3`, for messages. */
  where(): string;
  /** The visible screen's last lines; undefined when the multiplexer did not answer. */
  read(lines: number): Promise<string | undefined>;
  /** The multiplexer's state of the agent in the pane (herdr's `agent_status`); undefined when it detected none or did not answer. */
  status(): Promise<HerdrStatus | undefined>;
  /** The text as one bracketed paste. False: the multiplexer refused it (its bytes may or may not have reached the pane). */
  paste(text: string): Promise<boolean>;
  /** One Enter. */
  enter(): Promise<boolean>;
  /** agy's Alt+M action on a queue preview. Fixed bytes, never text read from a screen. */
  sendQueuedAgy?(): Promise<boolean>;
  /** One key (a card's arrow or Enter, a deny's or a stop's Escape). */
  key(k: PaneKey): Promise<boolean>;
  /** Dismiss a CLI feedback survey by sending literal `'0'` (Skip) without widening `PANE_KEYS`. */
  dismissFeedback?(): Promise<boolean>;
  /**
   * The pane still holds the agent the session bound (PL-9, OV-4: keys go only into the pane it
   * bound): asked right before the paste and before each Enter, since the pane id the session
   * knows is up to one scan old (an agent that exited and another started there, a moved pane
   * whose old id now names another). False also when it cannot tell (herdr did not answer).
   */
  holds(): Promise<boolean>;
}

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

/** Who the pane must still hold: the agent's process, and the terminal herdr gave that pane (when it gave one). */
export interface PaneHolder {
  alive: () => boolean;
  terminal?: () => string | undefined;
  /**
   * The process's pid, asked of the pane itself (`pane process-info`, session-placement §5.6 step
   * 1c): a terminal id herdr reuses after a restart, or a pane followed without one, is not taken
   * at face value. `lost`: the pane did not show it (the owner looks for its pane again).
   */
  pid?: () => number | undefined;
  lost?: () => void;
  /** Optional workspace and tab labels for human-readable `where()` formatting. */
  place?: () => { workspaceLabel?: string; tabLabel?: string } | undefined;
}

/**
 * A herdr pane: `server` by its name (looked up at each use: `session list` says whether it is the
 * default one), `pane()` its id now (a moved pane has a new one), `holder` what it must still hold.
 */
export function herdrPane(herdr: PaneHerdr, server: string | PaneServer, pane: () => string, holder: PaneHolder): InputPane {
  let known: PaneServer | undefined = typeof server === 'string' ? undefined : server;
  const name = typeof server === 'string' ? server : server.name;
  const srv = async (): Promise<PaneServer | undefined> => {
    if (known) return known;
    const c = await herdr.check(name);
    if (c.ok) known = c.server;
    return c.ok ? c.server : undefined;
  };
  return {
    where: () => {
      const p = holder.place?.();
      const labels = [p?.workspaceLabel, p?.tabLabel].filter(Boolean).join(' › ');
      return `herdr ${name === 'default' ? '' : `${name} `}${pane()}${labels ? ` (${labels})` : ''}`;
    },
    read: async (lines) => {
      const s = await srv();
      return s ? herdr.read(s, pane(), lines) : undefined;
    },
    status: async () => {
      const s = await srv();
      return s ? herdr.agentStatus(s, pane()) : undefined;
    },
    paste: async (text) => {
      const s = await srv();
      return s ? herdr.sendText(s, pane(), `${PASTE_START}${text}${PASTE_END}`) : false;
    },
    enter: async () => {
      const s = await srv();
      return s ? herdr.sendKeys(s, pane(), ['enter']) : false;
    },
    sendQueuedAgy: async () => {
      const s = await srv();
      return s ? herdr.sendText(s, pane(), '\x1bm') : false;
    },
    key: async (k) => {
      const s = await srv();
      if (k === 'left' || k === 'right') return s ? herdr.sendText(s, pane(), k === 'left' ? '\x1b[D' : '\x1b[C') : false;
      if (k === 'shift-left' || k === 'shift-right') return s ? herdr.sendText(s, pane(), k === 'shift-left' ? '\x1b[1;2D' : '\x1b[1;2C') : false;
      if (k === 'paste') return false;
      return s ? herdr.sendKeys(s, pane(), [k]) : false;
    },
    dismissFeedback: async () => {
      const s = await srv();
      return s ? herdr.sendText(s, pane(), '0') : false;
    },
    holds: async () => {
      if (!holder.alive()) return false;
      const terminal = holder.terminal?.();
      const pid = holder.pid?.();
      if (terminal === undefined && pid === undefined) return true;
      const s = await srv();
      if (s === undefined) return false;
      // `pane list`: the terminal is still under this pane id (not moved, the id not someone else's now).
      if (terminal !== undefined && (await herdr.paneOfTerminal(s, terminal)) !== pane()) return false;
      if (pid === undefined) return true;
      // `pane process-info`: the pane shows the process (its shell or its foreground).
      const info = await herdr.processInfo(s, pane());
      if (info && holdsPid(info, pid)) return true;
      if (info) holder.lost?.();
      return false;
    },
  };
}
