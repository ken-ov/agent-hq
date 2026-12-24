// Slack: watched channels with every thread (incremental), users, posting, and editing a posted message.
// Token: a bot token (xoxb-) invited to the channels, or a user token (xoxp-). Scopes: channels:history, channels:read,
// groups:history, users:read, chat:write.
import { defineAdapter, fetchJson, iso } from '../base.mjs';
import { kv } from '../../core/store.mjs';

const DAY = 86400;

export default defineAdapter({
  id: 'slack',
  kind: 'chat',
  env: ['SLACK_TOKEN'],
  describe: 'Slack channels and threads; posts replies',
  create({ options, env, sink }) {
    const api = async (method, params = {}, post = false) => {
      const body = await fetchJson(`https://slack.com/api/${method}${post ? '' : `?${new URLSearchParams(params)}`}`, {
        method: post ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${env.SLACK_TOKEN}`, ...(post && { 'Content-Type': 'application/json; charset=utf-8' }) },
        ...(post && { body: JSON.stringify(params) }),
      });
      if (!body.ok) throw new Error(`slack ${method}: ${body.error}`);
      return body;
    };
    const lookback = options.lookbackDays ?? 14;
    let workspaceUrl = kv('slack:url');

    const save = (channel, m) => sink.message({
      id: `${channel}:${m.ts}`, channel, thread: `${channel}:${m.thread_ts ?? m.ts}`, author: m.user ?? m.bot_id, authorName: m.username,
      text: [m.text, ...(m.attachments ?? []).map((a) => a.text ?? a.fallback)].filter(Boolean).join('\n'),
      mentions: [...(m.text ?? '').matchAll(/<@([A-Z0-9]+)>/g)].map((x) => x[1]), at: iso(Number(m.ts)), edited: m.edited?.ts ? iso(Number(m.edited.ts)) : null,
      url: workspaceUrl ? `${workspaceUrl}archives/${channel}/p${m.ts.replace('.', '')}${m.thread_ts ? `?thread_ts=${m.thread_ts}` : ''}` : null,
    });

    const isId = (c) => /^[CGD][A-Z0-9]{6,}$/.test(c);
    let names;
    /** "#name" or an id -> the channel id (conversations.list once per process). */
    async function resolve(c) {
      if (isId(c)) return c;
      if (!names) {
        names = new Map();
        for (let cursor = ''; ;) { // pages chain on next_cursor: sequential by nature
          const b = await api('conversations.list', { limit: 1000, types: 'public_channel,private_channel', ...(cursor && { cursor }) });
          for (const ch of b.channels) names.set(`#${ch.name}`, ch.id);
          cursor = b.response_metadata?.next_cursor;
          if (!cursor) break;
        }
      }
      const id = names.get(c.startsWith('#') ? c : `#${c}`);
      if (!id) throw new Error(`slack: channel ${c} not found (invite the app to it)`);
      return id;
    }
    const channelIds = () => Promise.all((options.channels ?? []).map(resolve));

    async function syncUsers() {
      if (Date.now() / 1000 - Number(kv('slack:users') ?? 0) < DAY) return 0;
      let n = 0;
      for (let cursor = ''; ;) {
        const b = await api('users.list', { limit: 200, ...(cursor && { cursor }) });
        for (const u of b.members) { sink.person({ id: u.id, name: u.profile?.real_name ?? u.name, handle: u.name, isBot: u.is_bot }); n++; }
        cursor = b.response_metadata?.next_cursor;
        if (!cursor) break;
      }
      kv('slack:users', Date.now() / 1000);
      return n;
    }

    async function syncChannel(channel) {
      const first = !kv(`slack:${channel}`);
      const oldest = Date.now() / 1000 - (first ? lookback : Math.min(lookback, 7)) * DAY;
      const b = await api('conversations.history', { channel, oldest, limit: 200 });
      let replies = 0;
      for (const m of b.messages) {
        save(channel, m);
        // A thread is re-read only when its latest reply moved since the last sync.
        if (m.reply_count && kv(`slack:thread:${channel}:${m.ts}`) !== m.latest_reply) {
          const r = await api('conversations.replies', { channel, ts: m.ts, limit: 200 }); // sequential: Tier 3 rate limit
          r.messages.forEach((x) => save(channel, x));
          replies += r.messages.length;
          kv(`slack:thread:${channel}:${m.ts}`, m.latest_reply);
        }
      }
      kv(`slack:${channel}`, Date.now() / 1000);
      return { channel, messages: b.messages.length, replies };
    }

    const WATCH_EVERY_MIN = 5;
    /**
     * The threads open inbox items wait on are read again on every sync, at most every WATCH_EVERY_MIN each: a reply that was
     * edited does not move latest_reply, so the incremental read above never sees it (an edit is often the answer to a remark).
     */
    async function syncWaiting(threads = []) {
      let n = 0;
      for (const t of threads) {
        const [channel, ts] = String(t).split(':');
        if (!isId(channel) || !/^\d+\.\d+$/.test(ts ?? '')) continue;
        if (Date.now() / 1000 - Number(kv(`slack:watch:${t}`) ?? 0) < WATCH_EVERY_MIN * 60) continue;
        const r = await api('conversations.replies', { channel, ts, limit: 200 }).catch(() => null);
        r?.messages?.forEach((x) => save(channel, x));
        kv(`slack:watch:${t}`, Date.now() / 1000);
        n++;
      }
      return n;
    }

    return {
      async sync({ waiting } = {}) {
        if (!workspaceUrl) workspaceUrl = kv('slack:url', (await api('auth.test')).url);
        const users = await syncUsers();
        const channels = [];
        for (const c of await channelIds()) channels.push(await syncChannel(c));
        return { users, channels, waiting: await syncWaiting(waiting) };
      },
      async post({ channel, thread, text }) {
        const b = await api('chat.postMessage', { channel: await resolve(channel), text, ...(thread && { thread_ts: thread.split(':').pop() }) }, true);
        return { id: `${b.channel}:${b.ts}` };
      },
      async edit({ id, text }) {
        const [channel, ts] = id.split(':');
        await api('chat.update', { channel, ts, text, parse: 'none' }, true); // chat.update defaults to parse=client, a post to none
        return { id };
      },
    };
  },
});
