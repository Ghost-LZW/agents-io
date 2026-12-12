import { randomBytes } from 'node:crypto';
import type { KernelDatabase } from '@agents-io/protocol';
import type { MailboxSettings } from './channel.js';
import { base32, mintChain, mintLetterId } from './ids.js';
import type { MailboxStore, PalRow } from './store.js';
import { LIMITS, submission, WireError, type Card, type Group, type GroupEvent, type Member, type Post, type Submission } from './wire.js';

interface RecordState {
  group: Group;
  revision: number;
  invitations: Record<string, number>;
  state: 'invited' | 'joining' | 'active' | 'left';
}

export type Invitation = { type: 'group.invite'; group: string; name: string; home: string };
export type GroupNotice = Invitation | { type: 'post'; post: Post } | { type: 'group'; group: Group };

function member(card: Card, home: string, roster: Member[]): Member {
  const base = card.name.trim().replace(/\s+/g, '-') || card.id;
  let name = base;
  for (let suffix = 2; roster.some(entry => entry.name === name); suffix++) {
    const tail = `-${suffix}`;
    name = base.slice(0, LIMITS.name - tail.length) + tail;
  }
  return { id: card.id, daemon: card.id, name, kind: 'person', addedBy: home };
}

function denied(): never {
  throw new WireError(403, 'not_member', 'not a member of this group');
}

export class Groups {
  private readonly queries;

