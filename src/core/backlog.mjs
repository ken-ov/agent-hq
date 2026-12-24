// Which backlog task a task session takes once no todo task is left. Pure: no store, no clock.
// An issue's `plan` (adapters/base.mjs) says where it stands: { priority, project: { name, priority, order, started, paused, off },
// milestone: { name, order }, blockedBy: [key], parent: key }. Priorities: 1 urgent .. 4 low, 0 or missing none.
const CLOSED = new Set(['completed', 'canceled', 'duplicate']);
const prio = (n) => (n >= 1 && n <= 4 ? n : 5);
/** A todo issue of a low project waits in the backlog order, unless it is urgent or high itself. */
export const lowTodo = (p = {}) => p.project?.priority === 4 && prio(p.priority) > 2;
/**
 * A task whose project is planned (not started on purpose) or canceled is not worked by any path: no todo, ask, resume, unstick or
 * backlog session, a job already queued for it is dropped, and `hq claim` refuses it. `project.off` = 'planned' | 'canceled'.
 * Returns why, or null. On one deployment a planned project's 16 issues were ranked for sessions weeks before its start.
 */
export const offProject = (p = {}) => (p?.project?.off ? `${p.project.name ?? 'its project'} is ${p.project.off}` : null);
const group = ({ project: p }) => (!p ? 3 : prio(p.priority) === 5 ? 2 : p.started ? 0 : 1);

/**
 * Backlog keys in the order to work them: the project first (started with a priority, then not started, then no priority, then no
 * project; inside a group by priority, then the tracker's own project order, so one project is worked through before the next), then
 * its milestones in order (none last), then the issue's priority, then the lower issue number. Left out: a paused project, an issue
 * an open issue blocks, and a parent with open sub-issues. Milestones are worked one after the other, never skipped: a later one opens
 * once none of the agent's own tasks in the earlier ones (`own`: its todo and doing tasks with no blocker) is left to work. Other
 * people's issues do not hold it: they left a high project with nothing to take while low work ran. A real dependency on one is a
 * "blocked by" relation.
 * `issues` = every known issue as { key, state_type, plan }; `keys` = the candidates.
 */
export function backlogOrder(keys = [], issues = [], own = keys) {
  const by = new Map(issues.map((i) => [i.key, { ...i, plan: i.plan ?? {} }]));
  const open = [...by.values()].filter((i) => !CLOSED.has(i.state_type));
  const parents = new Set(open.map((i) => i.plan.parent).filter(Boolean));
  const blocked = (p) => (p.blockedBy ?? []).some((k) => by.has(k) && !CLOSED.has(by.get(k).state_type));
  const first = new Map(); // project -> the order of its first milestone with own work left
  for (const k of own) { const i = by.get(k); const p = i?.plan;
    if (p?.project && p.milestone && !CLOSED.has(i.state_type) && !p.project.paused && !parents.has(k) && !blocked(p)) first.set(p.project.name, Math.min(first.get(p.project.name) ?? Infinity, p.milestone.order)); }
  const ready = ({ key, plan: p }) => !p.project?.paused && !parents.has(key) && !blocked(p)
    && !(p.project && (p.milestone?.order ?? Infinity) > (first.get(p.project.name) ?? Infinity));
  const rank = ({ key, plan: p }) => [group(p), prio(p.project?.priority), p.project?.order ?? 0, p.project?.name ?? '', p.milestone?.order ?? Infinity, prio(p.priority), Number(/\d+$/.exec(key)?.[0] ?? 0)];
  return keys.filter((k) => by.has(k)).map((k) => by.get(k)).filter(ready).map((i) => ({ key: i.key, r: rank(i) }))
    .sort((a, b) => { const n = a.r.findIndex((v, i) => v !== b.r[i]); return n < 0 ? 0 : a.r[n] < b.r[n] ? -1 : 1; }).map((x) => x.key);
}
