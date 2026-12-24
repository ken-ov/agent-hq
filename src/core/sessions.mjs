// Agent sessions in the store: every session an agent opens is a row, from the moment its job is queued until it ends, with a status.
// The board reads these (prompt, linked tasks, conversation) and never any desktop app's session list.
// Tables: sessions, session_tasks (a task has many sessions; a session may touch several tasks), session_messages (the conversation).
// Status: in-queue · pending (waits for a usage limit or a hold) · in-process · done · stuck · failed · killed.
import { existsSync } from 'node:fs';
import { all, get, run, tx } from './store.mjs';
import { ws } from './workspace.mjs';

export const STATUSES = ['in-queue', 'pending', 'in-process', 'done', 'stuck', 'failed', 'killed'];
const now = () => new Date().toISOString();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const KEY_RE = /\b[A-Z][A-Z0-9]{1,7}-\d{1,6}\b/g;

/** Task keys named in `text` that have a workspace/tasks/<KEY>.md file (a stray "UTF-8" never becomes a task). */
export const keysIn = (text = '') => [...new Set(String(text).match(KEY_RE) ?? [])].filter((k) => existsSync(ws('tasks', `${k}.md`)));

export function upsertSession(s) {
  const cur = get('SELECT * FROM sessions WHERE id = ?', s.id) ?? { created_at: now() };
  const row = { ...cur, ...Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)), updated_at: now() };
  run(`INSERT INTO sessions (id, routine, status, reason, prompt, job_id, pid, model, summary, result, created_at, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, reason = excluded.reason, prompt = excluded.prompt, pid = excluded.pid, model = excluded.model,
         summary = excluded.summary, result = excluded.result, started_at = excluded.started_at, ended_at = excluded.ended_at, updated_at = excluded.updated_at`,
  row.id, row.routine, row.status, row.reason ?? null, row.prompt ?? null, row.job_id ?? null, row.pid ?? null, row.model ?? null, row.summary ?? null,
  row.result ?? null, row.created_at, row.started_at ?? null, row.ended_at ?? null, row.updated_at);
}
/** The tasks a session names itself: its own words and tool calls, never text it was handed (a tool result that lists the backlog). */
export const ownKeys = (msgs = []) => keysIn(msgs.filter((m) => m.role === 'assistant').map((m) => m.text).join('\n'));
export const linkTasks = (id, keys) => { for (const k of keys) run('INSERT OR IGNORE INTO session_tasks (session_id, task_key) VALUES (?, ?)', id, k); };

/** A job is owed (or waits until `notBefore`): a placeholder session `q<job>` says so. */
export function queued({ job, agent, reason, notBefore }) {
  const waiting = notBefore && Date.parse(notBefore) > Date.now();
  upsertSession({ id: `q${job}`, routine: agent, reason, job_id: job, status: waiting ? 'pending' : 'in-queue' });
  linkTasks(`q${job}`, keysIn(reason));
}

/** The session started for a job: the placeholder becomes the real row, with the full prompt. Returns its id. */
export function started({ job, agent, reason, prompt, pid, startedAt = now() }) {
  const id = `s${job}-${Date.parse(startedAt)}`;
  run('DELETE FROM session_tasks WHERE session_id = ?', `q${job}`); run('DELETE FROM sessions WHERE id = ?', `q${job}`);
  upsertSession({ id, routine: agent, reason, prompt, job_id: job, pid, status: 'in-process', created_at: startedAt, started_at: startedAt, ended_at: null });
  // Only the reason: the prompt carries the brief (every open task), which would link the session to the whole backlog.
  linkTasks(id, keysIn(reason));
  return id;
}

/** Back to the queue (usage limit / credential hold): the row records the attempt, the job gets its placeholder again. */
export function requeued(id, { job, agent, reason, notBefore, why }) {
  upsertSession({ id, status: 'killed', summary: why, ended_at: now() });
  queued({ job, agent, reason, notBefore });
}

export function ended(id, { code = 0, result = null, killed = false, summary = null, model = null } = {}) {
  const status = killed ? 'killed' : result === 'failed' || (result == null && code !== 0) ? 'failed' : result === 'partial' || result === 'stuck' ? 'stuck' : 'done';
  upsertSession({ id, status, result, summary: summary ?? undefined, model: model ?? undefined, ended_at: now() });
}

