// The only ways an agent writes to the outside world. Rules that used to live in prompts are enforced here:
//   - workspace/STOP exists          -> nothing is sent
//   - reply: confidence below reply.minConfidence, or a channel outside reply.allowedChannels -> kept as a draft for the owner
//   - post: the channel must be in reply.allowedChannels; a --key already sent today is refused (no duplicate reminders)
//   - every tag in the text must be a known person (config team or owner)
//   - workspace/state/slack-review-required exists -> an agent's thread reply waits in the outbox for the owner, a thread reminder
//     is refused (one in reply.alertChannels excepted)
//     and its top-level keyed reminder waits in the outbox for the owner's send; the owner's own posts go through
//   - with reply.reviewDigest set, a review:<KEY> post is queued (review_batch) and goes out as ONE list at most every
//     reviewDigest.everyMin inside reviewDigest.hours / workDays (sendReviewDigest, run by the dispatcher); never one post per PR
//   - a release-schedule post (key release:… or a train) is queued in the outbox, never sent: only the owner's `hq outbox send <id>`
//     sends it, whoever drafted it (an agent or the owner's own session)
//   - the release train's only post is its announcement: top-level, key release:<train date>, on the working day before the train;
//     a thread reply, another key or another day is refused (FN 2026-12-09). The owner's send skips the day, not the rest.
//   - every post to a channel in reply.approvalChannels (a stakeholder's channel) waits in the outbox the same way: the owner sends
//     it from the board (FN 2026-12-09); a stakeholder (cfg.stakeholders) may be tagged there
//   - an agent's top-level ticket nudge (key remind:<TICKET> or doneaudit:…) goes out at most once per reply.remindEveryDays
//     (default 2), stuck reminder and Done audit sharing it, and never while one waits in the outbox (FN 2026-12-10)
import { all, get, run, upsert } from './store.mjs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { item, setStatus } from './inbox.mjs';
import { existsSync } from 'node:fs';
import { stopped, ws } from './workspace.mjs';
import { capable } from '../adapters/index.mjs';

export class GateError extends Error {
  constructor(message, code = 'refused') { super(message); this.code = code; }
}

function checkTags(cfg, source, text) {
  const known = new Set([cfg.owner, ...Object.values(cfg.team), ...(cfg.stakeholders ?? [])].map((p) => p.ids?.[source]).filter(Boolean));
  const unknown = [...text.matchAll(/<@([^>|]+)>/g)].map((m) => m[1]).filter((id) => !known.has(id));
  if (unknown.length) throw new GateError(`unknown tag(s) ${unknown.join(', ')}: tag only people in hq.config.json (hq who <name>)`);
}

const channelAllowed = (cfg, channel) => (cfg.reply.allowedChannels ?? []).includes(channel);

/**
 * Answer an inbox item. Sends only when every gate passes; otherwise the text becomes a draft the owner sees on the board.
 * Returns { sent: true, id } or { sent: false, draft: true, why }.
 */
export async function reply(cfg, adapters, itemId, text, { confidence, dryRun = false } = {}) {
  if (stopped()) throw new GateError('workspace/STOP exists: nothing is sent', 'stopped');
  if (!text?.trim()) throw new GateError('empty reply');
  const it = item(itemId);
  const chat = capable(adapters, 'post', it.source);
  const why = [
    !(confidence >= cfg.reply.minConfidence) && `confidence ${confidence ?? 'missing'} < ${cfg.reply.minConfidence}`,
    !it.channel && 'the item has no chat thread to answer in',
    it.channel && !channelAllowed(cfg, it.channel) && `channel ${it.channel} is not in reply.allowedChannels`,
    !chat && `no enabled adapter can post to ${it.source}`,
  ].filter(Boolean);
  if (why.length || dryRun) {
    setStatus(it.ref, 'drafted', { draft: text, confidence: confidence ?? null });
    return { sent: false, draft: true, why: dryRun ? ['dry run'] : why };
  }
  checkTags(cfg, it.source, text);
  const out = await chat.post({ channel: it.channel, thread: it.thread, text });
  setStatus(it.ref, 'done', { note: `replied ${out.id}`, confidence });
  return { sent: true, id: out.id };
}

// The working day (Mon-Fri) before a train date.
export function workdayBefore(date) {
  const d = new Date(`${date}T12:00:00`);
  do d.setDate(d.getDate() - 1); while ([0, 6].includes(d.getDay()));
  return d.toLocaleDateString('en-CA');
}

