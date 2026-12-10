// Agent health and the agents flow, for the board and `hq status`: what each agent is doing, how its last runs went, how work
// moves from intake to review, and a list of what needs attention (stale sources, holds, failing agents, starved jobs, sessions
// too short to be worth starting). Plain reads of the store and the workspace; no model.
import { all, get, kv } from './store.mjs';
import { sources } from './board.mjs';
import { tasks, redoItems } from './workspace.mjs';

const H = 36e5;
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** The pipeline stages of the flow view, in order. An agent sits in one: `stage` in its config, else from its kind and roles. */
export const STAGES = [
  { id: 'manage', title: 'Manage', does: 'reads the whole situation, re-routes stuck work' },
  { id: 'intake', title: 'Intake', does: 'sources are synced into the local store' },
  { id: 'triage', title: 'Triage & answer', does: 'answers people, turns bugs and alerts into tasks' },
  { id: 'find', title: 'Find work', does: 'looks outside for problems and better ways' },
  { id: 'build', title: 'Build', does: 'works tasks end to end, with evidence' },
  { id: 'review', title: 'Independent review', does: 'grades finished runs; a miss goes back to its builder' },
  { id: 'release', title: 'Release', does: 'ships, announces, watches after the release' },
  { id: 'evolve', title: 'Evolve', does: 'turns the judge\'s fixes into one measured change; reverts what made it worse' },
];
export function stageOf(agent) {
  if (agent.stage && STAGES.some((s) => s.id === agent.stage)) return agent.stage;
  if (agent.kind === 'reviewer') return 'review';
  if (agent.kind === 'manager') return 'manage';
  if (agent.roles?.length) return 'triage';
  return 'build';
}

/** Pure: last results (newest first) -> how many failed in a row from the newest. */
export const failsInRow = (results) => { let n = 0; for (const r of results) { if (r !== 'failed') break; n++; } return n; };

export function agentsHealth(cfg, now = Date.now()) {
  return (cfg.agents ?? []).map((a) => {
    const job = get("SELECT * FROM jobs WHERE agent = ? AND status IN ('running', 'queued') ORDER BY status = 'running' DESC, id LIMIT 1", a.id);
    const runs = all('SELECT result, ended, summary FROM runs WHERE agent = ? ORDER BY ended DESC LIMIT 10', a.id);
    const last = runs[0] ?? null;
    return {
      id: a.id, kind: a.kind ?? 'builder', stage: stageOf(a), model: a.model ?? cfg.runner.model ?? null, describe: a.describe ?? null,
      enabled: a.enabled !== false, reviewedBy: a.reviewedBy ?? null, roles: a.roles ?? [],
      state: a.enabled === false ? 'off' : job?.status === 'running' ? 'running' : job ? 'queued' : 'idle',
      job: job ? { id: job.id, reason: job.reason, status: job.status, since: job.started ?? job.created } : null,
      last: last ? { result: last.result, ended: last.ended, summary: last.summary, agoH: Math.round((now - Date.parse(last.ended)) / H) } : null,
      done: runs.filter((r) => r.result === 'done').length, failsInRow: failsInRow(runs.map((r) => r.result)),
      schedule: [a.every ? `every ${a.every} min` : null, ...(a.at ?? []).map((t) => `at ${t}`), a.roles?.length ? `on ${a.roles.join('/')} items` : null].filter(Boolean).join(' · ') || 'on redo items',
    };
  });
}

