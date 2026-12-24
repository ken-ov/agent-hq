// An agent's procedure for one run: a session that works one task has no use for the text of the agent's own run, and every turn
// re-reads the prompt. The procedure file stays the single source: a block between
// `<!-- only:<tag> <NAME> -->` and `<!-- /only -->` is sent only to a run that has the tag; any other run gets one line that names the
// block and where its text is. No rule leaves the file.

const WHY = {
  own: "this run works one key; the text is for the routine's own run",
  cijam: 'whatnow printed CIJAM none',
  watch: 'whatnow printed WATCH none',
  repair: "this key's task file has no `## Prod repair` or `## Live change` block",
  prodrepair: 'no item of this run names production data or a prod repair; read it before you call anything a prod repair write',
  livechange: 'no item of this run names live infrastructure, a key, a secret or a workflow file; read it before you call anything a live change',
  parked: 'no item of this run is a parked task',
};
const BLOCK = /<!-- only:(\S+) (.+?) -->\n([\s\S]*?)\n<!-- \/only -->/g;

/** Pure: body with each marked block kept (run has the tag, or tags is null) or replaced by its one-line pointer. */
export function forRun(body, tags, file) {
  return body.replace(BLOCK, (_, tag, name, text) => (!tags || tags.has(tag) ? text
    : `(${name}: not sent, ${WHY[tag] ?? tag}. Text: ${file}, "only:${tag}".)`));
}

/** Pure: the tags of one run. keyed = a session started for one task; whatnow = a preflight output with CIJAM / WATCH lines (none given keeps
 *  those blocks); taskText = the task's own file. */
export function runTags({ keyed = false, whatnow = '', taskText = '' } = {}) {
  const tags = new Set();
  if (!keyed) tags.add('own');
  if (!/^CIJAM none$/m.test(whatnow)) tags.add('cijam');
  if (!/^WATCH none$/m.test(whatnow)) tags.add('watch');
  if (!keyed || /^## (Prod repair|Live change)/m.test(taskText)) tags.add('repair');
  return tags;
}

/** Pure: the tags of a Needs-you run, from the `needs show` text of its items. A section of the Needs-you procedure that covers one kind of
 *  item (2a prod repair, 2c live change, 2b parked task) is sent when an item may be of that kind; the test is wide on purpose (a wrongly
 *  sent section costs 3 KB, a missing one costs a tool call). shown < total (more items than were shown) or a failed show sends every section. */
export function needTags(texts = [], total = texts.length) {
  const all = new Set(['prodrepair', 'livechange', 'parked']);
  if (texts.length < total || texts.some((t) => /^\(failed: /.test(t) || /cut at \d+ chars/.test(t))) return all;
  const text = texts.join('\n');
  const tags = new Set();
  if (/prod(uction)?\b|section 2a|repair|backfill|\bdata\b|\brows?\b|\bsql\b|database|\bdb\b/i.test(text)) tags.add('prodrepair');
  if (/section 2c|live.change|infra|rotat|secret|\bkeys?\b|\baws\b|\biam\b|\bdns\b|domain|\becs\b|\bs3\b|cloudfront|terraform|workflow|--apply|deploy|\benv\b|prod(uction)?\b/i.test(text)) tags.add('livechange');
  if (/parked/i.test(text)) tags.add('parked');
  return tags;
}
