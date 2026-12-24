// Does a chat conversation still wait on the owner? A small model reads it. It also reads whatever another fixed rule only guessed
// (a team post with no bug word, an untagged comment on an issue the owner filed, mail from an address that reads automatic). The fixed inbox rules only see a reply by the owner
// inside the same thread after the ask; they cannot tell an answer given in another message of the channel, a teammate's
// "updated, thanks" after editing their message, or a line that only mentions the owner. So:
//   - every open ask whose conversation holds a word from the owner, and every `unsure` item (a rule guessed), is read once by
//     one tool-less call of a small model (runner.ask), and again only when the conversation changed (the verdict is stored with
//     a hash of what was read);
//   - the machine checks the model: a verdict closes an item only when it says not waiting, with confidence >= MIN_CONFIDENCE,
//     and quotes words that are in the conversation. Anything less and the item stays, or opens if it was unsure.
// Prompt: playbook/answered.md. Config: `answered: { enabled, model, everyMin, max }`.
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.mjs';
import { all, get, upsert, kv } from './store.mjs';
import { stopped } from './workspace.mjs';
import { promote, setStatus } from './inbox.mjs';

// `escalate`: a verdict the small model is not sure of (under MIN_CONFIDENCE, either way) is read once more by this model.
export const ANSWERED_DEFAULTS = { enabled: true, model: 'haiku', escalate: 'sonnet', everyMin: 5, max: 12 };
export const MIN_CONFIDENCE = 0.8;
export const AFTER_DAYS = 3;
export const AFTER_MAX = 15;
export const ELSEWHERE_MAX = 20;

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const bare = (t) => norm(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); // words only: the model may drop markup
const hm = (iso) => String(iso ?? '').slice(5, 16).replace('T', ' ');

/** Pure: what the model reads. thread / after = [{ id, author, author_name?, text, at, edited? }]; askId marks the flagged message. */
export function context({ thread = [], after = [], elsewhere = [], askId = null, owner, name = (m) => m.author_name ?? m.author, why = null }) {
  const line = (m) => `${m.id === askId ? '>>> ASK ' : ''}[${hm(m.at)}${m.edited ? `, edited ${hm(m.edited)}` : ''}] ${m.author === owner ? 'OWNER' : name(m)}: ${norm(m.text).slice(0, 1200)}`;
  const parts = ['## The thread, oldest first (UTC)', ...thread.map(line)];
  if (after.length) parts.push('', '## Later messages in the same channel, outside the thread (may or may not be about it)', ...after.map(line));
  // The owner often answers somewhere else: a private ask met by a post to everyone in another channel.
  if (elsewhere.length) parts.push('', '## Written in OTHER channels after the ask, by the owner or by the person who asked (the owner may have answered there)', ...elsewhere.map((m) => `(${m.channel ?? 'another channel'}) ${line({ ...m, text: String(m.text ?? '').slice(0, m.shared ? 1200 : 300) })}`));
  if (why) parts.push('', '## Why a script could not decide', why);
  // The owner's unrelated posts elsewhere do not make a conversation one the owner wrote in: only a thread there the asker is in too.
  // `since` = the lines of the ask and of what was written or edited after it: only those can prove it is answered.
  const all = [...thread, ...after, ...elsewhere]; const from = all.find((m) => m.id === askId)?.at;
  const since = all.filter((m) => !from || Date.parse(m.edited ?? m.at) >= Date.parse(from)).map(line).join('\n');
  return { text: parts.join('\n'), since, ownerWrote: [...thread, ...after, ...elsewhere.filter((m) => m.shared)].some((m) => m.author === owner) };
}

/** Pure: the model's raw answer + the text it read -> { ok, verdict?: { waiting, why, quote, confidence, close }, error? }. */
export function parseVerdict(raw = '', text = '', since = text) {
  const s = String(raw); const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return { ok: false, error: 'no JSON object in the answer' };
  let v; try { v = JSON.parse(s.slice(a, b + 1)); } catch (err) { return { ok: false, error: `bad JSON: ${err.message}` }; }
  if (typeof v.waiting !== 'boolean') return { ok: false, error: 'waiting is not true|false' };
  const quote = norm(v.quote); const confidence = Math.max(0, Math.min(1, Number(v.confidence) || 0));
  const grounded = bare(quote).length >= 2 && bare(since).includes(bare(quote));
  return { ok: true, verdict: { waiting: v.waiting, why: norm(v.why).slice(0, 240), quote: quote.slice(0, 240), confidence, close: !v.waiting && grounded && confidence >= MIN_CONFIDENCE } };
}

/**
 * Pure: an issue comment as the model reads it. issue = { key, title, state, assignee_name }, comments oldest first
 * [{ id, author, author_name, body, at }], askId = the flagged comment.
 */
