// The reply the owner's account still owes a chat thread: "not yet, I'll let you know when it is set" closes the ask, the task ships, and
// nobody tells the person who waits. The promise is read from the stored thread, the finish from the tracker: no agent has to note it.
const KEYS = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const L = '(?<![\\p{L}\\p{N}])'; const R = '(?![\\p{L}\\p{N}])'; // \b is ASCII only
const re = (s) => new RegExp(s, 'iu');
// English and Vietnamese. "I'll let you know": the owner comes back, whoever has the task.
const PROMISE = [re(`${L}(?:i(?:'|’)ll|i will|will)\\s+(?:answer|reply|report|post|update|ping|tell|confirm|let\\s+(?:you|u))${R}`),
  re(`${L}(?:anh|a|mình)\\s+(?:sẽ\\s+)?(?:báo|nhắn|ping|reply|update|tag)(?:\\s+(?:lại|em|cho|ở|trên|liền|luôn|nhé|nha|nhen|sau))?${R}(?!\\s+(?:rồi|hôm))`)];
// "still building it": not there yet. Counts for a task of the owner's only.
const WORKING = [re(`${L}(?:in progress|working on|building|not yet|once\\s+(?:it\\s+is\\s+|it(?:'|’)s\\s+)?(?:deployed|live|done|merged))${R}`),
  re(`${L}(?:anh\\s+)?(?:đang|sẽ)\\s+(?:làm|build|fix|sửa|thêm|deploy|viết|code)${R}`), re(`${L}chưa(?:\\s+(?:em|xong|có|lên))${R}`), re('^\\s*chưa')];
const plain = (t = '') => String(t).replace(/<@[^>]+>|:[a-z0-9_+-]+:/gi, ' ').replace(/^>.*$/gm, ' ').trim();
/** Pure: 'promise', 'working' or null. */
export const waitKind = (text) => { const t = plain(text); return PROMISE.some((r) => r.test(t)) ? 'promise' : WORKING.some((r) => r.test(t)) ? 'working' : null; };
/** The work is there for the person who waits: completed, or on staging and verified. */
export const FINISHED = (issue) => issue.state_type === 'completed' || /^(?:verified\b|ready for prod|feature review)/i.test(issue.state ?? '');

/**
 * Pure: what a thread waits for -> { keys, person, said, kind } or null. thread = its messages, oldest first; ctx = { owner, minor(text): an
 * ack or a holding line, which neither keeps nor replaces a promise }. No person before the promise = an announcement: nobody waits.
 */
export function owedKeys(thread, ctx) {
  const said = thread.filter((m) => m.author === ctx.owner && !ctx.minor(plain(m.text))).at(-1);
  const kind = said && waitKind(said.text);
  const person = kind && thread.filter((m) => m.author && m.author !== ctx.owner && m.at < said.at).at(-1);
  if (!person) return null;
  const own = said.text.match(KEYS) ?? [];
  const keys = [...new Set(own.length ? own : thread.flatMap((m) => m.text?.match(KEYS) ?? []))];
  return keys.length ? { keys, person, said, kind } : null;
}