/** What needs a person's eye about the system itself, most urgent first. Each: { kind, text }. */
export function attention(cfg, now = Date.now()) {
  const out = [];
  const every = (cfg.dispatcher?.syncEveryMin ?? 5);
  const enabled = Object.entries(cfg.adapters ?? {}).filter(([, o]) => o?.enabled).map(([id]) => id);
  for (const s of sources()) {
    const mcp = s.id.startsWith('mcp:'); // probed hourly (mcp-health.mjs): only a failure counts, never its age
    if (!enabled.includes(s.id) && !mcp) continue;
    if (s.fails) out.push({ kind: 'source', text: `${s.id}: ${s.fails} failed ${mcp ? 'start' : 'sync'}(s) in a row: ${s.last_error}` });
    else if (!mcp && s.last_ok && now - Date.parse(s.last_ok) > 4 * every * 60e3) out.push({ kind: 'source', text: `${s.id} last synced ${Math.round((now - Date.parse(s.last_ok)) / 60e3)} min ago (every ${every} min): is the dispatcher running?` });
  }
  const limit = kv('limit:until');
  if (limit && Date.parse(limit) > now) out.push({ kind: 'limit', text: `usage limit until ${new Date(limit).toLocaleString('sv').slice(0, 16)}: no session starts` });
  const auth = parse(kv('auth:error'));
  if (auth) out.push({ kind: 'auth', text: `the runner refused its credential ("${auth.message}"): set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in .env, then hq resume` });
  // A redo item several runs could not close: the dispatcher spaces its retries out (dispatcher.mjs redoWaitMin); a person decides.
  const redo = Object.groupBy(redoItems().filter((r) => r.status === 'open'), (r) => r.to);
  for (const [to, items] of Object.entries(redo)) {
    const ids = items.map((r) => r.id).join(', ');
    const n = get('SELECT count(*) AS n FROM jobs WHERE agent = ? AND reason = ?', to, `redo ${ids}`).n;
    if (n >= 3) out.push({ kind: 'redo', text: `${to}: ${n} runs did not close ${ids}; retries now wait longer each time. Rewrite the item or close it (hq redo close)` });
  }
  for (const a of agentsHealth(cfg, now)) {
    if (a.failsInRow >= 2) out.push({ kind: 'failing', text: `${a.id}: last ${a.failsInRow} runs failed` });
  }
  for (const j of all("SELECT * FROM jobs WHERE status = 'queued' AND created < ? ORDER BY created", new Date(now - 6 * H).toISOString())) {
    out.push({ kind: 'starved', text: `job #${j.id} ${j.agent} queued ${Math.round((now - Date.parse(j.created)) / H)} h: ${j.reason}` });
  }
  for (const a of cfg.agents ?? []) {
    const last = all("SELECT started, ended FROM jobs WHERE agent = ? AND status = 'done' AND started IS NOT NULL ORDER BY ended DESC LIMIT 10", a.id);
    const tiny = last.filter((j) => Date.parse(j.ended) - Date.parse(j.started) < 4 * 60e3).length;
    if (last.length >= 5 && tiny / last.length >= 0.6) out.push({ kind: 'tiny', text: `${a.id}: ${tiny} of its last ${last.length} sessions ran under 4 min; give it a gate or batch its triggers` });
  }
  return out;
}

/** The overview: counts for the greeting and the task pipeline. */
export function pipeline(now = Date.now(), days = 7) {
  const ts = tasks();
  const count = (s) => ts.filter((t) => t.stage === s).length;
  const since = now - days * 24 * H;
  const shipped = ts.filter((t) => t.stage === 'done' && t.mtime >= since).length;
  return { todo: count('todo'), doing: count('doing'), review: count('review'), blocked: count('blocked'), done: count('done'), shipped };
}

/**
 * The Shipped timeline: what got done in the window, newest first. A task's "## Done" lines (each starts with a time),
 * finished agent runs, and inbox items closed. Each: { at, kind: 'task'|'run'|'item', key, title, text }.
 */
export function shipped(days = 7, now = Date.now()) {
  const since = new Date(now - days * 24 * H).toISOString();
  const out = [];
  for (const t of tasks()) {
    for (const line of t.done) {
      const m = line.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})\s+(.*)$/);
      if (!m) continue;
      const at = new Date(`${m[1]}T${m[2]}`).toISOString();
      if (at >= since) out.push({ at, kind: 'task', key: t.key, title: t.title, text: m[3] });
    }
  }
  for (const r of all("SELECT * FROM runs WHERE result = 'done' AND ended >= ?", since)) out.push({ at: r.ended, kind: 'run', key: r.agent, title: r.summary, text: '' });
  for (const i of all("SELECT * FROM items WHERE status = 'done' AND updated >= ?", since)) out.push({ at: i.updated, kind: 'item', key: i.kind, title: i.summary, text: i.note ?? '' });
  return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);
}

/** Redo items and the last lessons: the review loop's follow-ups. */
export function followUps() {
  return { redo: redoItems().filter((r) => r.status === 'open') };
}

/** The last N runs, oldest first, and the latest failures. */
export function recentRuns(n = 25) {
  const runs = all('SELECT id, agent, result, ended, summary FROM runs ORDER BY ended DESC LIMIT ?', n);
  return { strip: [...runs].reverse(), failures: runs.filter((r) => r.result === 'failed').slice(0, 5) };
}
