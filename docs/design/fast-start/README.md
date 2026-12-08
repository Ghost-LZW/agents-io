# Fast Startup on Large Logs (`fast-start`)

> Status: Stage 0 Design Note (Approved after 2-round Adversarial Review: 0 P0, 0 P1)  
> Base commit: `50b30a1` (`SCHEMA_VERSION = 3`, `MIN_READER_VERSION = 1`)  
> Scope: Part A (O(1)/O(active) startup & handover, `A1`–`A4`) and Part B (three additive module/host relay seams)

## Goal

Eliminate log-size-proportional and table-size-proportional work from `Gateway.start()` so that both two-slot handovers (`aio host update`) and plain daemon restarts reach "channels connecting / serving" in **well under a second** — even on a log of about 270,000 events across ~117 sessions on a network file system — while preserving every crash-recovery, single-writer, single-consumer, and step-back invariant (`RS-2`–`RS-8`, `IN-1`–`IN-5`, `RQ-1`–`RQ-8`, `DL-1`–`DL-2`, `TS-1`–`TS-10`, PR #138 turn-scoped `requestId`).

**Stated start bound (Priority (a)):**
- **Local disk (warm or cold):** `< 100 ms` from `HostLock.acquire()` to `refusingInbound = false` / channels connecting on a ~270,000-event, ~117-session log (excluding external network/channel handshake RTT, external harness process startup, and `probeHarnesses()` for `probeAtStart` bridge harnesses at `gateway.ts:2387`).
- **Scale invariance:** Startup DB/index time stays **O(sessions + active + delta)** — invariant (ratio `< 2.0x` against a generous ceiling) when the `events` table (and companion daemon tables) grow **10x** larger (e.g., 27k → 272k events, or 270k → 2.7M events).

---

## 1. Measurements (Stage 0.1)

### 1.1 Synthetic Log Shape

Generated with `SqliteSessionLog` (`SCHEMA_VERSION = 3`, 4 KB pages, `WAL`, `PRAGMA wal_checkpoint(TRUNCATE)`):
- **272,058 durable events** across **117 sessions** (110 interactive sessions + 7 historical `run:*` sessions), **0 rows in `snapshots`**, **~353–377 MB** on disk (~90,431 4 KB pages; ~1.35–1.45 KB/row including `WITHOUT ROWID` B-tree leaf/overflow pages).
- **Heavy-tailed session distribution** (Zipf exponent `1.15`, top 5 sessions: `50,692`, `28,172`, `19,133`, `14,330`, `11,377` events; tail sessions `20–1,500` events) mirroring long-lived interactive sessions alongside short/archived/run sessions.
- **Event mix:** `session.placed`, `session.bound`, `input.admitted` (with full `InputRecord`), `turn.started`, `item.started` / `item.completed` (mix of inline ~260 B payloads and overflow ~2.2 KB tool results), `request.opened` / `request.resolved`, `text.snapshot`, `input.consumed`, `turn.completed`.
- **Active handover state:** `session_index` pre-populated and caught up (matching a steady-state `50b30a1` database); the top 2 heavy sessions hold an active running turn, an open approval request (`s:main:000`), and a queued input (`s:main:001`).
- **0.1x comparison DB:** Same 117-session Zipf shape with **27,242 events** (~59.3 MB, 15,174 pages) to verify scaling linearity.

### 1.2 Where Startup Time Goes Today (`50b30a1`)

Because `events` is declared `PRIMARY KEY (session_key, seq) WITHOUT ROWID` with the `json TEXT` payload clustered directly inside the B-tree leaf pages (`packages/session/src/sqlite-log.ts:178-183`), **every** distinct-session or head-seq query scans every leaf page of the entire `events` B-tree. In addition, several companion startup paths run unindexed scans on `WITHOUT ROWID` daemon tables or full-session `log.read(key, 0)` calls during adoption and index catch-up.

**Verified `EXPLAIN QUERY PLAN` & synchronous full-scan sites on `50b30a1`:**

| Caller | SQL Query / Call | `EXPLAIN QUERY PLAN` / Scan Scope | Pages / Rows Touched |
|---|---|---|---|
| `SqliteSessionLog.sessions()` (`sqlite-log.ts:227`) | `SELECT session_key FROM events UNION SELECT session_key FROM snapshots` | `MERGE (UNION) / SCAN events / SCAN snapshots USING COVERING INDEX` | **Full `events` B-tree (~90k pages)** |
| `SqliteSessionLog.heads()` (`sqlite-log.ts:407`) | `SELECT session_key, MAX(seq) AS head FROM (SELECT session_key, seq FROM events UNION ALL SELECT session_key, seq FROM snapshots) GROUP BY session_key` | `CO-ROUTINE / SCAN events / UNION ALL / SCAN snapshots / USE TEMP B-TREE FOR GROUP BY` | **Full `events` B-tree (~90k pages)** |
| `Hub.rebuildIndex()` → `restore()` (`hub.ts:281-291`, `sqlite-log.ts:337-341`) | 117× `SELECT json FROM events WHERE session_key = ? AND seq > 0 ORDER BY seq` | `SEARCH events USING PRIMARY KEY (session_key=? AND seq>?)` (repeated across all 117 sessions) | **Full `events` B-tree + overflow pages (all 272k rows `JSON.parse`d)** |
| `Lane.rebuildContext()` (`lane.ts:865`, `2253`) | `SELECT json FROM events WHERE session_key = ? AND seq > 0 ORDER BY seq` | `SEARCH events USING PRIMARY KEY (session_key=? AND seq>?)` | **Entire active session (~50.7k rows / ~38–65 MB per heavy session)** |
| `SqliteSessionLog.hasChecked()` (`sqlite-log.ts:220, 319`) | `SELECT 1 FROM events WHERE session_key = ? AND (json LIKE ? OR json LIKE ?) LIMIT 1` | `SEARCH events USING PRIMARY KEY (session_key=?)` | **Entire session until first hit (~50.7k rows when unchecked)** |
| `DaemonRecords` constructor (`records.ts:183-190`) | 5× startup prune statements (`inPrune`, `outPrune`, `obPrune`, `obPartPrune`, `causePrune`) | `SCAN daemon_inputs`, `SCAN daemon_outbox`, `SCAN daemon_outbound`, `SCAN daemon_outbound_parts` + subquery `SCAN daemon_outbound`, `SCAN daemon_causes` | **Full table scans; `daemon_outbox` rows are never deleted (`DL-2`, tombstoned `at = 0`), so `outPrune` grows linearly forever** |
| `FeedDeliverer.backfillCriticalNotices()` (`feed-deliverer.ts:1697-1712`) | `SELECT ... FROM wait_notices WHERE wait_id IS NULL AND (...) AND at >= ? ORDER BY seq ASC` | `SCAN wait_notices` | **Full `wait_notices` table scan on every startup** |
| `SessionIndex.build()` (`session-index.ts:983-992`) | `if (observedRow && first_line == null) src.read(key, 0)` | Full session scan on every startup | **Every observed session without a `user_message` re-scans `seq = 0..head` forever** |
| `Compositor.restore()` (`compositor.ts:741-765`, called in Step 6 `adoptRunningTurns`) | `hub.log.read(sessionKey, 0)` **twice** per active session with a channel reply route | `SEARCH events USING PRIMARY KEY (session_key=? AND seq>0)` × 2 | **2× entire active session** |
| `Gateway.hydrateLocalCatalogModel()` → `persistedCatalogModel()` (`gateway.ts:6180→3178→3111`) | `hub.log.read(sessionKey, 0)` on every adopting local session when `modelSource.configured` | `SEARCH events USING PRIMARY KEY (session_key=? AND seq>0)` | **Entire active session** |
| `harness/remote` `LogTurns.refresh()` (`filter.ts:441-442`, `session.ts:365`, `host.ts:735,981`), `adoptOpenTurn()` (`host.ts:442`), `setCursor()` (`host.ts:1450`) | `kernel.events(sessionKey, 0)` on every remote session open (Step 6 `adoptRunningTurns` & Step 9 `reopenPaneSessions`) | `SEARCH events USING PRIMARY KEY (session_key=? AND seq>0)` | **Entire remote session on open/adoption/reopen** |

**Measured timing breakdown on synthetic `events`-only DB (Node v24.16.0, local SSD vs artificially slowed reads modeling ~48 MB/s cold network file system):**

| Startup Phase (exact code site) | Empty DB (local) | 27k Events (local SSD) | 272k Events (local SSD, warm cache) | 272k Events (slow reads, ~48 MB/s cold NFS model) | Scaling w/ Log Size |
|---|---:|---:|---:|---:|---|
| Empty `Gateway.start()` baseline (lock, init, no channels) | `3.7 ms` (warm) / `15.1 ms` (first) | — | — | — | O(1) |
| `new SqliteSessionLog()` (open + `aio_schema_meta`) | `0.5 ms` | `0.7 ms` | `0.9 ms` | `~5 ms` | O(1) |
| `new SessionIndex()` → `log.heads()` (`gateway.ts:1110`, `session-index.ts:890`) | `0.1 ms` | `6.3 ms` | **`63.3–76.9 ms`** | **`~4,200–7,800 ms`** (cold full scan) | **O(N)** |
| `log.sessions()` × 6 calls (`runs.ts:341`, `gateway.ts:6106,6125,6234,6082`, `hub.ts:283`) | `0.1 ms` | `15.0 ms` (5×) | **`145–174 ms`** (5–6×) | Warm after `heads()`, else **O(N)** per uncached scan | **O(N)** |
| `Hub.rebuildIndex()` (`hub.ts:281-291`: 117× `snapshot()` + `JSON.parse` + `foldSnapshot`) | `0.0 ms` | `55.5 ms` | **`494–536 ms`** | **`8,308 ms`** (measured slow-read wrapper, 376 MB read) | **O(N)** |
| `adoptRunningTurns()` → `new Lane()` × 2 active heavy sessions (`lane.ts:865`, `2819`, `gateway.ts:6249`) | `0.0 ms` | `~17 ms` | **`~167–250 ms`** (`83.5 ms` per 50k-event `read(key, 0)`) | **`~800–1,600 ms`** per heavy active session | **O(N_active_session)** |
| **End-to-end `Gateway.start()` (stub harness, no external network)** | **`3.7 ms`** | **`~91 ms`** | **`1,111 ms`** (measured) | **`~8,300–12,000+ ms`** | **O(N)** |
| Post-start `hasChecked()` on 50k-event session (`sqlite-log.ts:319`) | `0.0 ms` | `9.2 ms` | **`77.2 ms`** | **`~800 ms`** | **O(N_session)** |

**Key finding:** Even on a fast local NVMe SSD with warm OS page cache, `Gateway.start()` already burns **1.11 s** on pure SQLite scans and `JSON.parse` (299× slower than an empty DB's 3.7 ms) and scales strictly **10.3×** across a 10× log increase — before even counting populated `daemon_*` / `wait_notices` tables, `Compositor.restore()`, `persistedCatalogModel()`, or remote `LogTurns.refresh()`. On a network file system with cold page cache, reading ~353–377 MB synchronously on the main thread stalls `Gateway.start()` for **~8–12 s**, completely swamping the keeper's brief drain→activate handoff.

---

## 2. Why `snapshots` Is Empty & Why Snapshots Alone Are Insufficient (Stage 0.2)

### 2.1 What Writes `snapshots` and Why It Has 0 Rows

- `snapshots (session_key PRIMARY KEY, seq, json)` (`packages/session/src/sqlite-log.ts:184-188`) is written **exclusively** by `SqliteSessionLog.compact(sessionKey, keep = 0)` (`sqlite-log.ts:384-395`).
- **No production code path ever calls `SqliteSessionLog.compact()`**. (The `.compact()` calls in `packages/kernel/src/gateway.ts:3772` and `packages/daemon/src/owner-commands.ts:347` invoke `Lane.compact()` for LLM context-window compaction, not log compaction. Only unit tests in `packages/session/test/{log,attention}.test.ts` and `packages/daemon/test/client-ops.test.ts` call `SqliteSessionLog.compact()`.)
- Therefore every deployed database has **0 rows in `snapshots`**.

### 2.2 Why Destructive `compact()` Cannot Simply Be Turned On

1. **Destroys durable history:** `compact()` runs `DELETE FROM events WHERE session_key = ? AND seq <= ?`, advancing `floor(sessionKey)`. That immediately breaks backward history paging (`readBefore` / `session.history`, `packages/kernel/src/external-view.ts:67`), `history.read`, `explain` audit trails, and `SessionIndex` column backfills on future upgrades.
2. **Corrupts `floor()` if used non-destructively:** `SqliteSessionLog.floor(sessionKey)` (`sqlite-log.ts:343-345`) returns `this.storedSnapshot(sessionKey)?.seq ?? 0`. Writing periodic non-destructive rows into `snapshots` without deleting `events` would make `read()` / `readBefore()` / `Hub.subscribe({ fromSeq })` treat retained events `<= snap.seq` as deleted, forcing synthetic snapshots instead of exact event replay.

### 2.3 What Startup With Snapshots Alone Would vs. Would Not Fix

Even if a separate non-destructive snapshot table cached every session's latest `SessionSnapshot`, **snapshots alone would NOT achieve O(1)/O(active) startup**:

| Operation | Fixed by Snapshots Alone? | Remaining Cost Without v4 Indexes |
|---|---|---|
| `Hub.rebuildIndex()` folding 272k events | Partially | Still reads & `JSON.parse`s 117 snapshots + scans `events` for `sessions()` |
| `SqliteSessionLog.sessions()` (called 6× in `Gateway.start()`) | **No** | `SELECT session_key FROM events UNION ...` **still full-scans 377 MB `events`** (`145–174 ms` local, seconds cold NFS) |
| `SqliteSessionLog.heads()` (called in `new SessionIndex()`) | **No** | `SELECT session_key, MAX(seq) FROM events ...` **still full-scans 377 MB `events`** (`63–77 ms` local, seconds cold NFS) |
| `Lane.rebuildContext()` (`lane.ts:865`) on active/reopened sessions | **No** | Still runs `log.read(sessionKey, 0)` on the entire history of every active session (`83.5 ms` per 50k-event session local, `~800 ms` cold NFS) |
| `Lane.restoreQueued()` (`lane.ts:2819`) & `Compositor.restore()` (`compositor.ts:749,760`) | **No** | Still runs `log.read(sessionKey, 0)` to recover `InputRecord` payloads, `admissions`, `render.anchor`, and question cards |
| `persistedCatalogModel()` (`gateway.ts:3111`) & remote `LogTurns.refresh()` (`filter.ts:442`) | **No** | Still scans entire session history on every adopting local / remote session |
| `DaemonRecords` startup prunes & `FeedDeliverer.backfillCriticalNotices()` | **No** | 6 unindexed full-table scans on `daemon_*` (including unbounded tombstoned `daemon_outbox`) and `wait_notices` |
| `Hub.locate({ requestId })` on late click miss (`hub.ts:324`) | **No** | Loops `this.log.sessions()` + `snapshot()` across all 117 sessions |
| `FeedDeliverer.lookupResolvedOutcome()` (`feed-deliverer.ts:1785`) | **No** | Calls `hub.log.read(sessionKey, 0)` to find historical `request.resolved` |
| `SqliteSessionLog.hasChecked()` (`sqlite-log.ts:319`) | **No** | Full per-session `json LIKE` scan (`77.2 ms` local on 50k-event session) |

---

## 3. The Design (Stage 0.3)

### 3.1 Priority (a): O(1)/O(active) Start Bound Independent of Log Size

#### Schema Version & Compatibility Gate (`TS-7`)
- **`SCHEMA_VERSION = 4`** (up from `3`)
- **`MIN_READER_VERSION = 1`** (unchanged — strictly additive tables, indexes, and standard SQLite triggers; `50b30a1` and older binaries read and write `events` and `snapshots` unmodified with zero errors).
- `aio_schema_meta` updates monotonically via `MAX(schema_version, 4)` and `MAX(min_reader_version, 1)`.
- **Strict `schemaVersion >= 4` gating for compatibility tests (`TS-7`):** All v4 DDL (`session_heads`, `session_inputs`, `session_requests`, `session_turns`, `aio_fast_start_meta`, indexes, triggers), one-time backfill, stale catch-up, fast-index query paths, and v4 writes inside `persist()` are gated strictly on `this.schemaVersion >= 4`. When `SqliteLogOptions.schemaVersion` is overridden to `3` (e.g., via `AIO_TEST_SCHEMA_VERSION=3` in `serve-keeper.ts:95` or compatibility tests), `SqliteSessionLog` behaves identically to a genuine v3 binary — writing only `events`/`snapshots` and exercising the v4 SQLite triggers during `v3 → v4 → v3 → v4` step-back tests.

#### New Additive v4 Tables, Indexes, and Triggers (`packages/session/src/sqlite-log.ts`)

`events` and `snapshots` remain **100% untouched** (`floor()` semantics preserved identically). We add four compact auxiliary tables (~1.7 MB total on a 272k-event / 377 MB DB — **< 0.5% overhead**), one metadata marker, and three tiny triggers:

```sql
-- 1. One row per session (~117 rows, ~100 KB total): authoritative head, durable snapshot,
--    active-recovery flags, U20 checked state, and compact lane context.
CREATE TABLE IF NOT EXISTS session_heads (
  session_key          TEXT PRIMARY KEY,
  head_seq             INTEGER NOT NULL,
  snapshot_seq         INTEGER NOT NULL DEFAULT 0,
  snapshot_json        TEXT,
  has_active_turn      INTEGER NOT NULL DEFAULT 0,
  has_pending_requests INTEGER NOT NULL DEFAULT 0,
  has_queued_inputs    INTEGER NOT NULL DEFAULT 0,
  has_checked          INTEGER NOT NULL DEFAULT 0,
  checked_seq          INTEGER NOT NULL DEFAULT 0,
  lane_ctx_seq         INTEGER NOT NULL DEFAULT 0,
  lane_ctx_json        TEXT,
  updated_at           INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Partial index: startup recovery reads ONLY active sessions (0–5 rows).
CREATE INDEX IF NOT EXISTS idx_session_heads_active
  ON session_heads(session_key)
  WHERE has_active_turn = 1 OR has_pending_requests = 1 OR has_queued_inputs = 1;

-- Partial index: step-back/crash delta detection reads ONLY lagging sessions (0 rows normally).
CREATE INDEX IF NOT EXISTS idx_session_heads_stale
  ON session_heads(session_key)
  WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq;

-- 2. Compact input index (zero JSON blobs; ~10k rows / ~800 KB across 272k events).
--    Strictly separates queued/new_turn, dispatched (incl. steer), and observe_only state
--    plus provenance flags so no disposition is ever conflated.
CREATE TABLE IF NOT EXISTS session_inputs (
  session_key          TEXT NOT NULL,
  input_id             TEXT NOT NULL,
  -- Dispatched membership (any disposition !== 'observe_only': queued | new_turn | steer):
  has_dispatched       INTEGER NOT NULL DEFAULT 0,
  -- Queued / new_turn ONLY (exact restoreQueued() semantics, lane.ts:2823-2829):
  queue_first_seq      INTEGER,         -- seq of first queued/new_turn admission
  queue_first_ts       INTEGER,         -- e.ts of first queued/new_turn admission
  queue_record_seq     INTEGER,         -- first queued/new_turn seq carrying b.input
  queue_admissions     INTEGER NOT NULL DEFAULT 0,
  -- observe_only ONLY (exact observe()/heldNotice()/observed()/handedCtx/unsettledInputsOf() semantics):
  has_observe          INTEGER NOT NULL DEFAULT 0,
  observe_first_seq    INTEGER,         -- first observe_only seq (preserves Lane.observed() first-seen order)
  observe_last_seq     INTEGER,         -- latest observe_only seq carrying b.input
  observe_content_hash TEXT,            -- SHA-256 of JSON.stringify([content, replyRoute, channelContext])
  observe_is_history   INTEGER NOT NULL DEFAULT 0,
  was_handed           INTEGER NOT NULL DEFAULT 0,  -- replaces in-memory handedCtx set (lane.ts:2141)
  -- Latest InputRecord provenance flags (for incremental ctxSeen on turn.started/adopted, lane.ts:2336-2339):
  is_watched           INTEGER NOT NULL DEFAULT 0,
  is_external          INTEGER NOT NULL DEFAULT 0,
  is_group             INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_key, input_id)
) WITHOUT ROWID;

-- Partial index: lazy Lane.observed() reads only observe_only rows in first-seen order.
CREATE INDEX IF NOT EXISTS idx_session_inputs_observe
  ON session_inputs(session_key, observe_first_seq)
  WHERE has_observe = 1;

-- 3. Turn-scoped request index (PR #138 RQ-1; ~2k rows / ~400 KB across 272k events).
--    Replaces Hub.locate() session scans, Lane.resolved* rebuilds, FeedDeliverer & remote LogTurns scans.
CREATE TABLE IF NOT EXISTS session_requests (
  session_key      TEXT NOT NULL,
  turn_key         TEXT NOT NULL,   -- turnId ?? '' (matches Lane turnReqKey)
  request_id       TEXT NOT NULL,
  state            TEXT NOT NULL,   -- 'open' | 'resolved' | 'expired_parked' | 'expired_unparkable' | 'closed'
  opened_seq       INTEGER NOT NULL, -- 0 if request.resolved arrived without prior request.opened
  resolved_seq     INTEGER,
  latest_seq       INTEGER NOT NULL, -- MAX(opened_seq, COALESCE(resolved_seq, 0)); avoids NULL-sort bugs
  audience         TEXT,            -- event audience (needed by remote TurnView.openRequests())
  decision_json    TEXT,
  by_json          TEXT,
  reason           TEXT,
  allow_session_as TEXT,
  secret           INTEGER NOT NULL DEFAULT 0,
  title            TEXT,
  fingerprint_json TEXT,            -- non-NULL iff request.opened metadata was recorded for this turn
  resume_hint      TEXT,
  resolved_ts      INTEGER,
  PRIMARY KEY (session_key, turn_key, request_id)
) WITHOUT ROWID;

-- Covering partial index: Hub.locate({ requestId }) checks open sessions first (O(1), LIMIT 2 for ambiguity).
CREATE INDEX IF NOT EXISTS idx_session_requests_by_req_open
  ON session_requests(request_id, session_key)
  WHERE state = 'open';

-- Covering index: Hub.locate({ requestId }) checks distinct sessions across history (LIMIT 2; never compares seq cross-session).
CREATE INDEX IF NOT EXISTS idx_session_requests_by_req
  ON session_requests(request_id, session_key);

-- Within-session PR #138 lookup: latest_seq DESC sorts open Turn 2 ABOVE expired Turn 1 (no NULL-last bug).
CREATE INDEX IF NOT EXISTS idx_session_requests_session_req_latest
  ON session_requests(session_key, request_id, latest_seq DESC);

-- Covering partial index: remote TurnView.openRequests() reads ONLY currently open rows for a session.
CREATE INDEX IF NOT EXISTS idx_session_requests_session_open
  ON session_requests(session_key, opened_seq, audience)
  WHERE state = 'open';

-- 4. Compact turn index (~5k–15k rows / ~400 KB across 272k events).
--    Backs O(1) HarnessKernel.turnView() for harness/remote (eliminating LogTurns full-session scans).
CREATE TABLE IF NOT EXISTS session_turns (
  session_key    TEXT NOT NULL,
  turn_id        TEXT NOT NULL,
  opened_seq     INTEGER NOT NULL,
  status         TEXT,              -- NULL while open; turn.completed.status once settled
  native_turn_id TEXT,              -- non-'o:' turn.started/adopted nativeTurnId
  PRIMARY KEY (session_key, turn_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_session_turns_native
  ON session_turns(session_key, native_turn_id)
  WHERE native_turn_id IS NOT NULL;

-- Marker set atomically at the end of one-time v3->v4 backfill.
CREATE TABLE IF NOT EXISTS aio_fast_start_meta (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  backfilled_at INTEGER NOT NULL
);

-- Triggers keep session_heads.head_seq exact even when an older binary (v3 / 50b30a1) writes
-- directly to `events` or `snapshots` during a step-back (TS-7).
CREATE TRIGGER IF NOT EXISTS aio_events_after_insert
AFTER INSERT ON events
BEGIN
  INSERT INTO session_heads (session_key, head_seq, updated_at)
  VALUES (NEW.session_key, NEW.seq, 0)
  ON CONFLICT(session_key) DO UPDATE SET
    head_seq = MAX(session_heads.head_seq, excluded.head_seq);
END;

CREATE TRIGGER IF NOT EXISTS aio_snapshots_after_insert
AFTER INSERT ON snapshots
BEGIN
  INSERT INTO session_heads (session_key, head_seq, snapshot_seq, snapshot_json)
  VALUES (NEW.session_key, NEW.seq, 0, NULL)
  ON CONFLICT(session_key) DO UPDATE SET
    head_seq = MAX(session_heads.head_seq, excluded.head_seq),
    snapshot_seq = CASE WHEN session_heads.snapshot_seq < NEW.seq THEN 0 ELSE session_heads.snapshot_seq END,
    snapshot_json = CASE WHEN session_heads.snapshot_seq < NEW.seq THEN NULL ELSE session_heads.snapshot_json END;
END;

CREATE TRIGGER IF NOT EXISTS aio_snapshots_after_update
AFTER UPDATE ON snapshots
BEGIN
  UPDATE session_heads
  SET head_seq = MAX(head_seq, NEW.seq),
      snapshot_seq = CASE WHEN snapshot_seq < NEW.seq THEN 0 ELSE snapshot_seq END,
      snapshot_json = CASE WHEN snapshot_seq < NEW.seq THEN NULL ELSE snapshot_json END
  WHERE session_key = NEW.session_key;
END;
```

#### Additive Companion Startup Indexes (`DaemonRecords`, `WaitRegistry`, `SessionIndex`)

To eliminate all 6 unindexed startup scans outside `events` (strictly additive, `MIN_READER_VERSION = 1` safe):

```sql
-- packages/kernel/src/records.ts (DaemonRecords constructor):
CREATE INDEX IF NOT EXISTS idx_daemon_inputs_at ON daemon_inputs(at);
-- Partial index excludes DL-2 tombstones (at = 0) so outPrune never grows with daemon lifetime:
CREATE INDEX IF NOT EXISTS idx_daemon_outbox_live_at ON daemon_outbox(at) WHERE at > 0;
CREATE INDEX IF NOT EXISTS idx_daemon_outbound_prune ON daemon_outbound(at) WHERE backend IS NULL;
CREATE INDEX IF NOT EXISTS idx_daemon_outbound_backend ON daemon_outbound(operation_id) WHERE backend IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_daemon_outbound_parts_at ON daemon_outbound_parts(at);
CREATE INDEX IF NOT EXISTS idx_daemon_causes_at ON daemon_causes(at);

-- packages/session/src/wait.ts (WaitRegistry constructor):
-- Paired with `ORDER BY +seq ASC` in FeedDeliverer.backfillCriticalNotices() so SQLite
-- always uses the partial index even without ANALYZE statistics:
CREATE INDEX IF NOT EXISTS idx_wait_notices_free_at ON wait_notices(at) WHERE wait_id IS NULL;
```

And in `packages/kernel/src/session-index.ts`:
- Add additive column `first_line_seq INTEGER` to `session_index` (following the exact same pattern as `listed_seq`, `archived_seq`, `route_seq`, etc., and updating `first_line_seq` in the live `touch` statement as well). In `SessionIndex.build()` (`session-index.ts:983-992`), run the `first_line_seq` backfill for `(row.first_line_seq ?? 0) .. row.seq` **before** line 981's tail catch-up (matching `listed_seq`/`archived_seq`/`route_seq`) so events in `(row.seq, head]` are not read twice. Observed sessions without a `user_message` event are scanned at most once per head advance instead of re-scanning `seq = 0..head` on every restart.

#### What `session_heads.lane_ctx_json` Stores (Bounded ~0.5–3 KB Per Session)
- `hasDispatched`: boolean — `true` once any durable `input.admitted` with `disposition !== 'observe_only'` occurs. Ensures `Lane.dispatched()` (`lane.ts:945-947`) stays exact across restarts (`this.hasDispatchedFromLog || this.known.size > 0`) without re-injecting chat history (`ingress.ts:897`) and without rollback of a failed live admission (`this.known.delete()`) corrupting log-backed state.
- `pendingCtx`: ordered array `[{ inputId, seq, handId, revised, sentAt?, isExternal?, isGroup? }]` (bounded by `CONTEXT_DEFAULTS.maxItems`, preserving `revised`, `handId`, and `sentAt` for `sentBefore()` history insertion ordering at `lane.ts:2143-2169`). On `Lane` open, `Lane` loads only these `<= maxItems` `InputRecord`s via `readBySeqs(key, seqs)`.
  - **Custom `LaneOptions.context.maxItems`:** If a caller constructs `Lane` with a non-default `o.context?.maxItems !== undefined && o.context.maxItems !== CONTEXT_DEFAULTS.maxItems`, `Lane` falls back to `rebuildContext(log.read(key, 0))` for 100% parity with custom bounds.
- `ctxDropped`: non-negative integer — incremented on `pendingCtx` overflow and reset to `0` on `turn.started`/`turn.adopted` when `last >= 0 || b.inputIds.some((id) => id.startsWith('ctxo_'))` (`lane.ts:2154,2203,2335`), preserving `ctxo_<turnId>` omission notices.
- `ctxSeen`: `{ any: boolean; external: boolean; group: boolean }` — updated incrementally on `turn.started`/`turn.adopted` using `pendingCtx` entries' `isExternal`/`isGroup` and `session_inputs`'s `is_watched`/`is_external`/`is_group` columns (`lane.ts:2236-2240,2333,2336-2339`).
- `people`: recent participants LRU (bounded by `PARTICIPANTS_MAX`).
- `awayToldBefore`: boolean (`notice { code: 'executor_away' }` since last `turn.started`/`turn.adopted`).
- `observeDecl`: latest `session.bound.observe` (or `null`).
- `turnStart`: `{ turnId: string; seq: number } | null` — preserves the **earliest** `turn.started`/`turn.adopted` `seq` for the currently open `turnId` (matching `log.ts:138`: never overwritten when a later `turn.adopted` arrives for the same `turnId`, cleared when `turn.completed` closes that `turnId`).
- `lastTurnStartSeq`: integer (`0` initially, updated to `e.seq` on **every** `turn.started`/`turn.adopted`) — used so an idle lane hydrating turnless (`turn_key = ''`) `replayableResolved` filters strictly by `resolved_seq > lastTurnStartSeq` (matching `lane.ts:2263`, which clears turnless `replayableResolved` on every turn start/adopt).

#### Exactness of Durable Snapshots, Shared-DB Transaction Safety, & Request Lifecycle
- **No ephemeral leakage:** `BaseSessionLog.metaOf(key).fold` includes ephemeral deltas (`text.delta`, ephemeral `headline`), whereas durable `restore()` folds only durable events (`sqlite-log.ts:389`). `SqliteSessionLog` maintains per-session `durableFold` and `laneCtx` updated **strictly on durable events**.
- **Shared-DB transaction nesting (`sqlite-log.ts:292-298,357-381`):** Because other writers sharing `log.db` (`DaemonRecords`, `SessionIndex`, `HostQueue`) may open a SQLite transaction directly on `log.db` while `this.savepoints === 0`, `persist(e)` **never** issues a bare `BEGIN IMMEDIATE` blindly. Instead, when `this.schemaVersion >= 4`:
  - Check `const nested = this.db.isTransaction;`.
  - If `nested` is `true`, wrap the multi-statement v4 write in `SAVEPOINT aio_persist` / `RELEASE aio_persist` (with `ROLLBACK TO aio_persist; RELEASE aio_persist` on error).
  - If `nested` is `false`, wrap in `BEGIN IMMEDIATE` / `COMMIT` (with `ROLLBACK` on error).
- **Rollback & exception safety:** Compute candidate next `durableFold` and `laneCtx` on cloned/staged state first (never mutating cached maps before SQLite writes succeed), execute all SQL statements, commit/release, and only then swap the staged `durableFold` and `laneCtx` into the in-memory maps. Snapshot and restore both `durableFold` and `laneCtx` inside `beginMemory()` / `commitMemory()` / `rollbackMemory()` alongside `meta` so an enclosing `Hub.batch()` rollback leaves zero stale in-memory state.
- **Per-event v4 maintenance inside `persist(e)`:**
  1. `INSERT INTO events (session_key, seq, json)` (trigger advances `head_seq`).
  2. Upsert `session_heads` with `snapshot_seq = e.seq`, `snapshot_json = JSON.stringify(nextDurableFold)`, active flags (`has_active_turn`, `has_pending_requests`, `has_queued_inputs`), `has_checked`/`checked_seq`, and `lane_ctx_seq`/`lane_ctx_json`.
  3. On `input.admitted`: upsert `session_inputs` updating ONLY the disposition-specific columns (`has_dispatched`; `queue_first_seq`/`queue_first_ts`/`queue_record_seq`/`queue_admissions` ONLY when `disposition === 'queued' || disposition === 'new_turn'`; `has_observe`/`observe_first_seq`/`observe_last_seq`/`observe_content_hash`/`observe_is_history` ONLY when `disposition === 'observe_only'`; and `is_watched`/`is_external`/`is_group` whenever `b.input` is present).
  4. On `turn.started` / `turn.adopted`:
     - Upsert `session_turns` (preserving earliest `opened_seq` on conflict for same `turn_id`, recording `native_turn_id` when `b.nativeTurnId !== undefined && !b.turnId.startsWith('o:')`).
     - For any `pendingCtx` entries taken/dropped up to `last` (`lane.ts:2330-2332`), set `was_handed = 1` on their `session_inputs` rows and update `ctxSeen` using `pendingCtx` + `session_inputs` provenance flags.
  5. On `turn.completed`:
     - Update `session_turns` (`SET status = b.status WHERE session_key = ? AND turn_id = ?`).
     - Close any remaining open requests for that turn in `session_requests` (`UPDATE session_requests SET state = 'closed' WHERE session_key = ? AND turn_key = ? AND state = 'open'`, matching `log.ts:157-179, lane.ts:2264-2269`).
  6. On `request.opened`: upsert `session_requests` (`turn_key = e.turnId ?? activeTurnId ?? ''`, `state = 'open'`, `opened_seq = e.seq`, `resolved_seq = NULL`, `latest_seq = e.seq`, `audience`, `allow_session_as`, `secret`, `title`, `fingerprint_json`).
  7. On `request.resolved`: upsert `session_requests` (`turn_key = e.turnId ?? activeTurnId ?? ''`, `state = reason === 'expired_parked' | 'expired_unparkable' ? reason : 'resolved'`, `resolved_seq = e.seq`, `latest_seq = e.seq`, `decision_json`, `by_json`, `reason`, `resume_hint`, `resolved_ts = e.ts`; preserving existing `opened_seq`, `allow_session_as`, `secret`, `title`, `fingerprint_json` on conflict, and preserving **first-wins** semantics per `harness/remote/src/filter.ts:470` / `RQ-1`: on conflict, only overwrite `state`/`resolved_seq`/`decision_json`/`by_json`/`reason`/`resume_hint`/`resolved_ts` when the existing row is in `state = 'open'` — never overwriting an already-resolved decision).
- Measured per-append cost on Node 24 (`PRAGMA synchronous = NORMAL` WAL): **`~0.03 ms`** (~31 µs) on v4, **`~0.028 ms`** (~28 µs) on v3 with triggers active — zero extra fsyncs.

#### Verified v4 & Companion Queries, `EXPLAIN QUERY PLAN`, and 10x Scaling

All plans below verified on Node v24.16.0 (`node:sqlite` / SQLite 3.49) without requiring `ANALYZE`:

| Caller | SQL Query | Verified `EXPLAIN QUERY PLAN` | 27k Events | 272k Events (10x) |
|---|---|---|---:|---:|
| Step-back / crash catch-up | `SELECT session_key, head_seq, snapshot_seq, lane_ctx_seq FROM session_heads WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq` | `SCAN session_heads USING INDEX idx_session_heads_stale` | `0.008 ms` | **`0.007 ms`** |
| `SqliteSessionLog.sessions()` | `SELECT session_key FROM session_heads` | `SCAN session_heads` (~117 rows) | `0.020 ms` | **`0.019 ms`** |
| `SqliteSessionLog.heads()` (`SessionIndex`) | `SELECT session_key, head_seq AS head FROM session_heads` | `SCAN session_heads` (~117 rows) | `0.039 ms` | **`0.036 ms`** |
| `activeSessions()` (`Hub.rebuildIndex`, `adoptRunningTurns`, `Runs.settleAllDangling`) | `SELECT session_key, snapshot_json FROM session_heads WHERE has_active_turn = 1 OR has_pending_requests = 1 OR has_queued_inputs = 1` | `SCAN session_heads USING INDEX idx_session_heads_active` | `0.050 ms` | **`0.038 ms`** |
| `Hub.locate({ requestId })` open check | `SELECT DISTINCT session_key FROM session_requests WHERE request_id = ? AND state = 'open' LIMIT 2` | `SEARCH session_requests USING COVERING INDEX idx_session_requests_by_req_open (request_id=?)` | `~0.015 ms` | **`~0.015 ms`** |
| `Hub.locate({ requestId })` historical ambiguity check | `SELECT DISTINCT session_key FROM session_requests WHERE request_id = ? LIMIT 2` | `SEARCH session_requests USING COVERING INDEX idx_session_requests_by_req (request_id=?)` | `~0.015 ms` | **`~0.015 ms`** |
| `lookupRequest({ sessionKey, requestId })` (PR #138) | `SELECT ... FROM session_requests WHERE session_key = ? AND request_id = ? ORDER BY latest_seq DESC LIMIT 1` | `SEARCH session_requests USING INDEX idx_session_requests_session_req_latest (session_key=? AND request_id=?)` | `~0.018 ms` | **`~0.018 ms`** |
| Remote `TurnView.openRequests()` | `SELECT request_id, turn_key, audience, opened_seq FROM session_requests WHERE session_key = ? AND state = 'open'` | `SEARCH session_requests USING COVERING INDEX idx_session_requests_session_open (session_key=?)` | `~0.012 ms` | **`~0.012 ms`** |
| Remote `TurnView.nativeTurn()` | `SELECT 1 FROM session_turns WHERE session_key = ? AND native_turn_id = ? LIMIT 1` | `SEARCH session_turns USING COVERING INDEX idx_session_turns_native (session_key=? AND native_turn_id=?)` | `~0.010 ms` | **`~0.010 ms`** |
| `hasInput()` (`Lane.known` / `observe` / `handedCtx`) | `SELECT ... FROM session_inputs WHERE session_key = ? AND input_id = ?` | `SEARCH session_inputs USING PRIMARY KEY (session_key=? AND input_id=?)` | `0.011 ms` | **`0.009 ms`** |
| Lazy `Lane.observed()` | `SELECT input_id, observe_last_seq FROM session_inputs WHERE session_key = ? AND has_observe = 1 ORDER BY observe_first_seq ASC` | `SEARCH session_inputs USING INDEX idx_session_inputs_observe (session_key=?)` | `~0.015 ms` | **`~0.015 ms`** |
| `hasChecked()` (`external-view.ts`) | `SELECT has_checked, checked_seq, head_seq FROM session_heads WHERE session_key = ?` | `SEARCH session_heads USING PRIMARY KEY (session_key=?)` | `0.009 ms` | **`0.009 ms`** |
| `DaemonRecords` prunes (`inPrune`, `outPrune`, `obPrune`, `obPartPrune`, `causePrune`) | `DELETE/UPDATE ... WHERE at < ?` (with `WHERE at > 0` / `WHERE backend IS NULL`) | `SEARCH daemon_* USING INDEX idx_daemon_*_at (at<?)` (+ `idx_daemon_outbound_backend` for `obPartPrune` subquery) | `~0.02 ms` | **`~0.02 ms`** |
| `FeedDeliverer.backfillCriticalNotices()` | `SELECT ... FROM wait_notices WHERE wait_id IS NULL AND (...) AND at >= ? ORDER BY +seq ASC` | `SEARCH wait_notices USING INDEX idx_wait_notices_free_at (at>?) \| USE TEMP B-TREE FOR ORDER BY` | `~0.02 ms` | **`~0.02 ms`** |
| **Total DB startup (`open` + `staleCheck` + `heads` + 4×`sessions` + `activeSnapshots` + prunes)** | **Zero `events` scans; zero full-table scans** | **Zero `SCAN events`; zero `SCAN daemon_*`; zero `SCAN wait_notices`** | **`~0.6 ms`** | **`~0.6 ms`** (**~1.05×** across 10× growth) |

#### How Every Startup Caller Uses v4 Indexes
- **`SqliteSessionLog`**: Exposes optional `SessionLog` fast-index methods (active only when `this.schemaVersion >= 4`): `activeSessions(prefix?)`, `hasInput(sessionKey, inputId)`, `inputMeta(sessionKey, inputIds)`, `observedInputs(sessionKey)`, `locateRequestSessions(requestId, opts?)`, `lookupRequest(ref)`, `turnRequests(sessionKey, turnKey, opts?)`, `openSessionRequests(sessionKey)`, `turnStatus(sessionKey, turnId)`, `hasNativeTurn(sessionKey, nativeTurnId)`, `laneContext(sessionKey)`, `readBySeqs(sessionKey, seqs)`. `MemorySessionLog` and custom logs need zero changes (callers gracefully fall back when optional methods are absent).
- **`SessionIndex`** (`gateway.ts:1110`, `session-index.ts:983`): `src.heads()` calls v4 `log.heads()` (**0.036 ms** instead of 69 ms); `first_line_seq` watermark prevents repeated full-session scans on observed sessions with `NULL first_line`; helper methods `observedKeys()` and `paneKeys()` serve `healObservedAgents()` and `reopenPaneSessions()` directly.
- **`DaemonRecords` & `WaitRegistry` / `FeedDeliverer`** (`records.ts:183-190`, `wait.ts:94`, `feed-deliverer.ts:1697`): The 7 additive indexes + `ORDER BY +seq ASC` turn all 6 startup prune/backfill scans into O(matching) index seeks.
- **`Runs.settleAllDangling()`** (`runs.ts:340`): Calls `log.activeSessions?.('run:')` instead of iterating all `log.sessions()`.
- **`Hub.rebuildIndex()` & `Hub.locate()`** (`hub.ts:281-341`):
  - `rebuildIndex()` queries ONLY `log.activeSessions()` (0–5 rows) to seed `where` and `openReqSessions`.
  - **Batch isolation (`packages/session/test/hub.test.ts:151`):** Every `log.activeSessions()` and `log.locateRequestSessions()` call in `Hub.locate()` MUST remain strictly guarded by `if (!this.frame)` so uncommitted writes inside `Hub.batch()` never leak to `locate()` before commit.
  - `locate({ turnId })` checks `where`, then (when `!this.frame`) `log.activeSessions()` (0–5 rows).
  - `locate({ requestId })` checks `openReqSessions` first; on miss (and when `!this.frame`), queries `log.locateRequestSessions(requestId, { openOnly: true })` (via `idx_session_requests_by_req_open`, `LIMIT 2`):
    - `length > 1` → populate `openReqSessions` and return `undefined` (ambiguous open request across multiple sessions).
    - `length === 1` → populate `openReqSessions`/`where` and return that sole session.
    - `length === 0` → check `this.where.get('req:' + requestId)`; if absent, query `log.locateRequestSessions(requestId)` (via `idx_session_requests_by_req`, `LIMIT 2`): if `length === 1`, return that single session; if `length > 1` (multi-session historical ambiguity, e.g., sequential IDs), return `undefined` (NEVER order cross-session by per-session `seq`, and NEVER leak another session's `resumeHint`; `ingress.ts:577` then runs its own multi-session-safe `lookupExpiredRequest`).
- **`Gateway.adoptRunningTurns()`** (`gateway.ts:6124`):
  - Iterates ONLY `log.activeSessions()` (excluding `run:` and observed sessions).
  - **`hydrateLocalCatalogModel()` → `persistedCatalogModel()` (`gateway.ts:3111`):** When `snap.turn` is present and `laneContext(key)?.turnStart?.turnId === snap.turn.turnId`, reads ONLY `log.read(key, Math.max(0, turnStart.seq - 1))` to check for a mid-turn `config.changed`. In the common case (no mid-turn `config.changed`), falls straight through to `this.runOverride(key)` with zero backward scan; ONLY when a mid-turn `config.changed` occurred does it walk backward from `turnStart.seq` using paged `log.readBefore(key, cursor, 128)`.
  - **`Compositor.restore()` (`compositor.ts:741-765`):** Reads `turnStartSeq = log.laneContext?.(sessionKey)?.turnStart?.seq`, performs a **single** bounded read `log.read(sessionKey, Math.max(0, turnStartSeq - 1))`, and reuses that slice for both `render.anchor` and `request.opened` (`kind === 'question'`), eliminating the two full-session reads per active route.
  - **`wasTurnCutOnRestart()` (`gateway.ts:6248`):** Uses `log.readBefore(key, head + 1, 32)` instead of `log.read(key, 0)`.
- **`Gateway.healObservedAgents()`, `reopenPaneSessions()`, `settleObservedLeftoverInputs()`**: `healObservedAgents()` and `reopenPaneSessions()` query `SessionIndex` (`observedKeys()`, `paneKeys()`) instead of `log.sessions()`; `settleObservedLeftoverInputs()` iterates `log.activeSessions()` filtered to observed sessions.
- **`harness/remote` (`filter.ts:441`, `session.ts:365`, `host.ts:442,735,981,1450`)**:
  - Add optional `head?(sessionKey: string): number` and `turnView?(sessionKey: string): HarnessTurnView` to `HarnessKernel` (`packages/protocol/src/harness-module.ts`), wired in `Gateway.harnessKernel()` (`gateway.ts:3230`) when `hub.log` exposes v4 indexes.
  - `HarnessTurnView` is backed directly by v4 `session_turns` (`opened`, `settled`, `nativeTurn`), `session_heads` (`activeTurn`, `openTurn`), and `session_requests` (`resolvedRequest`, `openRequests`) in O(1) — eliminating full-session `kernel.events(sessionKey, 0)` scans in `LogTurns.refresh()`, `adoptOpenTurn()`, and `setCursor()`, while cleanly falling back to `LogTurns` / `events()` when absent.
- **`Lane`** (`lane.ts:865`, `885`, `936`, `945`, `1047`, `2141`, `2461`, `2819`, `3064`, `3376`, `4716`):
  - When `log` exposes fast-index methods and `o.context?.maxItems` is default (`CONTEXT_DEFAULTS.maxItems`), `new Lane()` skips `rebuildContext(log.read(key, 0))` completely:
    - Hydrates `hasDispatchedFromLog`, `ctxDropped`, `ctxSeen`, `people`, `awayToldBefore`, `observeDecl`, `turnStart`, `lastTurnStartSeq` from `laneContext(key)` (~1 KB) and loads only the `<= maxItems` `pendingCtx` records via `readBySeqs(key, seqs)`.
    - Hydrates `replayableResolved` from `turnRequests(key, activeTurnId)` (when `snap.turn` is present) or `turnRequests(key, '', { resolvedAfterSeq: lastTurnStartSeq })` (when idle, strictly excluding pre-turn turnless resolutions, `lane.ts:2263`, and requiring `fingerprint_json IS NOT NULL`).
    - `dispatched()` returns `this.hasDispatchedFromLog || this.known.size > 0`.
    - `known` / `observe()` / `heldNotice()` / `history()` / `handedCtx` query `hasInput(key, id)` in O(1) (checking `hasDispatched`, `hasObserve`, `observeContentHash`, `observeIsHistory`, `wasHanded`).
    - `observed()` (`lane.ts:1047`) lazily queries `observedInputs(key)` (via `idx_session_inputs_observe` in `observe_first_seq ASC` order) + `readBySeqs(key, seqs)`, merged with any live in-memory revisions.
    - `handleEvent('request.resolved')` (`lane.ts:3064`) checks `this.resolvedByTurn.has(k)` and on miss consults `lookupRequest({ sessionKey, turnKey: reqTurnId ?? '', requestId: b.requestId })` across any turn (`resolved_seq !== null`).
    - `resolveCommand()` (`lane.ts:4716-4724`) consults `lookupRequest({ sessionKey, requestId })` (ordered by `latest_seq DESC LIMIT 1`, PR #138-exact) to distinguish `request_expired` (+ `resumeHint`) vs `already_resolved` vs `unknown_request`.
    - `restoreQueued()` (`lane.ts:2819`) reads `inputMeta(key, ids)` (using ONLY `queue_first_seq`, `queue_first_ts`, `queue_record_seq`, `queue_admissions`) + `readBySeqs(key, recordSeqs)` (only `|queued|` rows by PK).
    - `unsettledInputsOf()` (`lane.ts:2461, 3376, 4874-4896`): reads ONLY `log.read(key, Math.max(0, turnStartSeq - 1))` (using the earliest `turnStartSeq` for `turnId`) to collect `steer` admissions (`e.turnId === turnId`) and `input.consumed` / `input.rejected` / `input.cancelled` settlements, while resolving `hasDispatched` vs `hasObserve` membership for every candidate `id` AND its `@<seq>`-stripped base ID via `inputMeta(key, candidateIds)` from `session_inputs` (preserving pre-turn `observe_only` exclusion so context inputs are NEVER erroneously rejected `host_restarted`).
- **`FeedDeliverer.lookupResolvedOutcome()`** (`feed-deliverer.ts:1781`): Checks `log.lookupRequest({ sessionKey, requestId, turnId })` in O(1) before falling back to `readBefore`/`read`.

---

### 3.2 Priority (b): Standby Prewarm Before Handover (Local Disk vs. NFSv4)

**Honest SQLite WAL analysis:**
- **Local POSIX filesystems (`ext4`, `xfs`, `APFS`):** SQLite WAL uses a local shared-memory index (`-shm`, `mmap`'d on the same kernel). A standby process on the same host *could* open `log.sqlite` read-only (`mode=ro`), **but** doing so creates two real hazards: (1) holding a WAL read mark in `-shm` blocks the active slot's `PRAGMA wal_checkpoint()` during drain; (2) any events written by the active slot during drain invalidate the prewarmed snapshot, requiring a delta re-read after `host.lock` anyway.
- **Network file systems (NFSv4 / NFSv3 / SMB):**
  - Cross-host WAL `-shm` is officially unsupported by SQLite (`SQLITE_PROTOCOL` / corruption risk).
  - Even single-host same-pod NFSv4 read-only opens (`mode=ro`) require write-mappable `-shm` (failing with `SQLITE_READONLY_CANTINIT` if absent) and can stall the active writer's checkpoint; opening with `immutable=1` ignores `-wal` completely and returns stale/torn views while the old slot is writing.
- **Quantitative verdict once Priority (a) lands:** With v4 indexes + companion indexes, post-lock DB startup reads only ~15–45 pages (~60–180 KB) — **`< 1 ms` on local SSD** and **`< 30–50 ms` even on cold NFSv4**. Cross-process read-only SQLite prewarm saves `< 1 ms` locally while introducing `-shm` checkpoint-blocking and stale-read risks on NFSv4.
- **Decision:** Keep **`TS-1` strict — standby prewarm opens ZERO SQLite handles**.
  - **Prepared during standby `prewarm` (`packages/daemon/src/serve-keeper.ts`, zero DB opens, zero two-writer hazard, identical on local disk and NFSv4):** Node.js V8 boot, full ESM module graph import (`loadConfigModules`, built-in & plugin channel/harness modules without `probeHarnesses()`), and host + tenant config validation (`tenants.prepareAll()`).
  - **Fallback when cross-process RO prewarm is unavailable:** Not needed — there is no degraded mode on NFSv4 because both local disk and NFSv4 execute the exact same O(1)/O(active) post-lock path after `HostLock.acquire()`. (Note: on the one-time v3→v4 schema bump, the active old slot's pre-cutover `VACUUM INTO` backup runs in background before drain, which also warms the OS page cache with 0 ms consumer gap.)

---

### 3.3 Priority (c): Before Serving vs. After Serving (Background / Lazy)

Every piece of host state, when it runs, its exactness requirement at the first inbound message, and how all safety invariants hold:

| Component / Index | Runs When | Cost (272k DB, v4) | Exactness at First Message / Click | Invariants & Edge Cases |
|---|---|---:|---|---|
| **v4 delta catch-up (`idx_session_heads_stale`)** | **Before serving** (`new SqliteSessionLog`) | `0.01 ms` (0 stale rows); O(delta) after v3 step-back | **100% exact** — catches up any rows written by v3 (including `compact()` reconciliation) before any reader runs | Single-writer fenced by `HostLock` (`TS-1`); atomic per-session transaction; never applies an event twice |
| **`DaemonRecords` startup prunes** (`records.ts:183-190`) | **Before serving** (`new Gateway`) | `< 0.1 ms` (indexed seeks; tombstoned `daemon_outbox` excluded by `WHERE at > 0`) | **100% exact** — retention windows enforced without full-table scans | `DL-1`, `DL-2`, `PB-2` unchanged |
| **`SessionIndex`** (`gateway.ts:1110`) | **Before serving** (`new Gateway`) | `0.04 ms` (`log.heads()` reads `session_heads`; `first_line_seq` watermark avoids re-scans) | **100% exact** — every session's `cwd`, `natives`, `observe`, `pane`, `model`, `endedAt`, `archivedAt`, `firstLine` up to date | Only reads tail events if a crash left `session_index.seq < head_seq` |
| **`Runs.settleAllDangling()` & `Dispatches.settleDanglingRuns()`** | **Before serving** (Step 2) | `< 0.1 ms` (`activeSessions('run:')`) | **100% exact** — dangling runs settled `ambiguous` before waits/channels open | `RS-5`, `WN-2` unchanged |
| **`Hub.where` & `Hub.openReqSessions`** | **Before serving** (Step 6, `rebuildIndex`) + **Lazy O(1)** on late click | `0.04 ms` (`activeSessions()`) + `0.015 ms` on miss | **100% exact** — all open requests & active turns indexed immediately; late clicks check open then historical `session_requests` without comparing per-session `seq` cross-session | Multi-session bare `requestId` ambiguity preserved (`> 1` distinct sessions → `undefined`); `if (!this.frame)` prevents `Hub.batch()` uncommitted leaks |
| **`adoptRunningTurns()`** (`Compositor.restore`, `persistedCatalogModel`, remote `TurnView`) | **Before serving** (Step 6, while `refusingInbound = true`) | O(active): `~1–5 ms` + harness reattach | **100% exact** — adopting turns (`claude-code` hold, `codex` unix, `remote` `HX-9`) adopt under `adoptionBarrier`; non-adopting settle `ambiguous (host_restarted)` + `turn_cut` notice; **named-model rebind** (`hydrateLocalCatalogModel`), `Compositor.restore()`, and remote `TurnView` run in O(current-turn) / O(1) | `RS-2`, `RS-3`, `RS-7`, `HX-9`, `HX-11`; no early click can race before `adoptionBarrier` |
| **`restoreQueued()`** | **Before serving** (Step 6, inside `adoptRunningTurns`) | O(\|queued\|): `< 0.5 ms` (`session_inputs` queue columns + PK reads) | **100% exact** — FIFO `queue_first_seq` order, exact `attempts = queue_admissions - 1`, `queue_first_ts`, `awayToldBefore` preserved; gated behind `dangling` adoption | `RS-6`, `IN-1`, `IN-2`, `WN-3` — zero lost or double-run inputs; `observe_only` never conflated |
| **`Lane` hydration (`lane_ctx_json`, `session_inputs`, `session_requests`)** | **Lazy** (on first `Lane` open, active or idle) | `< 0.5 ms` per lane (`lane_ctx_json` + O(1) SQLite lookups) | **100% exact** on first message or late click — `dispatched()` via `hasDispatched`; `ctxDropped`/`ctxSeen`/`handedCtx` exact; `observed()` lazy via `idx_session_inputs_observe`; `unsettledInputsOf()` checks `session_inputs` for `observe_only` exclusion + `seq >= turnStartSeq` for settlements; **PR #138** ordered by `latest_seq DESC` within session | `RQ-1`, `RQ-2`, `IN-1`, `IN-5`, `RS-2`, `RS-6`, PR #138; idle `replayableResolved` filtered by `resolved_seq > lastTurnStartSeq` |
| **`RequestWaitStore`** (`gateway.ts:1119`) | **Before serving** (`new Gateway`, indexed table) | `< 1 ms` (small active/30d table) | **100% exact** — `initialWaitState`, `lookupExpired`, `prune(30d)` ready before `adoptRunningTurns` | `RQ-7`; reminder milestones fire only after harness confirmation |
| **`AppointedAgentManager`** (`gateway.ts:2416`) | **Before serving** (Step 6, `cleanupAfterRestart`) | `< 0.2 ms` (queries `pending_agent` rows only) | **100% exact** — stale `review_token_hash` cleared and dangling review dispatches cancelled (`host_restarted`) before serving | `RQ-8` |
| **`FeedDeliverer`** (`gateway.ts:2420`) | **Before serving** (Step 7 `start()`, async `reconcileOpenRequests`) | `< 1 ms` sync (`idx_wait_notices_free_at`); async reconciliation uses `session_requests` O(1) lookup | **100% exact** — `reconcileSending`, `drainStartupBuffer`, `backfillCriticalNotices` run before Step 8; `reconcileOpenRequests` closes withdrawn cards `[Withdrawn]` without scanning `events` | `FD-5`, `DL-1`, `DL-2` |
| **`ListenManager` & `ScheduleRegistry`** | **After serving** (Step 10, after channels & modules) | `< 1 ms` (small indexed tables) | **100% exact** — timers, wakes, and schedules fire only once channels, queues, and modules are ready | `WN-3`, `SC-1`; deterministic IDs (`timer:<id>`, `schedule:<id>:<ts>`, `wake:<hash>`) prevent duplicates |
| **`reopenPaneSessions()` & `warmCatalog()`** | **After serving** (Step 9, async non-blocking) | `0 ms` blocking (`SessionIndex.paneKeys()` + async `lane.open()` with O(1) remote `TurnView`) | Pane tabs re-follow asynchronously right after `refusingInbound = false` | Never delays channels or `aio.sock` |
| **`hasChecked()`** (`sqlite-log.ts:319`) | **Lazy** (on first external history/view query) | `0.009 ms` (`session_heads` PK lookup) | **100% exact** — `has_checked` maintained on append & backfilled once (`checked_seq === head_seq`); zero `json LIKE` scans | `U20`, `DL-7` |

**Invariant check:**
- **Never two writers (`TS-1`):** `HostLock` acquired before SQLite open; standby opens zero DBs; all v4 writes happen strictly on the single `SqliteSessionLog` connection inside transactions/savepoints.
- **Never an event applied twice (`TS-4`, `IN-5`, `RQ-1`):** `events` PK `(session_key, seq)` rejects duplicate seqs; `session_inputs` deduplicates every admitted `inputId` across restarts; `session_requests` deduplicates every `(session_key, turn_key, request_id)`; `snapshot_seq` watermarks ensure incremental catch-up reads strictly `seq > snapshot_seq`.

---

### 3.4 Priority (d): Upgrade From `50b30a1` & Step-Back Safety (`TS-7`)

#### First Upgrade From `50b30a1` (No Snapshots, No v4 Tables)
When v4 (`schemaVersion >= 4`) opens an existing v3 (`50b30a1`) database where `aio_fast_start_meta` is absent:
1. Logs once at `info` (via optional `SqliteLogOptions.log` wired to `Gateway.log` at `gateway.ts:1075`):  
   `fast-start: one-time v4 index backfill starting (upgrading from schema v3)...`
2. Runs **one streaming single-pass scan** (`SELECT session_key, seq, json FROM events ORDER BY session_key, seq` via `stmt.iterate()` — constant memory, never `.all()`), folding `session_heads`, `session_inputs`, `session_requests`, and `session_turns` in one SQLite transaction, installs the three triggers, and writes `aio_fast_start_meta (id = 1, backfilled_at = now)`.
   - Also folds any pre-existing `snapshots` rows first if `compact()` was ever used on a session (reconciling open requests/turns and syncing `checked_seq` / `has_checked` from `restoredSnap`).
   - **Measured one-time duration (synthetic 272k events / ~353–377 MB):** **`~590 ms`** on local SSD (already faster than a single `50b30a1` restart!) and ~6–8 s once on the synthetic ~48 MB/s cold-NFS model (well inside the keeper's 30 s readiness gate, and warmed by the pre-cutover `VACUUM INTO` backup).
3. Logs once at `info`:  
   `fast-start: one-time v4 index backfill complete (<N> sessions, <M> events in <X> ms); subsequent starts will not scan events.`
4. **Crash safety:** Because the backfill + `aio_fast_start_meta` marker commit atomically (or if interrupted by `SIGKILL` before commit, SQLite rolls back cleanly), a crash mid-upgrade leaves the DB valid for both v3 and v4 and retries cleanly on the next start.
5. **Every subsequent start (2nd start, every restart, every handover):** Sees `aio_fast_start_meta` present → skips backfill completely → runs only `idx_session_heads_stale` (**0.007 ms**) → **< 100 ms start bound**.

#### Step-Back to `50b30a1` + Re-Upgrade (`TS-7`)
Trace the full rollback cycle (including `compact()`):
1. **Upgrade v3 → v4:** `aio_schema_meta` becomes `{ schema_version: 4, min_reader_version: 1 }`; v4 tables and triggers exist; `backfilled_at` is set.
2. **Step-back v4 → v3 (`50b30a1` or `schemaVersion: 3`):**
   - `50b30a1` checks `min_reader_version (1) <= 3` → opens cleanly (`aio_schema_meta.schema_version` stays `4` monotonically per `TS-7`).
   - While serving live traffic, `50b30a1` appends new events to `events` (both to existing sessions and to brand-new sessions).
   - SQLite automatically fires `aio_events_after_insert` on every `INSERT`, advancing `session_heads.head_seq` while leaving `snapshot_seq` and `lane_ctx_seq` at their pre-step-back values (or `0` for new sessions).
   - If `50b30a1` resolves a request and runs `compact(key, keep)`, `aio_snapshots_after_insert`/`update` resets `snapshot_seq = 0, snapshot_json = NULL` when `snapshot_seq < NEW.seq`.
3. **Re-upgrade v3 → v4:**
   - v4 runs `SELECT session_key, head_seq, snapshot_seq, lane_ctx_seq FROM session_heads WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq` (`idx_session_heads_stale`, **0.007 ms**).
   - Catches up **only** the sessions touched by `50b30a1`:
     - **Normal delta (`floor <= prevSnapshotSeq`):** Reads strictly `seq > min(snapshot_seq, lane_ctx_seq)` for those sessions and atomically updates `session_heads`, `session_inputs`, `session_requests`, and `session_turns`.
     - **Compaction delta (`floor > prevSnapshotSeq` or `snapshot_seq === 0 && floor > 0`):** Restores `restoredSnap` from `snapshots`, **reconciles open rows** in `session_requests` against `restoredSnap.pendingRequests` (closing any `state = 'open'` row absent from `restoredSnap.pendingRequests` so a request resolved before `compact()` is never stuck `'open'` forever) and in `session_turns` against `restoredSnap.turn?.turnId`, syncs `checked_seq = MAX(checked_seq, floor)` (setting `has_checked = 1` if `restoredSnap.turn?.checked === true`), advances `lane_ctx_seq` to `floor`, and then replays any retained events `seq > floor`.
   - **Result:** Zero stale cached snapshots, zero stuck open requests after step-back `compact()`, zero lost `50b30a1` writes, zero full-table scans!

---

## 4. What a Plain Restart (No Keeper) Gains (Stage 0.4)

Because the entire speedup lives in `SqliteSessionLog`, `Hub`, `Lane`, `Compositor`, `DaemonRecords`, `WaitRegistry`, `SessionIndex`, `Runs`, `FeedDeliverer`, `harness/remote`, and `Gateway.start()` — with zero dependency on `packages/keeper` — a plain `aio serve` restart (systemd, launchd, Docker, `Recreate` pod, or crash recovery after `SIGKILL`) gets the **exact same algorithmic win**:
- **Local disk (synthetic 272k events):** `Gateway.start()` DB/recovery time drops from **~1,111 ms → ~5–15 ms** (~100× faster); only cold Node.js boot + ESM import (~0.6–1.5 s) and external channel WS handshakes remain.
- **Network file system (synthetic 272k events, ~353–377 MB):** Eliminates the multi-second synchronous full-log scan and event-loop freeze on every restart (~8–12 s in the synthetic ~48 MB/s cold-read model above), removing main-thread starvation during boot.
- **Runtime tail latency:** First message to an idle 50k-event session, late button clicks, `sessions` listings, remote session opens, and first `session.history` (`hasChecked`) all drop from **70–90 ms local (~800 ms in the cold-NFS model)** to **`< 0.1 ms`**.

---

## 5. Implementation Plan & Parallelism (Part A vs. Part B)

Part A and Part B are designed to run **in parallel** with **zero overlapping files** outside two cleanly disjoint regions of `packages/kernel/src/gateway.ts` (and disjoint protocol files: `harness-module.ts` in Part A vs `host.ts`/`module.ts`/`requests.ts` in Part B).

### 5.1 Part A — Fast Start (`A1`–`A4`)

**Files modified:**
- `packages/session/src/log.ts`: Optional fast-index methods on `SessionLog` (`activeSessions?`, `hasInput?`, `inputMeta?`, `observedInputs?`, `locateRequestSessions?`, `lookupRequest?`, `turnRequests?`, `openSessionRequests?`, `turnStatus?`, `hasNativeTurn?`, `laneContext?`, `readBySeqs?`); durable-only fold hook in `BaseSessionLog` (keeping `beginMemory()` / `commitMemory()` / `rollbackMemory()` exact).
- `packages/session/src/sqlite-log.ts`: Bump `SCHEMA_VERSION = 4` (`MIN_READER_VERSION = 1`); add optional `log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void` on `SqliteLogOptions`; gate ALL v4 DDL/triggers/backfill/catch-up/reads/writes on `this.schemaVersion >= 4`; v4 DDL (`session_heads`, `session_inputs`, `session_requests`, `session_turns`, `aio_fast_start_meta`, partial/covering indexes, 3 triggers); one-time streaming backfill with progress/duration logger; incremental `idx_session_heads_stale` catch-up with `compact()` open-request/turn/`checked_seq` reconciliation; transaction-nesting-safe (`this.db.isTransaction` → `SAVEPOINT` vs `BEGIN IMMEDIATE`) and staged rollback-safe durable append updates; fast `sessions()`, `heads()`, `restore()`, `hasChecked()`, and fast-index query implementations.
- `packages/session/src/hub.ts`: `rebuildIndex()` uses `activeSessions()`; `locate()` uses `locateRequestSessions()` / `activeSessions()` strictly guarded by `if (!this.frame)`, with zero cross-session `seq` ordering and strict multi-session ambiguity (`> 1` distinct sessions → `undefined`).
- `packages/session/src/lane.ts`: Fast constructor hydration via `laneContext()` + `turnRequests()` (falling back to `rebuildContext(read(key, 0))` for `MemorySessionLog` or custom `LaneOptions.context.maxItems !== CONTEXT_DEFAULTS.maxItems`); `hasDispatchedFromLog` for `dispatched()`; `ctxDropped`, `ctxSeen`, `was_handed` (`handedCtx`), `pendingCtx` (`revised`/`sentAt`), `lastTurnStartSeq` idle turnless filter; O(1) `known`/`observe`/`heldNotice`/`history` via `hasInput()`; lazy `observed()` via `observedInputs()` + `readBySeqs()`; O(1) late-click `already_resolved` / `request_expired` via `lookupRequest()` (`latest_seq DESC` PR #138-exact) and `handleEvent('request.resolved')` cross-turn lookup on miss; `restoreQueued()` via `inputMeta()` (queue-only columns) + `readBySeqs()`; `unsettledInputsOf()` resolving `observe_only` vs `dispatched` membership (and `@<seq>` base IDs) from `session_inputs` + scanning `seq >= turnStartSeq` (earliest turn seq) only for `steer`/settlements.
- `packages/session/src/compositor.ts`: `restore()` performs a single bounded `log.read(sessionKey, Math.max(0, turnStartSeq - 1))` reused for `render.anchor` and `request.opened` (`kind === 'question'`).
- `packages/session/src/wait.ts`: Add additive partial index `idx_wait_notices_free_at ON wait_notices(at) WHERE wait_id IS NULL`.
- `packages/protocol/src/harness-module.ts`: Add optional `head?(sessionKey: string): number` and `turnView?(sessionKey: string): HarnessTurnView` on `HarnessKernel`.
- `harness/remote/src/{filter.ts,session.ts,host.ts}`: Use `kernel.turnView?.(sessionKey)` and `kernel.head?.(sessionKey)` in `RemoteSession`, `ExecutorHost.adoptOpenTurn()`, `abandon()`, `withdrawOpenRequests()`, and `setCursor()` (falling back to `LogTurns` / `events()` when absent).
- `packages/kernel/src/records.ts`: Add the 6 additive startup-prune indexes (`idx_daemon_inputs_at`, `idx_daemon_outbox_live_at`, `idx_daemon_outbound_prune`, `idx_daemon_outbound_backend`, `idx_daemon_outbound_parts_at`, `idx_daemon_causes_at`).
- `packages/kernel/src/session-index.ts`: Add `first_line_seq` watermark column to eliminate permanent `first_line == null` re-scans; add `observedKeys()` and `paneKeys()` helpers.
- `packages/kernel/src/runs.ts`: `settleAllDangling()` uses `activeSessions('run:')`.
- `packages/kernel/src/feed-deliverer.ts`: `backfillCriticalNotices()` uses `ORDER BY +seq ASC` (forcing `idx_wait_notices_free_at`); `lookupResolvedOutcome()` uses `lookupRequest()` before fallback.
- `packages/kernel/src/gateway.ts` *(disjoint Part A sites only: `~L1075`, `~L3108–L3145`, `~L3230–L3240`, `~L6080–L6290`, `~L11425`)*: Wire `log` hook into `new SqliteSessionLog(...)` (`~L1075`); bound `persistedCatalogModel()` to `seq >= turnStartSeq` with lazy `readBefore()` only when a mid-turn `config.changed` exists (`~L3108–L3145`); expose `head` + `turnView` on `harnessKernel()` (`~L3230–L3240`); `adoptRunningTurns()` and `settleObservedLeftoverInputs()` iterate `activeSessions()`; `healObservedAgents()` and `reopenPaneSessions()` read `SessionIndex`; `wasTurnCutOnRestart()` uses `readBefore(key, head + 1, 32)`.
- `packages/session/test/schema-compat.test.ts`: Update `SCHEMA_VERSION` / `user_version` expectations from `3` to `4` (`L25`, `L32`, `L38`).

**Part A Test Plan (`A1`–`A4`):**
1. **`A1` Scale-invariance benchmark test** (`packages/session/test/fast-start.test.ts`, `packages/kernel/test/fast-start.test.ts`):
   - Generate synthetic Zipf logs at 1× (e.g., 5,000 events) and 10× (50,000 events) across 117 sessions with 0 snapshots plus populated `daemon_*` (including tombstoned `daemon_outbox` rows) and `wait_notices` rows; assert `EXPLAIN QUERY PLAN` for every startup query contains **no `SCAN events`**, **no `SCAN daemon_*`**, and **no `SCAN wait_notices`**; assert 10×/1× `Gateway.start()` ratio `< 2.0` (with generous ceiling `< 500 ms` to never flap on CI); verify `Lane` open, `Hub.locate`, `restoreQueued`, `Compositor.restore`, `persistedCatalogModel`, remote `TurnView`, and `hasChecked` stay O(1)/O(current-turn).
2. **`A2` Multi-process two-slot handover on large synthetic log** (`packages/daemon-e2e/test/fast-start-handover.test.ts`):
   - Seed a large synthetic log (e.g., 50k–100k+ events, 117 sessions, 0 snapshots) in a temp `dataDir`, run real `aio host keep` + `aio host update` with fake module channel, report `handoverMs` and `consumerGapMs`, and assert the consumer gap is of the order of the keeper's handoff (not scaling with log size).
3. **`A3` Regression parity**:
   - Existing restart/handover suites stay 100% green: kill-and-restart (`survive-restart` PRs #133–#136), `unsettledInputsOf()` with pre-turn `observe_only` + revised `@<seq>` context inputs and mid-turn `turn.adopted` + `steer`, `Lane.dispatched()` / chat history non-reinjection (`history.test.ts`), `ctxDropped` omission notices, `handedCtx` revision (`contextRevised: true`), `ctxSeen` provenance flags, `Lane.observed()`, `Hub.batch()` `locate()` isolation (`hub.test.ts:151`), multi-session bare `requestId` ambiguity, PR #138 turn-scoped `requestId` reuse (turn 1 expired → turn 2 open AND turn 2 resolved non-expired), turnless `replayableResolved` cleared across turns, `SessionIndex` `first_line` watermark, named-model rebind (`hydrateLocalCatalogModel` with and without mid-turn `config.changed`), waiting requests (`RQ-7`), appointed agents (`RQ-8`), timers/wakes (`WN-3`), schedules (`SC-1`), and `two-slot` E2E.
4. **`A4` Upgrade from `50b30a1` & step-back safety (`TS-7`)**:
   - Create a real v3 DB (`schemaVersion: 3`, 0 snapshots, no v4 tables), open with v4: verify explicit one-time backfill log via daemon logger (with counts & ms) and fast 2nd start (`< 50 ms`).
   - Step back to a simulated v3 writer (`schemaVersion: 3` — verifying all v4 code paths stay gated off), append events on existing & new sessions, resolve an open request and call `compact(key, 0)`, then reopen with v4: verify `idx_session_heads_stale` detects **only** the v3-modified sessions, reconciles the compacted resolved request (not stuck `'open'`), catches up `snapshot_json` / `session_inputs` / `session_requests` / `session_turns` / `checked_seq` accurately with zero full `events` scan, and keeps `aio_schema_meta` at `{ schemaVersion: 4, minReaderVersion: 1 }`.
   - Shared-DB transaction nesting test: open an external `BEGIN IMMEDIATE` on `log.db` with `savepoints === 0`, call `log.append()`, and verify `SAVEPOINT` commits/rolls back cleanly with zero `SQLITE_ERROR` and exact `durableFold`/`laneCtx` rollback.

### 5.2 Part B — Three Additive Relay Seams (Parallel With Part A)

Each seam is strictly additive, backwards-compatible, and independently testable:

1. **Seam B1: `KernelContext.timers.onChange` + host-protocol `timers.changed`**:
   - Protocol (`packages/protocol/src/host.ts`, `packages/protocol/src/module.ts`, `packages/protocol/src/index.ts`):
     - Define `TimerChangeEvent` and `TimersChanged` (`type: 'timers.changed'`) as **TypeBox schemas** in `packages/protocol/src/host.ts` (regenerating `packages/protocol/schema/*` via `pnpm schema`):
       - Timer branch: `{ kind: 'timer', action: 'added' | 'paused' | 'resumed' | 'cancelled' | 'fired' | 'expired', timerId, sessionKey, timer?: ListenTimer, ts }`
       - Schedule branch: `{ kind: 'schedule', action: 'put' | 'paused' | 'resumed' | 'removed' | 'fired' | 'updated', scheduleId, sessionKey?: string, schedule?: ScheduleView, ts }`
     - Add `'timers.changed'` to `HOST_EVENT_FRAME_TYPES` and support `HostHello.optIn: ['timers']` (host-role connection, mirroring `attention` and `slots`).
     - Keep `onChange?(origin: Origin, fn: (ev: TimerChangeEvent) => void): () => void` **optional** on the exported `KernelTimers` interface (`packages/protocol/src/module.ts:882`) for strict backwards-compatible additive evolution (enforcing owner-only `ID-10` `moduleOriginRefusal` + `origin.kind === 'human'`).
   - Session hooks (`packages/session/src/listen.ts`, `packages/session/src/schedule.ts`):
     - `ListenManager`: optional `onTimerChange` fired **strictly post-commit** (never inside `markDelivered` while `Hub.batch()` is uncommitted, preventing phantom `'fired'` events on `SelfWakeLimitError` or batch rollback), covering every transition: `addTimer` (`'added'`), `pauseTimer` (`'paused'`), `resumeTimer` (`'resumed'`), `cancelTimer` (`'cancelled'`), `markTargetDead` (`'cancelled'`/`'expired'`), post-commit fire delivery (`'fired'`), Phase-2 `{ settled: 'dropped' }` (`'expired'`), and auto-pause on `maxConsecutiveSelfWakes` (`onSelfWakeLimit`, emitting `'paused'` per auto-paused timer).
     - `ScheduleRegistry` / `ScheduleDispatcher` (`packages/session/src/schedule.ts:274,585`): optional `onScheduleChange` fired on `put` (`'put'`), `pause` (`'paused'`), `resume` (`'resumed'`), `remove` (`'removed'`), `ScheduleDispatcher` firing (`'fired'`), one-shot completion/auto-removal (`'removed'` when `nextAt === null` removes the schedule), and `lastFailure` updates (`'updated'`).
   - Kernel wiring (`packages/kernel/src/host.ts`, `modules.ts`, `client.ts`, `gateway.ts` `~L2110–L2180`):
     - Add `'timers'` to `OPT_INS` in `packages/kernel/src/host.ts:1203`.
     - Map internal `Schedule` → protocol `ScheduleView` in `Gateway` before emitting.
     - Fan out changes to opted-in host connections (`timers.changed`) and authorized `KernelContext.timers.onChange` subscribers, iterating a snapshot `[...this.timerChangeSubs]` with per-listener `try/catch` isolation; add `LocalClient.onTimersChanged()`.
2. **Seam B2: `KernelContext.slots` read + change seam**:
   - Protocol (`packages/protocol/src/module.ts`): Add `KernelSlots { status(): HostSlotsStatus | undefined; onChange(fn: (status: HostSlotsStatus) => void): () => void }` and optional `readonly slots?: KernelSlots` on `KernelContext` (read-only status, matching `AdminStatus.slots` and `host.slots.status`; always exposed on `KernelContext` so modules can subscribe before the first `slots.sync` arrives).
   - Kernel wiring (`packages/kernel/src/modules.ts`, `gateway.ts` `~L2465`): `slots.status()` returns `status ? structuredClone(status) : undefined`; `Gateway.updateSlotsStatus(status)` notifies a snapshot `[...this.slotChangeSubs]` with `structuredClone(status)` and per-listener `try/catch` isolation alongside `this.host.slotsChanged(status)`.
3. **Seam B3: `resumeHint` on `RequestChangeEvent` (`resolved`)**:
   - Protocol (`packages/protocol/src/requests.ts:343`): Add `resumeHint?: string` to the `{ type: 'resolved', ... }` branch of `RequestChangeEvent`.
   - Kernel wiring (`packages/kernel/src/gateway.ts` `~L9019–L9031`): When `b.reason === 'expired_parked' || b.reason === 'expired_unparkable'`:
     - For owner/host subscribers (`full === true`): attach `this.requestWait.lookupExpired({ sessionKey: e.sessionKey, requestId: b.requestId, ...(e.turnId !== undefined ? { turnId: e.turnId } : {}) })?.resumeHint ?? buildResumeHint(e.sessionKey, undefined, b.reason === 'expired_unparkable')` — using `lookupExpired()` so turnless requests (keyed `"idle:" + openedAt` in `request_wait_state`, `request-wait.ts:204`) resolve cleanly with their title intact after `reconcileResolvedWaitState`.
     - For non-owner subscribers (`full === false`): attach the generic title-scrubbed peer-safe hint `buildResumeHint(e.sessionKey, undefined, b.reason === 'expired_unparkable')`.

**Part B Files Modified (Zero Overlap With Part A Except Disjoint Regions of `gateway.ts`):**
- `packages/protocol/src/{host.ts,module.ts,requests.ts,index.ts}` + regenerated `packages/protocol/schema/*` (`pnpm schema`)
- `packages/session/src/{listen.ts,schedule.ts}`
- `packages/kernel/src/{host.ts,modules.ts,client.ts}` + `packages/kernel/src/gateway.ts` *(lines `~2110–2180`, `~2465`, `~9000–9035` only)*
- `docs/HOSTS.md`, `packages/kernel/test/relay-seams.test.ts`

**Part B Test Plan:**
- `timers.changed` host opt-in (`OPT_INS` includes `'timers'`) + `KernelContext.timers.onChange` fires post-commit on timer add/pause/resume/cancel/fire/expire/drop/self-wake auto-pause (and does NOT fire on rolled-back `Hub.batch()` / `SelfWakeLimitError`) and on `ScheduleRegistry`/`ScheduleDispatcher` put/pause/resume/remove/fire/one-shot completion/`lastFailure` update (mapped to `ScheduleView`); throwing listeners are isolated; non-owner / link / non-human origins rejected by ID-10.
- `KernelContext.slots.status()` returns `undefined` outside keeper and a defensive clone of `HostSlotsStatus` under keeper; `slots.onChange` emits defensive clones on `updateSlotsStatus()` transitions, isolates throwing listeners, and unsubscribes cleanly.
- `RequestChangeEvent` (`resolved`) carries `resumeHint` on `expired_parked` / `expired_unparkable` for both turned AND turnless (`turnId === undefined`, `"idle:" + openedAt`) requests (omitted on normal `allow_once`/`deny`), with non-owner subscribers receiving the title-scrubbed peer-safe hint.

### 5.3 Verification Gates (Both Parts)
- `pnpm build`, `pnpm schema` (Part B), `pnpm invariants:check`, `pnpm boundaries:check`, full unit + E2E suites.
- Boundary check (`scripts/boundaries.json`): zero cross-boundary imports; all core files stay vendor-neutral.
- Public-repo hygiene check: zero private hostnames, repo/plugin names, or deployment-identifying paths/numbers.
