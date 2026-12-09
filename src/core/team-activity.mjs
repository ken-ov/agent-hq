// Team activity: per teammate, the newest evidence of work with its age, their open tracker tasks and each task's blocker.
// Read-only, no model. Evidence = a message the person wrote (any chat or mail source in the store) or a tracker comment they wrote.
// A person is matched by their per-source ids in config `team.<name>.ids`. Age counts working hours only: the work days and the
// UTC offset come from config `teamActivity` (defaults: Mon-Fri, UTC, silent after 24 working hours).
// Rules: a person with no evidence within the silent limit is `silent`; a started task idle that long with no blocker named
// (in its state or labels) is `stuck`. The pure functions take plain rows, so they run without a store.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { all } from './store.mjs';

export const DEFAULTS = { silentHours: 24, workDays: [1, 2, 3, 4, 5], utcOffsetMinutes: 0, noteDays: 7 };
const HOUR = 3600e3;
const BLOCKER = /block|wait|hold/i;
/** A task note (a file named <KEY>.md in config `teamActivity.notesDir`): lines `blocker:`, `owner:`, `next:` and `updated: <ISO> [by <who>]`. */
export function parseNote(text) {
  const f = (name) => text.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'mi'))?.[1]?.trim() ?? '';
  return { blocker: f('blocker'), owner: f('owner'), next: f('next'), at: Date.parse(f('updated').match(/^\S+/)?.[0] ?? '') };
}
// A note names the blocker only while it is current: complete, newer than the issue's last update, younger than `noteDays`.
const noteCurrent = (n, issueAt, now, days) => Boolean(n?.blocker && n.owner && n.next) && Number.isFinite(n.at) && n.at > issueAt && now - n.at < days * 864e5;
const isOpen = (i) => !['completed', 'canceled', 'duplicate'].includes(i.state_type);

/** Working hours between two instants (ms), counting only workDays (0 = Sunday) in the given UTC offset; one decimal. */
export function workingHours(from, to, { workDays = DEFAULTS.workDays, utcOffsetMinutes = DEFAULTS.utcOffsetMinutes } = {}) {
  if (!(to > from)) return 0;
  const days = new Set(workDays);
  let n = 0;
  for (let t = from; t < to; t += HOUR) {
    if (days.has(new Date(t + utcOffsetMinutes * 60e3).getUTCDay())) n += Math.min(HOUR, to - t) / HOUR;
  }
  return Math.round(n * 10) / 10;
}

/**
 * people: { short: { name, ids: { <source>: <external id> } } }; messages and comments: [{ source, author, at }];
 * issues: [{ key, source?, assignee, state, state_type, updated_at, labels }]; notes: { <key>: parseNote(...) } (names a blocker, see noteCurrent); now: ms.
 * One row per person: { person, name, newest: { at, source } | null, ageWh, silent, open: [{ key, state, idleWh, blocker }], stuck: [keys] }.
 */
export function teamActivity({ people, messages = [], comments = [], issues = [], notes = {}, now = Date.now(), settings = {} }) {
  const s = { ...DEFAULTS, ...settings };
  const wh = (from) => workingHours(from, now, s);
  // A row with a source matches only that source's id; a row without one matches any of the person's ids.
  const mine = (p, row, field) => Boolean(row[field]) && (row.source ? p.ids?.[row.source] === row[field] : Object.values(p.ids ?? {}).includes(row[field]));
  return Object.entries(people).map(([person, p]) => {
    const ev = [
      ...messages.filter((m) => mine(p, m, 'author')).map((m) => ({ at: Date.parse(m.at), source: `${m.source} message` })),
      ...comments.filter((c) => mine(p, c, 'author')).map((c) => ({ at: Date.parse(c.at), source: `${c.source} comment` })),
    ].filter((e) => Number.isFinite(e.at)).sort((a, b) => b.at - a.at);
    const newest = ev[0] ? { at: new Date(ev[0].at).toISOString(), source: ev[0].source } : null;
    const ageWh = newest ? wh(ev[0].at) : null;
    const open = issues.filter((i) => mine(p, i, 'assignee') && isOpen(i)).map((i) => {
      const blocker = BLOCKER.test(i.state ?? '') ? i.state : (String(i.labels ?? '').split(',').find((l) => BLOCKER.test(l))
        ?? (noteCurrent(notes[i.key], Date.parse(i.updated_at), now, s.noteDays) ? `note: ${notes[i.key].blocker}` : null));
      return { key: i.key, state: i.state, type: i.state_type, idleWh: wh(Date.parse(i.updated_at)), blocker };
    });
    const stuck = open.filter((o) => o.type === 'started' && !o.blocker && o.idleWh > s.silentHours).sort((a, b) => b.idleWh - a.idleWh).map((o) => o.key);
    return { person, name: p.name, newest, ageWh, silent: ageWh === null || ageWh > s.silentHours, open, stuck };
  });
}

/** Text lines: one per person. `brief` drops the heading. */
export function render(rows, { brief = false, silentHours = DEFAULTS.silentHours } = {}) {
  const lines = rows.map((r) => {
    const blocked = r.open.filter((o) => o.blocker).map((o) => o.key);
    return `- ${r.name ?? r.person}: ${r.newest ? `${r.newest.source} ${r.ageWh} working h ago` : 'no message or comment in the store'}${r.silent ? ' · SILENT' : ''}`
      + ` · open ${r.open.length}${blocked.length ? ` (blocked: ${blocked.join(' ')})` : ''}`
      + (r.stuck.length ? ` · ${r.stuck.length} started task(s) idle >${silentHours} working h with no blocker named (oldest first: ${r.stuck.slice(0, 3).join(' ')})` : '');
  });
  return brief ? lines : ['# Team activity (newest message or tracker comment per teammate, ages in working hours)', ...lines];
}

/** The report for config `team` from the store (the last 30 days of messages and comments, every open issue). */
export function liveReport(cfg, now = Date.now()) {
  const since = new Date(now - 30 * 864e5).toISOString();
  const messages = all('SELECT source, author, MAX(at) AS at FROM messages WHERE author IS NOT NULL AND at > ? GROUP BY source, author', since);
  const comments = all('SELECT source, author, MAX(at) AS at FROM comments WHERE author IS NOT NULL AND at > ? GROUP BY source, author', since);
  const issues = all("SELECT key, source, assignee, state, state_type, updated_at, labels FROM issues WHERE assignee IS NOT NULL AND state_type NOT IN ('completed', 'canceled', 'duplicate')");
  return teamActivity({ people: cfg.team ?? {}, messages, comments, issues, notes: loadNotes(cfg), now, settings: cfg.teamActivity });
}

/** The task notes in config `teamActivity.notesDir`, parsed, by key. */
export function loadNotes(cfg) {
  const notes = {};
  const dir = cfg.teamActivity?.notesDir;
  if (dir) try { for (const f of readdirSync(dir)) if (/\.md$/.test(f)) notes[f.slice(0, -3)] = parseNote(readFileSync(join(dir, f), 'utf8')); } catch { /* no notes yet */ }
  return notes;
}

/**
 * Idle with no blocker: every started task idle over the silent limit with no blocker named, with its person and `kind`:
 * `new` = no note was ever written for it, `expired` = its note is older than the issue's last update or `noteDays`. Pure.
 * A sweep that writes notes once does not hold (notes age out as the issues move), so the dispatcher asks for them daily.
 */
export function idleNoBlocker(rows, notes = {}) {
  return rows.flatMap((r) => r.stuck.map((key) => ({ key, person: r.person, kind: notes[key] ? 'expired' : 'new' })));
}
