// Effectiveness: did the agents' sessions achieve anything, and at what cost? Two kinds of numbers, kept apart:
//   - verdicts: the outcome judge's (src/core/judge.mjs), only grounded ones counted. The judgement is the model's; here it is
//     only added up.
//   - machine counts: sessions, idle gate checks, failures, minutes, tokens, queue age. A script can count effort; it cannot see
//     outcome, so these are shown next to the verdicts, never instead of them.
// Plus "did a change help": the same window of judged sessions before and after each commit that touched the playbook or code.
import { spawnSync } from 'node:child_process';
import { ROOT } from './config.mjs';
import { all, get } from './store.mjs';
import { pending, CAUSE_HELP } from './judge.mjs';

const H = 36e5;
export const RECENT_H = 48;
const share = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const localDay = (iso) => new Date(iso).toLocaleDateString('sv');

/** Pure: counted verdicts -> { sessions, moved, partial, noop, harm, notWorth, tokens, minutes, movedShare, perMoved, median }. */
export function tally(rows = []) {
  const t = { sessions: rows.length, moved: 0, partial: 0, noop: 0, harm: 0, notWorth: 0, tokens: 0, minutes: 0 };
  for (const r of rows) { t[r.outcome] = (t[r.outcome] ?? 0) + 1; if (!r.worth) t.notWorth++; t.tokens += r.tokens ?? 0; t.minutes += r.minutes ?? 0; }
  return { ...t, movedShare: share(t.moved, t.sessions), perMoved: t.moved ? Math.round(t.tokens / t.moved) : null, median: median(rows.map((r) => r.tokens ?? 0)) };
}

export const CHANGE_WINDOW_H = 24; export const CHANGE_MIN = 4; export const CHANGE_EARLY_H = 12;
/**
 * Pure: did a change help? Judged sessions in the CHANGE_WINDOW_H before and after it. `early` = the after window is still
 * short, `thin` = under CHANGE_MIN judged sessions on a side, else better / worse / mixed / flat on the moved share (10 points)
 * and the tokens per moved session (15%). `with` = other changes in the same window (the numbers cannot tell them apart).
 */
export function changeEffect(change, rows, nowMs = Date.now(), others = []) {
  const t = Date.parse(change.at); const W = CHANGE_WINDOW_H * H;
  const before = tally(rows.filter((r) => { const e = Date.parse(r.ended); return e >= t - W && e < t; }));
  const after = tally(rows.filter((r) => { const s = Date.parse(r.started); return s >= t && s < t + W; }));
  const withN = others.filter((o) => o.commit !== change.commit && Math.abs(Date.parse(o.at) - t) < W).length;
  let verdict;
  if (nowMs - t < CHANGE_EARLY_H * H) verdict = 'early';
  else if (before.sessions < CHANGE_MIN || after.sessions < CHANGE_MIN) verdict = 'thin';
  else {
    const dShare = after.movedShare - before.movedShare;
    const dCost = before.perMoved && after.perMoved ? (after.perMoved - before.perMoved) / before.perMoved : after.perMoved === null && before.perMoved ? 1 : before.perMoved === null && after.perMoved ? -1 : 0;
    const good = (dShare >= 10 ? 1 : 0) + (dCost <= -0.15 ? 1 : 0);
    const bad = (dShare <= -10 ? 1 : 0) + (dCost >= 0.15 ? 1 : 0);
    verdict = good && bad ? 'mixed' : good ? 'better' : bad ? 'worse' : 'flat';
  }
  return { ...change, before, after, with: withN, verdict };
}

/** Commits that changed how the agents work (playbook, config example, core, runners) in the window. Empty outside a git clone. */
export function changes(days, root = ROOT) {
  const r = spawnSync('git', ['-C', root, 'log', `--since=${days} days ago`, '--no-merges', '--format=%h%x09%cI%x09%s', '--', 'playbook', 'src', 'config'], { encoding: 'utf8', timeout: 10e3 });
  if (r.status !== 0) return [];
  return r.stdout.split('\n').filter(Boolean).map((l) => { const [commit, at, ...s] = l.split('\t'); return { commit, at, title: s.join('\t') }; });
}

/**
 * Pure: a job reason ("needs-you + new ask: held #4", "cadence (120 min) + slot 10:00") -> its job kinds, one per merged reason, ids
 * and times dropped. A count of short sessions says a start cost was paid for little work; the kinds say which rule to answer with
 * no model instead (a longer hold only moves the number).
 */
