/*
 * The session log's schema versions (sqlite-log.ts), apart so `aio --version` reads them without the log
 * (`@agents-io/session/lite`).
 */

/** Current `log.sqlite` schema version written by this binary (TS-7). */
export const SCHEMA_VERSION = 4;
/** Oldest `SCHEMA_VERSION` binary guaranteed to safely read and write this DB (TS-7). */
export const MIN_READER_VERSION = 1;
