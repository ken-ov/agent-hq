// The dispatcher: one always-on loop with no model in it. A tick:
//   1. sync   every enabled adapter whose last sync is older than dispatcher.syncEveryMin (a failure marks the source stale)
//   2. derive the inbox (src/core/inbox.mjs)
//   3. plan   for each agent, decide WHY it should run now (redo item, new inbox item for its roles, runs to review, a time slot,
//             its cadence + gate). No reason = no session: an agent never opens a model only to find nothing to do.
//   4. start  queued jobs, at most runner.maxSessions at once, one per agent, inside the agent's hours, unless a usage limit holds.
//             An agent with `taskSessions` also gets one session per todo task (`todo <KEY>` jobs), beside its own run.
// A session that hits a usage limit stops every start until the reset and its job goes back to the queue; a refused credential
// holds every start for AUTH_HOLD_MIN. Beside the agents, the outcome judge (judge.mjs) grades finished sessions every judge.everyMin.
import { forRun, runTags } from './prompt-parts.mjs';
import { BATCH_NOTICE } from './token-rules.mjs';
import { execSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT, HOME, sessionLimitMin } from './config.mjs';
import { all, get, run, kv } from './store.mjs';
import { derive, waitingThreads } from './inbox.mjs';
import { sourceOk, sourceFailed, releaseOwner, claims } from './board.mjs';
import { brief } from './brief.mjs';
import { unfinished, watching, stopped, redoItems, logRun, tasks as taskFiles, spentStuck, parkOver } from './workspace.mjs';
import { judgeDue, judgePending } from './judge.mjs';
import { answeredDue, judgeAnswered } from './answered.mjs';
import { orderReverts } from './evolve.mjs';
import { resumable, resumePrompt } from './resume.mjs';
import { twins, unseenTwins, twinText } from './twins.mjs';
import * as sess from './sessions.mjs';
import { liveReport, idleNoBlocker } from './team-activity.mjs';
import { backlogOrder, lowTodo, offProject } from './backlog.mjs';
import { reviewDigestDue, sendReviewDigest } from './gates.mjs';
import { probeMcp, MCP_EVERY_MIN } from './mcp-health.mjs';
import { readProdMerges, PROD_MERGES_EVERY_MIN } from './done-gate.mjs';
import { guardTestMemory } from './test-guard.mjs';
// A write to the sessions table never stops an agent.
const safe = (fn) => { try { return fn(); } catch { return undefined; } };

const nowIso = () => new Date().toISOString();
export const AUTH_HOLD_MIN = 30;
export const REVIEW_BATCH = 5; export const REVIEW_HOLD_MIN = 180;
export const REDO_WAIT_MIN = 30; export const REDO_WAIT_MAX_MIN = 24 * 60;
/** Pure: minutes a redo run waits after the agent's last job, given how many runs already had the same open items. */
export const redoWaitMin = (tries) => Math.min(REDO_WAIT_MIN * 2 ** Math.max(0, tries - 1), REDO_WAIT_MAX_MIN);
/** Is the process alive? (EPERM = alive, owned by someone else) */
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
/** Pure: the runner said its credential is missing or refused -> a short reason, else null. */
export function authError(output = '') {
  const m = String(output).match(/Not logged in|Invalid API key|invalid x-api-key|authentication_error|OAuth token (?:has )?expired|Credit balance is too low/i);
  return m ? m[0] : null;
}
/** The readable end of a session: the runner's trace when it has one, else the last lines of its output. */
const lastWords = (output, trace) => trace?.last || String(output).trim().split('\n').slice(-20).join('\n');
const hhmm = (d) => d.toTimeString().slice(0, 5);
/** Local calendar day (slots are local times, so their day must be local too). */
const localDay = (d) => d.toLocaleDateString('sv');

/** "8-20" -> is the local hour inside [8, 20)? Missing = always. */
export function inHours(hours, d = new Date()) {
  if (!hours) return true;
  const [from, to] = String(hours).split('-').map(Number);
  const h = d.getHours();
  return from <= to ? h >= from && h < to : h >= from || h < to;
}

/** Why should this agent run now? Returns a reason string or null. Pure reads; no side effects. */
export function reasonFor(cfg, agent, d = new Date()) {
  const last = get('SELECT max(created) AS at FROM jobs WHERE agent = ?', agent.id)?.at ?? '';
  const redo = redoItems().filter((r) => r.status === 'open' && r.to === agent.id);
  // Redo items wait after a run, so an item the agent could not close does not restart it every tick. Each run for the same open
  // items doubles the wait (30 min, 1 h, 2 h ... a day): an item nobody can close costs a few sessions, not 48 a day.
  if (redo.length) {
    const reason = `redo ${redo.map((r) => r.id).join(', ')}`;
    const tries = get('SELECT count(*) AS n FROM jobs WHERE agent = ? AND reason = ?', agent.id, reason).n;
    if (!last || d - new Date(last) >= redoWaitMin(tries) * 60e3) return reason;
  }
  if (agent.roles?.length) {
    const marks = agent.roles.map(() => '?').join(',');
    const fresh = get(`SELECT count(*) AS n FROM items WHERE status = 'open' AND role IN (${marks}) AND updated > ?`, ...agent.roles, last).n;
    if (fresh) return `${fresh} new inbox item(s) for ${agent.roles.join('/')}`;
  }
  if ((agent.kind ?? 'builder') === 'reviewer') {
    const builders = cfg.agents.filter((a) => a.reviewedBy === agent.id).map((a) => a.id);
    if (builders.length) {
      const r = get(`SELECT count(*) AS n, min(ended) AS oldest FROM runs WHERE agent IN (${builders.map(() => '?').join(',')}) AND result != 'idle' AND ended > ?`, ...builders, last);
      // Reviews gather: one session for a batch of runs, not one per run (a session per finished run was the biggest source of
      // short, low-value sessions). Runs at reviewBatch runs or when the oldest has waited reviewHoldMin; a slot reviews them anyway.
      const batch = agent.reviewBatch ?? REVIEW_BATCH; const holdMin = agent.reviewHoldMin ?? REVIEW_HOLD_MIN;
      if (r.n && (r.n >= batch || d - new Date(r.oldest) >= holdMin * 60e3)) return `${r.n} run(s) to review`;
    }
  }
  const today = localDay(d);
  // Team notes (opt-in `teamNotes: { fromHour }`): once per working day, while teammates' started tasks sit idle with no blocker
  // named, this agent refreshes their task notes (config teamActivity.notesDir). The count is a store read, no model.
  if (agent.teamNotes && kv(`team-notes:${agent.id}`) !== today && d.getHours() >= (agent.teamNotes.fromHour ?? 9)
    && (cfg.teamActivity?.workDays ?? [1, 2, 3, 4, 5]).includes(d.getDay())) {
    const keys = safe(() => idleNoBlocker(liveReport(cfg, d.getTime())).map((x) => x.key)) ?? [];
    if (keys.length) return `team-notes ${keys.join(',')}`;
  }
  // The newest due slot: a dispatcher that was down over three slots owes one session, not three in a row (plan marks the earlier ones).
  const slot = [...(agent.at ?? [])].sort().filter((t) => hhmm(d) >= t && !kv(`slot:${agent.id}:${today}:${t}`)).at(-1);
  if (slot) return `slot ${slot}`;
  // The cadence clock counts from the last cadence job, not any job: redo, inbox and team-notes runs each pushed it back, and a
  // builder ran all day without one cadence (coding) run.
  const lastCadence = get("SELECT max(created) AS at FROM jobs WHERE agent = ? AND reason LIKE 'cadence%'", agent.id)?.at ?? '';
  if (agent.every && (!lastCadence || d - new Date(lastCadence) >= agent.every * 60e3)) return `cadence every ${agent.every} min`;
  return null;
}

