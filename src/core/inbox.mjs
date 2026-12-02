// What needs the owner or an agent, derived from the store by fixed rules (no model: cheap and explainable).
// Every rule reads normalized tables only, so it works for any adapter of that kind.
// An open item whose rule stops firing (the owner replied, the alert cleared, someone took the issue) closes as "resolved";
// an item an agent acted on keeps its status.
import { all, get, run, tx, upsert } from './store.mjs';
import { isOwner, isTeammate } from './config.mjs';

const DAY = 864e5;
const CLOSERS = /^(ok(ay)?|thanks?|thank you|thx|done|got it|noted|great|cool|nice|lgtm|👍|🙏|✅)[.!\s]*$/i;
const BUG = /\b(bug|broken|error|crash(es|ed)?|fails?|failing|exception|500|not working|does nothing)\b/i;

// A fixed rule decides only what it is sure of: a pattern that does not understand a message hands it to a model, it never drops
// it in silence. A branch that is a guess yields the item as `unsure` with the rule that guessed: not listed, starts no agent. The
// answered judge (answered.mjs, a small model) reads the conversation and opens or closes it. No verdict within UNSURE_MAX_MIN
// (a usage limit, STOP, no runner that can ask) = it opens by itself.
export const UNSURE_MAX_MIN = 20;
/** The owner's later reply that reads like a holding line ("let me check"): the answer itself may still be owed. */
export const holding = (text = '') => /^(?:ok\w*[,.! ]*)?(?:let me|i(?:'| wi)ll|will|gonna)\s+(?:check|look|see|take a look|get back)/i.test(text.replace(/<@[^>]+>/g, ' ').trim());

/**
 * Pure: what the fixed rules make of one message in its thread -> null (surely nothing for the owner), { reason } (surely an
 * item) or { reason, unsure } (a pattern guessed: a model reads it). thread = [{ id, author, text, at }], ctx = { owner, isTeammate(id) }.
 */
export function replyVerdict(m, thread, ctx) {
  const text = (m.text ?? '').replace(/<@[^>]+>/g, '').trim();
  if (CLOSERS.test(text)) return null;
  const mentions = String(m.mentions ?? '').split(',').filter(Boolean);
  const tagged = mentions[0] === ctx.owner; const named = mentions.includes(ctx.owner);
  const before = thread.some((x) => x.author === ctx.owner && x.at < m.at);
  const after = thread.filter((x) => x.author === ctx.owner && x.at > m.at);
  if (!named && !before) return null; // the owner is not in this conversation
  if (thread.some((x) => x.author === m.author && x.at > m.at && !CLOSERS.test((x.text ?? '').trim()))) return null; // only a person's newest message is an item
  const base = tagged ? 'tagged you' : named ? 'names you after tagging someone else first' : 'continued a thread you wrote in';
  if (after.length) return named && after.every((x) => holding(x.text)) ? { unsure: true, reason: `${base}; your later reply reads like a holding line: is the answer still owed?` } : null;
  if (tagged) return { reason: 'tagged you, no reply yet' };
  if (named) return { unsure: true, reason: `${base}: addressed to them, or also an ask for you?` };
  if (mentions.length) return null; // in the owner's thread, tagged at someone else
  return { unsure: true, reason: `${base}${ctx.isTeammate(m.author) ? '' : ', written by someone outside the team'}: a question for you, or only the conversation going on?` };
}

/** Each rule returns rows { ref, role, kind, source, who, summary, link, reason, at, unsure? }. */
export const RULES = {
  /**
   * A chat message that tags the owner, or continues a thread the owner wrote in, with no real answer from the owner after it.
   * The rule decides only what it is sure of (replyVerdict); a guess is an `unsure` item the answered judge reads.
   */
  mention(cfg, since) {
    return all(`SELECT * FROM messages WHERE kind = 'chat' AND at > ? ORDER BY at`, since)
      .filter((m) => !isOwner(cfg, m.source, m.author))
      .flatMap((m) => {
        const owner = cfg.owner.ids?.[m.source] ?? '-';
        const thread = all('SELECT id, author, text, at FROM messages WHERE source = ? AND thread = ? ORDER BY at', m.source, m.thread);
        const v = replyVerdict(m, thread, { owner, isTeammate: (id) => isTeammate(cfg, m.source, id) });
        if (!v) return [];
        return [{ ref: `ask:${m.source}:${m.id}`, role: 'pm', kind: 'ask', source: m.source, who: m.author_name ?? m.author, summary: m.text, link: m.url, reason: v.reason, at: m.at, channel: m.channel, thread: m.thread, ...(v.unsure ? { unsure: true } : {}) }];
      });
  },
  /** A teammate reports a bug in chat and nobody answered in the thread yet: it needs a task. */
  bug(cfg, since) {
    return all(`SELECT * FROM messages WHERE kind = 'chat' AND at > ? AND thread = id ORDER BY at`, since)
      .filter((m) => BUG.test(m.text) && (isTeammate(cfg, m.source, m.author) || !Object.keys(cfg.team).length))
      .filter((m) => !get('SELECT 1 FROM messages WHERE source = ? AND thread = ? AND id != ?', m.source, m.thread, m.id))
      .map((m) => ({ ref: `bug:${m.source}:${m.id}`, role: 'ta', kind: 'bug', source: m.source, who: m.author_name ?? m.author, summary: m.text, link: m.url, reason: 'bug report without a task or answer', at: m.at, channel: m.channel, thread: m.thread }));
  },
  /** Someone commented on an issue assigned to the owner after the owner's last comment. */
  comment(cfg, since) {
    return all(`SELECT c.*, i.title, i.url, i.assignee FROM comments c JOIN issues i ON i.source = c.source AND i.key = c.issue_key
      WHERE c.at > ? AND i.state_type NOT IN ('completed', 'canceled') ORDER BY c.at`, since)
      .filter((c) => isOwner(cfg, c.source, c.assignee) && !isOwner(cfg, c.source, c.author))
      .filter((c) => !get('SELECT 1 FROM comments WHERE source = ? AND issue_key = ? AND at > ? AND author = ?', c.source, c.issue_key, c.at, cfg.owner.ids?.[c.source] ?? '-'))
      .map((c) => ({ ref: `comment:${c.source}:${c.id}`, role: 'pm', kind: 'comment', source: c.source, who: c.author_name ?? c.author, summary: `${c.issue_key} ${c.title}: ${c.body}`, link: c.url, reason: 'comment on your issue, no answer yet', at: c.at }));
  },
  /** A new issue nobody owns yet. */
  triage(cfg, since) {
    return all(`SELECT i.*, p.name AS author_name FROM issues i LEFT JOIN people p ON p.source = i.source AND p.ext_id = i.author
      WHERE i.assignee IS NULL AND i.state_type IN ('triage', 'backlog') AND i.created_at > ?`, since)
      .map((i) => ({ ref: `triage:${i.source}:${i.key}`, role: 'pm', kind: 'triage', source: i.source, who: i.author_name ?? i.author, summary: `${i.key} ${i.title}`, link: i.url, reason: 'new issue with no owner', at: i.created_at }));
  },
  /** An open alert. */
  alert() {
    return all(`SELECT * FROM alerts WHERE status = 'open'`)
      .map((a) => ({ ref: `alert:${a.source}:${a.id}`, role: 'devops', kind: 'alert', source: a.source, who: a.project, summary: `${a.id} ${a.title} (${a.count}x)`, link: a.url, reason: `${a.level ?? 'alert'} open since ${a.first_seen?.slice(0, 16).replace('T', ' ') ?? '?'} UTC`, at: a.last_seen }));
  },
  /** Unread mail from a person (not a no-reply sender). */
  mail(cfg, since) {
    return all(`SELECT * FROM messages WHERE kind = 'mail' AND unread = 1 AND at > ?`, since)
      .filter((m) => !/no-?reply|notifications?@|mailer-daemon/i.test(m.author ?? ''))
      .map((m) => ({ ref: `mail:${m.source}:${m.id}`, role: 'pm', kind: 'mail', source: m.source, who: m.author_name ?? m.author, summary: m.text, link: m.url, reason: 'unread mail from a person', at: m.at }));
  },
};

/** Re-derive the inbox: open new items, close the ones whose rule stopped firing. Returns { opened, resolved, open }. */
export function derive(cfg, { days = 14, now = Date.now() } = {}) {
  const since = new Date(now - days * DAY).toISOString();
  const found = Object.values(RULES).flatMap((rule) => rule(cfg, since));
  const live = new Set(found.map((f) => f.ref));
  let opened = 0;
  let resolved = 0;
  tx(() => {
    for (const f of found) {
      const row = get('SELECT status FROM items WHERE ref = ?', f.ref);
      if (row?.status === 'unsure' && !f.unsure) { promote(f.ref, 'the rule is sure now'); opened++; continue; }
      if (row) continue;
      const id = (get('SELECT max(id) AS n FROM items')?.n ?? 0) + 1;
      upsert('items', { ref: f.ref, id, role: f.role, kind: f.kind, source: f.source, who: f.who, summary: (f.summary ?? '').slice(0, 600), link: f.link, reason: f.reason, channel: f.channel ?? null, thread: f.thread ?? null, at: f.at, status: f.unsure ? 'unsure' : 'open', updated: new Date(now).toISOString() }, 'ref');
      if (!f.unsure) opened++;
    }
    // Nobody read an unsure item in time: it opens. A guess never ends in silence.
    for (const r of all("SELECT ref FROM items WHERE status = 'unsure' AND updated < ?", new Date(now - UNSURE_MAX_MIN * 60e3).toISOString())) { promote(r.ref, 'no model verdict in time'); opened++; }
    for (const r of all("SELECT ref FROM items WHERE status IN ('open', 'unsure')")) {
      if (!live.has(r.ref)) { run("UPDATE items SET status = 'resolved', updated = ? WHERE ref = ?", new Date(now).toISOString(), r.ref); resolved++; }
    }
  });
  return { opened, resolved, open: get("SELECT count(*) AS n FROM items WHERE status IN ('open', 'drafted')").n };
}

/** An unsure item becomes a real one, with a fresh id (it is new to every reader) and why. */
export function promote(ref, why) {
  const i = get('SELECT status, reason FROM items WHERE ref = ?', ref);
  if (i?.status !== 'unsure') return false;
  run("UPDATE items SET status = 'open', id = ?, reason = ?, updated = ? WHERE ref = ?", (get('SELECT max(id) AS n FROM items')?.n ?? 0) + 1, `${i.reason} · ${why}`.slice(0, 500), new Date().toISOString(), ref);
  return true;
}
/** The threads open or unsure items of one source wait on: its adapter reads them again on the next sync. */
export const waitingThreads = (source) => all("SELECT DISTINCT thread FROM items WHERE status IN ('open', 'drafted', 'unsure') AND source = ? AND thread IS NOT NULL", source).map((r) => r.thread);

export const openItems = ({ role } = {}) =>
  all(`SELECT * FROM items WHERE status IN ('open', 'drafted') ${role ? 'AND role = ?' : ''} ORDER BY at DESC`, ...(role ? [role] : []));

export function item(idOrRef) {
  const row = /^\d+$/.test(String(idOrRef)) ? get('SELECT * FROM items WHERE id = ?', Number(idOrRef)) : get('SELECT * FROM items WHERE ref = ?', idOrRef);
  if (!row) throw new Error(`no item ${idOrRef}`);
  return row;
}

export function setStatus(idOrRef, status, fields = {}) {
  const it = item(idOrRef);
  run('UPDATE items SET status = ?, note = coalesce(?, note), draft = coalesce(?, draft), confidence = coalesce(?, confidence), updated = ? WHERE ref = ?',
    status, fields.note ?? null, fields.draft ?? null, fields.confidence ?? null, new Date().toISOString(), it.ref);
  return item(it.ref);
}
