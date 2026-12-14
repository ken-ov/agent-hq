// The stakeholder watch. A stakeholder (cfg.stakeholders[]: a person outside the team, with a chat channel) files issues; the
// issue keys named in the stakeholder's channel are the watch list. No model:
//   - items(): an inbox item for a watched issue with no assignee, or one untouched staleHours while not yet ready or live.
// FN 2026-12-14: the report logic is removed. No thread reply, no daily status post and no batch hour: a person writes those.
// cfg.stakeholderLoop: { readyStates: [state names meaning "ready to test"], liveStates: [...], staleHours }. A state_type of
// 'completed' is live without configuration.
import { all } from './store.mjs';

const KEY = /\b[A-Z]{2,6}-\d+\b/g;
const CLOSED = new Set(['canceled', 'duplicate']);
const loopCfg = (cfg) => ({ readyStates: [], liveStates: [], staleHours: 36, ...(cfg.stakeholderLoop ?? {}) });
const local = (cfg, ms) => new Date(ms + (cfg.teamActivity?.utcOffsetMinutes ?? 0) * 60e3);
export const localDay = (cfg, ms) => local(cfg, ms).toISOString().slice(0, 10);
const sourceOf = (s) => s.source ?? Object.keys(s.ids ?? {})[0];

export const stakeholders = (cfg) => (cfg.stakeholders ?? []).filter((s) => s.channel && s.ids?.[sourceOf(s)]);

/** Pure: 'ready', 'live' or null. */
export function stageOf(cfg, issue) {
  const c = loopCfg(cfg);
  if (issue.state_type === 'completed' || c.liveStates.includes(issue.state)) return 'live';
  return c.readyStates.includes(issue.state) ? 'ready' : null;
}

/** The watched issues of one stakeholder, each with the thread that first named it. */
export function watchList(s) {
  const first = new Map();
  for (const m of all('SELECT id, thread, text FROM messages WHERE source = ? AND channel = ? ORDER BY at', sourceOf(s), s.channel))
    for (const key of new Set(String(m.text ?? '').match(KEY) ?? [])) if (!first.has(key)) first.set(key, m.thread ?? m.id);
  if (!first.size) return [];
  const keys = [...first.keys()];
  return all(`SELECT * FROM issues WHERE key IN (${keys.map(() => '?').join(',')})`, ...keys)
    .map((i) => ({ ...i, thread: first.get(i.key) }))
    .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
}

/** Inbox items: a watched issue with no owner, or one untouched staleHours while not yet ready or live. */
export function items(cfg, nowMs = Date.now()) {
  const { staleHours } = loopCfg(cfg);
  return stakeholders(cfg).flatMap((s) => watchList(s).flatMap((i) => {
    if (CLOSED.has(i.state_type) || stageOf(cfg, i)) return [];
    const base = { role: 'pm', kind: 'stakeholder', source: i.source, who: s.name, summary: `${i.key} ${i.title} (${i.state})`, link: i.url, at: i.updated_at };
    if (!i.assignee) return [{ ...base, ref: `stakeholder-owner:${i.key}`, reason: `${s.name} raised it in ${s.channel}; no assignee: give it an owner` }];
    if (nowMs - Date.parse(i.updated_at) > staleHours * 3600e3) return [{ ...base, ref: `stakeholder-stale:${i.key}:${localDay(cfg, nowMs)}`, reason: `${s.name} raised it in ${s.channel}; untouched ${staleHours} h+: name the blocker, owner and next step` }];
    return [];
  }));
}
