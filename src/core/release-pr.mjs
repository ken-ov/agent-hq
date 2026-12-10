// A release-please PR ("chore(<branch>): release x.y.z") only bumps the version and the changelog; merging it cuts the release tag.
// In a repo that deploys on a release that tag IS the production deploy of what is already on the branch, so a merge into that
// branch is not live until the release PR lands. An agent with `allowMerge: "release"` may merge these PRs and nothing else:
// release PRs left open for weeks because only the owner could merge them were the failure this closes.
import { spawnSync } from 'node:child_process';

const RELEASE_HEAD = /^release-please--/;
const RELEASE_TITLE = /^chore\([^)]*\): release\b/i;
const VERSION_FILES = /^(CHANGELOG\.md|package(-lock)?\.json|\.release-please-manifest\.json|version(\.txt)?)$/;
const GREEN = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);

/** Pure: the one PR URL a `gh pr merge` command names, or a reason it cannot be told. */
export function mergeTarget(command = '') {
  if ((command.match(/\bgh\s+pr\s+merge\b/g) ?? []).length !== 1) return 'one `gh pr merge` per command';
  const urls = [...new Set([...command.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)].map((m) => m[0]))];
  return urls.length === 1 ? urls[0] : 'name the pull request by its full URL, exactly one';
}

/** Pure: why this PR (gh pr view --json state,headRefName,title,reviewDecision,statusCheckRollup,files) is not a mergeable release PR, or null. */
export function releaseVerdict(pr) {
  if (pr?.state !== 'OPEN') return `the PR is ${pr?.state ?? 'unreadable'}`;
  if (!RELEASE_HEAD.test(pr.headRefName ?? '') || !RELEASE_TITLE.test(pr.title ?? '')) return 'not a release-please PR (head release-please--*, title "chore(<branch>): release x.y.z")';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'a reviewer requested changes';
  const red = (pr.statusCheckRollup ?? []).filter((c) => !GREEN.has(c.conclusion || c.state));
  if (red.length) return `CI is not green (${red.slice(0, 3).map((c) => `${c.name ?? c.context}: ${c.conclusion || c.state || c.status}`).join(', ')})`;
  const other = (pr.files ?? []).map((f) => f.path).filter((p) => !VERSION_FILES.test(p));
  if (!pr.files?.length) return 'the changed files could not be read';
  if (other.length) return `it changes more than version files (${other.slice(0, 3).join(', ')})`;
  // A version at or below the latest tag fails as a duplicate tag after the merge: bump first ("Release-As: x.y.z" footer).
  const v = /release v?(\d+\.\d+\.\d+)/i.exec(pr.title ?? '')?.[1];
  if (v && pr.latestTag && semverCmp(v, pr.latestTag.replace(/^v/, '')) <= 0) return `it releases ${v}, not above the latest tag ${pr.latestTag}: bump first with a commit footer "Release-As: <higher version>"`;
  return null;
}

/** Pure: compare x.y.z versions (-1, 0, 1). */
export const semverCmp = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1; return 0; };

/** Why the command may not merge as a release PR, or null. `view(url)` reads the PR (gh by default). Any doubt refuses. */
export function releaseMergeRefusal(command, view = ghView) {
  const url = mergeTarget(command);
  if (!url.startsWith('https://')) return url;
  try { return releaseVerdict(view(url)); } catch (e) { return `the PR could not be checked (${e.message})`; }
}

function ghView(url) {
  const r = spawnSync('gh', ['pr', 'view', url, '--json', 'state,headRefName,title,reviewDecision,statusCheckRollup,files'], { encoding: 'utf8', timeout: 30e3 });
  if (r.status !== 0) throw new Error((r.stderr || r.error?.message || 'gh failed').trim().slice(0, 160));
  const pr = JSON.parse(r.stdout);
  const repo = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\//.exec(url)?.[1];
  const l = repo && spawnSync('gh', ['api', `repos/${repo}/releases/latest`, '-q', '.tag_name'], { encoding: 'utf8', timeout: 30e3 });
  if (l?.status === 0 && l.stdout.trim()) pr.latestTag = l.stdout.trim();
  return pr;
}