/** Why a release post is refused, or null: only the announcement, top-level, the working day before the train. */
export function releaseRefusal({ train, thread, key, today, approved = false }) {
  const date = train ?? /^release:(\d{4}-\d{2}-\d{2})$/.exec(key ?? '')?.[1];
  if (thread) return 'the release train posts no thread replies: only the day-before announcement; tell the author on the task instead';
  if (!date || key !== `release:${date}`) return `the release train's only post is the announcement (key release:<train date>); tell the author on the task instead`;
  if (!approved && today !== workdayBefore(date)) return `the ${date} announcement goes out only on ${workdayBefore(date)}, the working day before the train (today ${today})`;
  return null;
}

const TICKET_NUDGE = /^(?:remind:[A-Z][A-Z0-9]*-\d+|doneaudit:)/;
/** Why a ticket nudge may not go out now (null = it may): the last one was sent under `days` days ago, or one waits in the outbox. */
export function nudgeBlocked(days, now = new Date()) {
  const last = all('SELECT key, at FROM sent').filter((r) => TICKET_NUDGE.test(r.key.replace(/^\d{4}-\d{2}-\d{2}:/, ''))).map((r) => r.at).sort().pop();
  if (last && now - new Date(last) < days * 86400000) return `the last one went out ${last.slice(0, 10)}; the next is due ${new Date(Date.parse(last) + days * 86400000).toISOString().slice(0, 10)} (every ${days} days)`;
  const waiting = all("SELECT id, key FROM outbox WHERE status = 'pending'").find((r) => TICKET_NUDGE.test(r.key ?? ''));
  return waiting ? `reminder ${waiting.id} still waits in the outbox for the owner's send` : null;
}

/** Post a new message to an allowed channel. `key` makes it once per day (reminders). */
export async function post(cfg, adapters, { channel, thread, text, key, source, train, dryRun = false, approved = false, digest = false }) {
  if (stopped()) throw new GateError('workspace/STOP exists: nothing is sent', 'stopped');
  if (!channelAllowed(cfg, channel)) throw new GateError(`channel ${channel} is not in reply.allowedChannels`);
  const release = Boolean(train) || /^release:/.test(key ?? '');
  if (release) {
    const why = releaseRefusal({ train, thread, key, today: process.env.HQ_TODAY || new Date().toLocaleDateString('en-CA'), approved });
    if (why) throw new GateError(why, 'release-only');
  }
  // Release schedule and approval channels: the post waits in the outbox for the owner's send.
  const needsReview = Boolean(thread) || /^(?:remind|reminder|cutoff|doneaudit|deploy):/.test(key ?? '');
  // An alert verdict in an alert channel answers a bot post, not a teammate: the review hold never covers it (FN 2026-12-09).
  const alertReply = Boolean(thread) && (cfg.reply.alertChannels ?? []).includes(channel);
  // A channel in reply.directChannels is never held: its posts go out at once, no owner send (FN 2026-12-11, the team's own channels).
  // Release posts and reply.approvalChannels still wait in the outbox.
  const direct = (cfg.reply.directChannels ?? []).includes(channel);
  const held = Boolean(process.env.HQ_AGENT) && needsReview && !alertReply && !direct && existsSync(ws('state', 'slack-review-required'));
  // A held top-level reminder (due date, status update) waits in the outbox for the owner's send instead of being refused:
  // refused, the team got no reminder for a week (FN 2026-12-10). A held thread reply that answers someone (no reminder key)
  // waits there too: refused, an agent's answer to a teammate's ask sat as a draft, the item was closed, and the thread got
  // nothing (FN 2026-12-11). A reminder posted into a thread is still refused.
  const threadAnswer = Boolean(thread) && !/^(?:remind|reminder|cutoff|doneaudit|deploy):/.test(key ?? '');
  const forOwner = release || (cfg.reply.approvalChannels ?? []).includes(channel) || (held && (!thread || threadAnswer));
  if (held && !forOwner) {
    throw new GateError('automatic replies, reminders and release posts are draft-only pending review', 'review');
  }
  // One nudge to update tickets per reply.remindEveryDays (default 2), stuck-ticket reminder and Done audit together, and none
  // while one waits in the outbox (FN 2026-12-10: a Done audit went out hours after a stuck reminder was queued). Agents only.
  if (process.env.HQ_AGENT && !thread && !approved && TICKET_NUDGE.test(key ?? '')) {
    const why = nudgeBlocked(cfg.reply.remindEveryDays ?? 2);
    if (why) throw new GateError(`team reminder skipped: ${why}`, 'throttled');
  }
  const chat = capable(adapters, 'post', source);
  if (!chat) throw new GateError('no enabled adapter can post');
  checkTags(cfg, chat.id, text);
  if (cfg.reply.reviewDigest && /^review:/.test(key ?? '') && !digest) {
    if (get('SELECT 1 FROM review_batch WHERE key = ?', key)) throw new GateError(`already queued for the review digest: ${key}`, 'duplicate');
    if (dryRun) return { sent: false, dryRun: true, wouldBatch: true };
    const id = randomBytes(6).toString('hex');
    upsert('review_batch', { id, at: new Date().toISOString(), key, channel, source: source ?? null, text, digest_at: null }, 'id');
    return { sent: false, batched: true, id };
  }
  const dayKey = key && `${new Date().toISOString().slice(0, 10)}:${key}`;
  if (dayKey && get('SELECT 1 FROM sent WHERE key = ?', dayKey)) throw new GateError(`already sent today: ${key}`, 'duplicate');
  if (dryRun) return { sent: false, dryRun: true, ...(forOwner && !approved ? { wouldQueue: true } : {}) };
  if (forOwner && !approved) {
    // The owner sends the release schedule and approval-channel posts: they wait in the outbox (board "Needs you", `hq outbox`); the same text is not queued twice.
    const prior = get("SELECT id, status FROM outbox WHERE channel = ? AND COALESCE(thread, '') = ? AND text = ? AND status IN ('pending', 'sent') ORDER BY at DESC", channel, thread ?? '', text);
    if (prior?.status === 'sent') throw new GateError(`the same message went out already (outbox ${prior.id})`, 'duplicate');
    if (prior) return { sent: false, queued: true, id: prior.id };
    const id = randomBytes(6).toString('hex'); const at = new Date().toISOString();
    upsert('outbox', { id, at, channel, thread: thread ?? null, key: key ?? null, source: source ?? null, text, status: 'pending', out: null, updated: at }, 'id');
    return { sent: false, queued: true, id };
  }
  // The key is reserved before the network call: of two posts with one key, the second finds the row even while the first is
  // still sending (check, send, then write let both through). A send that fails gives the key back.
  if (dayKey && !run('INSERT INTO sent (key, channel, at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING', dayKey, channel, new Date().toISOString()).changes) throw new GateError(`already sent today: ${key}`, 'duplicate');
  let out;
  try { out = await chat.post({ channel, thread, text }); } catch (e) { if (dayKey) run('DELETE FROM sent WHERE key = ?', dayKey); throw e; }
  return { sent: true, id: out.id };
}

