// agent-hq Gmail reader. Deploy in YOUR Google account (see README.md next to this file).
// Read-only (scope gmail.readonly). Answers only a caller that sends the key whose SHA-256 is KEY_SHA256.
// The key itself never lives here: it is GMAIL_SCRIPT_KEY in your agent-hq .env.
const KEY_SHA256 = 'PASTE_THE_SHA256_OF_YOUR_KEY_HERE';
const MAX = 50;
const BODY_MAX = 6000;

// Newest message text without the quoted history, so a reply reads as itself.
// A forward is the exception: its "> " lines are the content (a forwarded list was once dropped and an agent
// asked the owner to forward the mail). Keep them without the "> ", and keep column breaks as " | ".
function bodyOf(m) {
  const lines = m.getPlainBody().split(/\r?\n/);
  const cut = lines.findIndex((l) => /^On .+wrote:\s*$/.test(l) || /^-{2,} ?Original Message/i.test(l));
  const kept = cut > 0 ? lines.slice(0, cut) : lines;
  const forward = kept.some((l) => /^-{2,} ?Forwarded message/i.test(l));
  return (forward ? kept.map((l) => l.replace(/^>+ ?/, '')) : kept.filter((l) => !/^>/.test(l)))
    .join('\n').replace(/(\S)[ \t\u00a0]{3,}(?=\S)/g, '$1 | ').replace(/[ \t\u00a0]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, BODY_MAX);
}

function sha256(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map((b) => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  const out = (obj) => ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
  if (!p.key || sha256(p.key) !== KEY_SHA256) return out({ error: 'forbidden' });
  const q = String(p.q || '');
  if (!/^in:inbox\b/.test(q)) return out({ error: 'query must start with in:inbox' });
  const messages = [];
  GmailApp.search(q, 0, MAX).forEach((t) => {
    const m = t.getMessages().pop(); // newest message of the thread
    messages.push({ id: m.getId(), threadId: t.getId(), from: m.getFrom(), subject: m.getSubject(), snippet: bodyOf(m), date: m.getDate().toISOString(), unread: m.isUnread() });
  });
  return out({ messages });
}
