// Sentry: unresolved issues of the last 24 h for the listed projects. An issue that left the list is marked resolved.
// Token: an auth token with project:read and event:read. Options: org, projects: ["web", "api"], baseUrl (self-hosted).
import { defineAdapter, fetchJson } from '../base.mjs';
import { all, run } from '../../core/store.mjs';

export default defineAdapter({
  id: 'sentry',
  kind: 'alerts',
  env: ['SENTRY_TOKEN'],
  describe: 'Sentry unresolved issues (read-only)',
  create({ options, env, sink }) {
    if (!options.org) throw new Error('sentry: set adapters.sentry.org in hq.config.json');
    const base = options.baseUrl ?? 'https://sentry.io';
    return {
      async sync() {
        const seen = new Set();
        const lists = await Promise.all((options.projects ?? []).map((p) =>
          fetchJson(`${base}/api/0/projects/${options.org}/${p}/issues/?query=is:unresolved&statsPeriod=24h&limit=100`, {
            headers: { Authorization: `Bearer ${env.SENTRY_TOKEN}` },
          }).then((issues) => issues.map((i) => ({ ...i, project: p })))));
        for (const i of lists.flat()) {
          seen.add(i.shortId);
          sink.alert({ id: i.shortId, title: i.title, level: i.level, project: i.project, url: i.permalink, firstSeen: i.firstSeen, lastSeen: i.lastSeen, count: Number(i.count), users: Number(i.userCount), status: 'open' });
        }
        for (const a of all("SELECT id FROM alerts WHERE source = 'sentry' AND status = 'open'")) {
          if (!seen.has(a.id)) run("UPDATE alerts SET status = 'resolved' WHERE source = 'sentry' AND id = ?", a.id);
        }
        return { open: seen.size };
      },
    };
  },
});
