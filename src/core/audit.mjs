// The auditor's census and its closing gate. The split: completeness is this module's, judgment is the model's. The census lists
// every subject the auditor must rule on (each agent, each open task of the owner that shows a mark, each open redo item, each
// long-owed job, each "needs attention" finding, the host), read from the store and the workspace with no model. The auditor
// session writes one verdict line per row; open() names every row still without one, and the audit cannot close. A model that
// reads a report can skip a line; it cannot skip a row.
// Why: a reviewer grades the runs that happened. A task no run picked up, a held task nobody asked about, an agent that fails
// half its sessions and a full disk produce no run to grade. They are misses of absence, found only by counting what exists
// against what moved.
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { all } from './store.mjs';
import { redoItems, tasks as taskFiles, ws } from './workspace.mjs';
import { twins, unseenTwins } from './twins.mjs';

export const STALE_DAYS = 7;   // an open task whose file nobody has written for this long
export const QUEUE_HOURS = 6;  // owed work that has not started for this long
export const DISK_MIN_GB = 10; // under this much free disk every session is one write from dying
export const MIN_EVIDENCE = 15;

const DAY = 864e5;
const tok = (s) => String(s).trim().replace(/[\s|]+/g, '_');

/**
 * Pure: the rows the auditor must rule on, [{ id, kind, facts }]. Row ids are single tokens and stable within a day.
 *   issues: the owner's open tracker issues { key, title, state, moved_at }; twinsOf: { key: [{ key, state }] } twins the task file does not name; tasks: parsed task files { key, stage, stuck, done, mtime };
 *   runs: { agent, result, ended, file }; redo: open redo items { id, to }; agents: the config's agents;
 *   queued: queued jobs { id, agent, reason, created }; findings: { kind, text }; diskFreeGb.
 */
