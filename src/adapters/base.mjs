// The adapter contract. Every outside service (chat, tracker, mail, alerts, agent runner) is one module that calls
// defineAdapter(). The core only knows the contract and the normalized records below, never a vendor.
//
//   defineAdapter({
//     id: 'slack',                       // the key under "adapters" in hq.config.json, and the `source` of its records
//     kind: 'chat',                      // chat | tracker | mail | alerts
//     env: ['SLACK_TOKEN'],              // secrets it needs from .env; missing -> the adapter is skipped, not failed
//     create(ctx) {                      // ctx = { options, env, cfg, sink, log }
//       return {
//         async sync() { ... ctx.sink.message({...}) ...; return { messages: 12 } },   // pull: required
//         async post({ channel, thread, text }) { ... },                               // chat write: optional; returns { id }
//         async edit({ id, text }) { ... },                                            // correct a posted message: optional
//         async createIssue({ title, body, assignee, project }) { ... },               // tracker write: optional
//       };
//     },
//   });
//
// Normalized records an adapter writes through ctx.sink (ids are the vendor's own, as strings):
//   person  { id, name, handle, isBot }
//   message { id, channel, thread, author, authorName, text, mentions: [id], at: ISO, url, kind: 'chat'|'mail', unread }
//   issue   { key, title, body, state, stateType: 'triage'|'backlog'|'unstarted'|'started'|'completed'|'canceled',
//             assignee, assigneeName, author, labels: [], url, createdAt, updatedAt,
//             plan: { priority, project: { name, priority, order, started, paused, off }, milestone: { name, order }, blockedBy: [key], parent } }   (optional)
//   comment { id, issueKey, author, authorName, body, at }
//   alert   { id, title, level, project, url, firstSeen, lastSeen, count, status: 'open'|'resolved' }

export const KINDS = ['chat', 'tracker', 'mail', 'alerts'];

export function defineAdapter(spec) {
  if (!spec?.id || !/^[a-z][a-z0-9-]*$/.test(spec.id)) throw new Error(`adapter id "${spec?.id}" must be kebab-case`);
  if (!KINDS.includes(spec.kind)) throw new Error(`adapter ${spec.id}: kind must be one of ${KINDS.join(', ')}`);
  if (typeof spec.create !== 'function') throw new Error(`adapter ${spec.id}: create(ctx) is required`);
  return Object.freeze({ env: [], describe: '', ...spec });
}

/** Fetch JSON with a timeout and a readable error; adapters share it so each one stays a few lines. */
export async function fetchJson(url, { timeoutMs = 20000, ...init } = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${new URL(url).host}${new URL(url).pathname} -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

export const iso = (v) => (v == null ? null : new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v).toISOString());
