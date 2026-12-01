// What needs the owner or an agent, derived from the store by fixed rules (no model: cheap and explainable).
// Every rule reads normalized tables only, so it works for any adapter of that kind.
// An open item whose rule stops firing (the owner replied, the alert cleared, someone took the issue) closes as "resolved";
// an item an agent acted on keeps its status.
import { all, get, run, tx, upsert } from './store.mjs';
import { isOwner, isTeammate } from './config.mjs';

const DAY = 864e5;
const CLOSERS = /^(ok(ay)?|thanks?|thank you|thx|done|got it|noted|great|cool|nice|lgtm|👍|🙏|✅)[.!\s]*$/i;
const BUG = /\b(bug|broken|error|crash(es|ed)?|fails?|failing|exception|500|not working|does nothing)\b/i;

/** Each rule returns rows { ref, role, kind, source, who, summary, link, reason, at }. */
export const RULES = {
  /** A chat message that tags the owner, with no later message from the owner in that thread. */
  mention(cfg, since) {
    return all(`SELECT * FROM messages WHERE kind = 'chat' AND at > ? ORDER BY at`, since)
      .filter((m) => m.mentions.split(',').some((id) => isOwner(cfg, m.source, id)) && !isOwner(cfg, m.source, m.author))
      .filter((m) => !CLOSERS.test(m.text.replace(/<@[^>]+>/g, '').trim()))
      .filter((m) => !get('SELECT 1 FROM messages WHERE source = ? AND thread = ? AND at > ? AND author = ?', m.source, m.thread, m.at, cfg.owner.ids?.[m.source] ?? '-'))
      .map((m) => ({ ref: `ask:${m.source}:${m.id}`, role: 'pm', kind: 'ask', source: m.source, who: m.author_name ?? m.author, summary: m.text, link: m.url, reason: 'tagged you, no reply yet', at: m.at, channel: m.channel, thread: m.thread }));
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
      if (row) continue;
      const id = (get('SELECT max(id) AS n FROM items')?.n ?? 0) + 1;
      upsert('items', { ref: f.ref, id, role: f.role, kind: f.kind, source: f.source, who: f.who, summary: (f.summary ?? '').slice(0, 600), link: f.link, reason: f.reason, channel: f.channel ?? null, thread: f.thread ?? null, at: f.at, status: 'open', updated: new Date(now).toISOString() }, 'ref');
      opened++;
    }
    for (const r of all("SELECT ref FROM items WHERE status = 'open'")) {
      if (!live.has(r.ref)) { run("UPDATE items SET status = 'resolved', updated = ? WHERE ref = ?", new Date(now).toISOString(), r.ref); resolved++; }
    }
  });
  return { opened, resolved, open: get("SELECT count(*) AS n FROM items WHERE status IN ('open', 'drafted')").n };
}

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
