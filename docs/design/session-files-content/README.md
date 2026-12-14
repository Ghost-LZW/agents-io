# Session changes and working directory, readable on demand

> Status: design and staged build (2026-12-07).
> Builds on `docs/design/session-info/` (§4.2 `item.detail`, §4.5 `session.diff` and `session.files`), `docs/HOSTS.md` §4.36, and `docs/INVARIANTS.md` **SI-4** and **PL-6**.
> Proposed invariants: **SI-9** (on-demand item and session file diffs) and **SI-10** (on-demand read-only git status/diff and workspace browsing).

## 1. Motivation and principles

Today `agents-io` keeps the event stream small by design (**SI-4**): `ItemSummary.detail`, `diff.updated`, and `session.files` carry paths, operations, and line counts only. A person or an agent inspecting a session still needs to read:

1. **What one edit item changed** — structured hunks (old/new lines with line numbers where the harness gives them) for a completed `file_change` item, by session and item id.
2. **What a session changed** — per-turn and whole-session file lists (already present via `session.files` / `diff.updated`, extended with optional `turnId` on `session.files`) and, for one file, its recorded diff across a turn or the whole session; plus the live working tree's git status and uncommitted diff against `HEAD`.
3. **The working directory** — read-only browsing of one directory at a time (name, kind, size, modified time, gitignored flag, changed-in-session flag), bounded text file reads, and bounded file search by name.

Everything follows three framework rules:
- **Reachable on demand, never pushed**: hunks, file bodies, directory listings, and git output are never added to `item.completed`, `diff.updated`, `subscribe`, or `session.history`. **SI-4** stays intact.
- **Bounded everywhere**: every response caps bytes, lines, entries, and search depth, sets `truncated`, and returns a continuation (`nextCursor` or `nextStartLine`).
- **Full-tier gated, scoped, and read-only**: no writing, no deleting, no running hooks or external diff drivers.

## 2. Source of truth: session record vs live disk

The two classes of answers deliberately come from different sources on the session's machine and **can differ** (for example, when a file is edited again later in the session, modified externally, or committed):

| Capability | Frame | Source of truth | Differs from live disk? |
| --- | --- | --- | --- |
| One item's diff | `session.item.diff` | **Session record** (bounded non-streamed `item_diffs` side-store → legacy log `item.completed.native` → harness native transcript on the session's machine) | **Yes** — exact change made by that item when it ran; never synthesized from current disk. |
| Session / turn diff for one file | `session.diff.file` | **Session record** (chronological sequence of completed `file_change` items touching that file in the requested turn or whole session, plus turn-level diff fallback when per-item hunks are absent) | **Yes** — reflects only this session's (or turn's) recorded edits. |
| Working tree status | `session.git.status` | **Live disk** on the session's machine (`git status --porcelain=v2 -z --branch --untracked-files=all`) | **No** — live working tree right now; returns `{ isGit: false }` outside git checkouts. |
| Uncommitted file diff vs HEAD | `session.git.diff` | **Live disk** on the session's machine (`git diff --no-ext-diff --no-textconv -M HEAD -- <path>`, plus untracked / unborn-HEAD handling) | **No** — live net diff against `HEAD` right now. |
| Directory listing, file read, file find | `session.fs.list`, `session.fs.read`, `session.fs.find` | **Live disk** on the session's machine; `changed` badge joined with `session_files` index in the daemon | **No** — live filesystem right now. |

## 3. Capabilities, wire shapes, features, and CLI

### Features
- Host / client features (`FEATURES` in `client.features` / `host.hello`):
  - `session.item.diff` — `session.item.diff`, `session.diff.file`, and optional `turnId` on `session.files`.
  - `session.diff.outside` — owner at `full` tier sees recorded edits outside `cwd` + `extraDirs` (with `outside: true` on `SessionFileEntry` and `DiffFilePatch`, hunks included, no `outside_scope` refusal); non-owners and live disk reads (`session.fs.*`, `session.git.*`) remain strictly scoped.
  - `session.git` — `session.git.status`, `session.git.diff`.
  - `session.fs` — `session.fs.list`, `session.fs.read`, `session.fs.find`.
  - `session.fs.outside` — an owner can request `outside: true` for one named file in `session.fs.read`, for text and byte ranges.
