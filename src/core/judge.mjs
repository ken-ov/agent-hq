// The outcome judge. A pass rate says a run followed its rubric; it does not say the session was worth running. Fixed rules
// cannot tell a session that moved real work from one that only looked busy, so a model does, with three fences:
//   - one call per finished session, through the runner's `ask` (no tools, no MCP, an empty folder) and a fixed prompt
//     (playbook/judge.md). The agent never judges itself.
//   - it reads a dossier this file builds: why the session started, its minutes and tokens, the agent's own run report (a claim)
//     and what it really did (the runner's trace: state-changing commands, edited files, its last words).
//   - the machine checks the judge: every quote the verdict cites must be in the dossier and the fields must be valid, else the
//     verdict is stored as ungrounded and never counted.
// Verdicts go to the `outcomes` table; src/core/effect.mjs adds them up for `hq effect` and the board.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.mjs';
import { all, get, upsert, kv } from './store.mjs';
import { stopped } from './workspace.mjs';

export const OUTCOMES = ['moved', 'partial', 'noop', 'harm'];
export const CAUSES = ['none', 'waits-on-human', 'waits-on-system', 'nothing-to-do', 'rework', 'wrong-target', 'ran-out', 'broke-something', 'too-costly'];
/** What each cause means, in plain words (the board's waste panel and `hq effect`). */
export const CAUSE_HELP = {
  'ran-out': 'stopped by the usage limit or its time limit before it finished',
  'nothing-to-do': 'opened, read, and found no work: a script could have known that',
  'waits-on-human': 'the next step was a person\'s (a decision, an approval, an answer)',
  'waits-on-system': 'blocked by a deploy, CI, another PR or a gate',
  'too-costly': 'it got a result, but for far more tokens than the result was worth',
  rework: 'did again what an earlier session had already done',
  'wrong-target': 'worked on the wrong thing',
  'broke-something': 'left something worse than it found it',
};
export const SETTLE_MIN = 4; // a session this fresh may still be writing its run report
export const DOSSIER_MAX = 12000;
export const JUDGE_DEFAULTS = { enabled: true, model: 'sonnet', everyMin: 30, max: 8, hours: 48 };

const one = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** Pure: everything the judge reads about one session. `reports` = [{ id, result, text }], `trace` = the runner's trace.
 *  At most DOSSIER_MAX: what the session did comes first, whole; the reports share the rest. */
export function dossier({ job, agent = {}, reports = [], trace }) {
  const t = trace ?? { tools: {}, work: [], files: [], last: '', tokens: {} };
  const minutes = job.ended && job.started ? Math.round((Date.parse(job.ended) - Date.parse(job.started)) / 60e3) : null;
  const toolLine = Object.entries(t.tools ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k.replace(/^mcp__/, '')} ${n}`).join(', ') || 'none';
  const cut = (arr, n) => (arr.length > n ? [...arr.slice(0, Math.ceil(n / 2)), `… ${arr.length - n} more …`, ...arr.slice(-Math.floor(n / 2))] : arr);
  const k = Math.round((t.tokens?.weighted ?? 0) / 1000);
  const lines = [
    `# Session (job ${job.id}) of ${job.agent}`,
    `Agent: ${agent.kind ?? 'builder'}${agent.describe ? `. Its job: ${one(agent.describe, 300)}` : ''}`,
    `Started for: ${one(job.reason, 300) || 'not recorded'}`,
    `Ran: ${minutes ?? '?'} min, exit ${job.exit_code ?? '?'}. Cost: ${k}k weighted tokens${t.model ? ` on ${t.model}` : ''}.`,
    '',
    '## What it actually did (from the runner trace)',
    `Tool calls: ${toolLine}`,
    `State-changing commands (${t.work?.length ?? 0}):`,
    ...(t.work?.length ? cut(t.work, 30).map((w) => `- ${w}`) : ['- none']),
    `Files it edited (${t.files?.length ?? 0}): ${cut(t.files ?? [], 20).join(', ') || 'none'}`,
    `Its last words: ${t.last || '(none)'}`,
    '',
    `## The agent's own run reports (${reports.length}; a claim, not proof)`,
    ...(reports.length ? [] : ['none: the session ended without a run report']),
  ];
  const each = Math.max(200, Math.min(3000, Math.floor((DOSSIER_MAX - lines.join('\n').length) / Math.max(1, reports.length)) - 80)); // 80: a report's own heading
  const text = [...lines, ...reports.map((r) => `### ${r.id} · result ${r.result}\n${String(r.text ?? '').trim().slice(0, each) || '(no report file)'}`)].join('\n');
  return text.length > DOSSIER_MAX ? `${text.slice(0, DOSSIER_MAX)}\n… (cut)` : text;
}