// Task sessions (opt-in per agent: `taskSessions: true` or `{ max, repeatMin }`). One coding slot per cadence run left most todo
// tasks waiting for days behind the first one. With this on, each todo task of the agent that nobody works gets a session of its
// own (job reason `todo <KEY>`), at most `max` at once, beside the agent's own run and outside runner.maxSessions. Still inside
// the agent's hours and held by a usage limit like every job.
// A task whose tracker issue is in the backlog waits until no other todo task is due, then goes in backlog.mjs order, and only while
// fewer than backlogWip of the agent's tasks are in work (doing / review, not stuck): finish before starting. backlogWip 0 = never.
// A todo task of a low project waits there too. A started task with no PR and no blocker (workspace.mjs unfinished) gets a session back
// resumeMin after its last one, before any new task, until it is done: a session that died with a commit and no PR was never picked up
// again. After resumeTries sessions it waits repeatMin between them and its run must split it. One that had no session (the agent's own
// run works it) waits until its file is quiet for repeatMin.
// A task with an `ask:` line (a teammate waits on it) has slots of its own: askMax beside `max`, and a session again after askRepeatMin,
// so an ask starts on the next tick however long the sessions already running take. askMax 0 = it shares `max` like any todo task.
export const TASK_SESSIONS = { max: 2, repeatMin: 240, backlogWip: 3, resumeMin: 10, resumeTries: 4, askMax: 2, askRepeatMin: 60 };
/** Pure: the task key of a `todo <KEY>` job, else null. */
export const taskJob = (reason = '') => /^todo (\S+)/.exec(String(reason))?.[1] ?? null;
/**
 * Pure: which todo keys get a session now. A key never started first (in the given order), then the one whose last session is
 * oldest, so every task gets a session before any gets a second; a key waits repeatMin after its last session (a session that
 * could not move it writes `stuck:` in the task file, which takes the key out of the list). ranked: the given order is the order.
 */
export function dueTodo(keys = [], seen = {}, { now = Date.now(), busy = [], free = 0, repeatMin = TASK_SESSIONS.repeatMin, ranked = false } = {}) {
  const last = (k) => Date.parse(seen[k] ?? '') || 0;
  return keys.map((k, i) => ({ k, i })).filter(({ k }) => !busy.includes(k) && now - last(k) >= repeatMin * 60e3)
    .sort((a, b) => (ranked ? 0 : last(a.k) - last(b.k)) || a.i - b.i).slice(0, Math.max(0, free)).map(({ k }) => k);
}
/** A production PR merged this long ago on a task nobody touched since: its status is behind the facts. */
export const DRIFT_HOURS = 24;
/**
 * Pure: the task with `live` read from its merged production PR when no session wrote the line (FN 2026-12-24: every close rule trusted
 * a line some session had to remember). A blocker that names another ticket, a parked task and a fresh merge or file stay as they are.
 */
export function withLive(t, merged, now = Date.now()) {
  if (t.live || !merged || t.stage === 'done' || t.parked || now - Date.parse(merged.at) < DRIFT_HOURS * 36e5 || now - t.mtime < DRIFT_HOURS * 36e5) return t;
  if ((t.stuck.match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? []).some((k) => k !== t.key)) return t;
  return { ...t, live: `${merged.pr}, ${merged.at.slice(0, 10)}`, drift: true };
}
/**
 * The task files, compared with the tasks their lines name. A stuck line whose blocker is closed reads as gone: `freed` = that key
 * (workspace.mjs spentStuck). A parked task stays as it is, `over` = the tasks it named, all closed now (workspace.mjs parkOver).
 */
