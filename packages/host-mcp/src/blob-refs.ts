import { mediaBlocks, type SessionEvent } from '@agents-io/protocol';

/** Name of the `native` session event recording one output-tool message (`OutputRecord` in tools.ts). */
export const OUTPUT_EVENT = 'agents-io.output';

/** Session log events read at a time while catching up on the blob refs a session saw (SE-7). */
const SEEN_PAGE = 256;

/** What the refs are read from: a session log's floor, head and pages. */
export interface BlobRefsLog {
  floor(sessionKey: string): number;
  head(sessionKey: string): number;
  read(sessionKey: string, fromSeq: number, limit?: number): SessionEvent[];
}

interface Seen {
  floor: number;
  head: number;
  refs: Map<string, string | undefined>;
}

/**
 * SE-7 (and SE-8, a module's scoped read): the blob refs one session's log shows it saw, each with the
 * name it carried last. A ref counts when it is on an `image` / `file` / `audio` block of an input the
 * log admitted (context and handed-over inputs included), or on an attachment the session sent (the
 * output tools' own record, `participants`: a harness's native event under the same name is written
 * `operators` or `internal`, so it does not count). Read once and from then on only what the log
 * gained, a page at a time: a long-lived session's log is long, and a ref it never saw would otherwise
 * read all of it on every call. A later event's name replaces an earlier one's (the newest wins); a
 * floor that moved means trimmed history, so what is left is read again.
 */
export class SessionBlobRefs {
  private readonly seen = new Map<string, Seen>();

  constructor(private readonly log: () => BlobRefsLog) {}

  /** The name the session last saw `ref` under (`name` absent: it carried none), or undefined: never seen. */
  saw(sessionKey: string, ref: string): { name?: string } | undefined {
    const refs = this.refs(sessionKey);
    if (!refs.has(ref)) return undefined;
    const name = refs.get(ref);
    return name ? { name } : {};
  }

  private refs(sessionKey: string): Map<string, string | undefined> {
    const log = this.log();
    const floor = log.floor(sessionKey);
    let s = this.seen.get(sessionKey);
    if (!s || s.floor !== floor) this.seen.set(sessionKey, (s = { floor, head: floor, refs: new Map() }));
    const head = log.head(sessionKey);
    while (s.head < head) {
      const page = log.read(sessionKey, s.head, SEEN_PAGE);
      if (!page.length) break;
      for (const e of page) {
        const body = e.body;
        const found =
          body.t === 'input.admitted'
            ? mediaBlocks(body.input?.content)
            : body.t === 'native' && body.name === OUTPUT_EVENT && e.visibility === 'participants'
              ? (((e.native as { msg?: { attachments?: { ref: string; name?: string }[] } } | undefined)?.msg?.attachments ?? []) as { ref: string; name?: string }[])
              : [];
        // Backwards, so that within one event the first block's name stands, as for a turn's inputs.
        for (const a of [...found].reverse()) s.refs.set(a.ref, a.name);
      }
      s.head = page[page.length - 1]!.seq;
    }
    return s.refs;
  }
}
