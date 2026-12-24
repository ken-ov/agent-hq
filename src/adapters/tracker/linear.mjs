// Linear: issues of one team updated since the last sync, with comments; creates issues.
// Key: a personal API key (Settings -> Security & access -> API keys). Option teamId: the team's UUID.
// Option projects: [{ name, id, state }]; when set, every created issue names an open project of it (by name or id).
import { defineAdapter, fetchJson } from '../base.mjs';
import { kv, tx } from '../../core/store.mjs';
import { matchProject } from '../../core/projects.mjs';

const QUERY = `query($team: ID!, $since: DateTimeOrDuration!, $after: String) {
  issues(first: 50, after: $after, orderBy: updatedAt, filter: { team: { id: { eq: $team } }, updatedAt: { gt: $since } }) {
    nodes { id identifier title description url createdAt updatedAt dueDate
      state { name type } assignee { id name } creator { id } labels { nodes { name } }
      priority project { name priority sortOrder status { type } } projectMilestone { name sortOrder } parent { identifier }
      inverseRelations(first: 20) { nodes { type issue { identifier } } }
      comments(first: 40) { nodes { id body createdAt user { id name } } } }
    pageInfo { hasNextPage endCursor } } }`;

/** Pure: where an issue stands in the backlog (core/backlog.mjs). A project changed alone shows on its issues' next update. */
export const planOf = (i) => ({
  priority: i.priority ?? 0,
  ...(i.project && { project: { name: i.project.name, priority: i.project.priority ?? 0, order: i.project.sortOrder ?? 0, started: i.project.status?.type === 'started', paused: i.project.status?.type === 'paused',
    ...(['planned', 'canceled'].includes(i.project.status?.type) && { off: i.project.status.type }) } }),
  ...(i.projectMilestone && { milestone: { name: i.projectMilestone.name, order: i.projectMilestone.sortOrder } }),
  ...(i.parent && { parent: i.parent.identifier }),
  blockedBy: (i.inverseRelations?.nodes ?? []).filter((r) => r.type === 'blocks' && r.issue).map((r) => r.issue.identifier),
});

export default defineAdapter({
  id: 'linear',
  kind: 'tracker',
  env: ['LINEAR_API_KEY'],
  describe: 'Linear issues and comments; creates issues',
  create({ options, env, sink }) {
    if (!options.teamId) throw new Error('linear: set adapters.linear.teamId in hq.config.json');
    const gql = async (query, variables) => {
      const b = await fetchJson('https://api.linear.app/graphql', {
        method: 'POST', headers: { Authorization: env.LINEAR_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }),
      });
      if (b.errors?.length) throw new Error(`linear: ${b.errors[0].message}`);
      return b.data;
    };
    return {
      async sync() {
        const since = kv('linear:since') ?? new Date(Date.now() - (options.firstSyncDays ?? 30) * 864e5).toISOString();
        const started = new Date().toISOString();
        const issues = [];
        for (let after = null; ;) { // pages chain on endCursor: sequential by nature
          const d = await gql(QUERY, { team: options.teamId, since, after });
          issues.push(...d.issues.nodes);
          if (!d.issues.pageInfo.hasNextPage) break;
          after = d.issues.pageInfo.endCursor;
        }
        tx(() => {
          for (const i of issues) {
            sink.issue({
              key: i.identifier, title: i.title, body: i.description, state: i.state.name, stateType: i.state.type, assignee: i.assignee?.id,
              assigneeName: i.assignee?.name, author: i.creator?.id, labels: i.labels.nodes.map((l) => l.name), url: i.url,
              createdAt: i.createdAt, updatedAt: i.updatedAt, dueDate: i.dueDate, plan: planOf(i),
            });
            for (const c of i.comments.nodes) sink.comment({ id: c.id, issueKey: i.identifier, author: c.user?.id, authorName: c.user?.name ?? 'integration', body: c.body, at: c.createdAt });
          }
          kv('linear:since', started);
        });
        return { issues: issues.length };
      },
      async createIssue({ title, body, assignee, project }) {
        const p = options.projects ? matchProject(options.projects, project) : {};
        if (p.error) throw new Error(`linear: ${p.error}`);
        const d = await gql(`mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { identifier url } } }`,
          { input: { teamId: options.teamId, title, description: body, ...(assignee && { assigneeId: assignee }), ...(p.project && { projectId: p.project.id }) } });
        return { key: d.issueCreate.issue.identifier, url: d.issueCreate.issue.url };
      },
    };
  },
});