// Per-session message counters, so a stream of lines appends without a read each time.
const counters = new Map();
/** Condense one stream-json line of Claude Code into messages: text, and one line per tool call; tool errors are kept. */
export function condenseLine(raw) {
  if (!raw || raw[0] !== '{') return [];
  let e; try { e = JSON.parse(raw); } catch { return []; }
  if ((e.type !== 'user' && e.type !== 'assistant') || e.isMeta || !e.message || e.parent_tool_use_id) return [];
  const c = e.message.content;
  const parts = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
  const out = [];
  for (const p of parts) {
    if (p.type === 'text' && p.text?.trim()) out.push({ role: e.type, kind: 'text', text: clip(p.text.trim(), 6000) });
    else if (p.type === 'tool_use') {
      const i = p.input ?? {};
      const arg = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.description ?? i.prompt ?? '';
      out.push({ role: 'assistant', kind: 'tool', text: clip(`${p.name}${arg ? ` · ${String(arg).replace(/\s+/g, ' ')}` : ''}`, 400) });
    } else if (p.type === 'tool_result' && p.is_error) {
      const t = typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content.map((x) => x.text ?? '').join(' ') : '';
      out.push({ role: 'user', kind: 'error', text: clip(t.replace(/\s+/g, ' '), 300) });
    }
  }
  return out;
}
/** Append what a runner's line carries to the session's conversation, and link the tasks it names. */
export function append(id, raw) {
  const msgs = condenseLine(raw);
  if (!msgs.length) return;
  let n = counters.get(id) ?? get('SELECT count(*) AS n FROM session_messages WHERE session_id = ?', id).n;
  tx(() => { for (const m of msgs) run('INSERT OR REPLACE INTO session_messages (session_id, idx, role, kind, text, at) VALUES (?, ?, ?, ?, ?, ?)', id, n++, m.role, m.kind, m.text, now()); });
  counters.set(id, n);
  linkTasks(id, ownKeys(msgs));
}
/** A plain-text runner has no stream: keep its last output as one agent message. */
export function appendText(id, text) {
  if (!String(text ?? '').trim()) return;
  const n = counters.get(id) ?? get('SELECT count(*) AS n FROM session_messages WHERE session_id = ?', id).n;
  run('INSERT OR REPLACE INTO session_messages (session_id, idx, role, kind, text, at) VALUES (?, ?, ?, ?, ?, ?)', id, n, 'assistant', 'text', clip(String(text).trim(), 6000), now());
  counters.set(id, n + 1);
  linkTasks(id, keysIn(text));
}
export const forget = (id) => counters.delete(id);

/** A dispatcher that died left sessions in-process: they are failed, their jobs go back to the queue (`job` = only that job's). */
export const recoverSessions = (job = null) => run("UPDATE sessions SET status = 'failed', ended_at = ?, summary = coalesce(summary, 'dispatcher stopped while it ran') WHERE status = 'in-process' AND (? IS NULL OR job_id = ?)", now(), job, job).changes;

export function list(limit = 600) {
  const rows = all(`SELECT s.id, s.routine, s.status, s.reason, s.summary, s.result, s.created_at, s.started_at, s.ended_at, s.job_id,
      substr(s.prompt, 1, 300) AS prompt, (SELECT count(*) FROM session_messages m WHERE m.session_id = s.id) AS messages
    FROM sessions s ORDER BY coalesce(s.started_at, s.created_at) DESC LIMIT ?`, limit);
  const by = new Map();
  for (const t of all('SELECT session_id, task_key FROM session_tasks')) (by.get(t.session_id) ?? by.set(t.session_id, []).get(t.session_id)).push(t.task_key);
  return rows.map((r) => ({ ...r, tasks: by.get(r.id) ?? [] }));
}
export function detail(id) {
  const s = get('SELECT * FROM sessions WHERE id = ?', id);
  if (!s) return null;
  return { ...s, tasks: all('SELECT task_key FROM session_tasks WHERE session_id = ?', id).map((r) => r.task_key), messages: all('SELECT role, kind, text, at FROM session_messages WHERE session_id = ? ORDER BY idx', id) };
}