- Executor features (`EXEC_FEATURES` / `EXEC_QUERY_OPS`):
  - `item.diff` — ops `session.item.diff`, `session.diff.file`.
  - `item.diff.outside` — executor honors `allowOutside: true` on `session.item.diff` / `session.diff.file` for owner queries (still fail-closed by default and `allowSecrets: false`).
  - `workspace` — ops `workspace.git.status`, `workspace.git.diff`, `workspace.fs.list`, `workspace.fs.read`, `workspace.fs.find`.

### Shared hunk shape
```ts
type DiffHunkLine = { kind: 'context' | 'add' | 'remove'; text: string; oldLine?: number; newLine?: number };
type DiffHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; header?: string; lines: DiffHunkLine[] };
type DiffFilePatch = {
  path: string;
  op: 'create' | 'edit' | 'delete' | 'move';
  fromPath?: string;          // on move / rename
  added?: number;
  removed?: number;
  binary?: true;
  oversized?: true;
  size?: number;
  outside?: true;
  secret?: true;
  redacted?: 'secret';
  hunks: DiffHunk[];
};
```

### Stage 1: Item and session diffs (`session.item.diff`)
- **`session.files`** (extended additively): `{ sessionKey, turnId? }` → `SessionFilesAnswer`. When `turnId` is omitted, reads the folded `session_files` index as before; when `turnId` is supplied, folds only that turn's events (respecting U20 withholding).
- **`session.item.diff`**: `{ sessionKey, itemId, path?, cursor?, maxLines?, maxBytes? }` →
  `{ sessionKey, itemId, turnId?, source: 'store' | 'log' | 'transcript' | 'none', available: boolean, reason?: 'no_content' | 'truncated_in_transcript' | 'compacted' | 'rewritten' | 'log_trimmed' | 'evicted' | 'machine_away' | 'unsupported' | 'not_found', files: DiffFilePatch[], outside: number, truncated: boolean, nextCursor?: string }`.
- **`session.diff.file`**: `{ sessionKey, path, turnId?, cursor?, maxLines?, maxBytes? }` →
  `{ sessionKey, path, turnId?, source: 'session_record', entries: Array<{ itemId?: string; turnId?: string; seq?: number; ts?: number; source: 'store' | 'log' | 'transcript' | 'turn_diff' | 'none'; available: boolean; reason?: string; patch?: DiffFilePatch }>, truncated: boolean, nextCursor?: string }`.
- **CLI**:
  - `aio files <sessionKey> [--turn <turnId>] [--json]`
  - `aio diff <sessionKey> --item <itemId> [--path <p>] [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]`
  - `aio diff <sessionKey> <path> [--turn <turnId>] [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]`

### Stage 2: Working tree git and workspace browsing (`session.git`, `session.fs`)
- **`session.git.status`**: `{ sessionKey, limit?, cursor? }` →
  `{ isGit: false, reason: 'not_a_git_repo' | 'git_unavailable' }` or
  `{ isGit: true, branch?, head?, ahead?, behind?, entries: Array<{ path, fromPath?, index, worktree, status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflicted', changed: boolean, secret?: true }>, total: number, truncated: boolean, nextCursor?: string }`.
- **`session.git.diff`**: `{ sessionKey, path, scope?: 'head' | 'staged' | 'unstaged', cursor?, maxLines?, maxBytes? }` →
  `{ isGit: false, reason: ... }` or
  `{ isGit: true, path, scope, status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'clean', fromPath?, binary?: true, oversized?: true, size?: number, secret?: true, redacted?: 'secret', added?: number, removed?: number, hunks: DiffHunk[], truncated: boolean, nextCursor?: string }`.
- **`session.fs.list`**: `{ sessionKey, path?, includeIgnored?, limit?, cursor? }` →
  `{ path, extraDirs?: string[], entries: Array<{ name, path, kind: 'file' | 'dir' | 'symlink' | 'other', size?, mtimeMs?, ignored: boolean, changed: boolean, secret?: true, symlinkTargetOutside?: true }>, truncated: boolean, nextCursor?: string }`.
- **`session.fs.read`**: `{ sessionKey, path, outside?: true, assetOf?, startLine?, maxLines?, maxBytes?, as?: 'bytes', offset? }` →
  - Text: `{ path, kind: 'text', size, mtimeMs, startLine, endLine, content, truncated, nextStartLine?, secret?: true }`
  - Binary: `{ path, kind: 'binary', size, mtimeMs }` (never bytes)
  - Oversized (> 4 MiB): `{ path, kind: 'oversized', size, mtimeMs, maxBytes }` (never bytes)
  - Secret blocked: `{ path, kind: 'secret', size, mtimeMs, secret: true }` (never bytes)
