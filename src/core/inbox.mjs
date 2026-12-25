// What needs the owner or an agent, derived from the store by fixed rules (no model: cheap and explainable).
// Every rule reads normalized tables only, so it works for any adapter of that kind.
// An open item whose rule stops firing (the owner replied, the alert cleared, someone took the issue) closes as "resolved";
// an item an agent acted on keeps its status.
import { all, get, run, tx, upsert } from './store.mjs';
import { isOwner, isTeammate } from './config.mjs';
import { items as stakeholderItems } from './stakeholders.mjs';
import { FINISHED, owedKeys } from './owed.mjs';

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

/** A direct conversation with the owner: a Slack im id (D…), a group DM (mpdm-…), or a channel an adapter names "dm-…" / "@…". */
export const direct = (channel = '') => /^(D[A-Z0-9]{8,}$|mpdm-|dm-|@)/.test(String(channel ?? ''));
const tags = (x) => String(x.mentions ?? '').split(',').filter(Boolean);

/**
 * Pure: what the fixed rules make of one message in its thread -> null (surely nothing for the owner), { reason } (surely an
 * item) or { reason, unsure } (a pattern guessed: a model reads it). thread = [{ id, author, text, mentions, at }],
 * ctx = { owner, isTeammate(id), dm: the channel is a direct conversation with the owner }.
 */
export function replyVerdict(m, thread, ctx) {
  const text = (m.text ?? '').replace(/<@[^>]+>/g, '').trim();
  if (CLOSERS.test(text)) return null;
  const mentions = String(m.mentions ?? '').split(',').filter(Boolean);
  const tagged = mentions[0] === ctx.owner; const named = mentions.includes(ctx.owner);
  const before = thread.some((x) => x.author === ctx.owner && x.at < m.at);
  const after = thread.filter((x) => x.author === ctx.owner && x.at > m.at);
  const closer = (x) => CLOSERS.test((x.text ?? '').replace(/<@[^>]+>/g, '').trim());
  if (thread.some((x) => x.author === m.author && x.at > m.at && !closer(x))) return null; // only a person's newest message is an item
  if (!named && !before) {
    // A direct message needs no tag; the owner's answer there is a later message of the channel, which only the model sees.
    if (ctx.dm) return { unsure: true, reason: 'a direct message to you with no tag: an ask, or chat? (your answer may be a later message of the channel)' };
    // "@owner the token expired" then "ping me when done": the newest line has no tag, the ask before it is still the owner's.
    const owed = thread.some((x) => x.author === m.author && x.at < m.at && tags(x).includes(ctx.owner) && !closer(x) && !thread.some((k) => k.author === ctx.owner && k.at > x.at));
    return owed ? { unsure: true, reason: 'follows a message by the same person that tagged you and that you have not answered: is that ask still open?' } : null; // else the owner is not in this conversation
  }
  const base = tagged ? 'tagged you' : named ? 'names you after tagging someone else first' : 'continued a thread you wrote in';
  if (after.length) {
    if (!named) return null;
    if (after.every((x) => holding(x.text))) return { unsure: true, reason: `${base}; your later reply reads like a holding line: is the answer still owed?` };
    // The owner wrote after it, but every one of those lines is tagged at someone else: this ask may be unanswered.
    if (after.every((x) => tags(x)[0] && tags(x)[0] !== m.author)) return { unsure: true, reason: `${base}; your later replies in the thread are all addressed to someone else: was this one answered?` };
    return null;
  }
  if (tagged) return { reason: 'tagged you, no reply yet' };
  if (named) return { unsure: true, reason: `${base}: addressed to them, or also an ask for you?` };
  if (mentions.length) return null; // in the owner's thread, tagged at someone else
  return { unsure: true, reason: `${base}${ctx.isTeammate(m.author) ? '' : ', written by someone outside the team'}: a question for you, or only the conversation going on?` };
}

const PR_PING = /^\W*(prs?\s+for\s+re\w+|<?https?:\/\/\S+\/pull\/\d+\S*>?\s*$)/i; // a review request: the code host already tells its reviewers
/**
 * Pure: a teammate's top-level post -> null, { reason } (a bug word: surely a report) or { reason, unsure }.
 * m = { text, mentions }, ctx = { owner, answered: someone replied in its thread }.
 */
export function bugVerdict(m, ctx) {
  const text = (m.text ?? '').replace(/<@[^>]+>/g, '').trim();
  if (ctx.answered || CLOSERS.test(text) || PR_PING.test(text)) return null;
  if (tags(m).includes(ctx.owner)) return null; // an ask (replyVerdict): one item per message
  if (BUG.test(text)) return { reason: 'bug report without a task or answer' };
  return { unsure: true, reason: 'team post with no bug word and no answer: a problem report or an ask the team must act on, or only chat?' };
}

