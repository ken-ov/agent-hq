// The only ways an agent writes to the outside world. Rules that used to live in prompts are enforced here:
//   - workspace/STOP exists          -> nothing is sent
//   - reply: confidence below reply.minConfidence, or a channel outside reply.allowedChannels -> kept as a draft for the owner
//   - post: the channel must be in reply.allowedChannels; a --key already sent today is refused (no duplicate reminders)
//   - every tag in the text must be a known person (config team or owner)
//   - workspace/state/slack-review-required exists -> an agent's thread reply or keyed reminder/release post is refused; the owner's own posts go through
import { get, upsert } from './store.mjs';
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
export async function post(cfg, adapters, { channel, thread, text, key, source, dryRun = false }) {
  if (stopped()) throw new GateError('workspace/STOP exists: nothing is sent', 'stopped');
  if (!channelAllowed(cfg, channel)) throw new GateError(`channel ${channel} is not in reply.allowedChannels`);
  const needsReview = Boolean(thread) || /^(?:remind|reminder|cutoff|doneaudit|deploy|release):/.test(key ?? '');
  if (process.env.HQ_AGENT && needsReview && existsSync(ws('state', 'slack-review-required'))) {
    throw new GateError('automatic replies, reminders and release posts are draft-only pending review', 'review');
  }
  const chat = capable(adapters, 'post', source);
  if (!chat) throw new GateError('no enabled adapter can post');
  checkTags(cfg, chat.id, text);
  const dayKey = key && `${new Date().toISOString().slice(0, 10)}:${key}`;
  if (dayKey && get('SELECT 1 FROM sent WHERE key = ?', dayKey)) throw new GateError(`already sent today: ${key}`, 'duplicate');
  if (dryRun) return { sent: false, dryRun: true };
  const out = await chat.post({ channel, thread, text });
  if (dayKey) upsert('sent', { key: dayKey, channel, at: new Date().toISOString() }, 'key');
  return { sent: true, id: out.id };
}
