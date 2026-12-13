import type { DatabaseSync } from 'node:sqlite';
import { databasePath, dbSession, parsed, validSession, when, withDb } from './native-history.js';
import { RecordDecoder, stringOf, listOf, type NativeRecord } from './native-records.js';

function turns(db: DatabaseSync, v2: boolean, id: string, limit: number, bytes: number, since: number) {
  const messages = v2 ? 'session_message' : 'message';
  const parts = v2 ? 'session_part' : 'part';
  const order = v2 ? 'seq DESC' : 'time_created DESC,id DESC';
  const fields = v2 ? ',seq,type' : '';
  const part = db.prepare(
    'SELECT substr(data,1,1048576) AS data' +
      (v2 ? ',type,call_id' : '') +
      ' FROM ' +
      parts +
      ' WHERE session_id=? AND message_id=? ORDER BY ' +
      (v2 ? 'ordinal' : 'id') +
      ' LIMIT 512',
  );
  const decoder = new RecordDecoder('opencode');
  const batches: NativeRecord[][] = [];
  const iter = db
    .prepare(
      'SELECT id,time_created,substr(data,1,1048576) AS data' +
        fields +
        ' FROM ' +
        messages +
        ' WHERE session_id=?' +
        (v2 && since ? ' AND seq>=?' : '') +
        ' ORDER BY ' +
        order +
        ' LIMIT ?',
    )
    .iterate(id, ...(v2 && since ? [since] : []), limit);
  let lastSeq = since;
  for (const row of iter) {
    const msg = parsed(row.data);
    if (!msg || typeof row.id !== 'string') continue;
    if (typeof row.seq === 'number') lastSeq = Math.max(lastSeq, row.seq);
    bytes -= stringOf(row.data).length;
    const role = row.type ?? msg.role;
    if (role === 'user' || role === 'assistant') {
      const content = [];
      for (const p of part.iterate(id, row.id)) {
        bytes -= stringOf(p.data).length;
        const bit = parsed(p.data);
        if (bit && !bit.synthetic && !bit.ignored) content.push({ type: p.type, callID: p.call_id, ...bit });
        if (bytes < 0) break;
      }
      // V2 user prompts live on the message itself. V1 prompts live in text parts.
      msg.content =
        role === 'user' && msg.text ? msg.text : content.length ? content : listOf(msg.content).length ? msg.content : (msg.text ?? msg.content);
      msg.role = role;
      if (role === 'user' && !msg.content?.length && (msg.files?.length || listOf(content).some((p) => p.type === 'file'))) msg.content = '[file]';
      // V2 emits an explicit idle outcome. An assistant message can finish while another
      // step is already pending (or the turn is being interrupted).
      if (v2 && msg.finish && !['error', 'aborted'].includes(msg.finish)) msg.finish = undefined;
    } else if (role !== 'idle' && role !== 'error' && role !== 'synthetic') continue;
    const records = decoder.decode({ ...msg, type: role, id: row.id }, row.id, when(row.time_created));
    if (v2) for (const record of records) if (record.k === 'user') record.untilIdle = true;
    batches.push(records);
    if (bytes <= 0) break;
  }
  return { rows: batches.reverse().flat(), lastSeq };
}

