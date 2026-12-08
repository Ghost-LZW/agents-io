import { readFileSync, watch, type FSWatcher } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';

/*
 * Native TLS helpers for HTTPS/WSS listeners and clients:
 * - Minimum protocol version is TLS 1.2 (`TLSv1.2`).
 * - Certificate PEM files carry the leaf certificate first, followed by any intermediate chain.
 * - Live reload watches the parent directory (handling atomic renames and symlink swaps) plus a
 *   gentle periodic poll; a failed renewal keeps the active certificate in use and logs once.
 */

export const TLS_MIN_VERSION = 'TLSv1.2' as const;

/** PEM file paths for a TLS listener (`cert`: leaf first, then intermediate chain; `key`: matching private key). */
export interface ListenerTlsConfig {
  cert: string;
  key: string;
}

export interface LoadedTlsCredentials {
  cert: Buffer;
  key: Buffer;
}

export interface TlsCertReloader {
  /** Stop directory watchers and periodic polling. */
  close(): void;
  /** Attempt an immediate reload; returns true when a new certificate/key pair was installed. */
  reloadNow(): boolean;
}

export interface WatchTlsOptions {
  /** Periodic check interval in ms (default 30_000; 0 disables polling). */
  pollMs?: number;
  /** Debounce delay after fs.watch events in ms (default 100). */
  debounceMs?: number;
  /** Optional log sink for reload info and deduplicated renewal warnings. */
  log?: (level: 'info' | 'warn', msg: string) => void;
}

/**
 * Read and validate a PEM certificate + private key pair for TLS 1.2+.
 * OpenSSL validates that the first certificate in `cert` (the leaf) matches `key`.
 */
export function loadTlsCredentials(tls: ListenerTlsConfig): LoadedTlsCredentials {
  let cert: Buffer;
  try {
    cert = readFileSync(tls.cert);
  } catch (e) {
    throw new Error(`cannot read TLS certificate ${tls.cert}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let key: Buffer;
  try {
    key = readFileSync(tls.key);
  } catch (e) {
    throw new Error(`cannot read TLS private key ${tls.key}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!cert.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error(`TLS certificate ${tls.cert} contains no PEM CERTIFICATE block (expected leaf first, then chain)`);
  }
  try {
    createSecureContext({ cert, key, minVersion: TLS_MIN_VERSION });
  } catch (e) {
    throw new Error(`invalid TLS certificate/key pair (${tls.cert}, ${tls.key}): ${e instanceof Error ? e.message : String(e)}`);
  }
  return { cert, key };
}

/**
 * Watch `tls.cert` and `tls.key` for renewals and apply validated updates to `server` via
 * `setSecureContext`. If a renewal cannot be read or validated, the certificate currently in use
 * is kept and the failure is logged once per error state until a valid reload succeeds.
 */
export function watchTlsCredentials(
  tls: ListenerTlsConfig,
  server: { setSecureContext(opts: { cert: Buffer; key: Buffer; minVersion: typeof TLS_MIN_VERSION }): void },
  initial: LoadedTlsCredentials,
  opts: WatchTlsOptions = {},
): TlsCertReloader {
  const debounceMs = opts.debounceMs ?? 100;
  const pollMs = opts.pollMs ?? 30_000;
  let activeCert = initial.cert;
  let activeKey = initial.key;
  let lastErrorKey: string | undefined;
  let closed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const watchers: FSWatcher[] = [];

  const reportError = (err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    if (lastErrorKey === detail) return;
    lastErrorKey = detail;
    opts.log?.('warn', `TLS certificate renewal failed (keeping certificate in use): ${detail}`);
  };

  const reloadNow = (): boolean => {
    if (closed) return false;
    let cert: Buffer;
    let key: Buffer;
    try {
      cert = readFileSync(tls.cert);
    } catch (e) {
      reportError(new Error(`cannot read ${tls.cert}: ${e instanceof Error ? e.message : String(e)}`));
      return false;
    }
    try {
      key = readFileSync(tls.key);
    } catch (e) {
      reportError(new Error(`cannot read ${tls.key}: ${e instanceof Error ? e.message : String(e)}`));
      return false;
    }
    if (cert.equals(activeCert) && key.equals(activeKey)) {
      lastErrorKey = undefined;
      return false;
    }
    try {
      if (!cert.includes('-----BEGIN CERTIFICATE-----')) {
        throw new Error(`TLS certificate ${tls.cert} contains no PEM CERTIFICATE block`);
      }
      createSecureContext({ cert, key, minVersion: TLS_MIN_VERSION });
      server.setSecureContext({ cert, key, minVersion: TLS_MIN_VERSION });
    } catch (e) {
      reportError(e);
      return false;
    }
    activeCert = cert;
    activeKey = key;
    lastErrorKey = undefined;
    opts.log?.('info', `reloaded TLS certificate (${tls.cert})`);
    return true;
  };

  const scheduleReload = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      reloadNow();
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const dirs = [...new Set([dirname(resolve(tls.cert)), dirname(resolve(tls.key))])];
  for (const dir of dirs) {
    try {
      const w = watch(dir, { persistent: false }, () => scheduleReload());
      w.on('error', () => {
        // Directory watch errors are non-fatal; periodic polling still checks the files.
      });
      watchers.push(w);
    } catch {
      // Fall back to periodic polling when fs.watch is unavailable on this mount.
    }
  }

  if (pollMs > 0) {
    pollTimer = setInterval(() => reloadNow(), pollMs);
    pollTimer.unref?.();
  }

  return {
    reloadNow,
    close() {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = undefined;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = undefined;
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // ignore close errors
        }
      }
      watchers.length = 0;
    },
  };
}