/**
 * Pure: the judge's raw answer + the dossier -> { ok, verdict?, error? }. Valid fields, and every evidence quote found in the
 * dossier (whitespace-insensitive). A verdict that cites nothing, or cites what is not there, is not grounded.
 */
export function parseVerdict(raw = '', dossierText = '') {
  const s = String(raw); const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return { ok: false, error: 'no JSON object in the answer' };
  let v; try { v = JSON.parse(s.slice(a, b + 1)); } catch (err) { return { ok: false, error: `bad JSON: ${err.message}` }; }
  if (!OUTCOMES.includes(v.outcome)) return { ok: false, error: `outcome ${JSON.stringify(v.outcome)} is not one of ${OUTCOMES.join('|')}` };
  if (typeof v.worth !== 'boolean') return { ok: false, error: 'worth is not true|false' };
  const cause = CAUSES.includes(v.cause) ? v.cause : 'none';
  const evidence = (Array.isArray(v.evidence) ? v.evidence : []).map(norm).filter(Boolean).slice(0, 3);
  const hay = norm(dossierText);
  const missing = evidence.filter((q) => !hay.includes(q));
  const verdict = {
    outcome: v.outcome, worth: v.worth, what: one(v.what, 160), cause, why: one(v.why, 200), fix: one(v.fix, 200) || 'none', evidence,
    confidence: Math.max(0, Math.min(1, Number(v.confidence) || 0)), grounded: evidence.length > 0 && missing.length === 0,
  };
  if ((verdict.outcome !== 'moved' || !verdict.worth) && cause === 'none') verdict.grounded = false; // a miss with no cause explains nothing
  return { ok: true, verdict, ...(missing.length ? { error: `quote not in the dossier: ${missing[0].slice(0, 80)}` } : {}) };
}

/** Finished model sessions with no verdict yet, oldest first. Idle jobs (a gate said "no work") never started a model. */
export function pending({ hours = JUDGE_DEFAULTS.hours, now = Date.now() } = {}) {
  const since = new Date(now - hours * 36e5).toISOString();
  const settled = new Date(now - SETTLE_MIN * 60e3).toISOString();
  return all(`SELECT * FROM jobs WHERE status = 'done' AND started IS NOT NULL AND ended >= ? AND ended <= ?
    AND id NOT IN (SELECT job FROM outcomes) ORDER BY ended`, since, settled);
}

function reportsOf(job) {
  const until = new Date(Date.parse(job.ended) + 5 * 60e3).toISOString();
  return all('SELECT * FROM runs WHERE agent = ? AND ended >= ? AND ended <= ? ORDER BY ended', job.agent, job.started, until)
    .map((r) => ({ id: r.id, result: r.result, text: (() => { try { return readFileSync(r.file, 'utf8'); } catch { return r.summary ?? ''; } })() }));
}

