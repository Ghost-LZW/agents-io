import { homedir } from 'node:os';
import type { Placement } from '@agents-io/protocol';

/*
 * Feature `session.placement` (INVARIANTS PL-1; docs/HOSTS.md §4.19): the helpers the gateway, the
 * CLI and the chat use to say where a session runs. The derivation itself is the gateway's
 * (`Gateway.placement`): it knows the session's run, lane, launch and the index.
 */

/** The name of the daemon's own machine in `Placement.machine` and the `machines` answer. */
export const LOCAL_MACHINE = 'local';

/** `path` with this machine's home shortened to `~` (PL-1: no absolute home path reaches a client). */
export function shortenHome(path: string, home: string = homedir()): string {
  if (!home || home === '/') return path;
  const h = home.endsWith('/') ? home.slice(0, -1) : home;
  if (path === h) return '~';
  if (path.startsWith(`${h}/`)) return `~${path.slice(h.length)}`;
  return path;
}

/** The pane as people read it: `herdr w1:p1` (`<mux> [<server>:]<id>`, the server only when it is not the default one). */
export function paneText(p: NonNullable<Placement['pane']>): string {
  return `${p.mux} ${p.server && p.server !== 'default' ? `${p.server}:` : ''}${p.id}`;
}

/** Human-readable workspace & tab place (`"workspace › tab"`, or whichever label is present; undefined when neither). */
export function tabPlaceText(t: Placement['tab'] | undefined): string | undefined {
  if (!t) return undefined;
  const ws = t.workspaceLabel?.trim();
  const tab = t.label?.trim();
  if (ws && tab) return `${ws} › ${tab}`;
  return ws || tab || undefined;
}

/**
 * The `aio sessions` "where" column: `box-a:~/src/app claude-code fast/high`,
 * `local:~/repo codex (preset deep)`, `box-a:~/src/app claude-code (observed, herdr w1:p1)`, and
 * for one agents-io started in a herdr tab (feature `session.pane`)
 * `box-a:~/src/app claude-code fast · pane herdr w1:p3` while it runs there (`· pane (not running)`
 * before its first message, after it exited or when it did not start: no pane is said then, PL-1).
 * Feature `session.running` (SI-7): a headless or adopted session no harness process holds now ends
 * with `(not running)`; a pane one already says it. A session whose state cannot be told (its machine
 * away, `placement.running` left out) says nothing: `away` is the chat's line and `state`'s.
 */
export function placementColumn(p: Placement): string {
  const parts = [`${p.machine}:${p.cwd ?? '?'}`];
  const kind = p.harness?.kind ?? p.harness?.instance;
  if (kind) parts.push(kind);
  const place = tabPlaceText(p.tab);
  if (p.observed) parts.push(`(observed${p.pane ? `, ${paneText(p.pane)}` : ''}${place ? `, ${place}` : ''})`);
  else if (p.model && p.modelSource === 'preset') parts.push(`(preset ${p.model})${p.effort ? ` ${p.effort}` : ''}`);
  else if (p.model) parts.push(`${p.model}${p.effort ? `/${p.effort}` : ''}`);
  else if (p.effort) parts.push(`effort ${p.effort}`);
  if (p.hosting === 'pane' && !p.observed) parts.push(p.pane ? `· pane ${paneText(p.pane)}${place ? ` (${place})` : ''}` : '· pane (not running)');
  else if (p.running === false) parts.push('(not running)');
  return parts.join(' ');
}

/**
 * The chat `/status` line: `Where: box-a ~/src/app · claude-code (claude) · running claude-x`,
 * `· pane herdr w1:p1` for an observed one in a pane, `· in herdr w1:p3 (started by agents-io)` for
 * one agents-io started in a tab while it runs there (`· in a herdr tab (not running)` when not),
 * `· away` while its machine is. The model chosen and the
 * effort are not repeated (the line above it says them, with a preset as `preset <name>`); what the
 * harness reported running is said, being nowhere else.
 */
export function whereLine(p: Placement): string {
  const parts = [`Where: ${p.machine}${p.cwd ? ` ${p.cwd}` : ''}`];
  if (p.harness) {
    const name = p.harness.target ?? p.harness.instance;
    parts.push(p.harness.kind ? `${p.harness.kind} (${name})` : name);
  }
  if (p.modelId) parts.push(`running ${p.modelId}`);
  const place = tabPlaceText(p.tab);
  if (p.observed) parts.push(p.pane ? `pane ${paneText(p.pane)}${place ? ` (${place})` : ''}` : 'observed');
  // Feature `session.pane`: its own terminal UI in a herdr tab agents-io opened.
  else if (p.hosting === 'pane') parts.push(p.pane ? `in ${paneText(p.pane)}${place ? ` (${place})` : ''} (started by agents-io)` : 'in a herdr tab (not running)');
  if (p.state === 'away') parts.push('away');
  // Launch material (PL-12): its rev, or why the latest launch went without it.
  if (p.launchMaterial) parts.push(p.launchMaterial.state === 'applied' ? `launch ${p.launchMaterial.rev ?? '(no rev)'}` : `launch skipped (${p.launchMaterial.reason ?? 'unknown'})`);
  return parts.join(' · ');
}
