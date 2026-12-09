// The coordination board in the store: source health, claims (one owner per task / PR / thread) and the status view.
import { all, get, run, upsert } from './store.mjs';

const nowIso = () => new Date().toISOString();

export function sourceOk(id, summary) {
  upsert('sources', { id, last_ok: nowIso(), fails: 0, summary: JSON.stringify(summary ?? {}).slice(0, 500) }, 'id');
}
export function sourceFailed(id, error) {
  const fails = (get('SELECT fails FROM sources WHERE id = ?', id)?.fails ?? 0) + 1;
  upsert('sources', { id, last_error: String(error).slice(0, 300), error_at: nowIso(), fails }, 'id');
}
export const sources = () => all('SELECT * FROM sources ORDER BY id');

/**
 * Take a claim on <key>. A live claim held by someone else is refused with the holder's name, so two sessions never work
 * the same task. Re-claiming your own claim extends it.
 */
export function claim(key, owner, { what = '', hours = 4 } = {}) {
  const now = nowIso();
  // One statement decides: the row is written only when the key is free, expired or already this owner's. A read followed by a
  // write let two sessions that claimed at the same moment both be told yes, the second overwriting the first.
  const r = run(`INSERT INTO claims (key, owner, what, at, until) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET owner = excluded.owner, what = excluded.what, at = excluded.at, until = excluded.until
    WHERE claims.until <= ? OR claims.owner = excluded.owner`, key, owner, what, now, new Date(Date.now() + hours * 36e5).toISOString(), now);
  if (r.changes) return { ok: true };
  const held = get('SELECT * FROM claims WHERE key = ?', key);
  return { ok: false, holder: held?.owner, what: held?.what, until: held?.until };
}
export function release(key, owner) {
  const r = run('DELETE FROM claims WHERE key = ? AND (? IS NULL OR owner = ?)', key, owner ?? null, owner ?? null);
  return r.changes > 0;
}
/** An agent whose session ended holds nothing: the dispatcher drops its claims. */
export const releaseOwner = (owner) => run('DELETE FROM claims WHERE owner = ?', owner).changes;
export const claims = () => all('SELECT * FROM claims WHERE until > ? ORDER BY at DESC', nowIso());

/** Everything the dispatcher and the board know, in one object (`hq status --json`, the web board's Agents view). */
export function status(cfg) {
  const lastRun = Object.fromEntries(all('SELECT agent, max(ended) AS ended, result FROM runs GROUP BY agent').map((r) => [r.agent, r]));
  return {
    sources: sources(),
    claims: claims(),
    jobs: all("SELECT * FROM jobs WHERE status IN ('queued', 'running') ORDER BY id"),
    limitUntil: get("SELECT value FROM kv WHERE name = 'limit:until'")?.value ?? null,
    agents: (cfg.agents ?? []).map((a) => ({ id: a.id, kind: a.kind ?? 'builder', roles: a.roles ?? [], reviewedBy: a.reviewedBy ?? null, last: lastRun[a.id] ?? null })),
    runs: all('SELECT * FROM runs ORDER BY ended DESC LIMIT 40'),
  };
}
