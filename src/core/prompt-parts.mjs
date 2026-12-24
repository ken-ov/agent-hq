// An agent's procedure for one run: a session that works one task has no use for the text of the agent's own run, and every turn
// re-reads the prompt. The procedure file stays the single source: a block between
// `<!-- only:<tag> <NAME> -->` and `<!-- /only -->` is sent only to a run that has the tag; any other run gets one line that names the
// block and where its text is. No rule leaves the file.

const WHY = {
  own: "this run works one key; the text is for the routine's own run",
  cijam: 'whatnow printed CIJAM none',
  watch: 'whatnow printed WATCH none',
  repair: "this key's task file has no `## Prod repair` or `## Live change` block",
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
