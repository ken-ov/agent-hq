// Done = live on prod (playbook/rules/workflow.md). A tracker move to Done is refused while a merged PR of the ticket sits on a
// non-prod branch (rc, staging) of an app repo and nothing carries it to prod: no merged prod-branch PR of the ticket in that repo
// (the twin), and the prod branch does not contain the merge commit. A ticket whose task file says `rc-only: <why>` (a change meant
// for staging alone) may close there. Off unless hq.config.json has `doneGate` (FN 2026-12-11: a ticket went Done with every PR on rc).
//
//   "doneGate": { "owner": "acme", "stateIds": ["<Done state id>"], "prodBranches": { "api": "master", "web": "main" } }
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ws } from './workspace.mjs';

const RELEASE_PR = /^chore\([^)]*\): release\b/i;
export const KEY_RE = /\b[A-Z][A-Z0-9]*-\d+\b/;

/** Pure: merged PRs into a non-prod branch of a gated repo with no twin in that repo and not carried (carried(row) -> bool). */
export function rcOnly(rows = [], prodBranches = {}, carried = () => false) {
  const twin = (repo) => rows.some((o) => o.repo === repo && o.state === 'merged' && o.base === prodBranches[repo]);
  return rows.filter((r) => r.state === 'merged' && prodBranches[r.repo] && r.base !== prodBranches[r.repo] && r.merge && !RELEASE_PR.test(r.title ?? ''))
    .filter((r) => !twin(r.repo)).filter((r) => !carried(r));
}

/** Pure: the `rc-only: <why>` line of a task file (10+ chars of reason), or null. */
export const rcOnlyReason = (text = '') => text.match(/^rc-only:[ \t]*(\S.{9,})$/m)?.[1].trim() ?? null;

/** Pure: the refusal text, or null. */
export function rcRefusal(key, rows) {
  if (!rows.length) return null;
  return `${key} is NOT on prod: ${rows.map((r) => `${r.repo}#${r.number} (merged to ${r.base})`).join(', ')} has no prod-branch PR or merge carrying it. `
    + 'Done = live on prod (playbook/rules/workflow.md); a staging pass is Verified. Ship it to prod first, or, for a change meant for staging alone, '
    + `write \`rc-only: <why>\` in workspace/tasks/${key}.md.`;
}

const gh = (...a) => JSON.parse(execFileSync('gh', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60e3, maxBuffer: 8e6 }));

/** The ticket's PRs in the owner's repos, from GitHub (title or body names the key). */
export function ghPrs(owner, key) {
  const hits = gh('search', 'prs', key, '--owner', owner, '--limit', '50', '--json', 'number,repository,url');
  return hits.map((h) => {
    const v = gh('pr', 'view', h.url, '--json', 'state,baseRefName,title,mergeCommit');
    return { repo: h.repository.name, number: h.number, url: h.url, state: String(v.state).toLowerCase(), base: v.baseRefName, title: v.title, merge: v.mergeCommit?.oid ?? null };
  });
}

/** Does the prod branch contain the merge commit? GitHub compare: behind / identical means yes. */
export const ghCarried = (owner, prodBranches) => (r) => ['behind', 'identical'].includes(gh('api', `repos/${owner}/${r.repo}/compare/${prodBranches[r.repo]}...${r.merge}`).status);

/** Why moving `key` to Done is refused, or null. Any doubt (GitHub unreadable) refuses. */
export function doneRefusal(gate, key, { prs = (k) => ghPrs(gate.owner, k), carried = ghCarried(gate.owner, gate.prodBranches ?? {}), task = (k) => { const f = join(ws('tasks'), `${k}.md`); return existsSync(f) ? readFileSync(f, 'utf8') : ''; } } = {}) {
  try {
    if (rcOnlyReason(task(key))) return null;
    return rcRefusal(key, rcOnly(prs(key), gate.prodBranches ?? {}, carried));
  } catch (e) { return `${key}: could not tell whether its code is on prod (${String(e.message).slice(0, 120)}); check prod and retry`; }
}

/** Pure: the ticket key a tool call moves to Done, or null when it is not a Done move. A Done move whose key cannot be read -> ''. */
export function doneMoveKey(gate, tool, input = {}) {
  const ids = gate?.stateIds ?? [];
  if (!ids.length) return null;
  if (/update_?issue/i.test(tool) && ids.includes(input.stateId)) return String(input.id ?? input.issueId ?? '').match(KEY_RE)?.[0] ?? '';
  if (tool === 'Bash') {
    const cmd = String(input.command ?? '');
    if (/\bissueUpdate\b/.test(cmd) && /\bmutation\b/.test(cmd) && ids.some((id) => cmd.includes(id))) return cmd.match(KEY_RE)?.[0] ?? '';
  }
  return null;
}

/** How often the merged production PRs are read, and how many days back. */
export const PROD_MERGES_EVERY_MIN = 30;
const PROD_MERGES_DAYS = 30;

/**
 * Pure: prod-branch PRs [{ repo, number, title, headRefName, state, mergedAt }] -> { KEY: { pr, at } }, the newest merge per ticket the
 * title or branch names. A ticket with a prod PR still open is left out (its work is not all merged), a release PR names no ticket.
 */
export function prodMerges(rows = [], now = Date.now()) {
  const out = {}; const open = new Set();
  for (const r of rows) {
    if (RELEASE_PR.test(r.title ?? '')) continue;
    const keys = `${r.title ?? ''} ${String(r.headRefName ?? '').toUpperCase()}`.match(new RegExp(KEY_RE, 'g')) ?? [];
    for (const k of new Set(keys)) {
      if (/^open$/i.test(r.state)) open.add(k);
      else if (r.mergedAt && now - Date.parse(r.mergedAt) <= PROD_MERGES_DAYS * 864e5 && !(out[k]?.at >= r.mergedAt)) out[k] = { pr: `${r.repo}#${r.number}`, at: r.mergedAt };
    }
  }
  return Object.fromEntries(Object.entries(out).filter(([k]) => !open.has(k)));
}

/** The merged production PRs of every `doneGate.prodBranches` repo, from GitHub. One unreadable repo fails the read: half a picture is not used. */
export async function readProdMerges(gate, list = async (repo, base) => JSON.parse((await promisify(execFile)('gh', ['pr', 'list', '--repo', `${gate.owner}/${repo}`, '--base', base, '--state', 'all', '--limit', '100', '--json', 'number,title,headRefName,state,mergedAt'], { timeout: 60e3, maxBuffer: 8e6 })).stdout)) {
  const rows = await Promise.all(Object.entries(gate.prodBranches ?? {}).map(async ([repo, base]) => (await list(repo, base)).map((r) => ({ ...r, repo }))));
  return prodMerges(rows.flat());
}
