// The local store every agent reads instead of calling each vendor itself: workspace/state/hq.db
// (SQLite through node:sqlite, no dependency). Adapters write normalized rows; nothing here names a vendor.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { WORKSPACE } from './config.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS people   (source TEXT, ext_id TEXT, name TEXT, handle TEXT, is_bot INTEGER DEFAULT 0, PRIMARY KEY (source, ext_id));
CREATE TABLE IF NOT EXISTS messages (
  source TEXT NOT NULL, id TEXT NOT NULL, kind TEXT DEFAULT 'chat', channel TEXT, thread TEXT, author TEXT, author_name TEXT,
  text TEXT, mentions TEXT DEFAULT '', at TEXT, url TEXT, unread INTEGER DEFAULT 0, PRIMARY KEY (source, id));
CREATE INDEX IF NOT EXISTS messages_thread ON messages (source, channel, thread);
CREATE TABLE IF NOT EXISTS issues (
  source TEXT NOT NULL, key TEXT NOT NULL, title TEXT, body TEXT, state TEXT, state_type TEXT, assignee TEXT, assignee_name TEXT,
  author TEXT, labels TEXT, url TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY (source, key));
CREATE TABLE IF NOT EXISTS comments (
  source TEXT NOT NULL, id TEXT NOT NULL, issue_key TEXT, author TEXT, author_name TEXT, body TEXT, at TEXT, PRIMARY KEY (source, id));
CREATE TABLE IF NOT EXISTS alerts (
  source TEXT NOT NULL, id TEXT NOT NULL, title TEXT, level TEXT, project TEXT, url TEXT, first_seen TEXT, last_seen TEXT,
  count INTEGER, status TEXT, PRIMARY KEY (source, id));
CREATE TABLE IF NOT EXISTS items (
  ref TEXT PRIMARY KEY, id INTEGER UNIQUE, role TEXT, kind TEXT, source TEXT, who TEXT, summary TEXT, link TEXT, reason TEXT, channel TEXT, thread TEXT,
  at TEXT, status TEXT DEFAULT 'open', draft TEXT, confidence REAL, note TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, last_ok TEXT, last_error TEXT, error_at TEXT, fails INTEGER DEFAULT 0, summary TEXT);
CREATE TABLE IF NOT EXISTS claims (key TEXT PRIMARY KEY, owner TEXT, what TEXT, at TEXT, until TEXT);
CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, at TEXT, channel TEXT, thread TEXT, key TEXT, source TEXT, text TEXT, status TEXT DEFAULT 'pending', out TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, reason TEXT, status TEXT DEFAULT 'queued', not_before TEXT, created TEXT,
  started TEXT, ended TEXT, pid INTEGER, exit_code INTEGER, tokens INTEGER, trace TEXT);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, agent TEXT, started TEXT, ended TEXT, result TEXT, summary TEXT, file TEXT);
CREATE TABLE IF NOT EXISTS outcomes (
  job INTEGER PRIMARY KEY, agent TEXT, started TEXT, ended TEXT, minutes INTEGER, tokens INTEGER, reason TEXT, outcome TEXT, worth INTEGER,
  what TEXT, cause TEXT, why TEXT, fix TEXT, evidence TEXT, confidence REAL, grounded INTEGER DEFAULT 0, error TEXT, judge TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, routine TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, prompt TEXT, job_id INTEGER, pid INTEGER, model TEXT, summary TEXT, result TEXT,
  created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_job ON sessions (job_id);
CREATE TABLE IF NOT EXISTS session_tasks (session_id TEXT NOT NULL, task_key TEXT NOT NULL, PRIMARY KEY (session_id, task_key));
CREATE INDEX IF NOT EXISTS session_tasks_key ON session_tasks (task_key);
CREATE TABLE IF NOT EXISTS session_messages (
  session_id TEXT NOT NULL, idx INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, at TEXT, PRIMARY KEY (session_id, idx));
CREATE TABLE IF NOT EXISTS answered (
  ref TEXT PRIMARY KEY, hash TEXT NOT NULL, waiting INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0, why TEXT, quote TEXT, confidence REAL, model TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY, channel TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS review_batch (id TEXT PRIMARY KEY, at TEXT, key TEXT, channel TEXT, source TEXT, text TEXT, digest_at TEXT);
CREATE TABLE IF NOT EXISTS kv (name TEXT PRIMARY KEY, value TEXT, at TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5 (ref UNINDEXED, source UNINDEXED, body);
`;

let db;
export const dbFile = () => process.env.HQ_DB ?? join(WORKSPACE, 'state/hq.db');

export function open(file = dbFile()) {
  if (db) return db;
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000;'); // before WAL: a second process must wait, not fail with SQLITE_BUSY
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

// Columns added after a table first shipped: an older store gets them on open. Append only.
const COLUMNS = [['jobs', 'tokens', 'INTEGER'], ['jobs', 'trace', 'TEXT'], ['messages', 'edited', 'TEXT'], ['alerts', 'users', 'INTEGER'], ['issues', 'due_date', 'TEXT'], ['runs', 'task', 'TEXT'], ['issues', 'moved_at', 'TEXT'], ['issues', 'plan', 'TEXT']];
function migrate(d) {
  for (const [table, col, type] of COLUMNS) {
    const have = d.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!have.includes(col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
}

/** Close and forget the handle (tests open a fresh in-memory store). */
export function close() { try { db?.close(); } catch { /* already closed */ } db = undefined; }

const IDENT = /^[a-z_]+$/;
/** INSERT … ON CONFLICT DO UPDATE for one row object; `key` = comma-separated conflict columns. */
export function upsert(table, row, key) {
  const cols = Object.keys(row);
  if (![table, ...cols].every((c) => IDENT.test(c))) throw new Error(`bad identifier in upsert(${table})`);
  const keys = key.split(',');
  const set = cols.filter((c) => !keys.includes(c)).map((c) => `${c} = excluded.${c}`).join(', ');
  open().prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
    ON CONFLICT (${key}) DO ${set ? `UPDATE SET ${set}` : 'NOTHING'}`).run(...cols.map((c) => row[c] ?? null));
}

export const all = (sql, ...p) => open().prepare(sql).all(...p);
export const get = (sql, ...p) => open().prepare(sql).get(...p);
export const run = (sql, ...p) => open().prepare(sql).run(...p);

/** Keep the full-text index in step with a row: one entry per ref. */
export function index(ref, source, body) {
  run('DELETE FROM search WHERE ref = ?', ref);
  if (body) run('INSERT INTO search (ref, source, body) VALUES (?, ?, ?)', ref, source, body);
}

/** Small named values (sync cursors, the usage-limit state). */
export function kv(name, value) {
  if (value === undefined) return get('SELECT value FROM kv WHERE name = ?', name)?.value ?? null;
  upsert('kv', { name, value: value === null ? null : String(value), at: new Date().toISOString() }, 'name');
  return value;
}

/**
 * One transaction for a batch of writes. IMMEDIATE: it takes the write lock when it begins, so a read-then-write inside it (the
 * next item id in derive) cannot interleave with another process; a deferred BEGIN fails with SQLITE_BUSY at its first write
 * when another process wrote after its read, and busy_timeout does not retry that.
 */
export function tx(fn) {
  const d = open();
  d.exec('BEGIN IMMEDIATE');
  try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
}
