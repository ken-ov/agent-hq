// The workspace: plain files a human and an agent can both read and edit (gitignored; `hq init` creates it).
//   workspace/tasks/<KEY>.md       one task per file (playbook/templates/task.md)
//   workspace/runs/<agent>/*.md    one short report per agent run
//   workspace/lessons.md           one line per miss or correction
//   workspace/redo.md              misses the reviewer sends back; the owning agent does them first
//   workspace/proposals/           the scout's proposals
//   workspace/STOP                 exists = every agent pauses
//   workspace/state/hq.db          the store (src/core/store.mjs)
import { readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE } from './config.mjs';
import { upsert } from './store.mjs';

export const ws = (...p) => join(WORKSPACE, ...p);
export const stopped = () => existsSync(ws('STOP'));

export function init() {
  for (const d of ['tasks', 'runs', 'proposals', 'state']) mkdirSync(ws(d), { recursive: true });
  const seed = {
    'lessons.md': '# Lessons\n\nOne line per miss or correction: `- YYYY-MM-DD <agent> <what went wrong> -> <the check that now prevents it>`.\n',
    'redo.md': '# Redo queue\n\nItems a reviewer sent back. The owning agent does its open items first.\n\n## Open\n',
  };
  for (const [f, text] of Object.entries(seed)) if (!existsSync(ws(f))) writeFileSync(ws(f), text);
}

const STAGES = ['todo', 'doing', 'review', 'blocked', 'done'];

/**
 * Pure: a `stuck:` line that says nothing is stuck: "none", "none: released from ...", "not a duplicate of <KEY> ...". Read as a blocker, such a
 * note kept finished changes out of every session (2026-12-24). A note that goes on to name a wait, an exception or an owner stays a blocker.
 */
