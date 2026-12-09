// The only ways an agent writes to the outside world. Rules that used to live in prompts are enforced here:
//   - workspace/STOP exists          -> nothing is sent
//   - reply: confidence below reply.minConfidence, or a channel outside reply.allowedChannels -> kept as a draft for the owner
//   - post: the channel must be in reply.allowedChannels; a --key already sent today is refused (no duplicate reminders)
//   - every tag in the text must be a known person (config team or owner)
//   - workspace/state/slack-review-required exists -> an agent's thread reply or keyed reminder is refused (a thread reply in
//     reply.alertChannels excepted); the owner's own posts go through
//   - a release-schedule post (key release:… or a train) is queued in the outbox, never sent: only the owner's `hq outbox send <id>`
//     sends it, whoever drafted it (an agent or the owner's own session)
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
  const known = new Set([cfg.owner, ...Object.values(cfg.team)].map((p) => p.ids?.[source]).filter(Boolean));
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

/** Post a new message to an allowed channel. `key` makes it once per day (reminders). */
export async function post(cfg, adapters, { channel, thread, text, key, source, train, dryRun = false, approved = false }) {
  if (stopped()) throw new GateError('workspace/STOP exists: nothing is sent', 'stopped');
  if (!channelAllowed(cfg, channel)) throw new GateError(`channel ${channel} is not in reply.allowedChannels`);
  const release = Boolean(train) || /^release:/.test(key ?? '');
  const needsReview = Boolean(thread) || /^(?:remind|reminder|cutoff|doneaudit|deploy):/.test(key ?? '');
  // An alert verdict in an alert channel answers a bot post, not a teammate: the review hold never covers it (FN 2026-12-09).
  const alertReply = Boolean(thread) && (cfg.reply.alertChannels ?? []).includes(channel);
  if (process.env.HQ_AGENT && needsReview && !release && !alertReply && existsSync(ws('state', 'slack-review-required'))) {
    throw new GateError('automatic replies, reminders and release posts are draft-only pending review', 'review');
  }
  const chat = capable(adapters, 'post', source);
  if (!chat) throw new GateError('no enabled adapter can post');
  checkTags(cfg, chat.id, text);
  const dayKey = key && `${new Date().toISOString().slice(0, 10)}:${key}`;
  if (dayKey && get('SELECT 1 FROM sent WHERE key = ?', dayKey)) throw new GateError(`already sent today: ${key}`, 'duplicate');
  if (dryRun) return { sent: false, dryRun: true, ...(release && !approved ? { wouldQueue: true } : {}) };
  if (release && !approved) {
    // The owner sends the release schedule: it waits in the outbox (board "Needs you", `hq outbox`); the same text is not queued twice.
    const prior = get("SELECT id, status FROM outbox WHERE channel = ? AND COALESCE(thread, '') = ? AND text = ? AND status IN ('pending', 'sent') ORDER BY at DESC", channel, thread ?? '', text);
    if (prior?.status === 'sent') throw new GateError(`the same message went out already (outbox ${prior.id})`, 'duplicate');
    if (prior) return { sent: false, queued: true, id: prior.id };
    const id = randomBytes(6).toString('hex'); const at = new Date().toISOString();
    upsert('outbox', { id, at, channel, thread: thread ?? null, key: key ?? null, source: source ?? null, text, status: 'pending', out: null, updated: at }, 'id');
    return { sent: false, queued: true, id };
  }
  const out = await chat.post({ channel, thread, text });
  if (dayKey) upsert('sent', { key: dayKey, channel, at: new Date().toISOString() }, 'key');
  return { sent: true, id: out.id };
}

/** The owner's outbox: release-schedule posts waiting to be sent. */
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
