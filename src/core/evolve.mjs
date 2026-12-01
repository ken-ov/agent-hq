// Self-improvement without a human in the loop, and without trusting the improver. The cycle:
//   1. the outcome judge names one system fix per wasted session (judge.mjs)
//   2. the `evolve` agent turns the costliest open fix into ONE small playbook change, committed as "evolve: …" with its bet
//      (which number should move). The guard keeps it out of the code, the config, the rules, the judge, its own procedure and
//      every reviewer's procedure: it can change how agents work, never how they are measured or fenced.
//   3. the reviewer agent (a different agent) grades that run like any other and reverts a change that weakens a check
//   4. the numbers decide: 24 h after the change, the judged sessions before and after are compared (effect.mjs changeEffect).
//      A change that made things worse gets a revert order on the redo queue, done first on the evolve agent's next run.
// This file is the no-model part: what is open, what is due for a revert, and the gate that starts `evolve` only then.
import { kv } from './store.mjs';
import { effect } from './effect.mjs';
import { redoAdd, redoItems } from './workspace.mjs';

export const EVOLVE_PREFIX = /^evolve:/i;
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** Pure: the changes the evolve agent made (commit title starts with "evolve:") that the numbers say made things worse. */
export function revertsDue(changes = [], reverted = new Set()) {
  return changes.filter((c) => EVOLVE_PREFIX.test(c.title) && c.verdict === 'worse' && !reverted.has(c.commit)
    && !changes.some((o) => o.title.includes(`Revert "${c.title}"`) || o.title.includes(c.commit)));
}

/** Pure: judge fixes the evolve agent has not tried yet, costliest cause first, one per cause. */
export function openFixes(e, tried = []) {
  if (!e) return [];
  const rank = new Map(e.causes.map((c, i) => [c.cause, i]));
  const seen = new Set();
  return e.fixes
    .filter((f) => !tried.includes(f.fix))
    .sort((a, b) => (rank.get(a.cause) ?? 99) - (rank.get(b.cause) ?? 99))
    .filter((f) => (seen.has(f.cause) ? false : seen.add(f.cause)));
}

/** What the evolve agent should do now: { reverts, fixes, measured }. */
export function evolveState(cfg, e = effect(cfg, { days: 7 })) {
  const reverted = new Set(parse(kv('evolve:reverted')) ?? []);
  const evolved = e.changes.filter((c) => EVOLVE_PREFIX.test(c.title));
  return {
    reverts: revertsDue(e.changes, reverted),
    fixes: openFixes(e, parse(kv('evolve:tried')) ?? []),
    measured: evolved.map((c) => ({ commit: c.commit, title: c.title, verdict: c.verdict, before: c.before, after: c.after, with: c.with })),
  };
}

/**
 * The dispatcher's no-model step: a measured-worse evolve change becomes a redo item for the evolve agent ("revert it"),
 * once per commit. Returns the revert orders it opened.
 */
export function orderReverts(cfg, agentId = 'evolve') {
  if (!cfg.agents?.some((a) => a.id === agentId && a.enabled !== false)) return [];
  const st = evolveState(cfg);
  const opened = [];
  const done = new Set(parse(kv('evolve:reverted')) ?? []);
  for (const c of st.reverts) {
    if (redoItems().some((r) => r.status === 'open' && r.what?.includes(c.commit))) continue;
    redoAdd(agentId, `revert ${c.commit} "${c.title}": measured worse (before ${c.before.moved}/${c.before.sessions} moved, ${Math.round((c.before.perMoved ?? 0) / 1000)}k per moved; after ${c.after.moved}/${c.after.sessions}, ${Math.round((c.after.perMoved ?? 0) / 1000)}k). git revert it, commit "evolve: revert ${c.commit}", hq log.`);
    done.add(c.commit);
    opened.push(c.commit);
  }
  if (opened.length) kv('evolve:reverted', JSON.stringify([...done]));
  return opened;
}

/** Record that a fix was attempted (the evolve agent calls `hq evolve --tried "<fix>"`), so the next cycle takes the next one. */
export function markTried(fix) {
  const tried = parse(kv('evolve:tried')) ?? [];
  if (!tried.includes(fix)) tried.push(fix);
  kv('evolve:tried', JSON.stringify(tried.slice(-200)));
}

export function evolveText(st) {
  const k = (n) => `${Math.round((n ?? 0) / 1000)}k`;
  return [
    `Reverts due (${st.reverts.length}): do these first`,
    ...st.reverts.map((c) => `- ${c.commit} ${c.title}: before ${c.before.moved}/${c.before.sessions} moved ${k(c.before.perMoved)}/moved -> after ${c.after.moved}/${c.after.sessions} ${k(c.after.perMoved)}/moved`),
    `Open fixes from the judge (${st.fixes.length}), costliest cause first: take ONE`,
    ...st.fixes.slice(0, 8).map((f) => `- [${f.cause}] ${f.agent}: ${f.fix}  (job ${f.job}: ${f.why})`),
    `Your earlier changes, measured (${st.measured.length})`,
    ...st.measured.map((c) => `- ${c.commit} ${c.verdict}: ${c.title}${c.with ? ` (${c.with} other changes in the window)` : ''}`),
  ].join('\n');
}
