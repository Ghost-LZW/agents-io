import type { DatabaseSync } from 'node:sqlite';
import type { SessionStore } from './native-kind.js';

type Journal = Exclude<SessionStore, 'opencode' | 'kilo'>;
type Row = Record<string, any>;

const columns = (db: DatabaseSync, table: 'sessions' | 'messages') =>
  new Set(
    db
      .prepare('PRAGMA table_info(' + table + ')')
      .all()
      .map((c) => c.name),
  );
function object(raw: unknown): Row {
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* a malformed optional column does not represent a user message */
    }
  }
  return {};
}
function array(raw: unknown): Row[] {
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      if (Array.isArray(value)) return value.filter((b) => b && typeof b === 'object');
    } catch {
      /* optional tool calls and content blocks */
    }
  }
  return [];
}
function timestamp(value: unknown) {
  if (typeof value === 'number') return Math.trunc(value > 1e11 ? value : value * 1000);
  if (typeof value !== 'string') return 0;
  // SQLite CURRENT_TIMESTAMP has no zone marker and is always UTC.
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value.replace(' ', 'T') + 'Z' : value) || 0;
}

export function journalSessions(db: DatabaseSync, kind: Journal, id?: string) {
  const has = columns(db, 'sessions');
  const where = [id ? 'id=?' : '1'];
  if (has.has('hidden')) where.push('COALESCE(hidden,0)=0');
  if (has.has('archived')) where.push('COALESCE(archived,0)=0');
  if (has.has('archived_at')) where.push('archived_at IS NULL');
  if (has.has('parent_session_id')) where.push("COALESCE(parent_session_id,'')=''");
  let fields: string;
  switch (kind) {
    case 'goose':
      fields = 'working_dir AS cwd, created_at AS birth, updated_at AS changed';
      if (has.has('session_type')) where.push("session_type NOT IN ('sub_agent','subagent','scheduled','task','hidden')");
      break;
    case 'devin':
      fields = 'working_directory AS cwd, created_at AS birth, last_activity_at AS changed, main_chain_id';
      break;
    case 'hermes':
      fields =
        (has.has('cwd') ? 'cwd' : 'NULL AS cwd') +
        ', started_at AS birth, ' +
        (has.has('last_activity_at') ? 'COALESCE(last_activity_at,started_at)' : 'started_at') +
        ' AS changed' +
        (has.has('model_config') ? ',model_config' : '');
      if (has.has('source')) where.push("COALESCE(source,'cli') IN ('cli','terminal','tui')");
      break;
  }
  const query = 'SELECT id,' + fields + ' FROM sessions WHERE ' + where.join(' AND ') + ' ORDER BY changed DESC LIMIT 128';
  return db
    .prepare(query)
    .all(...(id ? [id] : []))
    .map((r) => ({
      id: r.id,
      cwd: r.cwd || object(r.model_config).cwd,
      birth: timestamp(r.birth),
      changed: timestamp(r.changed),
      head: r.main_chain_id,
    }));
}

// Retain only the active ancestry. Each edge stays within one session, even
// when the same node number occurs on a different thread. Read newest first,
// then replay in original order. LIMIT bounds malformed and cyclic chains too.
function devin(db: DatabaseSync, id: string, head: number, count: number) {
  return db
    .prepare(
      'WITH RECURSIVE lineage(node_id,parent_node_id,n) AS (' +
        ' SELECT node_id,parent_node_id,0 FROM message_nodes WHERE session_id=? AND node_id=?' +
        ' UNION ALL SELECT m.node_id,m.parent_node_id,l.n+1 FROM message_nodes m JOIN lineage l ON m.node_id=l.parent_node_id' +
        ' WHERE m.session_id=? AND l.n+1<? LIMIT ?)' +
        ' SELECT m.node_id AS id,m.created_at AS ts,m.chat_message FROM lineage l JOIN message_nodes m ON m.node_id=l.node_id' +
        ' WHERE m.session_id=? ORDER BY l.n',
    )
    .iterate(id, head, id, count, count, id);
}

function hermes(db: DatabaseSync, id: string, count: number) {
  const names = columns(db, 'messages');
  const fields = ['tool_calls', 'tool_call_id', 'tool_name', 'display_metadata'].filter((k) => names.has(k));
  return db
    .prepare(
      'SELECT id,role,content,timestamp AS ts' +
        fields.map((k) => ',' + k).join('') +
        " FROM messages WHERE session_id=? AND role IN ('user','assistant','tool') ORDER BY id DESC LIMIT ?",
    )
    .iterate(id, count);
}

function goose(db: DatabaseSync, id: string, count: number) {
  const names = columns(db, 'messages');
  return db
    .prepare(
      'SELECT id,role,content_json,created_timestamp AS ts' +
        (names.has('metadata_json') ? ',metadata_json' : '') +
        ' FROM messages WHERE session_id=? ORDER BY id DESC LIMIT ?',
    )
    .iterate(id, count);
}

function gooseMessage(row: Row) {
  const meta = object(row.metadata_json);
  if (meta.userVisible === false || meta.turnContext) return;
  const content: Row[] = [];
  let tools = false;
  for (const part of array(row.content_json)) {
    if (part.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
    else if (part.type === 'toolRequest' && part.id && part.toolCall?.value) {
      const tool = part.toolCall.value;
      content.push({ type: 'tool_use', id: part.id, name: tool.name, input: tool.arguments ?? tool.args });
      tools = true;
    } else if (part.type === 'toolResponse' && part.id) {
      const result = part.toolResult;
      content.push({ type: 'tool_result', tool_use_id: part.id, content: result?.value, is_error: result?.status === 'error' });
    }
  }
  return { role: row.role, content, model: meta.inference?.requestedModel, usage: meta.usage, ...(tools ? { stopReason: 'tool_use' } : {}) };
}

/** The same normalization and database row keys drive incremental display,
 * cursor recovery and on-demand full reads. Do not expose hidden model input. */
export function journalMessages(db: DatabaseSync, kind: Journal, id: string, full: boolean): Row[] {
  const session = journalSessions(db, kind, id)[0];
  if (!session || (kind === 'devin' && !Number.isSafeInteger(session.head))) return [];
  const count = full ? 2048 : 512;
  const rows = kind === 'devin' ? devin(db, id, Number(session.head), count) : kind === 'goose' ? goose(db, id, count) : hermes(db, id, count);
  const seen = new Set<unknown>(),
    out: Row[] = [];
  let remaining = (full ? 64 : 8) * 1024 * 1024;
  for (const row of rows) {
    if (seen.has(row.id)) break;
    seen.add(row.id);
    for (const value of Object.values(row)) if (typeof value === 'string') remaining -= Buffer.byteLength(value);
    if (remaining < 0) break;
    let msg: Row | undefined;
    if (kind === 'devin') {
      msg = object(row.chat_message);
      if (msg.role === 'user' && msg.metadata?.is_user_input !== true) continue;
    } else if (kind === 'goose') msg = gooseMessage(row);
    else {
      if (object(row.display_metadata).model_only) continue;
      const content = array(row.content);
      msg = {
        role: row.role,
        content: content.length ? content : row.content,
        tool_calls: array(row.tool_calls),
        tool_call_id: row.tool_call_id,
        name: row.tool_name,
      };
    }
    if (!msg || !['user', 'assistant', 'tool'].includes(msg.role)) continue;
    out.push({ id: kind + ':' + String(row.id), timestamp: timestamp(row.ts), message: msg });
  }
  return out.reverse();
}
