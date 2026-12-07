import { Type } from '@sinclair/typebox';
import type { ChannelModule } from '@agents-io/protocol';
import { MailChannel } from './adapter.js';
import type { MailChannelConfig } from './types.js';

/*
 * The mail channel type (`{ "type": "mail", "config": { … } }`): its config keys and how its
 * adapter is built. The daemon registers it in its bundle.
 */

/** A `mail` entry's own keys: `config` is a MailChannelConfig (use "env:NAME" for passwords), env-substituted when resolved. */
export type MailChannelEntry = { type: 'mail'; config: Record<string, unknown> };

export const mailChannelModule: ChannelModule<MailChannelEntry> = {
  type: 'mail',
  // Outbound IMAP/SMTP connections, nothing on the host (docs/design/tenants §2.5).
  tenantSafe: true,
  // One mailbox, one tenant (TN-6): its IMAP login at its server, lower-cased (mail servers match both
  // without case, so `OPS@corp.com` at `IMAP.corp.com` is the same mailbox as `ops@corp.com` at `imap.corp.com`).
  platformAccount: (e) => {
    const imap = (e.config as { imap?: { host?: unknown; auth?: { user?: unknown } } }).imap;
    return typeof imap?.host === 'string' && typeof imap.auth?.user === 'string' ? `${imap.auth.user.trim()}@${imap.host.trim().replace(/\.$/, '')}`.toLowerCase() : undefined;
  },
  ids: ['mail'],
  entry: {
    /** IMAP/SMTP mail: a MailChannelConfig (use "env:NAME" for passwords). */
    config: Type.Record(Type.String(), Type.Unknown()),
  },
  // `config` is free-form, so the schema cannot mark the servers' passwords and tokens.
  isCredential: (path) => {
    const leaf = path.at(-1);
    return path[0] === 'config' && (path[1] === 'imap' || path[1] === 'smtp') && path[2] === 'auth' && (leaf === 'pass' || leaf === 'accessToken');
  },
  resolve: (entry, ctx) => ({ ...entry, config: ctx.substitute(entry.config, 'mail.config') as Record<string, unknown> }),
  create: (entry, init) => ({ adapter: new MailChannel({ ...entry.config, account: entry.account } as MailChannelConfig, { onState: init.onState }) }),
};
