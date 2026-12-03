// Tracker projects: a new task names an open project of the configured table, so no task lands outside a project.
// Table rows: { name, id, state }. A name matches in any case; a name two projects share must be given by id. A closed project
// (completed, canceled) takes no new task. Refusals list the nearest open names.
const CLOSED = new Set(['completed', 'canceled']);
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function distance(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}

/** Up to 5 open project names nearest to `want`: shared words first, then edit distance. */
export function closeMatches(projects, want) {
  const w = norm(want); const words = new Set(w.split(' ').filter((x) => x.length > 2));
  const open = [...new Set(projects.filter((p) => !CLOSED.has(p.state)).map((p) => p.name))];
  const score = (n) => { const x = norm(n); return [-x.split(' ').filter((t) => words.has(t)).length, distance(w, x) / Math.max(w.length, x.length, 1)]; };
  return open.map((n) => [n, score(n)]).filter(([, [s, r]]) => s < 0 || r <= 0.4).sort((a, b) => a[1][0] - b[1][0] || a[1][1] - b[1][1]).slice(0, 5).map(([n]) => n);
}

/** -> { project } or { error } for a task's project (a name, any case, or an id). */
export function matchProject(projects, want) {
  if (!want) return { error: 'the task needs a project: an open project of the tracker\'s project table' };
  const hits = projects.filter((p) => p.id === want || norm(p.name) === norm(want));
  if (!hits.length) { const near = closeMatches(projects, want); return { error: `project ${want} is not in the project table${near.length ? `; did you mean: ${near.join(' | ')}` : ''}` }; }
  if (hits.length > 1) return { error: `project ${want} names ${hits.length} projects; give the id instead: ${hits.map((p) => `${p.id} (${p.state})`).join(', ')}` };
  if (CLOSED.has(hits[0].state)) return { error: `project ${hits[0].name} is ${hits[0].state} and takes no new task` };
  return { project: hits[0] };
}
