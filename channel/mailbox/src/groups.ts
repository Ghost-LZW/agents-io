import { GroupFiles, PART } from './group-files.js';
import { randomBytes } from 'node:crypto';
import type { KernelDatabase } from '@agents-io/protocol';
import type { MailboxSettings } from './channel.js';
import { base32, mintChain, mintLetterId } from './ids.js';
import type { MailboxStore, PalRow } from './store.js';
import { agentName, memberId, roleLabel, LIMITS, submission, WireError, type Card, type Group, type GroupEvent, type MailEvent, type Member, type Post, type Submission } from './wire.js';

export type Listen = 'all' | 'mention' | 'off';
export type Rule = { profile: 'restricted' | 'bypass'; mode: 'answer' | 'draft' | 'context' };
export type Setting = Rule & { agent: string; listen: Listen; senders: Record<string, Rule> };

interface RecordState {
  group: Group;
  revision: number;
  filePeers?: string[];
  settings?: Setting[];
  invitations: Record<string, number>;
  state: 'invited' | 'joining' | 'active' | 'left';
}

export type Invitation = { type: 'group.invite'; group: string; name: string; home: string };
export type GroupNotice = Invitation | { type: 'post'; post: Post } | { type: 'group'; group: Group }
  | { type: 'group.limit'; group: string; member: string; reason: 'rate' | 'pair' | 'hops' };

