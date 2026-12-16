// Which backlog task a task session takes once no todo task is left. Pure: no store, no clock.
// An issue's `plan` (adapters/base.mjs) says where it stands: { priority, project: { name, priority, order, started, paused },
// milestone: { name, order }, blockedBy: [key], parent: key }. Priorities: 1 urgent .. 4 low, 0 or missing none.
const CLOSED = new Set(['completed', 'canceled', 'duplicate']);
const prio = (n) => (n >= 1 && n <= 4 ? n : 5);
const group = ({ project: p }) => (!p ? 3 : prio(p.priority) === 5 ? 2 : p.started ? 0 : 1);

/**
 * Backlog keys in the order to work them: the project first (started with a priority, then not started, then no priority, then no
 * project; inside a group by priority, then the tracker's own project order, so one project is worked through before the next), then
 * its milestones in order (none last), then the issue's priority, then the lower issue number. Left out: a paused project, an issue
 * an open issue blocks, a parent with open sub-issues, and a milestone while an earlier one of its project still has an open issue.
 * `issues` = every known issue as { key, state_type, plan }; `keys` = the candidates.
 */
export function backlogOrder(keys = [], issues = []) {
  const by = new Map(issues.map((i) => [i.key, { ...i, plan: i.plan ?? {} }]));
  const open = [...by.values()].filter((i) => !CLOSED.has(i.state_type));
  const parents = new Set(open.map((i) => i.plan.parent).filter(Boolean));
  const first = new Map(); // project -> the order of its earliest milestone with an open issue
  for (const { plan: p } of open) if (p.project && p.milestone) first.set(p.project.name, Math.min(first.get(p.project.name) ?? Infinity, p.milestone.order));
  const ready = ({ key, plan: p }) => !p.project?.paused && !parents.has(key) && !(p.blockedBy ?? []).some((k) => by.has(k) && !CLOSED.has(by.get(k).state_type))
    && !(p.project && p.milestone && p.milestone.order > first.get(p.project.name));
  const rank = ({ key, plan: p }) => [group(p), prio(p.project?.priority), p.project?.order ?? 0, p.project?.name ?? '', p.milestone?.order ?? Infinity, prio(p.priority), Number(/\d+$/.exec(key)?.[0] ?? 0)];
  return keys.filter((k) => by.has(k)).map((k) => by.get(k)).filter(ready).map((i) => ({ key: i.key, r: rank(i) }))
    .sort((a, b) => { const n = a.r.findIndex((v, i) => v !== b.r[i]); return n < 0 ? 0 : a.r[n] < b.r[n] ? -1 : 1; }).map((x) => x.key);
}