- **`session.fs.find`**: `{ sessionKey, query?, glob?, path?, maxDepth?, includeIgnored?, limit?, cursor? }` →
  `{ path, entries: Array<{ path, name, kind: 'file' | 'dir' | 'symlink', size?, mtimeMs?, ignored: boolean, changed: boolean, secret?: true }>, truncated: boolean, nextCursor?: string }`.
- **CLI**:
  - `aio git status <sessionKey> [--limit <n>] [--cursor <c>] [--json]`
  - `aio git diff <sessionKey> <path> [--scope head|staged|unstaged] [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]`
  - `aio diff <sessionKey> --git <path>` / `aio diff <sessionKey> --git-status`
  - `aio fs ls <sessionKey> [<path>] [--ignored] [--limit <n>] [--cursor <c>] [--json]`
  - `aio fs read <sessionKey> <path> [--start-line <n>] [--max-lines <n>] [--max-bytes <n>] [--json]`
  - `aio fs find <sessionKey> [--query <q>] [--glob <g>] [--path <p>] [--max-depth <n>] [--ignored] [--limit <n>] [--cursor <c>] [--json]`

## 4. Per-harness item diff availability, compaction, and rewrites

| Harness / Mode | Primary source | Line numbers | Missing content / compaction / rewrite behavior |
| --- | --- | --- | --- |
| Claude Code (headless) | `onItemDiff` side-store (`tool_use_result.structuredPatch`, `type === 'create'` `content`, fallback `Edit`/`MultiEdit`/`Write`/`NotebookEdit` inputs) + legacy `item.completed.native` + JSONL transcript | Exact from `structuredPatch` / `create` (`1..N`); computed via line diff for `Edit`/`MultiEdit` fallback (1-based within edited snippet when base line unknown) | Context compaction appends to JSONL; prior items remain readable. Subagent or `NotebookEdit` without input/patch returns `available: false, reason: 'no_content'`. |
| Claude Code (observed / pane) | Native JSONL transcript (`tool_use` + `toolUseResult`) on the session's machine | Same as headless | Context compaction appends; prior items remain readable. Missing/trimmed transcript reports `not_found` / `no_content`. |
| Codex (app-server) | `onItemDiff` side-store (`FileUpdateChange.diff` parsed as unified diff or apply_patch) + `turn/diff/updated` fallback + rollout JSONL | Exact from `@@ -a,b +c,d @@` headers when present; synthetic 1-based when apply_patch lacks line numbers | Context compaction appends to rollout JSONL. Items with empty `diff` report `available: false, reason: 'no_content'`. |
| Codex (observed) | Rollout JSONL (`event_msg` `item_completed` `FileChange` `changes[].diff` / `patch` / `diff`) on the session's machine | Same as app-server | Same as app-server. |
| ACP | `onItemDiff` side-store (`ToolCallContent` `{ type: 'diff', path, oldText, newText }` diffed into hunks) | Exact line numbers computed from `oldText` → `newText` | No disk transcript; once evicted from side-store (> 500 items / 8 MiB per session) reports `reason: 'evicted'`. `locations`-only edits without `diff` content report `reason: 'no_content'`. |
| Antigravity CLI (observed) | `transcript_full.jsonl` preferred, fallback `transcript.jsonl` on the session's machine (`PLANNER_RESPONSE` edit/write args + `GENERIC` unified diff output) | Exact from `GENERIC` unified diff when present; computed from `Target`/`Replacement` or `Content` when untruncated | Compact exporter replaces large args with `<truncated N bytes>` → if `transcript_full.jsonl` is absent and no unified diff is in `GENERIC`, reports `available: false, reason: 'truncated_in_transcript'`. If an in-place rewrite dropped earlier steps, reports `available: false, reason: 'rewritten'`. |

## 5. Bounds, scope, secrets, authorization, and invariants