function jobs(db: DatabaseSync, v2: boolean, id: string, rows: NativeRecord[], requested?: (call: string) => boolean) {
  const children = new Set<string>();
  const calls = new Map<string, NativeRecord>();
  for (const row of rows) {
    if (row.k !== 'job' || !row.job) continue;
    const launch = calls.get(row.job);
    if (!launch) calls.set(row.job, row);
    else {
      row.call = launch.call;
      row.input = launch.input;
    }
  }
  const jobs: NativeRecord[] = [];
  if (v2 && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job'").get()) {
    for (const job of db
      .prepare(
        'SELECT id,child_session_id,kind,title,status,substr(output,1,16384) AS result,' +
          'substr(error,1,4096) AS error,time_created,time_updated FROM job WHERE session_id=? ORDER BY time_updated DESC LIMIT 64',
      )
      .iterate(id)) {
      if (!validSession(job.id)) continue;
      const state = stringOf(job.status).toLowerCase();
      const agent = validSession(job.child_session_id) ? job.child_session_id : undefined;
      if (agent) children.add(agent);
      if (calls.has(job.id) && /^(running|pending|queued)$/.test(state)) continue;
      jobs.push({
        k: 'job',
        key: 'job:' + job.id,
        call: calls.get(job.id)?.call ?? job.id,
        job: job.id,
        ts: when(job.time_created),
        name: agent ? 'Task' : 'shell',
        input: { description: stringOf(job.title) },
        ...(agent ? { agent } : {}),
        status: /^(failed|error)$/.test(state)
          ? 'failed'
          : /^(cancelled|canceled|killed|interrupted)$/.test(state)
            ? 'interrupted'
            : /^(complete|completed|done|exited|success|succeeded)$/.test(state)
              ? 'completed'
              : 'running',
        text: stringOf(job.error) || stringOf(job.result),
      });
    }
  }
  const table = v2 ? 'session_v2' : 'session';
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(' + table + ')')
      .all()
      .map((r) => r.name),
  );
  const extra = ['agent', 'time_busy', 'time_idle', 'idle_outcome']
    .filter((c) => columns.has(c))
    .map((c) => ',' + c)
    .join('');
  const childRows = db.prepare('SELECT id,time_created' + extra + ' FROM ' + table + ' WHERE parent_id=? ORDER BY time_updated DESC LIMIT 64').all(id);
  let remaining = 12;
  for (const child of childRows) {
    const agent = child.id;
    if (!validSession(agent)) continue;
    let parent = jobs.find((r) => r.agent === agent) ?? rows.find((r) => r.agent === agent);
    if (!parent && !children.has(agent) && columns.has('time_busy')) {
      parent = {
        k: 'job',
        key: 'child:' + agent,
        call: agent,
        agent,
        ts: when(child.time_created),
        name: 'Task',
        input: { subagent_type: stringOf(child.agent) },
        status:
          when(child.time_busy) > when(child.time_idle)
            ? 'running'
            : child.idle_outcome === 'failed'
              ? 'failed'
              : child.idle_outcome === 'interrupted'
                ? 'interrupted'
                : 'completed',
      };
      jobs.push(parent);
    }
    if (!parent?.call || (requested ? !requested(parent.call) : remaining-- <= 0)) continue;
    for (const r of turns(db, v2, agent, requested ? 512 : 48, requested ? 8 * 1024 * 1024 : 384 * 1024, 0).rows) {
      if (r.k === 'user' || r.k === 'text' || r.k === 'tool') {
        jobs.push({ ...r, key: agent + ':' + r.key, source: parent.call });
      }
    }
  }
  return jobs;
}

export function openCodeRows(path: string, lastSeq = 0, requested?: (call: string) => boolean) {
  const id = dbSession(path);
  if (!validSession(id)) throw new Error('missing OpenCode session id');
  return withDb(databasePath(path), (db, v2) => {
    const batch = turns(db, v2, id, 512, 8 * 1024 * 1024, Math.max(0, lastSeq - 48));
    const tasks = jobs(db, v2, id, batch.rows, requested);
    const active =
      v2 &&
      db
        .prepare('PRAGMA table_info(session_v2)')
        .all()
        .some((c) => c.name === 'time_busy')
        ? db.prepare('SELECT time_busy,time_idle FROM session_v2 WHERE id=?').get(id)
        : undefined;
    const busy = active ? when(active.time_busy) > when(active.time_idle) : undefined;
    // Keep message order (seq is stronger than timestamps, including for tied clock values).
    if (tasks.length) {
      tasks.sort((a, b) => a.ts - b.ts);
      const ordered: NativeRecord[] = [];
      let cursor = 0;
      for (const r of batch.rows) {
        while (cursor < tasks.length && tasks[cursor]!.ts < r.ts) ordered.push(tasks[cursor++]!);
        ordered.push(r);
      }
      batch.rows = ordered.concat(tasks.slice(cursor));
    }
    return { ...batch, busy };
  });
}
