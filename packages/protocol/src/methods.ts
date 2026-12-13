import { Type, type Static } from '@sinclair/typebox';
import type { ClientKeyScope } from './host.js';

/**
 * The method catalog (docs/HOSTS.md §4.18): every request a client may send on the client wire, said
 * once. `CLIENT_FRAME_TYPES` and the scoped client key gate are built from it, `client.features`
 * publishes it (`methods`), and a module reads it (`KernelContext.methods`) and calls any of it
 * (`KernelContext.call`). A method listed is answered now: a client needs no version to rely on it.
 *
 * - `access`: `read` changes nothing (a read-only viewer may send it); `write` acts.
 * - `audience`: `client`: the kernel limits the answer by the caller's origin itself (what a peer
 *   holds, what Policy grants it), or the answer is no one's in particular; anyone may be relayed to
 *   it. `owner`: only the owner (or a host) is answered in full or at all; a relay sends it only for
 *   the owner, never for a peer or through a link.
 * - `stream`: the stream a method opens, for catalogs that list streams (a relay's own methods); none
 *   of the kernel's methods opens one (a subscription is the `command` frame's).
 * - `scope`: the scope a scoped client key (CK-2) needs for it; absent: no scoped key may send it.
 */
export const MethodEntry = Type.Object({
  name: Type.String({ minLength: 1 }),
  access: Type.Union([Type.Literal('read'), Type.Literal('write')]),
  audience: Type.Union([Type.Literal('owner'), Type.Literal('client')]),
  stream: Type.Optional(Type.String({ minLength: 1 })),
  scope: Type.Optional(Type.String({ minLength: 1 })),
});
export type MethodEntry = Static<typeof MethodEntry>;
export type MethodAccess = MethodEntry['access'];
export type MethodAudience = MethodEntry['audience'];

/** A kernel method's entry (`MethodEntry` with the scope typed). */
export type KernelMethod = { readonly name: string; readonly access: MethodAccess; readonly audience: MethodAudience; readonly scope?: ClientKeyScope };

const r = 'read' as const;
const w = 'write' as const;
const owner = 'owner' as const;
const client = 'client' as const;