export function reasonKinds(reason = '') {
  return String(reason).split(' + ').map((r) => r.trim()).filter(Boolean).map((r) => {
    const needs = /^needs ([a-z]):/.exec(r); if (needs) return `needs ${needs[1]}:`;
    if (/^(fallback )?cadence/.test(r)) return 'cadence';
    if (r.startsWith('new ask')) return 'new ask';
    return /^[a-z][\w-]*/i.exec(r)?.[0] ?? r.slice(0, 20);
  });
}
/** Pure: jobs -> "needs-you 3, new ask 2" (each kind once per job, commonest first). */
export function kindCounts(js = []) {
  const n = {};
  for (const j of js) for (const k of new Set(reasonKinds(j.reason))) n[k] = (n[k] ?? 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([k, c]) => `${k} ${c}`).join(', ');
}

/** Pure-ish: the no-model counts over `hours`, from the jobs table. */
export function machine(hours = 24, nowMs = Date.now()) {
  const since = new Date(nowMs - hours * H).toISOString();
  const jobs = all('SELECT * FROM jobs WHERE created >= ?', since);
  const sessions = jobs.filter((j) => j.started);
  const ended = sessions.filter((j) => j.ended);
  const minutes = ended.reduce((s, j) => s + Math.max(0, Math.round((Date.parse(j.ended) - Date.parse(j.started)) / 60e3)), 0);
  const tokens = sessions.reduce((s, j) => s + (j.tokens ?? 0), 0);
  const failed = all("SELECT count(*) AS n FROM runs WHERE result = 'failed' AND ended >= ?", since)[0].n;
  const oldest = get("SELECT min(created) AS at FROM jobs WHERE status = 'queued'")?.at;
  return {
    hours, sessions: sessions.length, idleChecks: jobs.filter((j) => j.status === 'idle').length, failed, minutes, tokens,
    backlogH: oldest ? Math.round((nowMs - Date.parse(oldest)) / H) : 0,
    tiny: ended.filter((j) => Date.parse(j.ended) - Date.parse(j.started) < 4 * 60e3).length,
    tinyKinds: kindCounts(ended.filter((j) => Date.parse(j.ended) - Date.parse(j.started) < 4 * 60e3)),
  };
}

/** A sent prompt may average this many KB per agent before `hq effect` says so: the session re-reads it on every turn. */
export const PROMPT_LIMIT_KB = 45;

/** Pure: [{ routine, prompt }] -> the agents whose sent prompts average over the limit [{ agent, sessions, kb, top }], top = largest `## ` parts. */
export function promptWeight(rows = [], limitKb = PROMPT_LIMIT_KB) {
  return Object.entries(Object.groupBy(rows, (r) => r.routine)).flatMap(([agent, l]) => {
    const kb = l.reduce((s, r) => s + r.prompt.length, 0) / l.length / 1024;
    if (kb <= limitKb) return [];
    const sum = {};
    for (const r of l) for (const p of r.prompt.split(/\n(?=## )/)) { const t = p.startsWith('## ') ? p.split('\n')[0].slice(3, 60) : 'opening'; sum[t] = (sum[t] ?? 0) + p.length; }
    const top = Object.entries(sum).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, c]) => `${t} ${(c / l.length / 1024).toFixed(1)} KB`).join('; ');
    return [{ agent, sessions: l.length, kb: Math.round(kb), top }];
  });
}

