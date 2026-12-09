// The only ways an agent writes to the outside world. Rules that used to live in prompts are enforced here:
//   - workspace/STOP exists          -> nothing is sent
//   - reply: confidence below reply.minConfidence, or a channel outside reply.allowedChannels -> kept as a draft for the owner
//   - post: the channel must be in reply.allowedChannels; a --key already sent today is refused (no duplicate reminders)
//   - every tag in the text must be a known person (config team or owner)
//   - workspace/state/slack-review-required exists -> an agent's thread reply or keyed reminder is refused (a thread reply in
//     reply.alertChannels excepted); the owner's own posts go through
//   - with reply.reviewDigest set, a review:<KEY> post is queued (review_batch) and goes out as ONE list at most every
//     reviewDigest.everyMin inside reviewDigest.hours / workDays (sendReviewDigest, run by the dispatcher); never one post per PR
//   - a release-schedule post (key release:… or a train) is queued in the outbox, never sent: only the owner's `hq outbox send <id>`
//     sends it, whoever drafted it (an agent or the owner's own session)
//   - the release train's only post is its announcement: top-level, key release:<train date>, on the working day before the train;
//     a thread reply, another key or another day is refused (FN 2026-12-09). The owner's send skips the day, not the rest.
//   - every post to a channel in reply.approvalChannels (a stakeholder's channel) waits in the outbox the same way: the owner sends
//     it from the board (FN 2026-12-09); a stakeholder (cfg.stakeholders) may be tagged there
import { all, get, run, upsert } from './store.mjs';
import { randomBytes } from 'node:crypto';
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
  const forOwner = release || (cfg.reply.approvalChannels ?? []).includes(channel);
  const needsReview = Boolean(thread) || /^(?:remind|reminder|cutoff|doneaudit|deploy):/.test(key ?? '');
  // An alert verdict in an alert channel answers a bot post, not a teammate: the review hold never covers it (FN 2026-12-09).
  const alertReply = Boolean(thread) && (cfg.reply.alertChannels ?? []).includes(channel);
  if (process.env.HQ_AGENT && needsReview && !forOwner && !alertReply && existsSync(ws('state', 'slack-review-required'))) {
    throw new GateError('automatic replies, reminders and release posts are draft-only pending review', 'review');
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
export const outbox = () => all("SELECT * FROM outbox WHERE status IN ('pending', 'failed') ORDER BY at");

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

/** Pure: one list, one line per PR URL (deduplicated); a ping with no URL keeps its text on one line. */
export function composeDigest(rows, max = 1900) {
  const lines = []; const ids = []; const seen = new Set();
  for (const e of rows) {
    const text = String(e.text ?? '').trim();
    const urls = text.split('\n').map((l) => l.trim().replace(/^[-•*]\s*/, '')).filter((l) => /\/pull\/\d+/.test(l));
    const add = (urls.length ? urls : [text.replace(/\s*\n\s*/g, ' ')]).filter((l) => l && !seen.has(l));
    const next = [...lines, ...add.map((l) => `• ${l}`)];
    if (ids.length && [`PRs for review (${next.length}):`, ...next].join('\n').length > max) break;
    add.forEach((l) => seen.add(l)); lines.splice(0, lines.length, ...next); ids.push(e.id);
  }
  return { text: lines.length ? [`PRs for review (${lines.length}):`, ...lines].join('\n') : '', ids };
}

/** Post the pending review pings as one message (the dispatcher calls it when reviewDigestDue). */
export async function sendReviewDigest(cfg, adapters) {
  const rows = all('SELECT * FROM review_batch WHERE digest_at IS NULL ORDER BY at');
  const { text, ids } = composeDigest(rows);
  if (!text) return { sent: false };
  const rd = cfg.reply.reviewDigest;
  const r = await post(cfg, adapters, { channel: rd.channel ?? rows[0].channel, text, source: rows[0].source ?? undefined, digest: true });
  const at = new Date().toISOString();
  for (const id of ids) run('UPDATE review_batch SET digest_at = ? WHERE id = ?', at, id);
  return { ...r, count: ids.length };
}
