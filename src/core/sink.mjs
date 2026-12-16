// The only way adapters write to the store: normalized records in, rows out. Adapters never see SQL.
import { upsert, index, get } from './store.mjs';

export function sinkFor(source) {
  return {
    person(p) {
      upsert('people', { source, ext_id: String(p.id), name: p.name ?? null, handle: p.handle ?? null, is_bot: p.isBot ? 1 : 0 }, 'source,ext_id');
    },
    message(m) {
      const row = {
        source, id: String(m.id), kind: m.kind ?? 'chat', channel: m.channel ?? null, thread: m.thread ?? m.id, author: m.author ?? null,
        author_name: m.authorName ?? null, text: (m.text ?? '').slice(0, 8000), mentions: (m.mentions ?? []).join(','), at: m.at, url: m.url ?? null,
        unread: m.unread ? 1 : 0, edited: m.edited ?? null,
      };
      upsert('messages', row, 'source,id');
      index(`${source}:${row.id}`, source, row.text);
    },
    issue(i) {
      // moved_at: when a sync saw the issue's state change. The audit counts "no line for N days" from it: an issue moved
      // into Todo today has not sat unworked for the weeks it spent in the backlog.
      const prev = get('SELECT state, moved_at FROM issues WHERE source = ? AND key = ?', source, i.key);
      const movedAt = prev && prev.state !== i.state ? (i.updatedAt ?? new Date().toISOString()) : prev?.moved_at ?? null;
      upsert('issues', {
        source, key: i.key, title: i.title, body: (i.body ?? '').slice(0, 8000), state: i.state, state_type: i.stateType, assignee: i.assignee ?? null,
        assignee_name: i.assigneeName ?? null, author: i.author ?? null, labels: (i.labels ?? []).join(','), url: i.url ?? null,
        created_at: i.createdAt ?? null, updated_at: i.updatedAt ?? null, due_date: i.dueDate ?? null, moved_at: movedAt,
        plan: i.plan ? JSON.stringify(i.plan) : null, // where it stands in the backlog (backlog.mjs)
      }, 'source,key');
      index(`${source}:${i.key}`, source, `${i.key} ${i.title}\n${i.body ?? ''}`);
    },
    comment(c) {
      upsert('comments', { source, id: String(c.id), issue_key: c.issueKey, author: c.author ?? null, author_name: c.authorName ?? null, body: c.body, at: c.at }, 'source,id');
      index(`${source}:comment:${c.id}`, source, `${c.issueKey} ${c.body}`);
    },
    alert(a) {
      upsert('alerts', {
        source, id: String(a.id), title: a.title, level: a.level ?? null, project: a.project ?? null, url: a.url ?? null,
        first_seen: a.firstSeen ?? null, last_seen: a.lastSeen ?? null, count: a.count ?? 1, users: Number.isFinite(a.users) ? a.users : null, status: a.status ?? 'open',
      }, 'source,id');
      index(`${source}:alert:${a.id}`, source, a.title);
    },
  };
}
