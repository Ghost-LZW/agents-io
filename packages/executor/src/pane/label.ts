import { sessionTabLabel, type ExecPaneLabel } from '@agents-io/protocol';
import type { Journal, TabRecord } from '../journal.js';
import { liveOurs, type CloseDeps } from './close.js';

/**
 * A one-way hint, scoped to the tab generation we issued. A newer title supersedes an
 * in-flight read. Serialize the actual write with tab creation, close and other renames.
 * Never search for a replacement pane or use a cached observation to authorize a write.
 */
export class TabLabels {
  private readonly latest = new WeakMap<TabRecord, number>();

  async mirror(d: CloseDeps, journal: Journal, t: TabRecord, change: ExecPaneLabel,
    current: () => boolean, confirmsNative: () => Promise<boolean>): Promise<void> {
    const { bid, seq, label, labelId, pane, server } = change;
    if (bid !== t.bid || labelId !== t.labelId || t.server !== server || t.pane !== pane ||
        !t.label || !t.tab || !t.terminal || !t.uuid || !t.pid || t.start === undefined ||
        sessionTabLabel(label) !== label || seq <= (this.latest.get(t) ?? t.labelSeq ?? 0) || !current()) return;
    this.latest.set(t, seq);
    const valid = () => this.latest.get(t) === seq && t.labelId === labelId && t.pane === pane && current();
    const record = (value?: string) => {
      if (t.labelId === labelId) journal.append({ k: 'tab.label', bid, cid: t.cid, seq, ...(value !== undefined ? { label: value } : {}) }, true);
    };

    await d.herdr.serial(server, async () => {
      if (!valid()) return;
      if (t.label === label) return record(label);
      const checked = await d.herdr.check(server); // read-only, never start a server
      if (!checked.ok || !valid()) return;
      if (checked.server.id !== t.serverId) return record();
      if (!(await liveOurs(d, t)) || !valid() || !(await confirmsNative()) || !valid()) return;
      const proc = await d.herdr.processInfo(checked.server, pane);
      if (!proc || !valid()) return;
      if (proc.shellPid !== t.pid) return record();
      const panes = await d.herdr.panes(checked.server);
      if (!panes || !valid()) return;
      const matches = panes.filter(p => p.tab === t.tab || p.pane === pane || p.terminal === t.terminal);
      const root = matches[0];
      if (matches.length !== 1 || !root || root.exited || root.pane !== pane ||
          root.tab !== t.tab || root.terminal !== t.terminal ||
          (root.tabLabel !== undefined && root.tabLabel !== t.label)) return record();
      // Last read before the rename. Any external change permanently relinquishes this tab.
      const actual = await d.herdr.currentTabLabel(checked.server, t.tab);
      if (actual === undefined || !valid()) return;
      if (actual !== t.label) return record();
      // Once issued we must record the result even if a newer title arrived during the write.
      // A timeout may have written the label. Do not guess, retry, or reacquire ownership.
      const ok = await d.herdr.renameTab(checked.server, t.tab, label);
      record(ok ? label : undefined);
    });
  }
}