export function census({ issues = [], tasks = [], twinsOf = {}, runs = [], redo = [], agents = [], queued = [], findings = [], diskFreeGb = null, nowMs = Date.now() } = {}) {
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
  rows.push({ id: 'COVER:work', kind: 'COVER', facts: `${issues.length} open issue(s) read, ${issues.length - clean.length} marked above, ${clean.length} with no mark: ${clean.join(', ') || 'none'}` });

  // 3. What waits: redo items, owed jobs, the board's own findings, the host.
  for (const r of redo) rows.push({ id: `REDO:${tok(r.id)}`, kind: 'REDO', facts: `open, to ${r.to}: ${String(r.what ?? '').slice(0, 140)}` });
  for (const j of queued) if (nowMs - Date.parse(j.created) >= QUEUE_HOURS * 36e5) rows.push({ id: `QUEUE:${j.id}`, kind: 'QUEUE', facts: `${j.agent} "${String(j.reason).slice(0, 80)}", owed ${age(Date.parse(j.created), 36e5)} h and not started` });
  findings.forEach((f, n) => rows.push({ id: `BOARD:${tok(f.kind)}:${n + 1}`, kind: 'BOARD', facts: String(f.text ?? '').slice(0, 220) }));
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
const ACTION = /\bR-\d+\b|\b[A-Z][A-Z0-9]*-\d+\b|\bowner\b|\b[0-9a-f]{7,40}\b/;
/** Pure: the rows that keep the audit open, [{ id, why }]: no verdict, a verdict with no evidence, a miss nothing carries. */
export function open(rows = [], v = {}) {
  const out = [];
  for (const r of rows) {
    const x = v[r.id];
    if (!x) out.push({ id: r.id, why: 'no verdict line' });
    else if (x.evidence.length < MIN_EVIDENCE) out.push({ id: r.id, why: `the evidence is under ${MIN_EVIDENCE} characters: say what you checked and what it showed` });
    else if (x.verdict === 'miss' && !ACTION.test(x.action)) out.push({ id: r.id, why: 'a miss with no action: name the redo item, the task, the commit, or `owner` with the question' });
  }
  return out;
}

export const localDay = (d = new Date()) => d.toLocaleDateString('sv');
const stateFile = (day) => ws('state', 'audit', `${day}.json`);
const sheetFile = (day) => ws('audits', `${day}.md`);
/** The stored audit of a day: { day, at, rows, closed }, or no rows when none was started. */
export function stateOf(day = localDay()) {
  try { return existsSync(stateFile(day)) ? JSON.parse(readFileSync(stateFile(day), 'utf8')) : { rows: [], closed: null }; } catch { return { rows: [], closed: null }; }
}
/** The no-model gate: an audit is due on a working day until that day's audit is closed. */
export const due = (d = new Date()) => d.getDay() >= 1 && d.getDay() <= 5 && !stateOf(localDay(d)).closed;

/** Build today's rows from the store and the workspace, write the state and the sheet (kept verdicts stay, new rows are added). */
export function start(cfg, { findings = [], d = new Date() } = {}) {
  const day = localDay(d);
  const owners = Object.values(cfg.owner?.ids ?? {});
  const issues = owners.length ? all(`SELECT key, title, state, moved_at FROM issues WHERE state_type NOT IN ('completed', 'canceled', 'duplicate') AND assignee IN (${owners.map(() => '?').join(',')}) ORDER BY key`, ...owners) : [];
  let free = null; try { const s = statfsSync(ws()); free = (Number(s.bavail) * Number(s.bsize)) / 1e9; } catch { /* not measurable here */ }
  const files = taskFiles(); const every = all("SELECT key, title, state, state_type FROM issues WHERE state_type IS NOT 'canceled'");
  const textOf = (k) => { try { return readFileSync(ws('tasks', `${k}.md`), 'utf8'); } catch { return ''; } };
  const twinsOf = Object.fromEntries(issues.map((i) => [i.key, unseenTwins(i.key, textOf(i.key), twins(i.key, every))]));
  const rows = census({
    issues, twinsOf, tasks: files, runs: all('SELECT agent, result, ended, file FROM runs ORDER BY ended'), redo: redoItems().filter((r) => r.status === 'open'),
    agents: cfg.agents ?? [], queued: all("SELECT id, agent, reason, created FROM jobs WHERE status = 'queued' ORDER BY id"), findings, diskFreeGb: free, nowMs: d.getTime(),
  });
  mkdirSync(dirname(stateFile(day)), { recursive: true }); mkdirSync(dirname(sheetFile(day)), { recursive: true });
  writeFileSync(stateFile(day), `${JSON.stringify({ day, at: stateOf(day).at ?? d.toISOString(), rows, closed: null }, null, 1)}\n`);
  const sheet = existsSync(sheetFile(day)) ? readFileSync(sheetFile(day), 'utf8') : `# Audit ${day}\n\nOne line per row: \`- <id> | ok|miss|stale | <what you checked and what it showed> | <action for a miss>\`\n\n## Verdicts\n`;
  const have = new Set([...sheet.matchAll(/^- (\S+) \|/gm)].map((m) => m[1]));
  const add = rows.filter((r) => !have.has(r.id)).map((r) => `- ${r.id} | ? | | `);
  writeFileSync(sheetFile(day), `${sheet.replace(/\n*$/, '\n')}${add.length ? `${add.join('\n')}\n` : ''}`);
  return { day, rows, sheet: `workspace/audits/${day}.md` };
}

/** Close today's audit: { closed, left, counts }. It closes only when every row has a verdict that stands. */
export function close(d = new Date()) {
  const day = localDay(d); const st = stateOf(day);
  if (!st.rows.length) return { closed: false, left: [{ id: '-', why: `no census for ${day}: run \`hq audit census\` first` }] };
  const v = verdicts(existsSync(sheetFile(day)) ? readFileSync(sheetFile(day), 'utf8') : '');
  const left = open(st.rows, v);
  if (left.length) return { closed: false, left, rows: st.rows.length };
  const n = (x) => st.rows.filter((r) => v[r.id].verdict === x).length;
  const counts = { rows: st.rows.length, ok: n('ok'), miss: n('miss'), stale: n('stale') };
  writeFileSync(stateFile(day), `${JSON.stringify({ ...st, closed: d.toISOString(), ...counts }, null, 1)}\n`);
  return { closed: true, left: [], counts };
}
