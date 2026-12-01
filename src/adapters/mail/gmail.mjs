// Gmail, read-only, through a tiny Apps Script web app you deploy in your own Google account
// (integrations/gmail-apps-script/). No OAuth app to register: the script runs as you with gmail.readonly,
// and answers only a caller that sends the shared key. Options: queries: ["in:inbox newer_than:2d ..."].
import { defineAdapter, fetchJson } from '../base.mjs';

export default defineAdapter({
  id: 'gmail',
  kind: 'mail',
  env: ['GMAIL_SCRIPT_URL', 'GMAIL_SCRIPT_KEY'],
  describe: 'Gmail unread mail via your own Apps Script (read-only)',
  create({ options, env, sink }) {
    const queries = options.queries ?? ['in:inbox is:unread newer_than:3d -category:promotions -category:social'];
    return {
      async sync() {
        let n = 0;
        for (const q of queries) {
          const b = await fetchJson(`${env.GMAIL_SCRIPT_URL}?${new URLSearchParams({ key: env.GMAIL_SCRIPT_KEY, q })}`, { redirect: 'follow' });
          if (b.error) throw new Error(`gmail script: ${b.error}`);
          for (const m of b.messages ?? []) {
            const from = m.from ?? '';
            sink.message({
              kind: 'mail', id: m.id, channel: 'inbox', thread: m.threadId, author: (from.match(/<([^>]+)>/)?.[1] ?? from).toLowerCase(),
              authorName: from.replace(/<[^>]+>/, '').replace(/"/g, '').trim(), text: `${m.subject}\n${m.snippet ?? ''}`, at: m.date,
              url: `https://mail.google.com/mail/u/0/#inbox/${m.threadId}`, unread: m.unread,
            });
            n++;
          }
        }
        return { mail: n };
      },
    };
  },
});