### Bounds (`WORKSPACE_LIMITS`)
- Diff responses: default 400 lines / 128 KiB, max 2000 lines / 512 KiB, max 100 files per item, max 100 items per file diff, max 4096 chars per line.
- Directory list: default 200 entries, max 500 entries.
- File read: default 200 lines / 64 KiB, max 1000 lines / 256 KiB; files > 4 MiB return `kind: 'oversized'` with size only, never bytes.
- File find: default 100 entries / depth 8, max 500 entries / depth 16, max 20,000 visited entries.
- Git status: default 200 entries, max 1000 entries; subprocess timeout 10 s; `--no-ext-diff --no-textconv --no-color --` always passed (no shell, no external drivers).
- Side-store (`item_diffs`): max 256 KiB per item, max 500 items and 8 MiB per session (FIFO eviction).

### Scope
- **Live disk reads (`session.fs.*`, `session.git.*`, SI-10)**: the default roots are the session's `cwd` plus `extraDirs`. Only a full owner or host explicitly reading one file can extend them to the machine's roots (`cwdRoots` on an executor). Every path is rejected on NUL bytes, resolved against the realpaths of allowed roots, and checked after `realpath` (or nearest existing ancestor's `realpath` for deleted files). Symlinks pointing outside allowed roots and `..` traversals are refused (`outside_scope`) and never followed during `list` or `find`.
- **Recorded session edits (`session.files`, `session.item.diff`, `session.diff.file`, SI-4 / SI-9 / `session.diff.outside`)**: this is the session's own recorded history, not a disk read. The owner/host at `full` tier sees recorded edits wherever the file is (home-shortened `~/…` under `$HOME`, else normalized `/…`, tagged `outside: true` when outside `cwd` + `extraDirs`), with hunks returned and never refused `outside_scope`. Non-owner holders, `card`-tier readers, peer hubs, and fail-closed defaults still omit outside paths (counted in `outside`) and refuse `outside_scope` on `session.diff.file`. Secret-shaped paths keep their own rule both inside and outside `cwd`: tagged `secret: true` for a local owner at `full` tier (allowing UIs to gate behind an explicit click), and redacted (`redacted: 'secret'`, empty hunks) for non-owner holders and across executor links.

### Secrets-shaped files
Paths matching `.env`, `.env.*` (excluding `.env.example` / `.env.sample` / `.env.template`), private keys (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa`, `*.ppk`), and credential files (`.npmrc`, `.netrc`, `.pypirc`, `.pgpass`, `.aws/credentials`, `.docker/config.json`, `.ssh/id_*`, `.kube/config`, `kubeconfig`, `*credentials*.json`, `*secret*.{json,yaml,yml,toml}`):
- **`card` / `headline` / `final` tiers, backend keys, and unauthorized callers**: get **nothing** (`forbidden`).
- **Remote executor link (default)**: executors refuse to send bytes or hunks of secret-shaped files across the executor link (`kind: 'secret'`, `secret: true`, `redacted: 'secret'`, zero bytes/hunks) unless that executor explicitly enables `workspace.allowSecrets: true` (off by default). The host never pushes secrets to an executor.
- **Non-owner holder plugin**: gets metadata only (`kind: 'secret'` / `redacted: 'secret'`, zero bytes/hunks).
- **Local owner / host (`full` tier)**: may read on demand on the local machine; answers carry `secret: true` so clients can warn or mask.

### Authorization
Identical to `session.files` (**SI-4**): `full`-tier callers only (owner, host, console, or sole holder plugin); backend keys receive `forbidden { reason: 'backend_key' }`; outsiders receive `forbidden { reason: 'not_holder' }`; unknown sessions receive `not_found`. Non-owner holders respect U20 withholding (`withholding()`). Remote executor answers are strictly re-validated, clamped, and sanitized on the host before returning.

### Invariants
- **SI-9**: On-demand item and session file diffs (`session.item.diff`, `session.diff.file`) are never pushed in the event stream, stay bounded with continuation, gate as `full` tier, return outside-cwd recorded edits tagged `outside: true` for the owner/host at `full` tier while omitting/refusing outside paths for non-owners and fail-closed defaults, obey the secret-file policy inside and outside `cwd`, sanitize remote answers, and report missing/compacted/rewritten content honestly.
- **SI-10**: On-demand read-only git status/diff and workspace browse (`session.git.*`, `session.fs.*`) stay within authorized roots, enforce the secret-file policy, return raw bytes only for explicit bounded chunk requests, disable git external diff/textconv drivers, stay bounded with continuation, gate as `full` tier, and sanitize remote answers.
