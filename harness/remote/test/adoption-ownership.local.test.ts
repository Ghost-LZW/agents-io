import { describe, expect, it } from 'vitest';
import { observeSessionKey } from '../src/host.js';
import { enrolled, newHost } from './helpers.js';

/**
 * Native-id ownership invariant for `module_executors_observe`.
 *
 * A row's `native_ids` may hold several ids for ONE conversation (a `/clear` in the same terminal
 * starts a new agy/claude conversation id that the same session follows). But an id already owned
 * by a DIFFERENT active adoption row (two distinct conversations in different panes, or stale frames
 * during a restart) must never be merged into this row: that cross-merge left both rows containing
 * both ids and made `machines.list` attribute a pane to the wrong chat.
 */
describe('adoption native-id ownership', () => {
  const A = 'aaaaaaaa-1111-4c77-8c6e-8946554fa895';
  const A2 = 'aaaaaaaa-2222-4c77-8c6e-8946554fa895'; // same conversation after /clear
  const B = 'bbbbbbbb-3333-4c77-8c6e-8946554fa895'; // a distinct conversation in another pane

  it('keeps distinct sessions exclusive and allows a same-session /clear id', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const keyA = observeSessionKey(machineId, A);
    const keyB = observeSessionKey(machineId, B);

    h.host.adoptObserved({ sessionKey: keyA, machineId, harness: 'agy', nativeId: A, by: 'test' });
    h.host.adoptObserved({ sessionKey: keyB, machineId, harness: 'agy', nativeId: B, by: 'test' });

    // A wrong coalesce tries to attach B (owned by the B row) to the A row: blocked.
    const merged = h.host.observedNative(keyA, B);
    expect(merged).toBe(false);
    expect(JSON.parse(h.host.observeRow(keyA)!.native_ids)).toEqual([A]);
    expect(JSON.parse(h.host.observeRow(keyB)!.native_ids)).toEqual([B]);

    // The ownership lookup stays unambiguous.
    expect(h.host.observeSessionForNative(machineId, B)).toBe(keyB);
    expect(h.host.observeSessionForNative(machineId, A)).toBe(keyA);

    // A genuine /clear in A's own terminal introduces a fresh id nobody owns: merged.
    const cleared = h.host.observedNative(keyA, A2);
    expect(cleared).toBe(true);
    expect(JSON.parse(h.host.observeRow(keyA)!.native_ids)).toEqual([A, A2]);
    expect(h.host.observeSessionForNative(machineId, A2)).toBe(keyA);

    // Re-adding an id the row already holds is a no-op success.
    expect(h.host.observedNative(keyA, A2)).toBe(true);
    expect(JSON.parse(h.host.observeRow(keyA)!.native_ids)).toEqual([A, A2]);
  });

  it('does not cross-merge through adoptObserved either', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const keyA = observeSessionKey(machineId, A);
    const keyB = observeSessionKey(machineId, B);

    h.host.adoptObserved({ sessionKey: keyA, machineId, harness: 'agy', nativeId: A, by: 'test' });
    h.host.adoptObserved({ sessionKey: keyB, machineId, harness: 'agy', nativeId: B, by: 'test' });

    // An adoption call aimed at the A row but carrying B's native id must not append B to A.
    h.host.adoptObserved({ sessionKey: keyA, machineId, harness: 'agy', nativeId: B, by: 'auto (config)' });
    expect(JSON.parse(h.host.observeRow(keyA)!.native_ids)).toEqual([A]);
    expect(JSON.parse(h.host.observeRow(keyB)!.native_ids)).toEqual([B]);
  });
});
