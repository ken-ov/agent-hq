// The auditor's census and its closing gate. The split: completeness is this module's, judgment is the model's. The census lists
// every subject the auditor must rule on (each agent, each open task of the owner that shows a mark, each open redo item, each
// long-owed job, each "needs attention" finding, the host), read from the store and the workspace with no model. The auditor
// session writes one verdict line per row; open() names every row still without one, and the audit cannot close. A model that
// reads a report can skip a line; it cannot skip a row.
// Why: a reviewer grades the runs that happened. A task no run picked up, a held task nobody asked about, an agent that fails
// half its sessions and a full disk produce no run to grade. They are misses of absence, found only by counting what exists
// against what moved.
import { existsSync, mkdirSync, readFileSync, readdirSync, statfsSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { all, get } from './store.mjs';
import { sessionLimitMin } from './config.mjs';
import { redoItems, tasks as taskFiles, ws } from './workspace.mjs';
import { twins, unseenTwins } from './twins.mjs';

export const STALE_DAYS = 7;   // an open task whose file nobody has written for this long
export const QUEUE_HOURS = 6;  // owed work that has not started for this long
export const DISK_MIN_GB = 10; // under this much free disk every session is one write from dying
export const MIN_EVIDENCE = 15;
// One audit per 3-hour slot, and a miss is closed by the fix itself, not by a redo item handed to another agent: redo items sat for
// days, and tickets whose code was live on prod stayed open while the daily audit listed them.
export const SLOT_HOURS = 3;
export const BURN_MAX_HOURS = 96; // the token look-back covers a weekend and a missed slot
/** Pure: where the TOKENS look-back starts: the last closed audit, so no session between two audits goes unseen; at least SLOT_HOURS, at most BURN_MAX_HOURS ago. */
export const burnFrom = (closedIso, nowMs = Date.now()) => { const t = Date.parse(closedIso || ''); const near = nowMs - SLOT_HOURS * 36e5; return Number.isNaN(t) ? near : Math.max(nowMs - BURN_MAX_HOURS * 36e5, Math.min(near, t)); };
export const BURN_NOOP_SHARE = 0.5; // an agent whose sessions in the window were mostly no-ops burns tokens for nothing
export const LIVE_STATES = ['Verified in RC', 'Ready for Prod']; // default for config audit.liveStates: code may be live, ticket not done

const DAY = 864e5;
const tok = (s) => String(s).trim().replace(/[\s|]+/g, '_');

/**
 * Pure: the rows the auditor must rule on, [{ id, kind, facts }]. Row ids are single tokens and stable within a day.
 *   issues: the owner's open tracker issues { key, title, state, moved_at }; twinsOf: { key: [{ key, state }] } twins the task file does not name; tasks: parsed task files { key, stage, stuck, done, mtime };
 *   runs: { agent, result, ended, file }; redo: open redo items { id, to }; agents: the config's agents;
 *   queued: queued jobs { id, agent, reason, created }; findings: { kind, text }; diskFreeGb.
 */
export function census({ issues = [], tasks = [], twinsOf = {}, runs = [], redo = [], agents = [], queued = [], findings = [], diskFreeGb = null, liveStates = [], burn = [], nowMs = Date.now() } = {}) {
  const rows = [];
  const age = (ms, unit = DAY) => Math.round((nowMs - ms) / unit);
  const byKey = Object.fromEntries(tasks.map((t) => [t.key, t]));

  // 1. Every agent, always: none is outside the audit, the reviewers and the manager included.
  for (const a of agents) {
    const mine = runs.filter((r) => r.agent === a.id && Date.parse(r.ended) >= nowMs - 7 * DAY).sort((x, y) => String(x.ended).localeCompare(String(y.ended)));
    const n = (res) => mine.filter((r) => r.result === res).length;
    const last = mine.filter((r) => r.result !== 'idle').at(-1);
    const owed = redo.filter((r) => r.to === a.id);
    const facts = a.enabled === false ? 'off in the config: is that still meant?'
      : `7 d: ${n('done')} done, ${n('partial')} partial, ${n('idle')} idle, ${n('failed')} failed, ${n('stopped')} stopped; `
        + (last ? `last real run ${age(Date.parse(last.ended), 36e5)} h ago (${last.file ?? 'no file'})` : 'no real run in 7 d')
        + `; ${owed.length} open redo item(s)${owed.length ? ` (${owed.map((r) => r.id).join(', ')})` : ''}; ${a.kind ?? 'builder'}, checked by ${a.reviewedBy ?? 'the owner'}`;
    rows.push({ id: `AGENT:${a.id}`, kind: 'AGENT', facts });
  }

  // 2. The owner's open work: one row per issue that shows a mark, and one row for all the others so none is unread.
  const clean = [];
  for (const i of issues) {
    const t = byKey[i.key]; const marks = [];
    const touched = t ? Math.max(t.mtime, Date.parse(i.moved_at ?? '') || 0) : 0; // a state move in the tracker is a touch: backlog time is not silence
    // twinsOf: started or done issues with the same subject that the task file does not name (twins.mjs)
    if (t?.stuck && twinsOf[i.key]?.length) marks.push(`possibly built already as ${twinsOf[i.key].map((x) => `${x.key} [${x.state}]`).join(', ')}, and its task file says nothing about them: check the code before ruling that it waits`);
    if (!t) marks.push('no task file');
    else if (t.stage !== 'done' && t.stuck && nowMs - t.mtime >= STALE_DAYS * DAY) marks.push(`stuck, last written ${age(t.mtime)} d ago: is the blocker still true and was its owner asked?`);
    else if (t.stage !== 'done' && !t.stuck && nowMs - touched >= STALE_DAYS * DAY) marks.push(`no session has written a line about it for ${age(touched)} d`);
    else if (t.stage === 'done') marks.push('its task file says done and the tracker still has it open');
    if (marks.length) rows.push({ id: `WORK:${tok(i.key)}`, kind: 'WORK', facts: `${i.state}: ${marks.join('; ')} — ${String(i.title ?? '').slice(0, 80)}` });
    else clean.push(`${i.key} ${i.state}`);
  }
  // Every ticket that may be live on prod and not done: one row each, marks or not.
  for (const i of issues) if (liveStates.includes(i.state)) rows.push({ id: `STATE:${tok(i.key)}`, kind: 'STATE', facts: `${i.state}: is its code live on prod? Live -> prod check with evidence, done now. Not live -> what moves it there, and when — ${String(i.title ?? '').slice(0, 70)}` });
  rows.push({ id: 'COVER:work', kind: 'COVER', facts: `${issues.length} open issue(s) read, ${issues.length - clean.length} marked above, ${clean.length} with no mark: ${clean.join(', ') || 'none'}` });

  // 3. What waits: redo items, owed jobs, the board's own findings, the host.
  for (const r of redo) rows.push({ id: `REDO:${tok(r.id)}`, kind: 'REDO', facts: `open, to ${r.to}: ${String(r.what ?? '').slice(0, 140)}` });
  for (const j of queued) if (nowMs - Date.parse(j.created) >= QUEUE_HOURS * 36e5) rows.push({ id: `QUEUE:${j.id}`, kind: 'QUEUE', facts: `${j.agent} "${String(j.reason).slice(0, 80)}", owed ${age(Date.parse(j.created), 36e5)} h and not started` });
  findings.forEach((f, n) => rows.push({ id: `BOARD:${tok(f.kind)}:${n + 1}`, kind: 'BOARD', facts: String(f.text ?? '').slice(0, 220) }));
  // Token burn per agent in the window: sessions, no-ops, failures. Nobody else sees what the agents spend.
  for (const b of burn) if (b.sessions) rows.push({ id: `TOKENS:${tok(b.agent)}`, kind: 'TOKENS', facts: `${b.sessions} session(s), ${b.noop} no-op, ${b.failed} failed since ${b.since}${b.sessions >= 2 && b.noop / b.sessions >= BURN_NOOP_SHARE ? ': MOSTLY NO-OP, find what starts them and stop it in code' : ''}` });
  if (diskFreeGb !== null && diskFreeGb < DISK_MIN_GB) rows.push({ id: 'HOST:disk', kind: 'HOST', facts: `${diskFreeGb.toFixed(1)} GB free on the host disk (floor ${DISK_MIN_GB} GB): sessions, tests and the store die on a full disk` });
  const ids = new Set();
  return rows.filter((r) => !ids.has(r.id) && ids.add(r.id));
}

/** Pure: the verdict lines of an audit sheet, { id: { verdict, evidence, action } }. `- <id> | ok|miss|stale | <evidence> | <action>` */
export function verdicts(text = '') {
  const out = {};
  for (const m of text.matchAll(/^- (\S+) \| (ok|miss|stale) \|([^|\n]*)(?:\|([^\n]*))?$/gm)) out[m[1]] = { verdict: m[2], evidence: m[3].trim(), action: (m[4] ?? '').trim() };
  return out;
}

// A miss names what now carries it: a redo item, a task, a commit, or the owner (written as `owner`, with the question).
// A miss names what closed or carries it: `fixed <sha>` (the auditor's own commit), `#<n>` (its pull request), a product task key, or
// `owner` with the question. A redo item is refused: handing the fix to another agent is how misses sat for days.
const SHA = /\bfixed\s+([0-9a-f]{7,40})\b/;
const ACTION = /\bfixed\s+[0-9a-f]{7,40}\b|(^|\s)#\d+\b|\b(?!R-)[A-Z][A-Z0-9]*-\d+\b|\bowner\b/;
// The leak: a miss is also the agent whose job it was and that let it through. Fixing only the symptom leaves that agent to let the
// next one through. Every miss names that agent and the change to it: `leak: <agent> fixed <sha>` or `leak: <agent> #<n>`, or
// `leak: owner <why>` when only an owner-held fence can close it.
const LEAK = /\bleak:\s*([a-z][a-z0-9-]*)\s+(fixed\s+([0-9a-f]{7,40})|#(\d+))\b|\bleak:\s*owner\b/;
// The leak fix is CODE in the agent: a gate, a script, the dispatcher, a hook. A playbook line is what the agent already ignored, and a
// test alone changes no behaviour.
export const isAgentCode = (path = '') => /^(bin|src|scripts)\/.+\.(mjs|cjs|js|sh)$/.test(path) || /^config\/.+\.json$/.test(path);
/** Pure: the rows that keep the audit open, [{ id, why }]: no verdict, a verdict with no evidence, a miss nothing carries. */
export function open(rows = [], v = {}, { shaOk = () => true, filesOf = () => null } = {}) {
  const out = [];
  for (const r of rows) {
    const x = v[r.id];
    if (!x) out.push({ id: r.id, why: 'no verdict line' });
    else if (x.evidence.length < MIN_EVIDENCE) out.push({ id: r.id, why: `the evidence is under ${MIN_EVIDENCE} characters: say what you checked and what it showed` });
    else if (x.verdict === 'miss' && !ACTION.test(x.action)) out.push({ id: r.id, why: /\bR-\d+\b/.test(x.action) ? 'a redo item is not a fix: fix it now and write `fixed <sha>` (or `#<n>` for a pull request), a product task key, or `owner` with the question' : 'a miss with no action: `fixed <sha>`, `#<n>`, a product task key, or `owner` with the question' });
    else if (x.verdict === 'miss' && SHA.test(x.action) && !shaOk(SHA.exec(x.action)[1])) out.push({ id: r.id, why: `commit ${SHA.exec(x.action)[1]} is not in the workspace repo: commit the fix first` });
    else if (x.verdict === 'miss' && !LEAK.test(x.action)) out.push({ id: r.id, why: 'a miss with no leak fix: which agent was given this job and let it through? Fix that agent (its gate, playbook or code) and write `leak: <agent> fixed <sha>` or `leak: <agent> #<n>` (`leak: owner <why>` only for an owner-held fence)' });
    else if (x.verdict === 'miss' && LEAK.exec(x.action)?.[3] && !shaOk(LEAK.exec(x.action)[3])) out.push({ id: r.id, why: `leak commit ${LEAK.exec(x.action)[3]} is not in the workspace repo: commit the agent fix first` });
    else if (x.verdict === 'miss' && (() => { const m = LEAK.exec(x.action); if (!m?.[3]) return false; const files = filesOf({ sha: m[3] }); return Array.isArray(files) && !files.some(isAgentCode); })())
      out.push({ id: r.id, why: 'the leak fix changes no agent code (only playbooks, task files or tests): change the gate, script or dispatcher that let it through' });
  }
  return out;
}

export const localDay = (d = new Date()) => d.toLocaleDateString('sv');
/** The audit slot of a local time: "YYYY-MM-DDTHH", HH = 00, 03, … 21. */
export const localSlot = (d = new Date()) => `${localDay(d)}T${String(Math.floor(d.getHours() / SLOT_HOURS) * SLOT_HOURS).padStart(2, '0')}`;
const filesOf = ({ sha }) => { try { return execFileSync('git', ['-C', ws(), 'show', '--name-only', '--format=', sha], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return null; } };
const shaOk = (sha) => { try { execFileSync('git', ['-C', ws(), 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' }); return true; } catch { return false; } };
const stateFile = (day) => ws('state', 'audit', `${day}.json`);
const sheetFile = (day) => ws('audits', `${day}.md`);
const sheetOf = (day) => (existsSync(sheetFile(day)) ? readFileSync(sheetFile(day), 'utf8') : '');
/** The stored audit of a day: { day, at, rows, closed, deadline, partial? }, or no rows when none was started. */
/**
 * The audit a run opened: the slot of `d`, or the previous slot when `d`'s slot has no census yet. A run that starts 30 min before
 * a slot boundary and works past it still closes its own audit (FN audit 2026-12-10T09: close looked for a census that never existed).
 */
export function auditSlot(d = new Date()) {
  const now = localSlot(d); const prev = localSlot(new Date(d.getTime() - SLOT_HOURS * 36e5));
  return stateOf(now).rows.length || !stateOf(prev).rows.length ? now : prev;
}
export function stateOf(day = auditSlot()) {
  try { return existsSync(stateFile(day)) ? JSON.parse(readFileSync(stateFile(day), 'utf8')) : { rows: [], closed: null }; } catch { return { rows: [], closed: null }; }
}
/** When the last audit closed (ISO), '' when none did. */
export function lastClosed() {
  let last = '';
  try { for (const f of readdirSync(ws('state', 'audit'))) { try { const c = JSON.parse(readFileSync(ws('state', 'audit', f), 'utf8')).closed; if (c && c > last) last = c; } catch { /* a broken file is no audit */ } } } catch { /* no audit yet */ }
  return last;
}
/** The no-model gate: an audit is due at most once per 3-hour slot on a working day, until it is closed, and only when an agent ran since the last one. */
export function due(d = new Date()) {
  if (d.getDay() < 1 || d.getDay() > 5 || stateOf(localSlot(d)).closed) return false;
  // Nothing ran since the last closed audit: nothing to audit, no session.
  const last = lastClosed();
  return !last || all("SELECT 1 FROM runs WHERE agent != 'auditor' AND result != 'idle' AND ended > ? LIMIT 1", last).length > 0;
}

/** The latest audit before `slot` that has rows, or null. */
function prevAudit(slot) {
  let files = [];
  try { files = readdirSync(ws('state', 'audit')); } catch { return null; } // no audit yet
  return files.filter((f) => /^\d{4}-\d{2}-\d{2}T\d{2}\.json$/.test(f) && f.slice(0, 13) < slot).map((f) => f.slice(0, 13)).sort().reverse().find((x) => stateOf(x).rows.length) ?? null;
}
/** The census rows of `day` with the rows the audit before it left without a verdict put first, their facts saying so. */
function withCarried(day, rows) {
  const before = prevAudit(day);
  if (!before) return rows;
  return carried(stateOf(before), verdicts(sheetOf(before)), rows).map((r) => (r.carried ? { ...r, facts: `carried from ${r.carried} (unreached there): ${r.facts}` } : r));
}

/** Build today's rows from the store and the workspace, write the state and the sheet (kept verdicts stay, new rows are added). */
export function start(cfg, { findings = [], d = new Date(), box = null } = {}) {
  const day = localSlot(d);
  const since = new Date(burnFrom(lastClosed(), d.getTime())).toISOString();
  const burn = Object.values(all("SELECT agent, result FROM runs WHERE agent != 'auditor' AND ended >= ?", since).reduce((m, r) => {
    const b = (m[r.agent] ??= { agent: r.agent, sessions: 0, noop: 0, failed: 0, since: since.slice(0, 16) + 'Z' });
    b.sessions++; if (r.result === 'idle') b.noop++; if (r.result === 'failed') b.failed++; return m;
  }, {}));
  const owners = Object.values(cfg.owner?.ids ?? {});
  const issues = owners.length ? all(`SELECT key, title, state, moved_at FROM issues WHERE state_type NOT IN ('completed', 'canceled', 'duplicate') AND assignee IN (${owners.map(() => '?').join(',')}) ORDER BY key`, ...owners) : [];
  let free = null; try { const s = statfsSync(ws()); free = (Number(s.bavail) * Number(s.bsize)) / 1e9; } catch { /* not measurable here */ }
  const files = taskFiles(); const every = all("SELECT key, title, state, state_type FROM issues WHERE state_type IS NOT 'canceled'");
  const textOf = (k) => { try { return readFileSync(ws('tasks', `${k}.md`), 'utf8'); } catch { return ''; } };
  const twinsOf = Object.fromEntries(issues.map((i) => [i.key, unseenTwins(i.key, textOf(i.key), twins(i.key, every))]));
  const rows = withCarried(day, census({
    issues, twinsOf, tasks: files, runs: all('SELECT agent, result, ended, file FROM runs ORDER BY ended'), redo: redoItems().filter((r) => r.status === 'open'),
    agents: cfg.agents ?? [], liveStates: cfg.audit?.liveStates ?? LIVE_STATES, burn, queued: all("SELECT id, agent, reason, created FROM jobs WHERE status = 'queued' ORDER BY id"), findings, diskFreeGb: free, nowMs: d.getTime(),
  }));
  mkdirSync(dirname(stateFile(day)), { recursive: true }); mkdirSync(dirname(sheetFile(day)), { recursive: true });
  const prev = stateOf(day);
  writeFileSync(stateFile(day), `${JSON.stringify({ day, at: prev.at ?? d.toISOString(), rows, closed: null, deadline: prev.deadline ?? box?.deadline ?? null }, null, 1)}\n`);
  const boxNote = box ? `Time box: rule until ${box.deadline.slice(11, 16)}Z; past it \`hq audit close --partial\` keeps the rulings and the unreached rows carry to the next census.\n` : '';
  const sheet = existsSync(sheetFile(day)) ? readFileSync(sheetFile(day), 'utf8') : `# Audit ${day}\n\nOne line per row: \`- <id> | ok|miss|stale | <what you checked and what it showed> | <action for a miss>\`\n${boxNote}\n## Verdicts\n`;
  const have = new Set([...sheet.matchAll(/^- (\S+) \|/gm)].map((m) => m[1]));
  const add = rows.filter((r) => !have.has(r.id)).map((r) => `- ${r.id} | ? | | `);
  writeFileSync(sheetFile(day), `${sheet.replace(/\n*$/, '\n')}${add.length ? `${add.join('\n')}\n` : ''}`);
  return { day, rows, sheet: `workspace/audits/${day}.md` };
}

/** Close today's audit: { closed, left, counts }. It closes only when every row has a verdict that stands. */
export function close(d = new Date()) {
  const day = auditSlot(d); const st = stateOf(day);
  if (!st.rows.length) return { closed: false, left: [{ id: '-', why: `no census for ${day}: run \`hq audit census\` first` }] };
  const v = verdicts(sheetOf(day));
  const left = open(st.rows, v, { shaOk, filesOf });
  if (left.length) return { closed: false, left, rows: st.rows.length };
  const n = (x) => st.rows.filter((r) => v[r.id].verdict === x).length;
  const counts = { rows: st.rows.length, ok: n('ok'), miss: n('miss'), stale: n('stale') };
  writeFileSync(stateFile(day), `${JSON.stringify({ ...st, closed: d.toISOString(), ...counts }, null, 1)}\n`);
  return { closed: true, left: [], counts };
}

/**
 * Past the time box: keep every ruled row as written and mark the audit partial. `closed` stays null, the unreached rows stay `?`
 * and the next census carries them. Refused while a ruled row would not pass close: only valid rulings are kept.
 */
export function closePartial(d = new Date()) {
  const day = auditSlot(d); const st = stateOf(day);
  if (!st.rows.length) return { kept: false, day, bad: [{ id: '-', why: `no census for ${day}: run \`hq audit census\` first` }] };
  const p = partial(st.rows, verdicts(sheetOf(day)), { shaOk, filesOf });
  if (!p.bad.length) writeFileSync(stateFile(day), `${JSON.stringify({ ...st, partial: { at: d.toISOString(), ruled: p.ruled, unreached: p.unreached } }, null, 1)}\n`);
  return { kept: !p.bad.length, day, rows: st.rows.length, ...p };
}

/**
 * The time box of the session this command runs in: its job's start in the store (HQ_JOB, set by the dispatcher) and the limit the
 * dispatcher kills it at. null outside a dispatched session: an interactive audit has no limit to keep. No token box here: the store
 * has a session's tokens only once it has ended.
 */
export function sessionBox(cfg, job = process.env.HQ_JOB, nowMs = Date.now()) {
  const j = job ? get('SELECT agent, started FROM jobs WHERE id = ?', job) : null;
  return j ? timeBox({ startedAt: j.started, timeoutMin: sessionLimitMin(cfg, j.agent), nowMs }) : null;
}

// The time box. An audit killed at its session limit kept none of its rulings: every row was still `?` and the tokens it spent bought
// nothing. An audit now ends inside its limit without losing them: past the box the session stops ruling, `hq audit close --partial`
// keeps every ruled row, the rows it did not reach stay `?` (never ok) and the next census carries them first.
export const WRAP_MIN = 20;      // minutes kept before the session limit for the partial close, the run report and the last commit
export const TOKEN_BOX = 7.5e6;  // weighted tokens, as the runner traces count them (subagents included): stop ruling past this
/** Pure: the time box of a session, { deadline, left, over, why, tokens } from its start and its limit; null when the start is unknown. */
export function timeBox({ startedAt, timeoutMin, nowMs = Date.now(), tokens = null, wrapMin = WRAP_MIN }) {
  const t = Date.parse(startedAt || '');
  if (Number.isNaN(t) || !(timeoutMin > 0)) return null;
  const deadlineMs = t + (timeoutMin - wrapMin) * 60e3;
  const late = nowMs >= deadlineMs; const heavy = tokens !== null && tokens >= TOKEN_BOX;
  const why = late ? `time: the box closed at ${new Date(deadlineMs).toISOString().slice(11, 16)}Z, ${wrapMin} min before the ${timeoutMin}-min limit`
    : heavy ? `tokens: ${(tokens / 1e6).toFixed(1)} M >= the ${(TOKEN_BOX / 1e6).toFixed(1)} M box` : '';
  return { deadline: new Date(deadlineMs).toISOString(), left: Math.floor((deadlineMs - nowMs) / 60e3), over: late || heavy, why, tokens };
}
/** Pure: a partial close keeps the ruled rows as written; refused (bad) while a ruled row would not pass close. Unreached rows stay `?`. */
export function partial(rows = [], v = {}, opts = {}) {
  const unreached = rows.filter((r) => !v[r.id]).map((r) => r.id);
  return { bad: open(rows.filter((r) => v[r.id]), v, opts), unreached, ruled: rows.length - unreached.length };
}
/** Pure: today's rows with the rows the previous audit left unreached put first (`carried` = its slot). A closed audit carries nothing. */
export function carried(prev = {}, prevVerdicts = {}, rows = []) {
  if (!prev?.rows?.length || prev.closed) return rows;
  const today = new Map(rows.map((r) => [r.id, r]));
  const carry = prev.rows.filter((r) => !prevVerdicts[r.id]).map((r) => ({ ...(today.get(r.id) ?? r), carried: prev.day }));
  const ids = new Set(carry.map((r) => r.id));
  return [...carry, ...rows.filter((r) => !ids.has(r.id))];
}