const one = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Everything `hq effect` and the board's Effectiveness view show. */
export function effect(cfg, { days = 7, now = Date.now() } = {}) {
  const since = new Date(now - days * 24 * H).toISOString();
  const allRows = all('SELECT * FROM outcomes WHERE ended >= ? ORDER BY ended DESC', since)
    .map((r) => ({ ...r, worth: Boolean(r.worth), grounded: Boolean(r.grounded), evidence: (() => { try { return JSON.parse(r.evidence ?? '[]'); } catch { return []; } })() }));
  const rows = allRows.filter((r) => r.outcome && r.grounded);
  const byAgent = [...new Set(rows.map((r) => r.agent))].map((agent) => ({ agent, ...tally(rows.filter((r) => r.agent === agent)) })).sort((a, b) => b.tokens - a.tokens);
  const recent = new Date(now - RECENT_H * H).toISOString();
  const misses = rows.filter((r) => r.outcome !== 'moved' || !r.worth);
  const causes = [...new Set(misses.map((r) => r.cause))].map((cause) => {
    const m = misses.filter((r) => r.cause === cause);
    return { cause, help: CAUSE_HELP[cause] ?? '', recent: m.filter((r) => r.ended >= recent).length, n: m.length, tokens: m.reduce((s, r) => s + (r.tokens ?? 0), 0), minutes: m.reduce((s, r) => s + (r.minutes ?? 0), 0) };
  }).sort((a, b) => b.tokens - a.tokens || b.n - a.n);
  const byDay = [];
  for (let i = days - 1; i >= 0; i--) { const day = localDay(new Date(now - i * 24 * H)); byDay.push({ day, ...tally(rows.filter((r) => localDay(r.ended) === day)) }); }
  const ch = changes(days);
  const judgeOn = (cfg.judge?.enabled ?? true);
  return {
    at: new Date(now).toISOString(), days, judge: { enabled: judgeOn, model: cfg.judge?.model ?? 'sonnet' },
    total: tally(rows), byAgent, causes, byDay,
    pending: pending({ hours: 24 * days, now }).length,
    ungrounded: allRows.filter((r) => r.outcome && !r.grounded).length,
    errors: allRows.filter((r) => !r.outcome).length,
    lastJudged: allRows.map((r) => r.at).filter(Boolean).sort().at(-1) ?? null,
    fixes: misses.filter((r) => r.fix && r.fix !== 'none').slice(0, 40).map((r) => ({ job: r.job, agent: r.agent, ended: r.ended, fix: r.fix, cause: r.cause, why: r.why, outcome: r.outcome, worth: r.worth })),
    rows: rows.slice(0, 60).map((r) => ({ job: r.job, agent: r.agent, ended: r.ended, minutes: r.minutes, tokens: r.tokens, reason: one(r.reason, 120), outcome: r.outcome, worth: r.worth, what: r.what, cause: r.cause, why: r.why, fix: r.fix, evidence: r.evidence, confidence: r.confidence })),
    changes: ch.map((c) => changeEffect(c, rows, now, ch)).slice(0, 40),
    machine: machine(24, now),
    // The prompt each session was really sent (the sessions table), not the size of the prompt files it was built from.
    prompts: promptWeight(all("SELECT routine, prompt FROM sessions WHERE prompt IS NOT NULL AND prompt != '' AND created_at >= ?", since)),
  };
}

/** Plain-text report for `hq effect`. */
export function effectText(e) {
  const t = e.total; const k = (n) => `${Math.round((n ?? 0) / 1000)}k`;
  const m = e.machine;
  return [
    `Effectiveness, last ${e.days} days, judged by a model (${t.sessions} sessions; ${e.pending} waiting, ${e.ungrounded} ungrounded, ${e.errors} errors)`,
    `moved ${t.moved} · partial ${t.partial} · no-op ${t.noop} · harm ${t.harm} · not worth it ${t.notWorth} · moved share ${t.movedShare ?? '-'}% · ${t.perMoved ? `${k(t.perMoved)} tokens per moved session` : 'nothing moved yet'}`,
    ...e.byAgent.map((r) => `- ${r.agent}: ${r.sessions} sessions, moved ${r.moved}, no-op ${r.noop}, not worth ${r.notWorth}, ${k(r.tokens)}`),
    ...(e.causes.length ? ['Where the waste is:', ...e.causes.map((c) => `- ${c.cause}: ${c.n} sessions, ${k(c.tokens)} tokens, ${c.minutes} min, ${c.recent} in the last ${RECENT_H} h (${c.help})`)] : []),
    ...(e.fixes.length ? ['What to fix (the judge, newest first):', ...e.fixes.slice(0, 5).map((f) => `- ${f.agent}: ${f.fix}`)] : []),
    `Machine counts, last ${m.hours} h: ${m.sessions} sessions, ${m.idleChecks} idle gate checks, ${m.failed} failed, ${m.minutes} min, ${k(m.tokens)} tokens, ${m.tiny} under 4 min${m.tinyKinds ? ` (kinds: ${m.tinyKinds})` : ''}, oldest queued job ${m.backlogH} h`,
    ...(e.prompts ?? []).map((p) => `Prompt too long, ${p.agent}: its ${p.sessions} session(s) each started with a ${p.kb} KB prompt (limit ${PROMPT_LIMIT_KB}), re-read on every turn; largest parts: ${p.top}. Cut what that agent does not act on, keep the rules`),
  ].join('\n');
}