/** The owner's outbox: release-schedule and approval-channel posts waiting to be sent. */
/** A message's stored permalink by its chat timestamp (ids are `<channel>:<ts>`), or null. */
const urlOf = (ts) => (ts ? get("SELECT url FROM messages WHERE id LIKE '%:' || ? AND url IS NOT NULL LIMIT 1", ts)?.url ?? null : null);
/** Where a queued post goes, for the board (FN 2026-12-11: the owner opens the thread before sending): the message a reply answers
 *  (key reply:<ts>), else its thread root; null when that message is not synced. */
export const outboxLink = (e) => {
  const thread = String(e.thread ?? '').split(':').pop() || null;
  return thread ? urlOf(String(e.key ?? '').match(/^reply:(\d+\.\d+)$/)?.[1]) ?? urlOf(thread) : null;
};
export const outbox = () => all("SELECT * FROM outbox WHERE status IN ('pending', 'failed') ORDER BY at").map((e) => ({ ...e, link: outboxLink(e) }));

/** Owner only: send a queued post (every gate runs again) or discard it. */
export async function sendQueued(cfg, adapters, id, { discard = false } = {}) {
  if (process.env.HQ_AGENT) throw new GateError('only the owner sends or discards a queued post', 'owner');
  const e = get("SELECT * FROM outbox WHERE id = ? AND status IN ('pending', 'failed')", id);
  if (!e) throw new GateError(`no queued post ${id}`);
  const now = new Date().toISOString();
  if (discard) { run("UPDATE outbox SET status = 'discarded', updated = ? WHERE id = ?", now, id); return { discarded: id }; }
  try {
    const r = await post(cfg, adapters, { channel: e.channel, thread: e.thread ?? undefined, text: e.text, key: e.key ?? undefined, source: e.source ?? undefined, approved: true });
    run("UPDATE outbox SET status = 'sent', out = ?, updated = ? WHERE id = ?", r.id ?? null, now, id);
    return { sent: true, id: r.id };
  } catch (err) {
    run("UPDATE outbox SET status = 'failed', out = ?, updated = ? WHERE id = ?", String(err.message).slice(0, 300), now, id);
    throw err;
  }
}