export function issueContext({ issue = {}, comments = [], askId = null, owner, filedByOwner = false, why = null, max = 12 }) {
  const shown = comments.slice(-max);
  const line = (c) => `${c.id === askId ? '>>> ASK ' : ''}[${hm(c.at)}] ${c.author === owner ? 'OWNER' : c.author_name ?? c.author}: ${norm(c.body).slice(0, 1200)}`;
  const parts = ['## The issue', `${issue.key ?? ''} ${norm(issue.title)}`.trim(), `state: ${issue.state ?? '?'} · assignee: ${issue.assignee_name ?? issue.assignee ?? 'nobody'}${filedByOwner ? ' · filed by the OWNER' : ''}`, '',
    `## Comments, oldest first (UTC)${comments.length > shown.length ? ` (the last ${shown.length} of ${comments.length})` : ''}`, ...shown.map(line)];
  if (why) parts.push('', '## Why a script could not decide', why);
  return { text: parts.join('\n'), ownerWrote: comments.some((c) => c.author === owner) };
}
/** Pure: a mail as the model reads it: sender, text, and the earlier mails of its thread. */
export function mailContext({ mail = {}, earlier = [], why = null }) {
  const one = (m) => `[${hm(m.at)}] from ${norm(m.author_name ? `${m.author_name} <${m.author}>` : m.author)}: ${norm(m.text).slice(0, 800)}`;
  const parts = ["## The mail (in the owner's inbox)", `>>> ASK ${one(mail)}`];
  if (earlier.length) parts.push('', '## Earlier mails of the same thread, oldest first', ...earlier.slice(-8).map(one));
  if (why) parts.push('', '## Why a script could not decide', why);
  return { text: parts.join('\n'), ownerWrote: false };
}

/** Open chat asks, and every item a rule was unsure about (an ask, a team post, an issue comment, a mail); unsure first. */
export const pending = () => all("SELECT * FROM items WHERE (status IN ('open', 'drafted') AND kind = 'ask' AND thread IS NOT NULL) OR status = 'unsure' ORDER BY status = 'unsure' DESC, at");

/** The conversation of one item, from the store. */
export function read(cfg, it) {
  const owner = cfg.owner.ids?.[it.source] ?? '-';
  const done = (build, args, empty) => { const c = build(args); return { ...c, input: it.status === 'unsure' ? build({ ...args, why: it.reason }).text : c.text, empty, hash: createHash('sha1').update(c.text).digest('hex') }; };
  if (it.kind === 'comment') {
    const c = get('SELECT * FROM comments WHERE source = ? AND id = ?', it.source, it.ref.split(':').slice(2).join(':'));
    const issue = c && get('SELECT * FROM issues WHERE source = ? AND key = ?', it.source, c.issue_key);
    return done(issueContext, { issue: issue ?? {}, comments: c ? all('SELECT * FROM comments WHERE source = ? AND issue_key = ? ORDER BY at', it.source, c.issue_key) : [], askId: c?.id, owner, filedByOwner: issue?.author === owner }, !c);
  }
  if (it.kind === 'mail') {
    const m = get("SELECT * FROM messages WHERE source = ? AND id = ? AND kind = 'mail'", it.source, it.ref.split(':').slice(2).join(':'));
    return done(mailContext, { mail: m ?? {}, earlier: m ? all("SELECT * FROM messages WHERE source = ? AND kind = 'mail' AND thread = ? AND id != ? AND at <= ? ORDER BY at", it.source, m.thread, m.id, m.at) : [] }, !m);
  }
  const askId = it.ref.split(':').slice(2).join(':');
  const thread = all('SELECT * FROM messages WHERE source = ? AND thread = ? ORDER BY at', it.source, it.thread);
  const ask = thread.find((m) => m.id === askId);
  const until = new Date(Date.parse(ask?.at ?? it.at) + AFTER_DAYS * 864e5).toISOString();
  const after = ask ? all(`SELECT * FROM messages WHERE source = ? AND channel = ? AND thread != ? AND at > ? AND at < ? AND author IN (?, ?) ORDER BY at LIMIT ?`,
    it.source, it.channel, it.thread, ask.at, until, owner, ask.author ?? '-', AFTER_MAX) : [];
  // Other channels after the ask: every thread there both the owner and the asker wrote in (read at length), and the owner's own top-level posts.
  let elsewhere = [];
  if (ask) {
    const mine = all(`SELECT * FROM messages WHERE source = ? AND kind = 'chat' AND channel != ? AND at > ? AND at < ? AND author IN (?, ?) ORDER BY at`, it.source, it.channel ?? '', ask.at, until, owner, ask.author ?? '-');
    const byThread = new Map(); for (const m of mine) byThread.set(m.thread, [...(byThread.get(m.thread) ?? []), m]);
    const shared = [...byThread.values()].filter((ms) => ms.some((m) => m.author === owner) && ms.some((m) => m.author === ask.author)).flat().map((m) => ({ ...m, shared: true }));
    const own = mine.filter((m) => m.author === owner && m.thread === m.id && !shared.some((x) => x.id === m.id)).slice(-ELSEWHERE_MAX);
    elsewhere = [...shared, ...own].sort((a, b) => a.at.localeCompare(b.at)).slice(0, ELSEWHERE_MAX);
  }
  const c = context({ thread, after, elsewhere, askId, owner });
  // The hash covers the conversation only: an item that was opened after its reading is not read again.
  return { ...c, input: it.status === 'unsure' ? context({ thread, after, elsewhere, askId, owner, why: it.reason }).text : c.text, empty: !thread.length, hash: createHash('sha1').update(c.text).digest('hex') };
}

