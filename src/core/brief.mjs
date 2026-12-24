// The brief: the few lines an agent (or the owner) reads first. Markdown, built from the store and the workspace.
import { openItems } from './inbox.mjs';
import { claims, sources } from './board.mjs';
import { tasks, redoItems, stopped } from './workspace.mjs';
import { all } from './store.mjs';
import { liveReport as teamActivity, render as renderTeamActivity } from './team-activity.mjs';

const one = (s, n = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export function brief(cfg, { role, agent, task = false } = {}) {
  const out = [];
  if (stopped()) out.push('**STOP is on (workspace/STOP): do nothing but log the run as stopped.**', '');
  const redo = redoItems().filter((r) => r.status === 'open' && (!agent || r.to === agent));
  if (redo.length) out.push('## Redo first', ...redo.map((r) => `- ${r.id} (${r.to}): ${one(r.what)}`), '');
  // A session that works one task leaves the inbox and every other task to the agent's own run: it gets redo, claims and stale sources.
  const items = task ? [] : openItems({ role });
  if (task) out.push('Task session: the inbox, the open tasks and team activity are left out (the agent\'s own run works them); `hq brief` prints them.', '');
  else {
  out.push(`## Inbox${role ? ` (${role})` : ''}: ${items.length} open`);
  for (const i of items.slice(0, 25)) out.push(`- #${i.id} [${i.kind}] ${one(i.who, 40)}: ${one(i.summary)}${i.status === 'drafted' ? ' (draft waiting for the owner)' : ''}`);
  out.push('');
  const open = tasks().filter((t) => t.stage !== 'done');
  if (open.length) {
    out.push(`## Tasks: ${open.length} open`);
    for (const t of open.slice(0, 25)) out.push(`- ${t.key} [${t.stage}] ${one(t.title, 80)}${t.owner ? ` · ${t.owner}` : ''}${t.stuck ? ` · stuck: ${one(t.stuck, 80)}` : ''}${t.next ? ` · next: ${one(t.next, 80)}` : ''}`);
    out.push('');
  }
  const ownerIds = Object.values(cfg.owner.ids ?? {});
  const mine = ownerIds.length ? all(`SELECT key, title, state, url FROM issues WHERE assignee IN (${ownerIds.map(() => '?').join(',')})
    AND state_type NOT IN ('completed', 'canceled') ORDER BY updated_at DESC LIMIT 20`, ...ownerIds) : [];
  if (mine.length) out.push(`## Tracker issues assigned to ${cfg.owner.name}`, ...mine.map((i) => `- ${i.key} [${i.state}] ${one(i.title, 90)}`), '');
  if ((!role || role === 'pm') && Object.keys(cfg.team ?? {}).length) {
    const lines = renderTeamActivity(teamActivity(cfg), { brief: true, silentHours: cfg.teamActivity?.silentHours });
    out.push('## Team activity (newest evidence per teammate, `hq team`)', ...lines, '');
  }
  }
  const c = claims();
  if (c.length) out.push('## Claimed (do not work these)', ...c.map((x) => `- ${x.key}: ${x.owner}${x.what ? ` (${one(x.what, 60)})` : ''} until ${x.until.slice(11, 16)}`), '');
  const bad = sources().filter((s) => s.fails > 0);
  if (bad.length) out.push('## Stale sources (context may be old)', ...bad.map((s) => `- ${s.id}: ${one(s.last_error, 120)}`), '');
  return out.join('\n').trim() + '\n';
}