const localHour = (d) => d.getHours();
/** Is a review digest due? Pending review pings, inside reviewDigest.hours and workDays, everyMin after the last digest. */
export function reviewDigestDue(cfg, d = new Date()) {
  const rd = cfg.reply?.reviewDigest;
  if (!rd || !get('SELECT 1 FROM review_batch WHERE digest_at IS NULL')) return false;
  const [from, to] = String(rd.hours ?? '8-18').split('-').map(Number);
  if (!(rd.workDays ?? [1, 2, 3, 4, 5]).includes(d.getDay()) || localHour(d) < from || localHour(d) >= to) return false;
  const last = get('SELECT max(digest_at) AS at FROM review_batch')?.at;
  return !last || d - new Date(last) >= (rd.everyMin ?? 180) * 60e3;
}

// One ping -> ONE tidy line, same shape every time (every URL hidden behind its label; agent filler such as "PR for review:",
// "Hello, review request:", "CI green, needs a review" dropped):
//   • <issue|T-933> <pr|web#2829> (rc), <pr|web#2830> (main): image optimizer serves WebP only
// The issue link needs reply.reviewDigest.issueUrl (the tracker's issue URL prefix); without it the key stays plain text.
const PR_RE = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/;
const KEY_RE = /\b([A-Z][A-Z0-9]+-\d+)\b/;
const BRANCH = '(rc|main|master|prod|production|staging)';

/** Pure: one ping → { key, prs:[{url, label, branch}], summary }. */
export function parsePing(e) {
  let text = String(e.text ?? '').replace(/\s*\n\s*/g, ' ').trim();
  const key = ([e.key, ...(e.keys ?? [])].filter(Boolean).map((k) => String(k).split(':')[1]).find(Boolean)) ?? text.match(KEY_RE)?.[1] ?? null;
  const prs = [];
  const mark = (url, label) => {
    const m = url.match(PR_RE);
    if (!m) return /linear\.app/.test(url) ? ` ${url.match(KEY_RE)?.[1] ?? ''} ` : (label ?? url);
    const clean = `https://github.com/${url.split('github.com/')[1].split(/[?#]/)[0]}`.replace(/\/(files|commits|checks)$/, '');
    let i = prs.findIndex((x) => x.url === clean);
    if (i < 0) i = prs.push({ url: clean, label: `${m[1]}#${m[2]}`, branch: null }) - 1;
    return ` \u0000${i + 1}\u0000 `;
  };
  // links in every spelling → a marker that remembers the PR; a Linear link → its key (dropped below); another link → its label
  text = text.replace(/<(https?:\/\/[^|>\s]+)(?:\|([^>]*))?>/g, (_, u, l) => mark(u, l))
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_, l, u) => mark(u, l))
    .replace(/https?:\/\/[^\s\u0000]+/g, (u) => { const t = u.replace(/[),.;:]+$/, ''); return mark(t) + u.slice(t.length); });
  // "(rc)" / "into rc" right after a PR → its branch; a repo name right before it → dropped (the label carries it)
  text = text.replace(new RegExp(`\\u0000(\\d+)\\u0000\\s*(?:\\(${BRANCH}\\)|(?:into|→|->)\\s+${BRANCH}\\b)`, 'gi'), (_, i, a, b) => { prs[i - 1].branch = (a ?? b).toLowerCase(); return ` \u0000${i}\u0000 `; });
  text = text.replace(/\b[\w-]+\s+(?=\u0000\d+\u0000)/g, (w) => (prs.some((p) => p.label.startsWith(w.trim() + '#')) ? '' : w));
  let s = text.replace(/\u0000\d+\u0000/g, ' ');
  if (key) s = s.replace(new RegExp(`\\b(?:for\\s+)?${key}\\b(?:\\s*\\((?:BE|FE)\\))?`, 'g'), ' ');
  s = s.replace(/^\s*(?:hello|hi|hey)\b[,!]?\s*/i, '')
    .replace(/\b(?:prs?\s+for\s+review|review\s+request|please\s+review|prs?|review)\s*:/gi, ' ')
    .replace(/\b(?:CI(?:\s+is)?\s+green|needs?\s+(?:a\s+)?review|ready\s+for\s+review)\b\.?/gi, ' ')
    .replace(/\(\s*[,;·/]*\s*\)/g, ' ').replace(/\s+([,.;:)])(?=\s|$)/g, '$1').replace(/\(\s+/g, '(')
    .replace(/(?:^|\s)[,;:·—–-]+(?=\s|$)/g, ' ').replace(/\s{2,}/g, ' ').trim()
    .replace(/^[\s,;:·—–.-]+|[\s,;:·—–-]+$/g, '').replace(/\.$/, '').trim();
  if (s.length > 160) s = `${s.slice(0, 159).replace(/\s+\S*$/, '')}…`;
  return { key, prs, summary: s };
}

