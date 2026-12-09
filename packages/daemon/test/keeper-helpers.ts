import { readKeeperState } from '@agents-io/keeper';
import { trackPid } from '@agents-io/testkit';

/**
 * Own the daemons a keeper recorded in `<slotsDir>/keeper.json` (active and pending slot): they
 * stop with the running test (testkit), even when the process table cannot be read to find them
 * by their owner mark. Call before the test ends, while the record is current.
 */
export function ownKeeperDaemons(slotsDir: string): void {
  try {
    const state = readKeeperState(slotsDir);
    trackPid(state.activePid);
    trackPid(state.pending?.pid);
  } catch {
    // no readable record
  }
}