function tasks(now = Date.now()) {
  const merged = JSON.parse(kv('prod-merges') ?? '{}');
  const files = taskFiles();
  const issues = files.some((t) => t.stuck || t.parked)
    ? all("SELECT key, CASE WHEN state_type IN ('completed', 'canceled', 'duplicate') THEN coalesce(moved_at, updated_at, '') END AS closed FROM issues ORDER BY closed IS NOT NULL") : [];
  const closedAt = new Map(issues.map((i) => [i.key, i.closed]));
  const closed = new Set(issues.filter((i) => i.closed !== null).map((i) => i.key));
  return files.map((t) => {
    if (t.parked) return { ...t, over: parkOver(t, closedAt) };
    const freed = spentStuck(t, closed);
    return withLive(freed ? { ...t, stuck: '', freed } : t, merged[t.key], now);
  });
}
/** Pure: live on production, not closed, and only a stuck line or a forgotten status in the way: a session closes it, or parks it with who owes what. */
const toClose = (t, now) => Boolean(t.live && (t.stuck || t.drift)) && t.stage !== 'done' && !t.parked && !watching(t, now);
/** A parked task is looked at again this many days after its file or its session last moved, on the later day its line names, or when every task it names is closed. */
export const PARKED_LOOK_DAYS = 7;
/** Pure: is the look due? What it waits for can happen with nobody told (FN 2026-12-24: 80 minutes after the last check, unseen for 3 days). */
export function parkedDue(t, seenAt, now = Date.now(), begunAt = seenAt) {
  if (!t?.parked || t.stage === 'done') return false;
  // Closed since its last session began (one that ran at the time may have read it open): one look now, not after the week.
  if (t.over && t.over.at >= (Date.parse(begunAt ?? '') || 0)) return true;
  const last = Math.max(t.mtime, Date.parse(seenAt ?? '') || 0); const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const named = (t.parked.match(/\b20\d\d-\d\d-\d\d\b/g) ?? []).filter((d) => d > day(last)).sort()[0];
  return named ? named <= day(now) : now - last >= PARKED_LOOK_DAYS * 864e5;
}
/** The todo tasks of this agent that get a session now: its own or unowned, not stuck, not claimed by anyone else, oldest first. */
export const STUCK_MAX_DAYS = 7;
/**
 * The stuck clock: since when each open task of this agent has had a `stuck:` line. A key keeps its first date while it stays
 * stuck (rewriting the line does not restart it); first seen, the date is the task file's own. A `parked:` line stops the clock. Returns the keys past the cap,
 * longest first: [{ key, days }]. No task stays stuck past STUCK_MAX_DAYS: it gets a session that must decide it.
 */
export function overStuck(agent, d = new Date()) {
  const prev = JSON.parse(kv('stuck-since') ?? '{}'); const now = d.getTime(); const since = {};
  for (const t of tasks()) if (t.stuck && !t.parked && t.stage !== 'done' && (!t.owner || t.owner === agent.id)) since[t.key] = prev[t.key] ?? new Date(Math.min(t.mtime, now)).toISOString();
  if (JSON.stringify(prev) !== JSON.stringify(since)) kv('stuck-since', JSON.stringify(since));
  return Object.entries(since).map(([key, at]) => ({ key, days: Math.floor((now - Date.parse(at)) / 864e5) })).filter((o) => o.days >= STUCK_MAX_DAYS).sort((a, b) => b.days - a.days);
}

/** Drops the agent's queued `todo <KEY>` jobs whose project went planned or canceled since they were queued; returns [{ id, key, why }]. */
export function dropOffProjectJobs(agent) {
  const why = Object.fromEntries(all('SELECT key, plan FROM issues WHERE plan IS NOT NULL').map((i) => [i.key, offProject(JSON.parse(i.plan))]).filter(([, w]) => w));
  const gone = all("SELECT id, reason FROM jobs WHERE agent = ? AND status = 'queued' AND reason LIKE 'todo %'", agent.id)
    .map((j) => ({ id: j.id, key: taskJob(j.reason) })).filter((j) => why[j.key]).map((j) => ({ ...j, why: why[j.key] }));
  for (const j of gone) run("UPDATE jobs SET status = 'dropped', ended = ? WHERE id = ?", nowIso(), j.id);
  return gone;
}