export const answeredPrompt = () => { const p = join(ROOT, 'playbook', 'answered.md'); return existsSync(p) ? readFileSync(p, 'utf8') : ''; };

/**
 * One pass. Never while STOP or a usage limit holds. -> { read: [{ ref, action: 'closed' | 'waits' | 'opened' | 'skip' | 'error', why }], skipped }
 * A direct tag with no word from the owner plainly waits: no model call. Anything a rule guessed is always read.
 */
export async function judgeAnswered(cfg, runner, { dry = false, log = () => {} } = {}) {
  const opts = { ...ANSWERED_DEFAULTS, ...(cfg.answered ?? {}) };
  if (!opts.enabled) return { read: [], skipped: 'answered.enabled is false' };
  if (!runner?.ask) return { read: [], skipped: `runner "${cfg.runner.type}" has no ask` };
  if (!dry && stopped()) return { read: [], skipped: 'STOP' };
  const limit = kv('limit:until');
  if (!dry && limit && Date.parse(limit) > Date.now()) return { read: [], skipped: 'usage limit' };
  const system = answeredPrompt();
  if (!system) return { read: [], skipped: 'playbook/answered.md is missing' };
  const out = []; let calls = 0;
  for (const it of pending()) {
    const c = read(cfg, it); const unsure = it.status === 'unsure';
    if (c.empty) { out.push({ ref: it.ref, action: 'skip', why: 'the thread is not in the store' }); continue; }
    if (get('SELECT 1 FROM answered WHERE ref = ? AND hash = ?', it.ref, c.hash)) { out.push({ ref: it.ref, action: 'skip', why: 'unchanged since its verdict' }); continue; }
    if (!c.ownerWrote && !unsure && /^tagged you, no reply/.test(it.reason ?? '')) { out.push({ ref: it.ref, action: 'waits', why: 'no message from the owner in the conversation (no model call)' }); continue; }
    if (dry) { out.push({ ref: it.ref, action: 'skip', why: `would read ${c.text.length} chars with ${opts.model}`, text: c.text }); continue; }
    if (calls >= opts.max) break;
    calls++;
    const a = await runner.ask({ system, input: c.input, model: opts.model });
    if (a.error) { out.push({ ref: it.ref, action: 'error', why: a.error }); if (/limit|overloaded|timed? ?out|ETIMEDOUT|ENOENT|Not logged in|API key/i.test(a.error)) break; continue; }
    const proof = c.since ?? c.text; // a thread closes only on words from the ask onwards, never on an older reply
    const r = parseVerdict(a.text, c.text, proof);
    if (!r.ok) {
      // The model answered, but not with a verdict. The item stays (an unsure one opens) and the reading is stored, so the same
      // conversation is not sent again every pass: without the row it cost one call per item every `everyMin`, for ever.
      if (unsure) promote(it.ref, `${opts.model} gave no usable verdict`);
      upsert('answered', { ref: it.ref, hash: c.hash, waiting: 1, closed: 0, why: `no usable verdict: ${r.error}`.slice(0, 240), quote: '', confidence: 0, model: opts.model, at: new Date().toISOString() }, 'ref');
      out.push({ ref: it.ref, action: 'error', why: r.error }); continue;
    }
    let v = r.verdict; let model = opts.model;
    if (!v.close && v.confidence < MIN_CONFIDENCE && opts.escalate && opts.escalate !== opts.model) { // the small model is not sure: the bigger one reads it once
      const b = await runner.ask({ system, input: c.input, model: opts.escalate });
      const r2 = b.error ? null : parseVerdict(b.text, c.text, proof);
      if (r2?.ok) { v = r2.verdict; model = opts.escalate; }
    }
    if (v.close) setStatus(it.ref, 'done', { note: `${v.why} ("${v.quote.slice(0, 120)}"; read by ${model})`.slice(0, 500) });
    else if (unsure) promote(it.ref, v.waiting ? `${model} read it: ${v.why}` : `${model} could not prove it is settled`);
    upsert('answered', { ref: it.ref, hash: c.hash, waiting: v.waiting ? 1 : 0, closed: v.close ? 1 : 0, why: v.why, quote: v.quote, confidence: v.confidence, model, at: new Date().toISOString() }, 'ref');
    const action = v.close ? 'closed' : unsure ? 'opened' : 'waits';
    out.push({ ref: it.ref, action, why: v.why });
    log(`answered: ${it.ref} ${action} · ${v.why}`);
  }
  return { read: out, skipped: null };
}

/** The dispatcher's question: is a pass due? (enabled, a runner that can ask, every `everyMin`, something to read) */
export function answeredDue(cfg, runner, now = Date.now()) {
  const opts = { ...ANSWERED_DEFAULTS, ...(cfg.answered ?? {}) };
  if (!opts.enabled || !runner?.ask) return false;
  const last = kv('answered:last');
  if (last && now - Date.parse(last) < opts.everyMin * 60e3) return false;
  return pending().length > 0;
}
