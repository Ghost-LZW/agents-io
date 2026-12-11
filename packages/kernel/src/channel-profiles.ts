import type { ChannelAccountProfile, ChannelAdapter, ChannelProfile } from '@agents-io/protocol';

/*
 * Who each channel account is on its platform (`ChannelAdapter.profile`): a Lark bot's app name, avatar and open_id,
 * the person an account is signed in as. Read once a channel started and again every `intervalMs`; the last answer is
 * kept (in the records, so a restart shows it at once) and a failed or empty read keeps it. Only shown: no routing or
 * identity decision reads it, so a stale or missing profile costs a name on a screen, nothing else.
 */

/** Where the last answers are kept: the records' flags. */
export interface ProfileStore {
  flag(name: string): string | undefined;
  flagsWith(prefix: string): { name: string; value: string }[];
  setFlag(name: string, value: string | undefined): void;
}

export interface ChannelProfilesOptions {
  store: ProfileStore;
  log(level: 'debug' | 'info' | 'warn', msg: string): void;
  /** Between two reads of one account (default ten minutes, each account offset a little so they do not read at once). */
  intervalMs?: number;
  /** One read gives up after this long (default 20 s). */
  timeoutMs?: number;
  now?: () => number;
}

export const PROFILE_REFRESH_MS = 10 * 60_000;
const PROFILE_TIMEOUT_MS = 20_000;
const PROFILE_RETRY_MS = 30_000;
const FLAG_PREFIX = 'channel.profile:';
const MAX_FIELD = 2048;

const flagOf = (channel: string, account: string) => `${FLAG_PREFIX}${channel}\0${account}`;

/** A field as kept: a non-empty string of bounded length, else nothing. */
function field(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s && s.length <= MAX_FIELD ? s : undefined;
}

/** What of an answer is kept: its known fields, checked; undefined when none is there. An avatar must be http(s). */
export function cleanProfile(raw: unknown): ChannelProfile | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const displayName = field(o.displayName);
  const avatar = field(o.avatarUrl);
  const avatarUrl = avatar && /^https?:\/\//i.test(avatar) ? avatar : undefined;
  const userId = field(o.userId);
  if (!displayName && !avatarUrl && !userId) return undefined;
  return { ...(displayName ? { displayName } : {}), ...(avatarUrl ? { avatarUrl } : {}), ...(userId ? { userId } : {}) };
}

/** Spreads the accounts' reads over a fifth of the interval, by their names. */
function offset(key: string, intervalMs: number): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h % Math.max(1, Math.floor(intervalMs / 5));
}

export class ChannelProfiles {
  private readonly known = new Map<string, ChannelAccountProfile>();
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly o: ChannelProfilesOptions) {
    this.intervalMs = o.intervalMs ?? PROFILE_REFRESH_MS;
    this.timeoutMs = o.timeoutMs ?? PROFILE_TIMEOUT_MS;
    this.now = o.now ?? Date.now;
    for (const { name, value } of o.store.flagsWith(FLAG_PREFIX)) {
      try {
        const p = JSON.parse(value) as ChannelAccountProfile;
        const clean = cleanProfile(p);
        if (clean && typeof p.channel === 'string' && typeof p.account === 'string') this.known.set(name, { channel: p.channel, account: p.account, at: Number(p.at) || 0, ...clean });
      } catch {
        // a kept answer that does not parse is read again
      }
    }
  }

  /** The last answer for an account, if one came. */
  get(channel: string, account: string): ChannelAccountProfile | undefined {
    return this.known.get(flagOf(channel, account));
  }

  /** The answers for the accounts named (each once, in order), or for every account when none is named. */
  list(keys?: readonly { channel: string; account?: string }[]): ChannelAccountProfile[] {
    if (!keys) return [...this.known.values()];
    const out: ChannelAccountProfile[] = [];
    const seen = new Set<string>();
    for (const k of keys) {
      const hits = k.account !== undefined ? [this.get(k.channel, k.account)] : [...this.known.values()].filter((p) => p.channel === k.channel);
      for (const p of hits) {
        if (!p) continue;
        const f = flagOf(p.channel, p.account);
        if (seen.has(f)) continue;
        seen.add(f);
        out.push(p);
      }
    }
    return out;
  }

  /** Reads an account's profile now. True when an answer came (kept if it said anything). Never throws. */
  async refresh(adapter: ChannelAdapter, account: string): Promise<boolean> {
    if (!adapter.profile) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        adapter.profile(account),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${this.timeoutMs} ms`)), this.timeoutMs);
          timer.unref?.();
        }),
      ]);
      const clean = cleanProfile(raw);
      if (!clean) return true;
      const flag = flagOf(adapter.id, account);
      const old = this.known.get(flag);
      const next: ChannelAccountProfile = { channel: adapter.id, account, at: this.now(), ...clean };
      this.known.set(flag, next);
      const same = old && old.displayName === next.displayName && old.avatarUrl === next.avatarUrl && old.userId === next.userId;
      if (!same) {
        this.o.store.setFlag(flag, JSON.stringify(next));
        this.o.log('info', `channel ${adapter.id} (${account}) is ${next.displayName ?? next.userId ?? '?'} on its platform${old?.displayName && old.displayName !== next.displayName ? ` (was ${old.displayName})` : ''}`);
      }
      return true;
    } catch (err) {
      this.o.log('debug', `channel ${adapter.id} (${account}) profile not read, keeping the last: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Reads an account's profile now and every interval until `signal` aborts. Does nothing for a channel without `profile`. */
  follow(adapter: ChannelAdapter, account: string, signal: AbortSignal): void {
    if (!adapter.profile || signal.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failed = 0;
    const every = this.intervalMs + offset(`${adapter.id}\0${account}`, this.intervalMs);
    const run = () => {
      timer = undefined;
      void this.refresh(adapter, account).then((ok) => {
        if (signal.aborted) return;
        // A channel still connecting (a bridge before its hello) is asked again soon, then less often.
        failed = ok ? 0 : failed + 1;
        timer = setTimeout(run, ok ? every : Math.min(every, PROFILE_RETRY_MS * 2 ** (failed - 1)));
        timer.unref?.();
      });
    };
    signal.addEventListener('abort', () => timer && clearTimeout(timer), { once: true });
    run();
  }
}