export function todoKeys(agent, d = new Date()) {
  if (!agent.taskSessions) return [];
  const opt = { ...TASK_SESSIONS, ...(agent.taskSessions === true ? {} : agent.taskSessions) };
  const rows = all("SELECT reason, status, coalesce(ended, started, created) AS at, coalesce(started, created) AS begun FROM jobs WHERE agent = ? AND reason LIKE 'todo %' ORDER BY id", agent.id);
  const live = rows.filter((r) => r.status === 'queued' || r.status === 'running').map((r) => taskJob(r.reason));
  const seen = Object.fromEntries(rows.map((r) => [taskJob(r.reason), r.at]));
  const begun = Object.fromEntries(rows.map((r) => [taskJob(r.reason), r.begun]));
  const held = new Set(claims().filter((c) => !c.owner.startsWith(`${agent.id}@`)).map((c) => c.key));
  const issues = all('SELECT key, state_type, plan FROM issues').map((i) => ({ ...i, plan: i.plan ? JSON.parse(i.plan) : {} }));
  const off = new Set(issues.filter((i) => offProject(i.plan)).map((i) => i.key)); // a planned or canceled project: not worked (backlog.mjs offProject)
  const capped = overStuck(agent, d).map((o) => o.key).filter((k) => !held.has(k) && !off.has(k)); // past the stuck cap: first in line, to be decided
  const inBacklog = new Set(issues.filter((i) => i.state_type === 'backlog' || (opt.backlogWip > 0 && lowTodo(i.plan))).map((i) => i.key));
  const mine = tasks(d.getTime()).filter((t) => !off.has(t.key));
  // A freed task goes on whatever its status says: only todo was read here, so a blocked or review one never got a session again.
  const open = mine.filter((t) => (t.stage === 'todo' || (t.freed && t.stage !== 'done' && !unfinished(t))) && !watching(t, d.getTime()) && !t.stuck && !t.parked && (!t.owner || t.owner === agent.id) && !held.has(t.key)).sort((a, b) => a.mtime - b.mtime);
  const todo = open.filter((t) => !inBacklog.has(t.key)).map((t) => t.key);
  // A teammate waits on a task with an `ask:` line: it goes right after the capped keys. Filed and left in the plain todo order,
  // such asks were built only when the owner pushed (seen live: twice in ten days).
  const asked = open.filter((t) => t.ask && !capped.includes(t.key)).map((t) => t.key);
  // Capped keys take the free slots first, whatever their last session: dueTodo ranks by the oldest session, so one list let a todo
  // task that never had a session beat the UNSTICK run of a task that had one (seen live: 28 days past the cap, two slots lost).
  // Its own lane (askMax): an ask filed while every slot ran a long session waited for one of them to end (seen live: 41 min).
  const isAsk = new Set(mine.filter((t) => t.ask).map((t) => t.key));
  const lane = opt.askMax > 0;
  const liveAsks = lane ? live.filter((k) => isAsk.has(k)).length : 0;
  const free = opt.max - (live.length - liveAsks);
  const first = dueTodo(capped, seen, { now: d.getTime(), busy: live, free, repeatMin: opt.repeatMin });
  // Live and only stuck: the close needs one session, not the 7-day cap (FN 2026-12-24: live a day, open until the owner asked).
  first.push(...dueTodo(mine.filter((t) => toClose(t, d.getTime()) && (!t.owner || t.owner === agent.id) && !held.has(t.key) && !first.includes(t.key)).map((t) => t.key),
    seen, { now: d.getTime(), busy: live, free: free - first.length, repeatMin: opt.repeatMin }));
  first.push(...dueTodo(mine.filter((t) => parkedDue(t, seen[t.key], d.getTime(), begun[t.key]) && !watching(t, d.getTime()) && (!t.owner || t.owner === agent.id) && !held.has(t.key) && !first.includes(t.key)).map((t) => t.key),
    seen, { now: d.getTime(), busy: live, free: free - first.length, repeatMin: opt.repeatMin }));
  const second = dueTodo(asked, seen, { now: d.getTime(), busy: [...live, ...first], free: lane ? opt.askMax - liveAsks : free - first.length, repeatMin: lane ? opt.askRepeatMin : opt.repeatMin });
  const shared = lane ? 0 : second.length; // the plain slots the asks took
  const sessions = (k) => rows.filter((r) => taskJob(r.reason) === k).length;
  const quiet = (t) => (seen[t.key] ? d.getTime() - Date.parse(seen[t.key]) >= (sessions(t.key) >= opt.resumeTries ? opt.repeatMin : opt.resumeMin) * 60e3 : d.getTime() - t.mtime >= opt.repeatMin * 60e3);
  const resume = mine.filter((t) => unfinished(t) && !watching(t, d.getTime()) && (!t.owner || t.owner === agent.id) && !held.has(t.key) && ![...live, ...first, ...second].includes(t.key) && quiet(t))
    .map((t) => t.key).slice(0, Math.max(0, free - first.length - shared));
  const ahead = [...first, ...second, ...resume];
  const plain = dueTodo(todo.filter((k) => !capped.includes(k) && !asked.includes(k)), seen, { now: d.getTime(), busy: [...live, ...ahead], free: free - first.length - shared - resume.length, repeatMin: opt.repeatMin });
  const taken = [...ahead, ...plain];
  const wip = mine.filter((t) => ['doing', 'review'].includes(t.stage) && !t.stuck && (!t.owner || t.owner === agent.id)).length;
  if (wip >= opt.backlogWip) return taken;
  const backlog = backlogOrder(open.filter((t) => inBacklog.has(t.key) && !capped.includes(t.key) && !asked.includes(t.key)).map((t) => t.key), issues,
    mine.filter((t) => ['todo', 'doing'].includes(t.stage) && !t.stuck && !t.parked && (!t.owner || t.owner === agent.id)).map((t) => t.key));
  return [...taken, ...dueTodo(backlog, seen, { now: d.getTime(), busy: [...live, ...taken], free: free - first.length - shared - resume.length - plain.length, repeatMin: opt.repeatMin, ranked: true })];
}

/** The no-model gate for cadence runs: a shell command, exit 0 = there is work. "{hq}" = this install's CLI. */
function gatePasses(agent, cwd) {
  if (!agent.gate) return true;
  const command = agent.gate.replaceAll('{hq}', `"${process.execPath}" "${join(ROOT, 'bin/hq.mjs')}"`);
  try { execSync(command, { cwd, stdio: 'ignore', timeout: 60e3 }); return true; } catch { return false; }
}

// Each tool call re-reads the whole context, so the opening reads a session would make (the brief, the expectations, its procedure,
// the full thread of the items it was started for) go into the prompt instead, and the session is told not to repeat them.
// Measured on a live install: those opening and closing turns were 15-25% of all agent tokens.
export const PREFLIGHT_NOTICE = 'Everything below (core rules, expectations, your procedure, the brief and the full context of the items this run is for) was read for you when the run started. Do not read them again with tool calls: every tool call re-reads the whole context. End with ONE `hq log` call.';
const ITEM_CAP = 3000;

/** The open inbox items for the agent's roles that changed since its previous job, each with its thread (at most 4). */
export function triggerItems(agent, limit = 4) {
  if (!agent.roles?.length) return '';
  const last = get("SELECT max(created) AS at FROM jobs WHERE agent = ? AND status != 'queued'", agent.id)?.at ?? '';
  const items = all(`SELECT * FROM items WHERE status = 'open' AND role IN (${agent.roles.map(() => '?').join(',')}) AND coalesce(updated, at) > ? ORDER BY coalesce(updated, at) DESC LIMIT ?`, ...agent.roles, last, limit);
  return items.map((it) => {
    const thread = it.thread ? all('SELECT author_name, author, text, at FROM messages WHERE source = ? AND thread = ? ORDER BY at', it.source, it.thread) : [];
    const text = [`### #${it.id} [${it.role}/${it.kind}] ${it.who ?? ''} ${it.link ?? ''}`, String(it.summary ?? ''), ...thread.map((m) => `- ${m.at} ${m.author_name ?? m.author}: ${m.text}`)].join('\n');
    return text.length > ITEM_CAP ? `${text.slice(0, ITEM_CAP)}\n… (cut; \`hq show ${it.id}\` for the rest)` : text;
  }).join('\n\n');
}

