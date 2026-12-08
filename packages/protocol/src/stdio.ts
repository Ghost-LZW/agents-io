/**
 * CLI standard-stream flush and EPIPE guard helpers.
 *
 * When a CLI writes >64 KiB (for example `aio sessions --json | ...` or under `kubectl exec`)
 * into a non-blocking pipe, `console.log` / `process.stdout.write` buffers the tail in Node's
 * Writable queue. Calling `process.exit(code)` synchronously discards that buffered output.
 */

let epipeGuardInstalled = false;
let exiting = false;

/**
 * Install EPIPE / closed-pipe guards on `process.stdout` and `process.stderr` so piping large
 * output into a reader that closes early (e.g. `| head -n 1`) exits cleanly instead of crashing
 * with an unhandled `write EPIPE` stack trace.
 */
export function installStdioEpipeGuard(): void {
  if (epipeGuardInstalled) return;
  epipeGuardInstalled = true;
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
      if (exiting || (typeof process.exitCode === 'number' && process.exitCode !== 0)) {
        return;
      }
      process.exit(0);
    }
    throw err;
  });
  process.stderr.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
      return;
    }
    throw err;
  });
}

/**
 * Wait for every chunk already queued in `stream` to flush to the underlying OS descriptor.
 * Uses `stream.write('', done)` (which fires strictly after all preceding buffered chunks flush)
 * rather than checking `writableNeedDrain` alone, because buffered writes below `highWaterMark`
 * still sit in memory until drained.
 */
export function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || stream.writableEnded || !stream.writable) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      stream.off('error', done);
      stream.off('close', done);
      resolve();
    };
    stream.once('error', done);
    stream.once('close', done);
    try {
      stream.write('', done);
    } catch {
      done();
    }
  });
}

/** Flush both `process.stdout` and `process.stderr`, then exit with `code`. */
export function flushAndExit(code: number): void {
  exiting = true;
  process.exitCode = code;
  void Promise.all([flushStream(process.stdout), flushStream(process.stderr)]).finally(() => {
    process.exit(code);
  });
}
