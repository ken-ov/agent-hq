// Twins by title: an issue that is probably the same work as another one that is already started or done.
// A task can sit unworked, be skipped for an open question and end on the owner's desk while another key built it under other
// words. Nothing tells a session to search, so this finds the candidates with no model: a task session is told its twins, and the
// audit census marks an open issue whose task file names none of them. A candidate is a lead to check in the code, never a verdict.

export const TWIN_MIN = 0.6;  // share of the shorter title's weight the two titles have in common
const COMMON = 0.05;          // a word in more than this share of all titles names no feature (repo names, "api", "listing")
const STOP = new Set('a an and are as at be by for from in into is it its of on or that the this to was when with without not no bug task add fix make new should can after before only each every all any also still than then they them their there one two more most per via using use used'.split(' '));
const stem = (w) => w.replace(/(ing|ed|es|s)$/, '').slice(0, 7);
const side = (title) => /\[(FE|BE)\]/i.exec(String(title))?.[1]?.toUpperCase() ?? null;
export const titleTokens = (title) => [...new Set(String(title ?? '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').split(/[^a-z0-9]+/)
  .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)).map(stem))];

/**
 * The started or finished issues whose title says what `key`'s title says.
 * @param {string} key the issue to check
 * @param {Array<{key, title, state, state_type}>} issues every issue of the tracker, `key` included
 * @return {Array<{key, state, title, score}>} best first, at most `top`
 */
export function twins(key, issues = [], { min = TWIN_MIN, top = 3 } = {}) {
  const me = issues.find((i) => i.key === key);
  if (!me) return [];
  const toks = new Map(issues.map((i) => [i.key, titleTokens(i.title)]));
  const df = {}; for (const ws of toks.values()) for (const w of ws) df[w] = (df[w] ?? 0) + 1;
  const n = issues.length;
  const weight = (w) => (n >= 40 && df[w] / n > COMMON ? 0 : Math.log(1 + n / df[w]));
  const sum = (ws) => ws.reduce((s, w) => s + weight(w), 0);
  const a = toks.get(key); const wa = sum(a);
  const out = [];
  for (const c of issues) {
    if (c.key === key || !['started', 'completed'].includes(c.state_type)) continue; // unstarted work built nothing; a Duplicate points elsewhere
    if (side(me.title) && side(c.title) && side(me.title) !== side(c.title)) continue; // the FE and the BE half of one feature are not twins
    const b = toks.get(c.key); const shared = a.filter((w) => weight(w) > 0 && b.includes(w));
    const base = Math.min(wa, sum(b));
    if (shared.length < 2 || !base) continue;
    const score = sum(shared) / base;
    if (score >= min) out.push({ key: c.key, state: c.state, title: String(c.title ?? ''), score: Math.round(score * 100) / 100 });
  }
  return out.sort((x, y) => y.score - x.score).slice(0, top);
}

// The twins of `key` the task file does not name yet: once the file says what was found about one (its key is in the text), it is settled.
export const unseenTwins = (key, taskText, found) => found.filter((t) => !new RegExp(`\\b${t.key}\\b`).test(String(taskText ?? '')));

export const twinText = (found) => found.map((t) => `${t.key} [${t.state}] "${t.title.slice(0, 70)}"`).join(', ');