/** What a `todo <KEY>` session is told: one task, end to end, or its blocker in the task file. */
const taskLine = (key) => `- This run works ONLY ${key}, end to end: \`hq claim ${key}\`, read its task file and its tracker issue, do the work and move its status on evidence. Your own run keeps the inbox items, the redo items and every other task: leave them. Other tasks run in parallel sessions right now: claim a checkout before you use it (\`hq claim checkout:<dir>\`). It cannot move (a decision, a question, a person, an access): decide it yourself now when you are confident and the answer is clear from the code, the task and what already runs (built already -> close it as a duplicate; a question with a safe, reversible default -> take it, build it, write "decided by <you>: <what>, because <evidence>; to reverse: <how>"). Only what you cannot decide alone (money, a contract others built on, deleting data, a message to a real person, access between tenants, or a real toss-up) is left: write the exact blocker as \`stuck:\` in workspace/tasks/${key}.md (who owes what, since when) and ask that person where they read. A task left todo with no \`stuck:\` gets a new session later; a run that ends without touching ${key} is a miss.\n`;

/** A backlog task's session checks first that the work is still owed: a backlog issue can be months old. */
export function backlogLine(key) {
  const i = get('SELECT state_type, plan FROM issues WHERE key = ?', key);
  if (i?.state_type !== 'backlog') return '';
  const p = i.plan ? JSON.parse(i.plan) : {};
  return `- BACKLOG: no todo task was waiting, so ${key} is next by project and milestone (project: ${p.project?.name ?? 'none'}${p.milestone ? `; milestone: ${p.milestone.name}` : ''}). Before any code, check that it is still owed: built already or no longer true -> close it with that evidence. It depends on work that is not finished -> write \`stuck: waits for <KEY>, <why>\` and leave it in the backlog.\n`;
}

/** An unfinished task's session continues what is there. */
export function resumeLine(key) {
  if (!unfinished(tasks().find((x) => x.key === key))) return '';
  const n = get("SELECT count(*) AS n FROM jobs WHERE reason = ? AND status = 'done'", `todo ${key}`).n;
  return `- RESUME: ${key} is started and not finished. Do not start over: read its \`resume:\` line, find its branch, commits and uncommitted files in the checkout the task file names, and finish from there to a PR.${n >= TASK_SESSIONS.resumeTries ? ` ${n} sessions left it unfinished: it is too big for one. Ship the part that works as its own PR in this run and file the rest as its own task.` : ''}\n`;
}

/** The blocker of the task closed since its stuck line was written: the session removes the line and works the task. */
export function freedLine(key) {
  const freed = tasks().find((x) => x.key === key)?.freed;
  return freed ? `- FREED: ${key} waited for ${freed}, which is closed. Remove the \`stuck:\` line, check that nothing else holds it, and go on from there.\n` : '';
}

/** A task that is live and only stuck: the session closes it. */
export function closeLine(key, now = Date.now()) {
  const t = tasks(now).find((x) => x.key === key);
  return t && toClose(t, now) ? `- CLOSE: ${key} is live on production (${t.live}) and only ${t.drift ? 'its status, behind that merge,' : 'its \`stuck:\` line'} keeps it open. ${t.drift ? 'The merged PR may be only part of it: read the open done criteria first. ' : ''}Finish what is left of our own work, check production now, then close it with that evidence. A check only someone outside the team can make does not hold it: leave that box open and name its owner in the closing comment. It truly cannot close -> \`parked: <date>, <who owes what>\`.\n` : '';
}

/** A parked task: the session looks whether what it waits for has happened. */
export function parkedLine(key) {
  const t = tasks().find((x) => x.key === key);
  return t?.parked && t.stage !== 'done' ? `- PARKED: ${key} waits (${t.parked}). ${t.over ? `${t.over.keys.join(', ')} ${t.over.keys.length > 1 ? 'are' : 'is'} closed now. ` : ''}Look at the real source (the log, the tracker, the thread, production) whether that has happened. It has -> remove the \`parked:\` line and finish the task. It has not -> write what you checked in the task file, keep the line, and end; nobody is messaged for it.\n` : '';
}

/** A task that answers a teammate's ask (`ask:` line): the session builds it to the test environment and answers in that thread. */
export function askLine(key) {
  const ask = tasks().find((x) => x.key === key)?.ask;
  return ask ? `- TEAMMATE ASK: ${key} answers a teammate's ask (${ask}). In THIS run: build it test-first, open the PR, merge on green checks, deploy to the test environment and test it there for real, move the status on evidence, then one short reply in that thread (the teammate's language, tag them) saying what is live and what they can do now. A plan, a task or an "on it" reply alone is a miss. Blocked by something only the owner can decide: \`stuck:\` naming the owner, and say so in the thread.\n` : '';
}

/** Twins are looked for when a task is stuck, not before: a stuck task's session is told which started or done issues say the same thing, until the task file names them. */
export function twinLine(key) {
  const t = tasks().find((x) => x.key === key);
  if (!t?.stuck) return '';
  let text = ''; try { text = readFileSync(join(HOME, 'workspace/tasks', `${key}.md`), 'utf8'); } catch { /* no task file */ }
  let found = []; try { found = unseenTwins(key, text, twins(key, all("SELECT key, title, state, state_type FROM issues WHERE state_type IS NOT 'canceled'"))); } catch { /* no store */ }
  return found.length ? `\n- Stuck, and possibly built already as ${twinText(found)}. Read each one and search the code for the feature's own words, then decide it yourself: built and it covers the whole task -> close the task as a duplicate with that evidence; built in part -> the task is only what is left; not the same -> say why. Either way write one line in workspace/tasks/${key}.md that names the other key.` : '';
}