const reEsc = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A tracker's profile link ("[@Sam](…/profiles/sam)", a bare ".../profiles/sam") read as @handle: the raw link made a direct tag look like a cc. */
export const readableTags = (t = '') => String(t).replace(/\[(@[^\]]+)\]\(https?:\/\/[^)\s]*\/profiles\/[^)\s]+\)/g, '$1').replace(/https?:\/\/[^\s)]*\/profiles\/([\w.+-]+)/g, '@$1');
/**
 * Pure: a comment by someone else on an open issue -> null, { reason } or { reason, unsure }.
 * c = { body, assignee, issue_author }, ctx = { owner, handle, ownerCommented, newest: it is the issue's last comment }.
 * A tracker writes a mention as "@handle" or as a link ".../profiles/handle".
 */
/** A comment that names something stopping the work: "blocked by", "on hold", "waiting on/for", "back to Backlog", "can't … until". */
export const BLOCKER = /\bblock(?:ed|ing|er)\b|\bon hold\b|\bwaiting (?:on|for)\b|\bback to backlog\b|\bcan(?:'|no)t\b[^.\n]{0,60}\buntil\b/i;
/** The item reason for it; `hq dismiss`/`hq done` refuse such an item unless the note names the task that tracks the unblock. */
export const BLOCKER_REASON = 'a teammate tagged you and names a blocker: never a status note. Find who unblocks it and make sure a task tracks that (create one if none), reply with that key';
/**
 * The assignee's own status note: a test or verification header ("**RC test: PASS**", "**Test summary**", "**✅ Verified on RC**", a
 * "## RC results" heading first), "PR into rc:", "Moved to Backlog:", "**Not picked into release-train-…**", and nothing asked. URLs and
 * code spans are cut before looking for a question ("`/account?tab=x`" is a path). On 14 days of such comments every one with these
 * headers was dismissed by the session that read it.
 */
export const STATUS_NOTE = /^\s*(?:#{1,4} [^\n]*\n+\s*)?(?:[\p{L}.' -]{2,40}:\s*)?(?:\*\*(?:\p{Extended_Pictographic}️?\s*)?(?:RC (?:check|test|re-check)\b|Test summary\b|Moving to Verified\b|Verified (?:in|on) RC\b|Partly verified on RC\b|Fix is already merged\b|Not picked into release-train\b)|PR into rc:|Moved to (?:Backlog|Todo)\b)/iu;
const ASKS_SOMETHING = /\?|\bplease\b|\bcould you\b|\bcan you\b|\bwould you\b|\bneeds? (?:you|me)\b|\breview (?:the|my|this|it|our)\b|@[a-z]|\/profiles\//i;
export const isStatusNote = (body = '') => STATUS_NOTE.test(body) && !ASKS_SOMETHING.test(String(body).replace(/https?:\/\/\S+/g, '').replace(/^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```[ \t]*$/gm, '').replace(/`[^`\n]*`/g, ''));
export function commentVerdict(c, ctx) {
  const body = c.body ?? '';
  const mention = Boolean(ctx.handle) && new RegExp(`(^|[\\s(>])@${reEsc(ctx.handle)}(?![\\w.+])|/profiles/${reEsc(ctx.handle)}\\b`, 'i').test(body);
  // A tag plus a blocker hands the owner an unblock, not a status note (a "back to Backlog, blocked by …" note was dismissed and the issue kept riding releases).
  if (mention && BLOCKER.test(body)) return { blocker: true, reason: BLOCKER_REASON };
  if (c.assignee === ctx.owner) return { reason: 'comment on your issue, no answer yet' };
  if (mention) return { reason: 'comment that mentions you, no answer yet' };
  if (c.issue_author !== ctx.owner && !ctx.ownerCommented) return null; // the owner neither filed nor wrote on this issue
  if (!ctx.newest) return null; // a later comment carries the conversation
  if (/(^|[\s(>])@[a-z][\w.]*|\/profiles\/[\w.]+/i.test(body)) return null; // tagged at someone else
  if (c.author && c.author === c.assignee && isStatusNote(body)) return null; // the assignee's own status note, nothing asked
  return { unsure: true, reason: `comment on an issue you ${c.issue_author === ctx.owner ? 'filed for someone else' : 'commented on'}, with no tag: a status note, or a question you must answer?` };
}

/** Each rule returns rows { ref, role, kind, source, who, summary, link, reason, at, unsure? }. */
export const RULES = {
  /** A stakeholder's watched issue with no owner, or untouched too long (src/core/stakeholders.mjs). */
  stakeholder(cfg) { return stakeholderItems(cfg); },
  /**
   * A chat message that tags the owner, or continues a thread the owner wrote in, with no real answer from the owner after it.
   * The rule decides only what it is sure of (replyVerdict); a guess is an `unsure` item the answered judge reads.
   */
  mention(cfg, since) {
    return all(`SELECT * FROM messages WHERE kind = 'chat' AND at > ? ORDER BY at`, since)
      .filter((m) => !isOwner(cfg, m.source, m.author))
      .flatMap((m) => {
        const owner = cfg.owner.ids?.[m.source] ?? '-';
        const thread = all('SELECT id, author, text, mentions, at FROM messages WHERE source = ? AND thread = ? ORDER BY at', m.source, m.thread);
        const v = replyVerdict(m, thread, { owner, isTeammate: (id) => isTeammate(cfg, m.source, id), dm: direct(m.channel) });
        if (!v) return [];
        return [{ ref: `ask:${m.source}:${m.id}`, role: 'pm', kind: 'ask', source: m.source, who: m.author_name ?? m.author, summary: m.text, link: m.url, reason: v.reason, at: m.at, channel: m.channel, thread: m.thread, ...(v.unsure ? { unsure: true } : {}) }];
      });
  },
  /**
   * A teammate's top-level post that nobody answered in its thread yet. A bug word makes it surely a report that needs a task;
   * without one the rule cannot tell a report ("the listing page is blank") from chat, so the judge reads it.
   */
  bug(cfg, since) {
    return all(`SELECT * FROM messages WHERE kind = 'chat' AND at > ? AND thread = id ORDER BY at`, since)
      .filter((m) => (isTeammate(cfg, m.source, m.author) || !Object.keys(cfg.team).length) && !isOwner(cfg, m.source, m.author))
      .flatMap((m) => {
        const v = bugVerdict(m, { owner: cfg.owner.ids?.[m.source] ?? '-', answered: Boolean(get('SELECT 1 FROM messages WHERE source = ? AND thread = ? AND id != ?', m.source, m.thread, m.id)) });
        if (!v) return [];
        return [{ ref: `bug:${m.source}:${m.id}`, role: 'ta', kind: 'bug', source: m.source, who: m.author_name ?? m.author, summary: m.text, link: m.url, reason: v.reason, at: m.at, channel: m.channel, thread: m.thread, ...(v.unsure ? { unsure: true } : {}) }];
      });
  },
  /**
   * Someone commented on an issue after the owner's last comment. Surely the owner's: the issue is assigned to them, or the
   * comment mentions them. A comment on an issue the owner filed or wrote on, tagging nobody, is a guess: mostly a status note.
   */
  comment(cfg, since) {
    return all(`SELECT c.*, i.title, i.url, i.assignee, i.author AS issue_author FROM comments c JOIN issues i ON i.source = c.source AND i.key = c.issue_key
      WHERE c.at > ? AND i.state_type NOT IN ('completed', 'canceled') ORDER BY c.at`, since)
      .filter((c) => !isOwner(cfg, c.source, c.author))
      .flatMap((c) => {
        const owner = cfg.owner.ids?.[c.source] ?? '-';
        if (get('SELECT 1 FROM comments WHERE source = ? AND issue_key = ? AND at > ? AND author = ?', c.source, c.issue_key, c.at, owner)) return [];
        const v = commentVerdict(c, { owner, handle: get('SELECT handle FROM people WHERE source = ? AND ext_id = ?', c.source, owner)?.handle,
          ownerCommented: Boolean(get('SELECT 1 FROM comments WHERE source = ? AND issue_key = ? AND author = ?', c.source, c.issue_key, owner)),
          newest: !get('SELECT 1 FROM comments WHERE source = ? AND issue_key = ? AND at > ?', c.source, c.issue_key, c.at) });
        if (!v) return [];
        return [{ ref: `comment:${c.source}:${c.id}`, role: 'pm', kind: 'comment', source: c.source, who: c.author_name ?? c.author, summary: `${c.issue_key} ${c.title}: ${readableTags(c.body)}`, link: c.url, reason: v.reason, at: c.at, ...(v.unsure ? { unsure: true } : {}) }];
      });
  },
  /**
   * The owner's account told a thread "I'll let you know" / "still building it", and the task is finished now (owed.mjs). The answer
   * that opened the thread is closed by then, so nothing else remembers the promise. The task must have moved after the promise
   * (moved_at), else an old finished key in the same line would open an item. The next real line of the owner in the thread closes it.
   */
  owed(cfg, _since, now = Date.now()) {
    const since = new Date(now - 60 * DAY).toISOString(); // a promise on a task that takes weeks is still kept
    return all(`SELECT DISTINCT source, channel, thread FROM messages WHERE kind = 'chat' AND thread IS NOT NULL AND at > ?`, since).filter((t) => cfg.owner.ids?.[t.source] && !direct(t.channel))
      .flatMap((t) => {
        const owner = cfg.owner.ids[t.source];
        const thread = all(`SELECT * FROM messages WHERE kind = 'chat' AND source = ? AND channel IS ? AND thread = ? ORDER BY at`, t.source, t.channel, t.thread);
        const o = owedKeys(thread, { owner, minor: (x) => CLOSERS.test(x) || holding(x) });
        return (o?.keys ?? []).flatMap((key) => {
          const i = get('SELECT * FROM issues WHERE key = ?', key);
          if (!i || !FINISHED(i) || !(i.moved_at > o.said.at) || (o.kind === 'working' && i.assignee !== cfg.owner.ids?.[i.source])) return [];
          return [{ ref: `owed:${t.source}:${o.said.id}:${key}`, role: 'pm', kind: 'owed', source: t.source, who: o.person.author_name ?? o.person.author, summary: `${key} is finished, this thread was not told: ${o.said.text}`, link: o.said.url,
            reason: `you said you would come back or that it was not ready; ${key} is finished now. Tell the thread the result (hq reply)`, at: i.moved_at, channel: t.channel, thread: t.thread }];
        });
      });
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
  /**
   * Unread mail. From a person: an item. From an address that only reads automatic (no-reply, notifications@): a guess, because a
   * security alert, a failed payment and a vendor's answer to the owner's own ticket come from such addresses too.
   */
  mail(cfg, since) {
    // Sign-up and reset mail of your own test environments (adapters.gmail.testSenders, domains) is nothing to act on.
    const test = (cfg.adapters?.gmail?.testSenders ?? []).map((d) => d.toLowerCase());
    const fromTest = (a) => { const domain = /@([^@>\s]+)>?\s*$/.exec(a)?.[1]?.toLowerCase(); return test.some((d) => domain === d || domain?.endsWith(`.${d}`)); };
    return all(`SELECT * FROM messages WHERE kind = 'mail' AND unread = 1 AND at > ?`, since)
      .filter((m) => !/mailer-daemon/i.test(m.author ?? '') && !fromTest(m.author ?? ''))
      .map((m) => {
        const auto = /no-?reply|notifications?@/i.test(m.author ?? '');
        return { ref: `mail:${m.source}:${m.id}`, role: 'pm', kind: 'mail', source: m.source, who: m.author_name ?? m.author, summary: m.text, link: m.url, at: m.at, thread: m.thread,
          reason: auto ? 'mail from an address that reads automatic: bulk mail, or something you must act on (a security alert, billing, a reply to your request)?' : 'unread mail from a person', ...(auto ? { unsure: true } : {}) };
      });
  },
};

/** Re-derive the inbox: open new items, close the ones whose rule stopped firing. Returns { opened, resolved, open }. */
export function derive(cfg, { days = 14, now = Date.now() } = {}) {
  const since = new Date(now - days * DAY).toISOString();
  const found = Object.values(RULES).flatMap((rule) => rule(cfg, since, now));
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
  // A teammate's blocker addressed to the owner closes only with the key of the task that tracks the unblock (not the issue's own key).
  const own = it.summary?.match(/^[A-Z][A-Z0-9]*-\d+/)?.[0];
  if (['done', 'dismissed'].includes(status) && it.reason === BLOCKER_REASON && !(fields.note ?? '').match(/\b[A-Z][A-Z0-9]*-\d+\b/g)?.some((k) => k !== own))
    throw new Error(`${it.ref} is a blocker a teammate handed you: ${status} needs --note naming the task (not ${own ?? 'the issue itself'}) that tracks the unblock, e.g. "K-12 tracks it, replied"`);
  // An agent may not close an item whose answer is still a draft: the draft vanished from the board and the asker got nothing
  // (FN 2026-12-11). Send it (the owner), or pass dropDraft when no answer is owed.
  if (['done', 'dismissed'].includes(status) && it.status === 'drafted' && process.env.HQ_AGENT && !fields.dropDraft)
    throw new Error(`${it.ref}'s answer is still a draft the asker never got; leave it for the owner's send, or pass --drop-draft if no answer is owed`);
  // An owed reply is `done` only by telling the thread: an agent closing it by hand is the forgotten reply again.
  if (status === 'done' && it.kind === 'owed' && process.env.HQ_AGENT && !/^replied /.test(fields.note ?? ''))
    throw new Error(`${it.ref}: the thread was not told yet; answer it with hq reply ${it.id}, or dismiss it with --note "<why no answer is owed>"`);
  run('UPDATE items SET status = ?, note = coalesce(?, note), draft = coalesce(?, draft), confidence = coalesce(?, confidence), updated = ? WHERE ref = ?',
    status, fields.note ?? null, fields.draft ?? null, fields.confidence ?? null, new Date().toISOString(), it.ref);
  return item(it.ref);
}