/** Pure: the one digest line for a parsed ping (no bullet). */
export function digestLine({ key, prs, summary }, base = null) {
  const k = key ? (base ? `<${base}${key}|${key}>` : key) : null;
  const p = prs.map((x) => `<${x.url}|${x.label}>${x.branch ? ` (${x.branch})` : ''}`).join(', ');
  const head = [k, p].filter(Boolean).join(' ');
  return summary ? (head ? `${head}: ${summary}` : summary) : head;
}

/** Pure: the digest text and the ids it carries. One line per ping; a PR already listed is not listed twice; entries that do
 *  not fit in `max` chars wait for the next digest. */
// `live` (FN 2026-12-21: a digest listed nine PRs "for review" that agents had merged minutes after queuing the pings): Map url ->
// GitHub state (OPEN, MERGED, CLOSED), read right before the send. A merged or closed PR is not listed; a ping left with no open PR
// is carried (its id consumed) with no line. Without `live` every PR is listed.
export function composeDigest(rows, max = 1900, base = null, live = null) {
  const lines = []; const ids = []; const seenPr = new Set(); const seenLine = new Set();
  const head = (n) => `*PRs for review (${n})*`;
  const gone = (url) => Boolean(live && ['MERGED', 'CLOSED'].includes(String(live.get(url) ?? '').toUpperCase()));
  for (const e of rows) {
    const p = parsePing(e);
    const all = p.prs.length; p.prs = p.prs.filter((x) => !seenPr.has(x.url) && !gone(x.url));
    const l = p.prs.length || !all ? digestLine(p, base) : '';
    const add = l && !seenLine.has(l) ? [l] : [];
    const next = [...lines, ...add.map((x) => `• ${x}`)];
    if (ids.length && [head(next.length), ...next].join('\n').length > max) break;
    p.prs.forEach((x) => seenPr.add(x.url)); add.forEach((x) => seenLine.add(x));
    lines.splice(0, lines.length, ...next); ids.push(e.id);
  }
  return { text: lines.length ? [head(lines.length), ...lines].join('\n') : '', ids };
}

/** Post the pending review pings as one message (the dispatcher calls it when reviewDigestDue). */
const ghPrState = (url) => JSON.parse(execFileSync('gh', ['pr', 'view', url, '--json', 'state'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30e3 })).state;
export async function sendReviewDigest(cfg, adapters, { prState = ghPrState } = {}) {
  const rows = all('SELECT * FROM review_batch WHERE digest_at IS NULL ORDER BY at');
  const rd = cfg.reply.reviewDigest;
  // The PRs' real state before the send: GitHub unreadable = no digest this tick (a stale list is worse than a late one).
  const live = new Map();
  for (const url of new Set(rows.flatMap((e) => parsePing(e).prs.map((p) => p.url)))) live.set(url, prState(url));
  const { text, ids } = composeDigest(rows, 1900, rd.issueUrl ?? null, live);
  if (!text) {
    // Every pending PR merged or closed: the pings are carried with no post, stamped with the last real digest's time (or the epoch),
    // so max(digest_at) does not restart the 3 h clock.
    const last = get('SELECT max(digest_at) AS at FROM review_batch')?.at ?? new Date(0).toISOString();
    for (const id of ids) run('UPDATE review_batch SET digest_at = ? WHERE id = ?', last, id);
    return { sent: false, carried: ids.length };
  }
  const r = await post(cfg, adapters, { channel: rd.channel ?? rows[0].channel, text, source: rows[0].source ?? undefined, digest: true });
  const at = new Date().toISOString();
  for (const id of ids) run('UPDATE review_batch SET digest_at = ? WHERE id = ?', at, id);
  return { ...r, count: ids.length };
}