/** What the session of a task stuck past the cap is told: it ends with the task decided. */
export function unstickLine(agent, key, d = new Date()) {
  const days = overStuck(agent, d).find((o) => o.key === key)?.days;
  return days ? `\n- UNSTICK: ${key} has been stuck ${days} days; the cap is ${STUCK_MAX_DAYS}. This run ends with it DECIDED, by you; the owner is not asked. Take the first that fits: (1) built already under another key -> close it as a duplicate with the evidence; (2) it waits on a question or a choice -> answer it yourself: the safe, reversible default, build it, write "decided by ${agent.id}: <what>, because <evidence>; to reverse: <how>" in the task file and remove the \`stuck:\` line; (3) part of it can ship without the blocker -> ship that part, close this task on it and open a task for the rest that names who owes what; (4) nothing can move without someone outside (a person, money, a contract, a date) -> park it: set \`status: blocked\` and add a line \`parked: <date>, <who owes what, since when>\`; it leaves the stuck clock and is looked at again after ${PARKED_LOOK_DAYS} days, on a later day the line names, or when every task it names is closed. Never decided alone, so they are (4): spending money, a contract others built on, deleting data, a message to a real person, access between tenants.` : '';
}

/** The prompt: core rules + expectations + the agent's procedure + why it runs + the brief + the trigger items. */
export function composePrompt(cfg, agent, reason) {
  const read = (p) => { const f = resolve(HOME, p); const g = resolve(ROOT, p); return existsSync(f) ? readFileSync(f, 'utf8') : existsSync(g) ? readFileSync(g, 'utf8') : ''; };
  const file = agent.prompt ?? `playbook/agents/${agent.id}.md`;
  // The procedure for this run's kind (prompt-parts.mjs): a task session is not sent the blocks marked for the agent's own run.
  const procedure = forRun(read(file), runTags({ keyed: Boolean(taskJob(reason)) }), file);
  if (!procedure) throw new Error(`agent ${agent.id}: no prompt file (${agent.prompt ?? `playbook/agents/${agent.id}.md`})`);
  const hq = `node ${join(ROOT, 'bin/hq.mjs')}`;
  const items = triggerItems(agent);
  return [
    PREFLIGHT_NOTICE,
    BATCH_NOTICE,
    read('playbook/rules/core.md'),
    read('playbook/rules/workflow.md'),
    // A task session is not sent the expectations marked for an agent's own run (probes, the digest, the measuring): one line names each.
    forRun(read('playbook/expectations.md'), runTags({ keyed: Boolean(taskJob(reason)) }), 'playbook/expectations.md'),
    procedure,
    `## This run\n- Agent: \`${agent.id}\` (${agent.kind ?? 'builder'}), working for ${cfg.owner.name}.\n- Why now: ${reason}.\n- \`hq\` means \`${hq}\`. End with \`hq log --agent ${agent.id} ...\`.\n${taskJob(reason) ? taskLine(taskJob(reason)) + backlogLine(taskJob(reason)) + resumeLine(taskJob(reason)) + freedLine(taskJob(reason)) + closeLine(taskJob(reason)) + parkedLine(taskJob(reason)) + askLine(taskJob(reason)) + twinLine(taskJob(reason)) + unstickLine(agent, taskJob(reason)) : ''}`,
    `## Brief\n${brief(cfg, { role: agent.roles?.length === 1 ? agent.roles[0] : undefined, agent: agent.id, task: Boolean(taskJob(reason)) })}`,
    items && `## Items this run is for (full context)\n${items}`,
  ].filter(Boolean).join('\n\n---\n\n');
}

/** The run the agent logged for this job: a task session's run carries its key, the agent's own run carries none. */
const loggedRun = (job) => get('SELECT result, summary FROM runs WHERE agent = ? AND ended >= ? AND task IS ? ORDER BY ended DESC LIMIT 1', job.agent, job.started, taskJob(job.reason));