const NOTE_WAITS = /\b(?:except|but|until|unless|blocked|waiting|waits? (?:for|on)|needs?|owes?)\b/i;
export const isNote = (l = '') => /^\(?(?:none|n\/a|nothing|-|—)\)?\.?$/i.test(l)
  || ((/^\(?(?:none|nothing)\s*[:.(—–-]/i.test(l) || /^not a duplicate of [A-Z][A-Z0-9]*-\d+/i.test(l)) && !NOTE_WAITS.test(l));

/** workspace/tasks/<KEY>.md -> { key, title, status, stage, owner, link, next, stuck, parked, resume, live, watchUntil, ask, done: [lines], mtime }. */
export function parseTask(file, text) {
  const field = (k) => text.match(new RegExp(`^${k}:[ \\t]*(.*)$`, 'mi'))?.[1].trim() ?? '';
  const head = text.match(/^#\s+(\S+)\s+(.*)$/m);
  const status = field('status').toLowerCase() || 'todo';
  const doneSection = text.split(/^##\s+Done\s*$/mi)[1] ?? '';
  return {
    key: head?.[1] ?? file.replace(/\.md$/, ''),
    title: head?.[2] ?? '',
    status,
    stage: STAGES.includes(status) ? status : 'todo',
    owner: field('owner'),
    link: field('link'),
    next: field('next'),
    stuck: isNote(field('stuck')) ? '' : field('stuck'), parked: field('parked'), resume: field('resume'),
    live: field('live'), // the production PR or release that carries it, and the date: its code is live, only the close is left
    // watch-until: the end of a post-deploy watch, an ISO time with a zone; anything else is no watch.
    watchUntil: /^\d{4}-\d\d-\d\dT\S+(Z|[+-]\d\d:\d\d)$/.test(field('watch-until').split(/\s/)[0]) ? field('watch-until').split(/\s/)[0] : '',
    // ask: the permalink of a teammate's work ask this task answers; its session builds it first and answers there (dispatcher todoKeys).
    ask: field('ask'),
    done: doneSection.split('\n').filter((l) => /^- /.test(l)).map((l) => l.slice(2).trim()),
  };
}

/** Pure: the task is inside its post-deploy watch: nothing to build until it ends, so it gets no session before that. */
export const watching = (t, now = Date.now()) => Date.parse(t?.watchUntil ?? '') > now;

/** The task keys a line names, without the task's own. */
const namedKeys = (line, own) => [...new Set(String(line ?? '').match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? [])].filter((k) => k !== own);

/**
 * Pure: the closed key a `stuck:` line waits for ("waits for <KEY>", "starts after <KEY>"), or null. Every key the line names must be
 * closed; a key it only mentions is no wait. Nothing re-read such a line after its blocker closed (FN 2026-12-24: 8 days).
 */
export function spentStuck(t, closed = new Set()) {
  const keys = namedKeys(t?.stuck, t?.key);
  if (!keys.length || !keys.every((k) => closed.has(k))) return null;
  const k = /\b(?:(?:waits?|waiting|blocked)\s+(?:on|for|by|until):?|after|until|once)\s+([A-Z][A-Z0-9]*-\d+)\b/i.exec(t.stuck)?.[1];
  return keys.includes(k) ? k : null;
}

/**
 * Pure: the tasks a `parked:` line names, once every one of them is closed: { keys, at }, `at` = when the last one closed (ms); else null.
 * A word that reads like a key and is no known task (UTF-8) is not one. closedAt: Map key -> ISO time it closed, null while it is open.
 */
export function parkOver(t, closedAt = new Map()) {
  const keys = namedKeys(t?.parked, t?.key).filter((k) => closedAt.has(k));
  if (!keys.length || keys.some((k) => closedAt.get(k) === null)) return null;
  return { keys, at: Math.max(...keys.map((k) => Date.parse(closedAt.get(k)) || 0)) };
}

/** Pure: a started task with no PR and no blocker. It has one way out: a session that works it to its PR, or writes the blocker. */
// A PR is a URL (/pull/N), a merge request (/merge_requests/N) or the `repo#N` shorthand agents type (FN 2026-12-21: a task whose PR was
// written `api#12` read as having none).
export const PR_REF = /\/pull\/\d+|\/merge_requests\/\d+|(?<![\w/.-])[A-Za-z][\w.-]*(?:\/[\w.-]+)?#\d+\b/;
export const unfinished = (t) => Boolean(t) && t.stage === 'doing' && !t.stuck && !t.parked && !PR_REF.test([t.link, ...(t.done ?? [])].join(' '));

export function tasks() {
  if (!existsSync(ws('tasks'))) return [];
  return readdirSync(ws('tasks')).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => {
    const p = ws('tasks', f);
    return { ...parseTask(f, readFileSync(p, 'utf8')), mtime: statSync(p).mtimeMs };
  });
}

/** Append one line under "## Done" of a task (creates the section). */
export function taskDone(key, line, at = new Date()) {
  const p = ws('tasks', `${key}.md`);
  if (!existsSync(p)) throw new Error(`no task file ${p}`);
  const text = readFileSync(p, 'utf8');
  const entry = `- ${at.toISOString().slice(0, 16).replace('T', ' ')} ${line}\n`;
  writeFileSync(p, /^##\s+Done\s*$/mi.test(text) ? text.replace(/(^##\s+Done\s*\n)/mi, `$1${entry}`) : `${text.trimEnd()}\n\n## Done\n${entry}`);
}

/** One run report: workspace/runs/<agent>/<stamp>.md + a row in the store. Body is capped at 30 lines on purpose. */
export function logRun({ id, agent, result, summary = '', body = '', started, ended = new Date().toISOString(), task = null }) {
  if (!['done', 'partial', 'idle', 'failed', 'stopped'].includes(result)) throw new Error('result must be done|partial|idle|failed|stopped');
  const lines = body.trim().split('\n');
  if (lines.length > 30) throw new Error(`run report has ${lines.length} lines; keep it to 30 (what was done, evidence, next)`);
  const stamp = ended.slice(0, 16).replace(/[:T]/g, (c) => (c === 'T' ? '-' : ''));
  mkdirSync(ws('runs', agent), { recursive: true });
  const file = ws('runs', agent, `${stamp}${task ? `-${task}` : ''}.md`); // parallel task sessions of one agent write apart
  writeFileSync(file, `# ${agent} · ${result} · ${ended.slice(0, 16).replace('T', ' ')}\n\n${summary ? `${summary}\n\n` : ''}${body.trim()}\n`);
  const runId = id ?? `${agent}-${stamp}${task ? `-${task}` : ''}`;
  upsert('runs', { id: runId, agent, task, started: started ?? ended, ended, result, summary: summary || lines[0]?.slice(0, 200) || '', file }, 'id');
  return { id: runId, file };
}

export function lesson(text, agent = 'owner') {
  init();
  appendFileSync(ws('lessons.md'), `- ${new Date().toISOString().slice(0, 10)} ${agent} ${text.trim()}\n`);
}

/** Redo items: "## R-<n> · to: <agent> · status: open" blocks under "## Open". */
export function redoItems() {
  const md = existsSync(ws('redo.md')) ? readFileSync(ws('redo.md'), 'utf8') : '';
  return [...md.matchAll(/^### (R-\d+) · to: (\S+) · status: (\w+)\n([^#]*)/gm)].map((m) => ({ id: m[1], to: m[2], status: m[3], what: m[4].trim() }));
}

export function redoAdd(to, what) {
  init();
  const n = redoItems().reduce((max, r) => Math.max(max, Number(r.id.slice(2))), 0) + 1;
  appendFileSync(ws('redo.md'), `\n### R-${n} · to: ${to} · status: open\n${what.trim()}\n`);
  return `R-${n}`;
}

/** Close a redo item (the reviewer, after re-grading it). */
export function redoClose(id, status = 'done') {
  const md = readFileSync(ws('redo.md'), 'utf8');
  const next = md.replace(new RegExp(`^(### ${id} · to: \\S+ · status: )\\w+`, 'm'), `$1${status}`);
  if (next === md) throw new Error(`no redo item ${id}`);
  writeFileSync(ws('redo.md'), next);
}
