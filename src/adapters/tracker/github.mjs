// GitHub Issues (and pull requests, which GitHub serves as issues): one or more repos, with comments; creates issues.
// Token: a fine-grained token with Issues read/write on those repos. Option repos: ["owner/name", ...].
import { defineAdapter, fetchJson } from '../base.mjs';
import { kv } from '../../core/store.mjs';

export default defineAdapter({
  id: 'github',
  kind: 'tracker',
  env: ['GITHUB_TOKEN'],
  describe: 'GitHub issues and pull requests with comments; creates issues',
  create({ options, env, sink }) {
    const api = (path, init = {}) => fetchJson(`https://api.github.com${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'agent-hq', ...init.headers },
    });
    const stateType = (i) => (i.state === 'closed' ? (i.state_reason === 'not_planned' ? 'canceled' : 'completed') : i.assignee ? 'started' : 'triage');
    return {
      async sync() {
        const out = {};
        for (const repo of options.repos ?? []) {
          const since = kv(`github:${repo}`) ?? new Date(Date.now() - (options.firstSyncDays ?? 30) * 864e5).toISOString();
          const started = new Date().toISOString();
          const issues = await api(`/repos/${repo}/issues?state=all&per_page=100&since=${since}`);
          for (const i of issues) {
            const key = `${repo.split('/')[1]}#${i.number}`;
            sink.issue({
              key, title: i.title, body: i.body, state: i.state, stateType: stateType(i), assignee: i.assignee?.login, assigneeName: i.assignee?.login,
              author: i.user?.login, labels: i.labels.map((l) => l.name), url: i.html_url, createdAt: i.created_at, updatedAt: i.updated_at,
            });
            if (!i.comments) continue;
            // Sequential: one repo's comments at a time keeps well under the secondary rate limit.
            for (const c of await api(`/repos/${repo}/issues/${i.number}/comments?per_page=50`)) {
              sink.comment({ id: c.id, issueKey: key, author: c.user?.login, authorName: c.user?.login, body: c.body, at: c.created_at });
            }
          }
          kv(`github:${repo}`, started);
          out[repo] = issues.length;
        }
        return out;
      },
      async createIssue({ title, body, assignee, repo = options.repos?.[0] }) {
        const i = await api(`/repos/${repo}/issues`, { method: 'POST', body: JSON.stringify({ title, body, ...(assignee && { assignees: [assignee] }) }) });
        return { key: `${repo.split('/')[1]}#${i.number}`, url: i.html_url };
      },
    };
  },
});