/** The kernel's methods: the client frames a caller sends for one answer (connection frames are not here). */
export const METHODS = [
  { name: 'client.features', access: r, audience: client },
  { name: 'sessions', access: r, audience: owner, scope: 'sessions:read' },
  { name: 'machines', access: r, audience: owner, scope: 'machines:read' },
  { name: 'status', access: r, audience: owner },
  { name: 'machine.state.set', access: w, audience: owner },
  { name: 'agents.list', access: r, audience: owner },
  { name: 'models', access: r, audience: client, scope: 'models:read' },
  { name: 'harness.settings', access: r, audience: client, scope: 'models:read' },
  { name: 'providers', access: r, audience: client, scope: 'models:read' },
  { name: 'providers.add', access: w, audience: owner },
  { name: 'providers.remove', access: w, audience: owner },
  { name: 'harness.manage', access: w, audience: owner },
  { name: 'providers.candidates', access: r, audience: owner },
  { name: 'settings.usage', access: r, audience: client, scope: 'models:read' },
  { name: 'settings.defaults', access: r, audience: owner },
  { name: 'settings.defaults.set', access: w, audience: owner },
  { name: 'presets', access: r, audience: owner },
  { name: 'presets.save', access: w, audience: owner },
  { name: 'presets.remove', access: w, audience: owner },
  { name: 'session.create', access: w, audience: client, scope: 'sessions:create' },
  { name: 'session.config', access: r, audience: owner, scope: 'sessions:read' },
  { name: 'session.config.set', access: w, audience: client, scope: 'sessions:control' },
  { name: 'sessions.past', access: r, audience: client, scope: 'sessions:read' },
  { name: 'session.archive', access: w, audience: client, scope: 'sessions:control' },
  { name: 'session.retire', access: w, audience: client },
  { name: 'session.rename', access: w, audience: client, scope: 'sessions:control' },
  { name: 'session.role.set', access: w, audience: client, scope: 'sessions:control' },
  { name: 'session.role.handover', access: w, audience: client },
  { name: 'session.close', access: w, audience: client, scope: 'sessions:control' },
  { name: 'session.adopt', access: w, audience: owner },
  { name: 'session.info', access: r, audience: client, scope: 'sessions:read' },
  { name: 'session.history', access: r, audience: owner, scope: 'sessions:read' },
  { name: 'session.read', access: r, audience: owner, scope: 'sessions:read' },
  { name: 'session.files', access: r, audience: client, scope: 'sessions:files' },
  { name: 'session.item.diff', access: r, audience: client, scope: 'sessions:files' },
  { name: 'session.item.full', access: r, audience: client, scope: 'sessions:read' },
  { name: 'session.item.children', access: r, audience: client, scope: 'sessions:read' },
  { name: 'session.diff.file', access: r, audience: client, scope: 'sessions:files' },
  { name: 'session.git.status', access: r, audience: client, scope: 'sessions:files' },
  { name: 'session.git.diff', access: r, audience: client, scope: 'sessions:files' },
  { name: 'session.fs.list', access: r, audience: client, scope: 'sessions:files' },
  { name: 'session.fs.read', access: r, audience: client, scope: 'sessions:files' },
  { name: 'session.fs.find', access: r, audience: client, scope: 'sessions:files' },
  { name: 'requests.list', access: r, audience: client, scope: 'sessions:read' },
  { name: 'requests.appointed.list', access: r, audience: owner },
  { name: 'requests.overturn', access: w, audience: owner },
  { name: 'appointments.list', access: r, audience: owner },
  { name: 'appointments.add', access: w, audience: owner },
  { name: 'appointments.remove', access: w, audience: owner },
  { name: 'rules.list', access: r, audience: owner },
  { name: 'rules.add', access: w, audience: owner },
  { name: 'rules.remove', access: w, audience: owner },
  { name: 'rules.setEnabled', access: w, audience: owner },
  { name: 'rules.test', access: r, audience: owner },
  // `session.tell` takes the scope only with `target: "owner"` (the gate's one parameter rule).
  { name: 'session.tell', access: w, audience: client, scope: 'tell:owner' },
  { name: 'session.ask', access: w, audience: client },
  { name: 'listen.add', access: w, audience: client },
  { name: 'listen.list', access: r, audience: client },
  { name: 'listen.summary', access: r, audience: client },
  { name: 'listen.stop', access: w, audience: client },
  { name: 'listen.hold', access: w, audience: client },
  { name: 'listen.next', access: w, audience: client },
  { name: 'listen.consent', access: w, audience: client },
  { name: 'listen.timer.add', access: w, audience: client },
  { name: 'listen.timer.list', access: r, audience: client },
  { name: 'listen.timer.cancel', access: w, audience: client },
  { name: 'listen.timer.pause', access: w, audience: client },
  { name: 'listen.timer.resume', access: w, audience: client },
  { name: 'watch.add', access: w, audience: client },
  { name: 'watch.remove', access: w, audience: client },
  { name: 'watch.list', access: r, audience: owner },
  { name: 'wait.add', access: w, audience: owner, scope: 'waits' },
  { name: 'wait.remove', access: w, audience: owner, scope: 'waits' },
  { name: 'wait.resume', access: w, audience: owner, scope: 'waits' },
  { name: 'wait.list', access: r, audience: owner, scope: 'waits' },
  { name: 'notices.read', access: r, audience: owner, scope: 'waits' },
  { name: 'notices.ack', access: w, audience: owner, scope: 'waits' },
  { name: 'dispatched.list', access: r, audience: client },
  { name: 'deliveries.list', access: r, audience: owner },
  { name: 'items.list', access: r, audience: owner },
  { name: 'topic.list', access: r, audience: owner },
  { name: 'topic.switch', access: w, audience: client },
] as const satisfies readonly KernelMethod[];

export type MethodName = (typeof METHODS)[number]['name'];

/**
 * Client frames that are not methods: they hold or change the connection (`command`: subscriptions
 * and a session's input, interrupt, control and resolve; `session.hello`, `module.connect`,
 * `tui.attach`), or say who it is (`caller.whoami`).
 */
export const CONNECTION_FRAME_TYPES = ['command', 'session.hello', 'caller.whoami', 'module.connect', 'tui.attach'] as const;

const BY_NAME: ReadonlyMap<string, KernelMethod> = new Map(METHODS.map((m) => [m.name, m]));

/** The catalog entry of a method, or undefined for a name that is none. */
export function methodEntry(name: string): KernelMethod | undefined {
  return BY_NAME.get(name);
}