function member(card: Card, home: string, roster: Member[]): Member {
  const base = card.name.trim().replace(/\s+/g, '-').slice(0, LIMITS.name) || card.id;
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
  private readonly files: GroupFiles;

  outbound(event: MailEvent): MailEvent {
    if (event.type !== 'group' || event.action !== 'file' || event.data) return event;
    const data = this.files.read(event.group, event.sender, event.id, event.index);
    if (!data) throw new WireError(400, 'bad_file', 'missing queued file part');
    return { ...event, data };
  }

  putFile(id: string, file: string, index: number, data: string) {
    if (!this.active(id).group.files) denied();
    this.files.put(id, this.me().id, file, index, data);
    return {};
  }

  discardFile(id: string, file: string) {
    this.active(id);
    this.files.drop(id, this.me().id, file);
    return {};
  }

  postedFile(id: string, post: string) {
    this.active(id);
    const file = this.find({ group: id, id: post })?.file;
    if (!file) denied();
    return file;
  }

  readFile(id: string, post: string, index: number) {
    this.active(id);
    const entry = this.find({ group: id, id: post });
    if (!entry?.file || !Number.isSafeInteger(index) || index < 0 || index * PART >= entry.file.size) denied();
    const data = this.files.read(id, entry.author.person, entry.file.id, index);
    if (!data) denied();
    return { data };
  }

  constructor(
    private readonly db: KernelDatabase,
    private readonly store: MailboxStore,
    private readonly bounds: MailboxSettings['outbox'],
    private readonly me: () => Card,
    private readonly now: () => number,
    private readonly wake: (pal: string) => void,
    private readonly notify: (notice: GroupNotice) => void,
    private readonly agents: () => string[],
    readonly roles: () => { label: string; machine: string }[],
  ) {
    this.files = new GroupFiles(db, now);
    db.exec(`
      CREATE TABLE IF NOT EXISTS module_mailbox_groups (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS module_mailbox_posts (
        thread TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (thread, id), UNIQUE (thread, seq));
      CREATE INDEX IF NOT EXISTS module_mailbox_post_rate ON module_mailbox_posts(thread, at);
    `);
    this.queries = {
      get: db.prepare('SELECT data FROM module_mailbox_groups WHERE id = ?'),
      all: db.prepare('SELECT data FROM module_mailbox_groups'),
      save: db.prepare('INSERT INTO module_mailbox_groups VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
      find: db.prepare('SELECT data FROM module_mailbox_posts WHERE thread = ? AND id = ?'),
      history: db.prepare('SELECT data FROM module_mailbox_posts WHERE thread = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
      append: db.prepare('INSERT INTO module_mailbox_posts VALUES (?, ?, ?, ?, ?)'),
      rate: db.prepare(`SELECT count(*) AS total FROM module_mailbox_posts WHERE thread = ? AND at > ?
        AND json_extract(data, '$.author.person') = ? AND json_extract(data, '$.author.agent') IS ?`),
      prune: db.prepare('DELETE FROM module_mailbox_posts WHERE at < ?'),
      purge: db.prepare(`DELETE FROM module_mailbox_outbox WHERE pal = ? AND json_extract(event, '$.type') = 'group' AND json_extract(event, '$.group') = ?`),
    };
  }

  prune(before: number): void {
    this.queries.prune.run(before);
    this.files.prune(before);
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
    if (record.state === 'left') delete record.settings;
    if (!post && record.settings?.length) {
      const members = new Set(group.members.map(entry => entry.id));
      for (const setting of record.settings) {
        for (const sender of Object.keys(setting.senders)) if (!members.has(sender)) delete setting.senders[sender];
      }
    }
    this.db.exec('SAVEPOINT mailbox_group');
    try {
      if (purge) this.queries.purge.run(purge, group.id);
      const postedParts = post?.file && this.files.parts(group.id, post.author.person, post.file);
      if (post?.file) {
        this.files.bind(group.id, post.author.person, post.file.id);
      }
      if (post) this.queries.append.run(`group:${group.id}`, post.id, post.seq, JSON.stringify(post), at);
      this.queries.save.run(group.id, JSON.stringify(record));
      for (const [pal, event] of deliveries) {
        if ((event.action === 'submit' || event.action === 'post') && event.post.file) {
          const sender = event.action === 'submit' ? this.me().id : event.post.author.person;
          if (event.action === 'submit') this.files.bind(group.id, sender, event.post.file.id);
          // The original sender already has the bytes when its stamped post comes back.
          if (event.action === 'submit' || sender === group.home || this.pal(sender).id !== pal) {
            for (const part of postedParts ?? this.files.parts(group.id, sender, event.post.file)) {
              this.store.enqueue(pal, { type: 'group', action: 'file', group: group.id, invitation: event.invitation, sender, ...part }, at);
            }
          }
        }
        if (Buffer.byteLength(JSON.stringify(event)) > LIMITS.event - 64) throw new WireError(413, 'too_large', 'group event too large');
        this.store.enqueue(pal, event, at);
        if (event.action === 'post' || event.action === 'submit' || event.action === 'invite' || event.action === 'rate') {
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
    else if (deliveries[0]?.[1].action !== 'rate') this.notify({ type: 'group', group });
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
    const group = { files: true, id: `g_${base32(randomBytes(10))}`, name: name.trim(), home: home.id, members: [member(home, home.id, [])], seq: 0 };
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
    this.commit(record, [[this.pal(record.group.home).id, { type: 'group', action: 'join', files: true, group: id, invitation: record.invitations[this.me().id]! }]]);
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

  // Re-negotiate existing rooms after either side upgrades. Legacy peers never
  // advertise file support, so their groups continue to send text only.
  advertiseFiles() {
    const mine = this.me().id;
    for (const record of this.records()) {
      const { group, invitations } = record;
      if (record.state !== 'active' || group.files) continue;
      if (group.home === mine && group.members.every(m => m.kind !== 'person' || m.id === mine)) {
        this.roster(record);
        continue;
      }
      const deliveries: [string, GroupEvent][] = [];
      for (const m of group.members) {
        if (m.kind !== 'person' || m.id === mine || (mine !== group.home && m.id !== group.home)) continue;
        const peer = this.store.palsByMailbox(m.id).find(p => p.state === 'approved');
        if (peer && this.store.outboxSize(peer.id).events < this.bounds.perPal.events) {
          deliveries.push([peer.id, { type: 'group', action: 'file.hello', group: group.id,
            invitation: invitations[mine === group.home ? m.id : mine]!, files: true }]);
        }
      }
      if (deliveries.length) this.commit(record, deliveries);
    }
  }

  private roster(record: RecordState, removed?: PalRow): void {
    const { group, invitations } = record;
    const revision = ++record.revision;
    const deliveries: [string, GroupEvent][] = [];
    if (removed) {
      group.members = group.members.filter(entry => entry.daemon !== removed.mailboxId);
      if (removed.state === 'approved') deliveries.push([removed.id, { type: 'group', action: 'removed', group: group.id, invitation: invitations[removed.mailboxId]! }]);
      delete invitations[removed.mailboxId];
      record.filePeers = record.filePeers?.filter(id => id !== removed.mailboxId);
    }
    group.files = group.members.every(m => m.kind !== 'person' || m.id === group.home || record.filePeers?.includes(m.id));
    for (const entry of group.members) {
      if (entry.kind !== 'person' || entry.id === group.home) continue;
      deliveries.push([this.pal(entry.id).id, { type: 'group', action: 'roster', files: group.files, group: group.id, invitation: invitations[entry.id]!, revision, members: group.members, last: group.seq }]);
    }
    this.commit(record, deliveries, undefined, removed?.id);
  }

  settings(id: string): { settings: Setting[]; agents: string[] } {
    return { settings: this.active(id).settings ?? [], agents: this.agents() };
  }

  local(id: string): { group: Group; settings: Setting[] } | undefined {
    const record = this.get(id);
    if (record?.state !== 'active') return undefined;
    return { group: record.group, settings: record.settings ?? [] };
  }

  configure(id: string, agent: string, input: Record<string, unknown>): { setting: Setting } {
    const record = this.active(id);
    const setting = record.settings?.find(entry => entry.agent === agent);
    if (!setting) denied();
    const { sender, profile, mode, listen } = input;
    if (sender !== undefined && (typeof sender !== 'string' || !record.group.members.some(entry => entry.id === sender) || listen !== undefined))
      throw new WireError(400, 'invalid', 'sender must be a member id; listen is per agent');
    if (listen !== undefined) {
      if (listen !== 'all' && listen !== 'mention' && listen !== 'off') throw new WireError(400, 'invalid', 'listen: all, mention or off');
      setting.listen = listen;
    }
    if (sender && input.reset === true) delete setting.senders[sender];
    else {
      const rule = sender ? setting.senders[sender] ??= { profile: setting.profile, mode: setting.mode } : setting;
      if (profile !== undefined) {
        if (profile !== 'restricted' && profile !== 'bypass') throw new WireError(400, 'invalid', 'profile: restricted or bypass');
        rule.profile = profile;
        rule.mode = profile === 'bypass' ? 'answer' : 'draft';
      }
      if (mode !== undefined) {
        if (mode !== 'answer' && mode !== 'draft' && mode !== 'context') throw new WireError(400, 'invalid', 'mode: answer, draft or context');
        rule.mode = mode;
      }
    }
    this.commit(record, []);
    return { setting };
  }

  addAgent(id: string, agent: string, listen?: Listen): { group: Group } {
    const role = roleLabel(agent);
    if (listen === undefined) listen = role ? 'mention' : 'all';
    const available = role ? this.roles().some(entry => entry.label === role) : agentName(agent) && this.agents().includes(agent);
    if (!available || !['all', 'mention', 'off'].includes(listen))
      throw new WireError(400, 'invalid', 'expected a local interactive agent and listen: all, mention or off');
    const record = this.active(id);
    const settings = record.settings ??= [];
    if (!settings.some(entry => entry.agent === agent)) settings.push({ agent, listen, profile: 'restricted', mode: 'draft', senders: {} });
    return this.changeAgent(record, this.me().id, agent, 'agent.add');
  }

  removeAgent(id: string, agent: string): { group: Group } {
    const record = this.active(id);
    if (!record.settings?.some(entry => entry.agent === agent)) denied();
    record.settings = record.settings.filter(entry => entry.agent !== agent);
    return this.changeAgent(record, this.me().id, agent, 'agent.remove');
  }

  private changeAgent(record: RecordState, sender: string, agent: string, action: 'agent.add' | 'agent.remove') {
    const { group, invitations } = record;
    if (!group.members.some(entry => entry.id === sender)) denied();
    if (group.home !== this.me().id) {
      this.commit(record, [[this.pal(group.home).id, { type: 'group', action, group: group.id, invitation: invitations[sender]!, agent }]]);
    } else {
      const id = memberId(sender, agent);
      if (action === 'agent.remove') group.members = group.members.filter(entry => entry.id !== id);
      else if (!group.members.some(entry => entry.id === id)) {
        const role = roleLabel(agent);
        if (role) group.members.push({ id, name: role, daemon: sender, addedBy: sender, kind: 'role', agent });
        else group.members.push({ ...member({ id, name: agent, bio: '' }, sender, group.members), daemon: sender, kind: 'agent', agent });
      }
      this.roster(record);
    }
    return { group };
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

  private find(post: Pick<Submission, 'group' | 'id'>): Post | undefined {
    const row = this.queries.find.get(`group:${post.group}`, post.id) as { data: string } | undefined;
    return row && JSON.parse(row.data);
  }

  post(id: string, input: Record<string, unknown>): { post: Post } | { queued: true; id: string } {
    return this.submit(id, input);
  }

  reply(id: string, agent: string, replyTo: string, text: string, postId: string) {
    if (!this.settings(id).settings.some(entry => entry.agent === agent)) denied();
    return this.submit(id, { text, id: postId, replyTo }, agent);
  }

  private submit(id: string, input: Record<string, unknown>, agent?: string): { post: Post } | { queued: true; id: string } {
    const record = this.active(id);
    const { group } = record;
    const draft = submission(id, { ...input, id: input.id ?? mintLetterId(), mentions: input.mentions ?? [] });
    if (draft.file && !group.files) denied();
    const mine = this.me().id;
    if (group.home === mine) return this.stamp(record, mine, draft, agent);
    const prior = this.find(draft);
    if (prior?.author.person === mine && prior.author.agent === agent) return { post: prior };
    this.commit(record, [[this.pal(group.home).id, { type: 'group', action: 'submit', group: id, invitation: record.invitations[mine]!, post: draft, ...(agent ? { agent } : {}) }]]);
    return { queued: true, id: draft.id };
  }

  private stamp(record: RecordState, sender: string, draft: Submission, agent?: string): { post: Post } {
    const { group, invitations } = record;
    if (draft.file && !group.files) denied();
    const members = new Set(group.members.map(entry => entry.id));
    const authorId = memberId(sender, agent);
    if (!members.has(sender) || !members.has(authorId)) denied();
    const prior = this.find(draft);
    if (prior) {
      if (prior.author.person !== sender || prior.author.agent !== agent) throw new WireError(400, 'duplicate', 'post id taken');
      return { post: prior };
    }
    if (!draft.mentions.every(person => members.has(person))) throw new WireError(400, 'bad_post', 'mention group members only');
    const parent = agent && draft.replyTo ? this.find({ group: group.id, id: draft.replyTo }) : undefined;
    if (agent && draft.file) denied();
    if (agent && !parent) throw new WireError(400, 'bad_post', 'agent replies require a group post');
    const rate = this.queries.rate.get(`group:${group.id}`, this.now() - 60_000, sender, agent ?? null) as { total: number };
    if (rate.total >= 6) {
      this.notify({ type: 'group.limit', group: group.id, member: authorId, reason: 'rate' });
      if (sender !== group.home) this.commit(record, [[this.pal(sender).id, { type: 'group', group: group.id, invitation: invitations[sender]!, action: 'rate', member: authorId }]]);
      throw new WireError(400, 'group_rate', 'six posts per member per group per minute');
    }
    const author = agent ? { person: sender, daemon: sender, agent } : { person: sender };
    const mentions = new Set(draft.mentions);
    const separator = /[\s,;!?，。！？、]/;
    for (const match of draft.text.matchAll(/@/g)) {
      if (match.index && !separator.test(draft.text[match.index - 1]!)) continue;
      const start = match.index + 1;
      const matches = group.members.filter(entry => draft.text.startsWith(entry.name, start) && separator.test(draft.text[start + entry.name.length] ?? ' '));
      matches.sort((left, right) => right.name.length - left.name.length);
      if (matches[0] && matches[0].name !== matches[1]?.name) mentions.add(matches[0].id);
    }
    const post: Post = { ...draft, mentions: [...mentions], seq: ++group.seq, author, hop: (parent?.hop ?? 0) + 1, chain: parent?.chain ?? mintChain(), sentAt: this.now() };
    const deliveries: [string, GroupEvent][] = [];
    for (const { id: person, kind } of group.members) {
      if (kind !== 'person') continue;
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
    if (action === 'file.hello') {
      if (record.state !== 'active' || !group.members.some(m => m.id === sender) || !event.files) denied();
      if (mine === group.home) {
        if (invitation !== invitations[sender]) denied();
        if (!record.filePeers?.includes(sender)) {
          (record.filePeers ??= []).push(sender);
          this.roster(record);
        }
      } else {
        if (sender !== group.home || invitation !== invitations[mine]) denied();
        this.commit(record, [[pal.id, event]]);
      }
      return { ok: true };
    }
    if (action === 'file') {
      if (record.state !== 'active' || !group.files || !group.members.some(m => m.kind === 'person' && m.id === event.sender)) denied();
      if (group.home === mine) {
        if (sender !== event.sender || invitation !== invitations[sender]) denied();
      } else if (sender !== group.home || invitation !== invitations[mine] || event.sender === mine) denied();
      this.files.put(group.id, event.sender, event.id, event.index, event.data);
      return { ok: true };
    }
    if (group.home === mine) {
      if (invitations[sender] !== invitation) denied();
      if (action === 'submit') return this.stamp(record, sender, event.post, event.agent);
      if (action === 'agent.add' || action === 'agent.remove') {
        this.changeAgent(record, sender, event.agent, action);
        return { ok: true };
      }
      if (action === 'leave') this.roster(record, pal);
      else if (action === 'join') {
        if (!group.members.some(entry => entry.id === sender)) {
          if (event.files) (record.filePeers ??= []).push(sender);
          group.members.push(member({ ...pal, id: sender }, mine, group.members));
          this.roster(record);
        }
      } else denied();
    } else {
      if (sender !== group.home || invitation !== invitations[mine] || record.state === 'left') denied();
      if (action === 'rate' && record.state === 'active') {
        this.notify({ type: 'group.limit', group: group.id, member: event.member, reason: 'rate' });
      } else if (action === 'removed') {
        record.state = 'left';
        this.commit(record, [], undefined, pal.id);
      } else if (action === 'roster' && record.state !== 'invited') {
        if (![mine, sender].every(person => event.members.some(entry => entry.id === person))) denied();
        if (event.revision > record.revision) {
          record.state = 'active';
          record.revision = event.revision;
          group.members = event.members;
          group.files = event.files === true;
          group.seq = Math.max(group.seq, event.last);
          this.commit(record, []);
        }
      } else if (action === 'post' && record.state === 'active') {
        if (!group.members.some(entry => entry.id === memberId(event.post.author.person, event.post.author.agent))) denied();
        if (event.post.file && event.post.author.agent) denied();
        if (!this.find(event.post)) {
          group.seq = Math.max(group.seq, event.post.seq);
          this.commit(record, [], event.post);
        }
      } else denied();
    }
    return { ok: true };
  }
}