export function createDispatcher({ cfg, adapters = [], runner, log = () => {}, cwd = HOME }) {
  const sessions = new Map(); // job id -> { session, timer }
  const killedBy = new Set(); // session ids stopped by the time limit
  let syncing = null;
  let judging = null;
  let answering = null;
  let digesting = null;
  let probing = null;
  let merging = null;

  async function sync(force = false) {
    const every = (cfg.dispatcher.syncEveryMin ?? 5) * 60e3;
    const due = adapters.filter((a) => force || Date.now() - Date.parse(kv(`sync:${a.id}`) ?? 0) >= every);
    // Each source on its own: one failing service never blocks the others.
    await Promise.all(due.map(async (a) => {
      try { sourceOk(a.id, await a.sync({ waiting: waitingThreads(a.id) })); } catch (e) { sourceFailed(a.id, e.message); log(`sync ${a.id} failed: ${e.message}`); }
      kv(`sync:${a.id}`, nowIso());
    }));
    return due.length;
  }

  function plan(d = new Date()) {
    const planned = [];
    for (const agent of cfg.agents) {
      if (agent.enabled === false) continue;
      // Task sessions are planned apart: they neither wait for the agent's own job nor hold it back.
      for (const j of safe(() => dropOffProjectJobs(agent)) ?? []) log(`off project: dropped job #${j.id} (${j.key}: ${j.why})`);
      if (inHours(agent.hours, d)) {
        for (const key of safe(() => todoKeys(agent, d)) ?? []) {
          const job = run("INSERT INTO jobs (agent, reason, status, created, not_before) VALUES (?, ?, 'queued', ?, ?)", agent.id, `todo ${key}`, nowIso(), nowIso());
          safe(() => sess.queued({ job: Number(job.lastInsertRowid), agent: agent.id, reason: `todo ${key}` }));
          planned.push({ agent: agent.id, reason: `todo ${key}` });
        }
      }
      if (get("SELECT 1 FROM jobs WHERE agent = ? AND status IN ('queued', 'running') AND reason NOT LIKE 'todo %'", agent.id)) continue;
      // One agent's bad config or data never stops the planning of the others.
      let reason; try { reason = reasonFor(cfg, agent, d); } catch (e) { log(`plan ${agent.id} failed: ${e.message}`); continue; }
      if (!reason) continue;
      const slot = reason.match(/^slot (\S+)/)?.[1];
      if (slot) for (const t of agent.at ?? []) if (t <= slot) kv(`slot:${agent.id}:${localDay(d)}:${t}`, 1);
      if (reason.startsWith('team-notes ')) kv(`team-notes:${agent.id}`, localDay(d));
      if (reason.startsWith('cadence') && !gatePasses(agent, cwd)) {
        run("INSERT INTO jobs (agent, reason, status, created, ended) VALUES (?, ?, 'idle', ?, ?)", agent.id, `${reason}; gate: no work`, nowIso(), nowIso());
        continue;
      }
      const job = run("INSERT INTO jobs (agent, reason, status, created, not_before) VALUES (?, ?, 'queued', ?, ?)", agent.id, reason, nowIso(), nowIso());
      safe(() => sess.queued({ job: Number(job.lastInsertRowid), agent: agent.id, reason }));
      planned.push({ agent: agent.id, reason });
    }
    return planned;
  }

  function finish(job, agent, { code, output, trace }, sid) {
    clearTimeout(sessions.get(job.id)?.timer);
    sessions.delete(job.id);
    // The session is over, whatever follows: it holds no claim (a claim left behind refused every other agent until it expired).
    const task = taskJob(job.reason);
    safe(() => releaseOwner(task ? `${agent.id}@${task}` : agent.id));
    // A usage limit or a refused credential is what the session ended on, so only its last words are read: the whole output also
    // holds everything the agent read ("we hit the vendor's rate limit"), and that held every agent for an hour and reran the job.
    const said = lastWords(output, trace);
    const reset = runner.limitReset(said);
    if (reset) {
      kv('limit:until', reset.toISOString());
      // The trace stays on the job: its session is continued after the reset (resume.mjs). A stretch that did nothing keeps the earlier one.
      const kept = Object.keys(trace?.tools ?? {}).length ? JSON.stringify(trace) : null;
      run("UPDATE jobs SET status = 'queued', not_before = ?, pid = NULL, trace = coalesce(?, trace) WHERE id = ?", reset.toISOString(), kept, job.id);
      safe(() => sess.requeued(sid, { job: job.id, agent: agent.id, reason: job.reason, notBefore: reset.toISOString(), why: 'usage limit' }));
      log(`usage limit: ${agent.id} requeued until ${reset.toISOString()}`);
      return;
    }
    // No credential, or a wrong one: every session would fail the same way. Hold all starts and say so on the board.
    const auth = authError(said);
    if (auth) {
      kv('auth:error', JSON.stringify({ at: nowIso(), agent: agent.id, message: auth }));
      kv('auth:until', new Date(Date.now() + AUTH_HOLD_MIN * 60e3).toISOString());
      safe(() => sess.requeued(sid, { job: job.id, agent: agent.id, reason: job.reason, why: `credential refused: ${auth}` }));
      run("UPDATE jobs SET status = 'queued', pid = NULL WHERE id = ?", job.id); // the global hold gates it; `hq resume` lifts it at once
      log(`runner credential refused (${auth}): no session starts for ${AUTH_HOLD_MIN} min; fix .env, then \`hq resume\``);
      return;
    }
    kv('auth:error', null);
    safe(() => { if (!trace?.sessionId && output) sess.appendText(sid, lastWords(output, trace)); });
    run("UPDATE jobs SET status = 'done', ended = ?, exit_code = ?, tokens = ?, trace = ? WHERE id = ?",
      nowIso(), code, trace?.tokens?.weighted ?? null, trace ? JSON.stringify(trace) : null, job.id);
    // An agent should log its own run; when it did not, the dispatcher records what it can see.
    if (!loggedRun(job)) {
      logRun({ agent: agent.id, task, result: code === 0 ? 'partial' : 'failed', started: job.started,
        summary: `session ended (exit ${code}) without hq log`, body: lastWords(output, trace) || '(no output)' });
    }
    // The session's outcome is the run the agent (or the dispatcher) logged for it.
    safe(() => {
      const r = loggedRun(job);
      sess.ended(sid, { code, result: r?.result ?? null, summary: r?.summary ?? lastWords(output, trace), killed: killedBy.has(sid), model: trace?.model });
      sess.forget(sid); killedBy.delete(sid);
    });
  }

  function start() {
    const limit = kv('limit:until');
    if (limit && Date.parse(limit) > Date.now()) return [];
    const authHold = kv('auth:until');
    if (authHold && Date.parse(authHold) > Date.now()) return [];
    const started = [];
    const queued = all("SELECT * FROM jobs WHERE status = 'queued' AND not_before <= ? ORDER BY id", nowIso());
    for (const job of queued) {
      // Counted in the store, not in this process: `hq tick` beside `hq run` shares the one cap.
      // Task sessions have their own cap (planned per agent) and do not use the shared one.
      if (!taskJob(job.reason) && get("SELECT count(*) AS n FROM jobs WHERE status = 'running' AND reason NOT LIKE 'todo %'").n >= (cfg.runner.maxSessions ?? 2)) continue;
      const agent = cfg.agents.find((a) => a.id === job.agent);
      if (!agent) { run("UPDATE jobs SET status = 'dropped', ended = ? WHERE id = ?", nowIso(), job.id); continue; }
      if (!inHours(agent.hours)) continue;
      const startedAt = nowIso();
      // Take the job in one statement: of two dispatchers that both read it as queued, one gets it.
      if (!run("UPDATE jobs SET status = 'running', started = ?, pid = NULL WHERE id = ? AND status = 'queued'", startedAt, job.id).changes) continue;
      let sid = null; let session;
      try {
        const resume = runner.resumes ? resumable(job) : null;
        const prompt = resume ? resumePrompt(job.reason) : composePrompt(cfg, agent, job.reason);
        sid = safe(() => sess.started({ job: job.id, agent: agent.id, reason: job.reason, prompt, startedAt })) ?? null;
        session = runner.start({ agent, prompt, resume, cwd: agent.cwd ? resolve(HOME, agent.cwd) : cwd, env: { HQ_AGENT: agent.id, HQ_JOB: String(job.id), HQ_HOME: HOME, ...(taskJob(job.reason) ? { HQ_TASK: taskJob(job.reason) } : {}) }, onLine: sid ? (l) => safe(() => sess.append(sid, l)) : undefined });
      } catch (e) {
        // A job that cannot start (no prompt file, the runner is not installed) fails alone and says why; it used to throw out of
        // the loop, so every tick stopped at the same job and nothing behind it ever started.
        const summary = `could not start: ${e.message}`;
        run("UPDATE jobs SET status = 'failed', ended = ?, pid = NULL WHERE id = ?", nowIso(), job.id);
        safe(() => logRun({ agent: agent.id, result: 'failed', started: startedAt, summary, body: summary }));
        safe(() => sess.ended(sid ?? `q${job.id}`, { code: 1, result: 'failed', summary }));
        log(`${agent.id} job #${job.id} ${summary}`);
        continue;
      }
      if (sid) safe(() => sess.upsertSession({ id: sid, pid: session.pid ?? null }));
      run('UPDATE jobs SET pid = ? WHERE id = ?', session.pid ?? null, job.id);
      const timer = setTimeout(() => { log(`timeout: killing ${agent.id}`); if (sid) killedBy.add(sid); session.kill(); }, sessionLimitMin(cfg, agent.id) * 60e3);
      timer.unref?.();
      sessions.set(job.id, { session, timer });
      session.done.then((r) => finish({ ...job, started: startedAt }, agent, r, sid));
      started.push({ agent: agent.id, reason: job.reason });
    }
    return started;
  }

  /**
   * Jobs marked running that no live session backs (their dispatcher died): back to the queue, or done when the agent logged its
   * run before the dispatcher went. A job whose session process is alive belongs to another dispatcher on the same store (`hq tick`
   * from cron beside `hq run`, or the previous tick still waiting for its session): requeueing it started the same job twice.
   * Past the agent's time limit nobody is coming back for it. Runs at start-up and on every tick.
   */
  function recover() {
    let n = 0;
    for (const j of all("SELECT * FROM jobs WHERE status = 'running'")) {
      if (sessions.has(j.id)) continue;
      const age = Date.now() - Date.parse(j.started);
      const limitMin = sessionLimitMin(cfg, j.agent) + 5;
      if (age < limitMin * 60e3 && (j.pid ? alive(j.pid) : age < 60e3)) continue; // no pid yet = being started right now
      const logged = loggedRun(j);
      if (!run(`UPDATE jobs SET status = ?, ended = ?, pid = NULL WHERE id = ? AND status = 'running'`, logged ? 'done' : 'queued', logged ? nowIso() : null, j.id).changes) continue;
      safe(() => sess.recoverSessions(j.id));
      if (!logged) n++;
    }
    if (n) log(`requeued ${n} job(s) left running by a previous dispatcher`);
  }

  async function tick() {
    if (stopped()) return { stopped: true };
    recover();
    // Test runs the sessions start (jest, next build) are stopped before they exhaust the machine's memory (test-guard.mjs).
    guardTestMemory(log);
    syncing ??= sync().finally(() => { syncing = null; });
    const synced = await syncing;
    // A rule that throws leaves the inbox as it was (stale, not emptied): the agents still plan and start on what is known.
    let inbox = null; try { inbox = derive(cfg); } catch (e) { log(`derive failed: ${e.message}`); }
    const planned = plan();
    const started = start();
    // The answered judge: a small model reads the conversations behind open and unsure asks, beside the agents, one pass at a time.
    if (!answering && safe(() => answeredDue(cfg, runner))) {
      kv('answered:last', nowIso());
      answering = judgeAnswered(cfg, runner, { log }).catch((e) => log(`answered judge failed: ${e.message}`)).finally(() => { answering = null; });
    }
    // Review digest (opt-in reply.reviewDigest): queued review:<KEY> posts go out as one list, everyMin apart, inside the hours.
    if (!digesting && safe(() => reviewDigestDue(cfg))) {
      digesting = sendReviewDigest(cfg, adapters).then((r) => r.sent && log(`review digest: ${r.count} ping(s) posted`)).catch((e) => log(`review digest failed: ${e.message}`)).finally(() => { digesting = null; });
    }
    // The MCP servers the Claude Code sessions load (mcp-health.mjs): hourly, beside the agents, each one a source `mcp:<name>`.
    if (!probing && cfg.runner.type === 'claude-code' && Date.now() - Date.parse(kv('mcp:last') ?? 0) >= MCP_EVERY_MIN * 60e3) {
      kv('mcp:last', nowIso());
      probing = probeMcp().then((r) => { for (const x of r) if (!x.ok || x.repaired) log(`mcp ${x.name}: ${x.ok ? `repaired (${x.repaired})` : x.error}`); })
        .catch((e) => log(`mcp probe failed: ${e.message}`)).finally(() => { probing = null; });
    }
    // The merged production PRs per ticket (done-gate.mjs), so a task that is live is closed even when no session wrote it down.
    if (!merging && cfg.doneGate?.owner && Object.keys(cfg.doneGate.prodBranches ?? {}).length && Date.now() - Date.parse(kv('prod-merges:last') ?? 0) >= PROD_MERGES_EVERY_MIN * 60e3) {
      kv('prod-merges:last', nowIso());
      merging = readProdMerges(cfg.doneGate).then((m) => kv('prod-merges', JSON.stringify(m))).catch((e) => log(`prod merges read failed: ${e.message}`)).finally(() => { merging = null; });
    }
    // The outcome judge runs beside the agents, never blocking a tick, one pass at a time.
    if (!judging && safe(() => judgeDue(cfg, runner))) {
      kv('judge:last', nowIso());
      // A change the evolve agent made that the numbers say made things worse: a revert order, done first next run.
      try { for (const c of orderReverts(cfg)) log(`evolve: ${c} measured worse -> revert ordered`); } catch (e) { log(`evolve check failed: ${e.message}`); }
      judging = judgePending(cfg, runner, { log }).catch((e) => log(`judge failed: ${e.message}`)).finally(() => { judging = null; });
    }
    return { synced, inbox, planned, started };
  }

  return { tick, sync, plan, start, recover, sessions, judging: () => judging, answering: () => answering };
}