export function judgePrompt() {
  const p = join(ROOT, 'playbook', 'judge.md');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

/**
 * Judge up to `max` pending sessions with `runner.ask`. Never while STOP or a usage limit holds; one judge at a time per store.
 * A call that failed for a reason outside the session (limit, network) is not recorded, so the next pass tries again.
 * Returns { judged: [...], skipped: 'reason' | null }.
 */
export async function judgePending(cfg, runner, { max, dry = false, log = () => {} } = {}) {
  const opts = { ...JUDGE_DEFAULTS, ...(cfg.judge ?? {}) };
  if (!opts.enabled) return { judged: [], skipped: 'judge.enabled is false' };
  if (!runner?.ask) return { judged: [], skipped: `runner "${cfg.runner.type}" has no ask (set runner.askCommand for the command runner)` };
  if (!dry && stopped()) return { judged: [], skipped: 'STOP' };
  const limit = kv('limit:until');
  if (!dry && limit && Date.parse(limit) > Date.now()) return { judged: [], skipped: 'usage limit' };
  const lock = parse(kv('judge:lock'));
  if (!dry && lock && Date.parse(lock.until) > Date.now()) return { judged: [], skipped: 'a judge is already running' };
  const system = judgePrompt();
  if (!system) return { judged: [], skipped: 'playbook/judge.md is missing' };
  const todo = pending({ hours: opts.hours }).slice(-(max ?? opts.max));
  if (!todo.length) return { judged: [], skipped: null };
  if (!dry) kv('judge:lock', JSON.stringify({ pid: process.pid, until: new Date(Date.now() + 30 * 60e3).toISOString() }));
  const judged = [];
  try {
    for (const job of todo) {
      const agent = cfg.agents.find((a) => a.id === job.agent) ?? {};
      const trace = parse(job.trace);
      const text = dossier({ job, agent, reports: reportsOf(job), trace });
      if (dry) { judged.push({ job: job.id, dossier: text }); break; }
      const base = {
        job: job.id, agent: job.agent, started: job.started, ended: job.ended, reason: one(job.reason, 200),
        minutes: Math.round((Date.parse(job.ended) - Date.parse(job.started)) / 60e3), tokens: job.tokens ?? trace?.tokens?.weighted ?? 0,
        judge: opts.model, at: new Date().toISOString(),
      };
      const a = await runner.ask({ system, input: text, model: opts.model });
      if (a.error) {
        log(`judge: ${job.agent} job ${job.id}: ${a.error}`);
        if (/limit|overloaded|timed? ?out|ETIMEDOUT|ENOENT|Not logged in|API key/i.test(a.error)) break;
        continue;
      }
      const p = parseVerdict(a.text, text);
      const row = p.ok
        ? { ...base, ...p.verdict, worth: p.verdict.worth ? 1 : 0, grounded: p.verdict.grounded ? 1 : 0, evidence: JSON.stringify(p.verdict.evidence), error: p.error ?? null }
        : { ...base, error: p.error };
      upsert('outcomes', row, 'job');
      judged.push(row);
      log(p.ok ? `judged ${job.agent} job ${job.id}: ${p.verdict.outcome}${p.verdict.worth ? '' : ' (not worth it)'}${p.verdict.grounded ? '' : ' UNGROUNDED'}` : `judge answer invalid for job ${job.id}: ${p.error}`);
    }
  } finally { if (!dry) kv('judge:lock', null); }
  return { judged, skipped: null };
}

/** The dispatcher's question: is a judge pass due? (enabled, a runner that can ask, every `everyMin`, something pending) */
export function judgeDue(cfg, runner, now = Date.now()) {
  const opts = { ...JUDGE_DEFAULTS, ...(cfg.judge ?? {}) };
  if (!opts.enabled || !runner?.ask) return false;
  const last = kv('judge:last');
  if (last && now - Date.parse(last) < opts.everyMin * 60e3) return false;
  return Boolean(get(`SELECT 1 FROM jobs WHERE status = 'done' AND started IS NOT NULL AND ended <= ? AND id NOT IN (SELECT job FROM outcomes) LIMIT 1`,
    new Date(now - SETTLE_MIN * 60e3).toISOString()));
}