  constructor(
    private readonly db: KernelDatabase,
    private readonly store: MailboxStore,
    private readonly bounds: MailboxSettings['outbox'],
    private readonly me: () => Card,
    private readonly now: () => number,
    private readonly wake: (pal: string) => void,
    private readonly notify: (notice: GroupNotice) => void,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS module_mailbox_groups (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS module_mailbox_posts (
        thread TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (thread, id), UNIQUE (thread, seq));
    `);
    this.queries = {
      get: db.prepare('SELECT data FROM module_mailbox_groups WHERE id = ?'),
      all: db.prepare('SELECT data FROM module_mailbox_groups'),
      save: db.prepare('INSERT INTO module_mailbox_groups VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
      find: db.prepare('SELECT data FROM module_mailbox_posts WHERE thread = ? AND id = ?'),
      history: db.prepare('SELECT data FROM module_mailbox_posts WHERE thread = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
      append: db.prepare('INSERT INTO module_mailbox_posts VALUES (?, ?, ?, ?, ?)'),
      prune: db.prepare('DELETE FROM module_mailbox_posts WHERE at < ?'),
      purge: db.prepare(`DELETE FROM module_mailbox_outbox WHERE pal = ? AND json_extract(event, '$.type') = 'group' AND json_extract(event, '$.group') = ?`),
    };
  }

  prune(before: number): void {
    this.queries.prune.run(before);
  }

  private records(): RecordState[] {
    return (this.queries.all.all() as { data: string }[]).map(row => JSON.parse(row.data));
  }

  private get(id: string): RecordState | undefined {
    const row = this.queries.get.get(id) as { data: string } | undefined;
    return row && JSON.parse(row.data);
  }

  private active(id: string): RecordState {
    const record = this.get(id);
    if (record?.state !== 'active') denied();
    return record;
  }

  private pal(daemon: string): PalRow {
    const pal = this.store.palsByMailbox(daemon).find(entry => entry.state === 'approved');
    if (!pal) throw new WireError(400, 'not_approved', 'an approved pal is required');
    return pal;
  }

  private commit(record: RecordState, deliveries: [string, GroupEvent][], post?: Post, purge?: string): void {
    const { group } = record;
    const at = this.now();
    this.db.exec('SAVEPOINT mailbox_group');
    try {
      if (purge) this.queries.purge.run(purge, group.id);
      if (post) this.queries.append.run(`group:${group.id}`, post.id, post.seq, JSON.stringify(post), at);
      this.queries.save.run(group.id, JSON.stringify(record));
      for (const [pal, event] of deliveries) {
        if (Buffer.byteLength(JSON.stringify(event)) > LIMITS.event - 64) throw new WireError(413, 'too_large', 'group event too large');
        this.store.enqueue(pal, event, at);
        if (event.action === 'post' || event.action === 'submit' || event.action === 'invite') {
          const mine = this.store.outboxSize(pal);
          const all = this.store.outboxSize();
          const { perPal, total } = this.bounds;
          if (mine.events > perPal.events || mine.bytes > perPal.bytes || all.events > total.events || all.bytes > total.bytes)
            throw new WireError(503, 'queue_full', 'group outbox full; try later');
        }
      }
      this.db.exec('RELEASE mailbox_group');
    } catch (error) {
      this.db.exec('ROLLBACK TO mailbox_group; RELEASE mailbox_group');
      throw error;
    }
    for (const [pal] of deliveries) this.wake(pal);
    if (post) this.notify({ type: 'post', post });
    else if (record.state === 'invited') this.notify(this.inviteView(group));
    else this.notify({ type: 'group', group });
  }

  private inviteView(group: Group): Invitation {
    return { type: 'group.invite', group: group.id, home: group.home, name: group.name };
  }

  list(): { groups: Group[]; invites: Invitation[] } {
    const records = this.records();
    return {
      groups: records.filter(record => record.state === 'active').map(record => record.group),
      invites: records.filter(record => record.state === 'invited').map(record => this.inviteView(record.group)),
    };
  }

  create(name: string): { group: Group } {
    const home = this.me();
    if (!home.id || !name.trim() || name.length > LIMITS.name) throw new WireError(400, 'invalid', `group name: 1–${LIMITS.name} characters`);
    const group = { id: `g_${base32(randomBytes(10))}`, name: name.trim(), home: home.id, members: [member(home, home.id, [])], seq: 0 };
    this.commit({ group, revision: 0, invitations: {}, state: 'active' }, []);
    return { group };
  }

  add(id: string, palId: string): { group: Group } {
    const record = this.active(id);
    const { group } = record;
    if (group.home !== this.me().id) denied();
    const pal = this.store.pal(palId);
    if (pal?.state !== 'approved') throw new WireError(400, 'not_approved', 'invite an approved pal');
    if (!group.members.some(entry => entry.id === pal.mailboxId)) {
      const invitation = ++record.revision;
      record.invitations[pal.mailboxId] = invitation;
      this.commit(record, [[pal.id, { type: 'group', action: 'invite', group: id, invitation, name: group.name }]]);
    }
    return { group };
  }

  join(id: string): { joining: true } {
    const record = this.get(id);
    if (record?.state !== 'invited') denied();
    record.state = 'joining';
    this.commit(record, [[this.pal(record.group.home).id, { type: 'group', action: 'join', group: id, invitation: record.invitations[this.me().id]! }]]);
    return { joining: true };
  }

  leave(id: string): { left: true } {
    const record = this.get(id);
    if (!record || record.state === 'left') denied();
    const { group } = record;
    if (group.home === this.me().id) throw new WireError(400, 'home', 'the home cannot leave its group');
    const pal = this.pal(group.home);
    record.state = 'left';
    this.commit(record, [[pal.id, { type: 'group', action: 'leave', group: id, invitation: record.invitations[this.me().id]! }]], undefined, pal.id);
    return { left: true };
  }

  private roster(record: RecordState, removed?: PalRow): void {
    const { group, invitations } = record;
    const revision = ++record.revision;
    const deliveries: [string, GroupEvent][] = [];
    if (removed) {
      group.members = group.members.filter(entry => entry.id !== removed.mailboxId);
      if (removed.state === 'approved') deliveries.push([removed.id, { type: 'group', action: 'removed', group: group.id, invitation: invitations[removed.mailboxId]! }]);
      delete invitations[removed.mailboxId];
    }
    for (const entry of group.members) {
      if (entry.id === group.home) continue;
      deliveries.push([this.pal(entry.id).id, { type: 'group', action: 'roster', group: group.id, invitation: invitations[entry.id]!, revision, members: group.members, last: group.seq }]);
    }
    this.commit(record, deliveries, undefined, removed?.id);
  }

  remove(id: string, palId: string): { group: Group } {
    const record = this.active(id);
    const pal = this.store.pal(palId);
    if (record.group.home !== this.me().id || !pal || !record.invitations[pal.mailboxId]) denied();
    this.roster(record, pal);
    return { group: record.group };
  }

  unpair(pal: PalRow): void {
    for (const record of this.records()) {
      if (record.group.home === pal.mailboxId && record.state !== 'left') {
        record.state = 'left';
        this.commit(record, [], undefined, pal.id);
      } else if (record.group.home === this.me().id && record.invitations[pal.mailboxId]) {
        this.roster(record, { ...pal, state: 'removed' });
      }
    }
  }

  history(id: string, before = Number.MAX_SAFE_INTEGER, limit = 100): { posts: Post[] } {
    this.active(id);
    const rows = this.queries.history.all(`group:${id}`, before, Math.max(1, Math.min(500, Math.floor(limit)))) as { data: string }[];
    return { posts: rows.reverse().map(row => JSON.parse(row.data)) };
  }

  private find(post: Submission): Post | undefined {
    const row = this.queries.find.get(`group:${post.group}`, post.id) as { data: string } | undefined;
    return row && JSON.parse(row.data);
  }

  post(id: string, input: Record<string, unknown>): { post: Post } | { queued: true; id: string } {
    const record = this.active(id);
    const { group } = record;
    const draft = submission(id, { ...input, id: input.id ?? mintLetterId(), mentions: input.mentions ?? [] });
    const mine = this.me().id;
    if (group.home === mine) return this.stamp(record, mine, draft);
    const prior = this.find(draft);
    if (prior?.author.person === mine) return { post: prior };
    this.commit(record, [[this.pal(group.home).id, { type: 'group', action: 'submit', group: id, invitation: record.invitations[mine]!, post: draft }]]);
    return { queued: true, id: draft.id };
  }

  private stamp(record: RecordState, sender: string, draft: Submission): { post: Post } {
    const { group, invitations } = record;
    const members = new Set(group.members.map(entry => entry.id));
    if (!members.has(sender)) denied();
    const prior = this.find(draft);
    if (prior) {
      if (prior.author.person !== sender) throw new WireError(400, 'duplicate', 'post id taken');
      return { post: prior };
    }
    if (!draft.mentions.every(person => members.has(person))) throw new WireError(400, 'bad_post', 'mention group members only');
    const post: Post = { ...draft, seq: ++group.seq, author: { person: sender }, hop: 1, chain: mintChain(), sentAt: this.now() };
    const deliveries: [string, GroupEvent][] = [];
    for (const person of members) {
      if (person !== group.home) deliveries.push([this.pal(person).id, { type: 'group', action: 'post', group: group.id, invitation: invitations[person]!, post }]);
    }
    this.commit(record, deliveries, post);
    return { post };
  }

  receive(pal: PalRow, event: GroupEvent): { ok: true } | { post: Post } {
    const record = this.get(event.group);
    const sender = pal.mailboxId;
    const mine = this.me().id;
    const { action, invitation } = event;
    if (action === 'invite') {
      if (record && record.group.home !== sender) denied();
      if (!record || (record.state !== 'active' && invitation > record.invitations[mine]!)) {
        const group = { id: event.group, home: sender, name: event.name, seq: 0, members: [] };
        this.commit({ group, invitations: { [mine]: invitation }, revision: 0, state: 'invited' }, []);
      }
      return { ok: true };
    }
    if (!record) denied();
    const { group, invitations } = record;
    if (group.home === mine) {
      if (invitations[sender] !== invitation) denied();
      if (action === 'submit') return this.stamp(record, sender, event.post);
      if (action === 'leave') this.roster(record, pal);
      else if (action === 'join') {
        if (!group.members.some(entry => entry.id === sender)) {
          group.members.push(member({ ...pal, id: sender }, mine, group.members));
          this.roster(record);
        }
      } else denied();
    } else {
      if (sender !== group.home || invitation !== invitations[mine] || record.state === 'left') denied();
      if (action === 'removed') {
        record.state = 'left';
        this.commit(record, [], undefined, pal.id);
      } else if (action === 'roster' && record.state !== 'invited') {
        if (![mine, sender].every(person => event.members.some(entry => entry.id === person))) denied();
        if (event.revision > record.revision) {
          record.state = 'active';
          record.revision = event.revision;
          group.members = event.members;
          group.seq = Math.max(group.seq, event.last);
          this.commit(record, []);
        }
      } else if (action === 'post' && record.state === 'active') {
        if (!this.find(event.post)) {
          group.seq = Math.max(group.seq, event.post.seq);
          this.commit(record, [], event.post);
        }
      } else denied();
    }
    return { ok: true };
  }
}