const TLS_CA_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'INVALID_PURPOSE',
]);

const TLS_HOSTNAME_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_REQUIRED_SERVER_NAME',
]);

const TLS_VALIDITY_CODES = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID']);

const TLS_PROTOCOL_CODES = new Set([
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_PACKET_LENGTH_TOO_LONG',
  'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
  'ERR_SSL_NO_PROTOCOLS_AVAILABLE',
  'ERR_SSL_BAD_RECORD_TYPE',
  'EPROTO',
]);

export interface TlsErrorInfo {
  isTls: boolean;
  isTlsVerify: boolean;
  code?: string;
  message: string;
}

/**
 * Inspect an error (including `fetch`'s `TypeError.cause` chain) for TLS certificate verification
 * or handshake failures and return an actionable human-readable message.
 */
export function describeTlsError(err: unknown, target?: string): TlsErrorInfo | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth++) {
    const obj = typeof cur === 'object' ? (cur as { code?: unknown; message?: unknown; cause?: unknown }) : undefined;
    const code = typeof obj?.code === 'string' ? obj.code : undefined;
    const msg = typeof obj?.message === 'string' ? obj.message : undefined;
    const where = target ? ` for ${target}` : '';

    if (code && TLS_CA_CODES.has(code)) {
      return {
        isTls: true,
        isTlsVerify: true,
        code,
        message: `TLS certificate verification failed${where} (${code}): the host certificate is not signed by a trusted CA. For a private CA, set NODE_EXTRA_CA_CERTS=/path/to/ca.pem and retry (refusing unverified connection)`,
      };
    }
    if (code && TLS_HOSTNAME_CODES.has(code)) {
      return {
        isTls: true,
        isTlsVerify: true,
        code,
        message: `TLS certificate hostname mismatch${where} (${code}${msg ? `: ${msg}` : ''}): the host certificate SAN does not match the address in the URL (refusing unverified connection)`,
      };
    }
    if (code && TLS_VALIDITY_CODES.has(code)) {
      return {
        isTls: true,
        isTlsVerify: true,
        code,
        message: `TLS certificate validity check failed${where} (${code}): renew the certificate on the host (refusing unverified connection)`,
      };
    }
    if (code && (TLS_PROTOCOL_CODES.has(code) || code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_'))) {
      const isVerify = code.startsWith('ERR_TLS_CERT');
      return {
        isTls: true,
        isTlsVerify: isVerify,
        code,
        message: `TLS handshake failed${where} (${code}${msg ? `: ${msg}` : ''}): check that the server has TLS 1.2+ enabled and the URL scheme matches (wss:// vs ws://)`,
      };
    }
    if (msg && /\b(unable to verify the first certificate|self[- ]signed certificate|certificate has expired|hostname\/IP does not match certificate|unable to get local issuer certificate)\b/i.test(msg)) {
      return {
        isTls: true,
        isTlsVerify: true,
        ...(code ? { code } : {}),
        message: `TLS certificate verification failed${where} (${msg}): for a private CA, set NODE_EXTRA_CA_CERTS=/path/to/ca.pem and retry (refusing unverified connection)`,
      };
    }
    cur = obj?.cause;
  }
  return undefined;
}
