/*
 * The keeper's IPC protocol version, in a file of its own: a keeper fingerprint companion
 * (`@agents-io/keeper` fingerprint.ts), so a change to it, and to nothing else here, asks for a keeper reload.
 */

/** Keeper <-> daemon IPC protocol version. */
export const KEEPER_PROTOCOL_VERSION = 1 as const;
