// The stakeholder loop. A stakeholder (cfg.stakeholders[]: a person outside the team, with a chat channel) files issues and wants
// a close, async loop: told in the thread when an issue is ready to test or live, and one status post a day while their testing
// lasts (FN 2026-12-09). The issue keys named in the stakeholder's channel are the watch list. No model:
//   - items(): an inbox item for a watched issue with no assignee, or one untouched staleHours while not yet ready or live;
//   - plan():  the posts owed now: one reply (all watched issues) when an issue reaches a stage, and the daily post (dailyUpdate.fromHour
//              local time, working days, until dailyUpdate.until);
//   - queue(): sends the plan through gates.post; list the channel in reply.approvalChannels and every post waits in the outbox
//              for the owner's send (board "Needs you").
// cfg.stakeholderLoop: { readyStates: [state names meaning "ready to test"], liveStates: [...], staleHours }. A state_type of
// 'completed' is live without configuration.
import { all, kv } from './store.mjs';
import { post } from './gates.mjs';

const KEY = /\b[A-Z]{2,6}-\d+\b/g;
const CLOSED = new Set(['canceled', 'duplicate']);
const loopCfg = (cfg) => ({ readyStates: [], liveStates: [], reviewStates: [], staleHours: 36, ...(cfg.stakeholderLoop ?? {}) });
const local = (cfg, ms) => new Date(ms + (cfg.teamActivity?.utcOffsetMinutes ?? 0) * 60e3);
export const localDay = (cfg, ms) => local(cfg, ms).toISOString().slice(0, 10);
const short = (t = '', n = 80) => { const s = String(t).replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const sourceOf = (s) => s.source ?? Object.keys(s.ids ?? {})[0];

export const stakeholders = (cfg) => (cfg.stakeholders ?? []).filter((s) => s.channel && s.ids?.[sourceOf(s)]);

/** Pure: 'ready', 'live' or null. */
export function stageOf(cfg, issue) {
  const c = loopCfg(cfg);
  if (issue.state_type === 'completed' || c.liveStates.includes(issue.state)) return 'live';
  return c.readyStates.includes(issue.state) ? 'ready' : null;
}

/** The watched issues of one stakeholder, each with the thread that first named it. */
export function watchList(s) {
  const first = new Map();
  for (const m of all('SELECT id, thread, text FROM messages WHERE source = ? AND channel = ? ORDER BY at', sourceOf(s), s.channel))
    for (const key of new Set(String(m.text ?? '').match(KEY) ?? [])) if (!first.has(key)) first.set(key, m.thread ?? m.id);
  if (!first.size) return [];
  const keys = [...first.keys()];
  return all(`SELECT * FROM issues WHERE key IN (${keys.map(() => '?').join(',')})`, ...keys)
    .map((i) => ({ ...i, thread: first.get(i.key) }))
    .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
}

const owner = (i) => (i.assignee_name || i.assignee ? String(i.assignee_name ?? i.assignee).split(' ')[0] : 'no owner');
const dueOf = (i) => (/^\d{4}-\d{2}-\d{2}$/.test(i.due_date ?? '') ? `due ${i.due_date}` : '');
const keyOf = (i) => (i.url ? `<${i.url}|${i.key}>` : i.key);

/**
 * Pure: the thread reply sent when a watched issue newly becomes ready or live (FN 2026-12-09, owner-approved sample). It greets
 * the stakeholder and lists ALL their open watched issues with title: Ready to test / In review (cfg.stakeholderLoop
 * .reviewStates) / In progress / Live (last 3 days), then thanks them. Only In review /
 * In progress lines carry the due date: a ready or live issue has met it. No length cap: an approval-channel post is read first.
 */
export function threadReply(cfg, s, list, nowMs = Date.now()) {
  const open = list.filter((i) => !CLOSED.has(i.state_type));
  const review = new Set(loopCfg(cfg).reviewStates);
  const due = (i) => (dueOf(i) ? ` (${dueOf(i)})` : '');
  const groups = [
    ['Ready to test', open.filter((i) => stageOf(cfg, i) === 'ready'), () => ''],
    ['In review', open.filter((i) => !stageOf(cfg, i) && review.has(i.state)), (i) => ` — ${owner(i)}, ${String(i.state).toLowerCase()}`],
    ['In progress', open.filter((i) => !stageOf(cfg, i) && !review.has(i.state)), (i) => ` — ${owner(i)}`],
    ['Live', open.filter((i) => stageOf(cfg, i) === 'live' && nowMs - Date.parse(i.updated_at) < 3 * 86400e3), () => ''],
  ].filter(([, rows]) => rows.length);
  const lines = groups.flatMap(([title, rows, who]) => [`*${title}*`, ...rows.map((i) => `• ${keyOf(i)} ${short(i.title)}${who(i)}${stageOf(cfg, i) ? '' : due(i)}`)]);
  return [`Hi <@${s.ids[sourceOf(s)]}>, here's where your issues stand:`, ...lines, 'Let us know if anything looks off. Thanks!'].join('\n');
}

/**
 * Pure: the daily status post (null when nothing open is watched). It opens with a greeting and one sentence saying what it is,
 * links every key, and shows the tracker's due date only on In review / In
 * progress lines, never a release date (FN 2026-12-09).
 */
export function dailyText(cfg, list, nowMs) {
  const open = list.filter((i) => !CLOSED.has(i.state_type));
  const line = (i) => `• ${keyOf(i)} ${short(i.title)} — ${owner(i)}${dueOf(i) && !stageOf(cfg, i) ? ` · ${dueOf(i)}` : ''}`;
  const groups = [
    ['Ready to test', open.filter((i) => stageOf(cfg, i) === 'ready')],
    ['In review', open.filter((i) => !stageOf(cfg, i) && loopCfg(cfg).reviewStates.includes(i.state))],
    ['In progress', open.filter((i) => !stageOf(cfg, i) && !loopCfg(cfg).reviewStates.includes(i.state))],
    ['Live (last 3 days)', open.filter((i) => stageOf(cfg, i) === 'live' && nowMs - Date.parse(i.updated_at) < 3 * 86400e3)],
  ].filter(([, rows]) => rows.length);
  if (!groups.length) return null;
  const intro = `Hello everyone, here is the status for ${localDay(cfg, nowMs)}: where each ticket stands and when it is due.`;
  return [intro, ...groups.flatMap(([title, rows]) => ['', `*${title}*`, ...rows.map(line)])].join('\n');
}

/** Local hour with minutes (17.5 = 17:30): postHour / fromHour may name a half hour (FN 2026-12-11, core report at ~5:30 PM). */
const hourOf = (cfg, ms) => { const d = local(cfg, ms); return d.getUTCHours() + d.getUTCMinutes() / 60; };

/** Pure: is the daily post due, given the local day it was last queued? */
export function dailyDue(cfg, s, lastDay, nowMs) {
  const d = s.dailyUpdate;
  if (!d) return false;
  const day = localDay(cfg, nowMs);
  if (d.until && day > d.until) return false;
  const workDays = cfg.teamActivity?.workDays ?? [1, 2, 3, 4, 5];
  if (!workDays.includes(local(cfg, nowMs).getUTCDay())) return false;
  return lastDay !== day && hourOf(cfg, nowMs) >= (d.fromHour ?? 19);
}

/**
 * Pure: may this stakeholder's channel get posts now? With `postHour` set, replies and the daily go out together once per local
 * working day from that hour (one batch a day, mark `stakeholder-batch:<id>`); a stage reached later waits for the next batch.
 * Unset = any time. (FN 2026-12-10: the stakeholder channel is posted to only at the end of the day, 6 PM.)
 */
export function batchOpen(cfg, s, lastBatchDay, nowMs) {
  if (s.postHour == null) return true;
  const workDays = cfg.teamActivity?.workDays ?? [1, 2, 3, 4, 5];
  if (!workDays.includes(local(cfg, nowMs).getUTCDay())) return false;
  return lastBatchDay !== localDay(cfg, nowMs) && hourOf(cfg, nowMs) >= s.postHour;
}

/** The posts owed now: [{ kind, s, keys?, stage?, thread?, day?, text, marks }]. Reads the store; writes nothing. */
export function plan(cfg, nowMs = Date.now()) {
  const out = [];
  for (const s of stakeholders(cfg)) {
    // autoReport false: no thread reply and no daily post for this stakeholder; a person writes them.
    if (s.autoReport === false) continue;
    const id = s.ids[sourceOf(s)];
    const batch = `stakeholder-batch:${id}`;
    if (!batchOpen(cfg, s, kv(batch), nowMs)) continue;
    const before = out.length;
    const list = watchList(s);
    const owed = new Map();
    for (const i of list) {
      const stage = stageOf(cfg, i);
      if (!stage || kv(`stakeholder:${id}:${i.key}:${stage}`) || (stage === 'ready' && kv(`stakeholder:${id}:${i.key}:live`))) continue;
      const k = `${i.thread}|${stage}`;
      owed.set(k, [...(owed.get(k) ?? []), i]);
    }
    // One reply per stakeholder, however many threads moved: it lists every watched issue, so two replies would repeat it.
    if (owed.size) {
      const [thread, stage] = [...owed.keys()].at(-1).split('|');
      const moved = [...owed].flatMap(([k, issues]) => issues.map((i) => ({ key: i.key, stage: k.split('|')[1] })));
      out.push({ kind: 'reply', s, keys: moved.map((m) => m.key), stage, thread, text: threadReply(cfg, s, list, nowMs), marks: moved.map((m) => `stakeholder:${id}:${m.key}:${m.stage}`) });
    }
    if (dailyDue(cfg, s, kv(`stakeholder-daily:${id}`), nowMs)) {
      const text = dailyText(cfg, list, nowMs);
      if (text) out.push({ kind: 'daily', s, day: localDay(cfg, nowMs), text, marks: [`stakeholder-daily:${id}`] });
    }
    // The batch is spent once anything went out today: what moves after it waits for the next one.
    if (s.postHour != null) for (const m of out.slice(before)) m.marks.push(batch);
  }
  return out;
}

/** Sends the plan through the gates (an approval channel queues it for the owner). Returns the number queued or sent. */
export async function queue(cfg, adapters, nowMs = Date.now()) {
  let n = 0;
  for (const m of plan(cfg, nowMs)) {
    const key = m.kind === 'daily' ? `stakeholder-daily:${m.day}` : undefined;
    try {
      await post(cfg, adapters, { channel: m.s.channel, thread: m.thread, text: m.text, key, source: sourceOf(m.s) });
    } catch (e) { if (e.code !== 'duplicate') throw e; }
    for (const mark of m.marks) kv(mark, m.kind === 'daily' || mark.startsWith('stakeholder-batch:') ? localDay(cfg, nowMs) : new Date(nowMs).toISOString());
    n++;
  }
  return n;
}

/** Inbox items: a watched issue with no owner, or one untouched staleHours while not yet ready or live. */
export function items(cfg, nowMs = Date.now()) {
  const { staleHours } = loopCfg(cfg);
  return stakeholders(cfg).flatMap((s) => watchList(s).flatMap((i) => {
    if (CLOSED.has(i.state_type) || stageOf(cfg, i)) return [];
    const base = { role: 'pm', kind: 'stakeholder', source: i.source, who: s.name, summary: `${i.key} ${i.title} (${i.state})`, link: i.url, at: i.updated_at };
    if (!i.assignee) return [{ ...base, ref: `stakeholder-owner:${i.key}`, reason: `${s.name} raised it in ${s.channel}; no assignee: give it an owner` }];
    if (nowMs - Date.parse(i.updated_at) > staleHours * 3600e3) return [{ ...base, ref: `stakeholder-stale:${i.key}:${localDay(cfg, nowMs)}`, reason: `${s.name} raised it in ${s.channel}; untouched ${staleHours} h+: name the blocker, owner and next step` }];
    return [];
  }));
}
