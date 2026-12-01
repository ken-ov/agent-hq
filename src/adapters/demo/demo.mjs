// Demo: a fake team (chat threads, tracker issues, alerts, mail) so a new install shows a live board with no account
// and no secret. `hq demo` enables it. It is also the smallest complete example of an adapter.
import { defineAdapter, iso } from '../base.mjs';
import { tx } from '../../core/store.mjs';

const ago = (min) => iso(Date.now() - min * 60e3);

export default defineAdapter({
  id: 'demo',
  kind: 'chat',
  describe: 'Sample team data, no account needed',
  create({ sink }) {
    return {
      async sync() {
        tx(() => {
          for (const [id, name] of [['u-owner', 'Sam Owner'], ['u-alice', 'Alice'], ['u-bao', 'Bao'], ['u-chen', 'Chen']]) sink.person({ id, name, handle: name.split(' ')[0].toLowerCase() });
          const chat = [
            ['m1', '#team', 'u-alice', 'Alice', '<@u-owner> can we ship the billing page fix today? Customers are asking.', 95, ['u-owner']],
            ['m2', '#team', 'u-bao', 'Bao', 'Checkout is broken on Safari: the pay button does nothing, error in console.', 50, []],
            ['m3', '#team', 'u-chen', 'Chen', '<@u-owner> review please: the export PR is ready, tests green.', 30, ['u-owner']],
            ['m4', '#ops', 'u-chen', 'Chen', 'Deploy of api v2.4.1 finished, all green.', 20, []],
          ];
          for (const [id, channel, author, authorName, text, min, mentions] of chat) sink.message({ id, channel, author, authorName, text, mentions, at: ago(min), url: `https://chat.example.com/${id}` });
          sink.message({ id: 'm1r', channel: '#team', thread: 'm1', author: 'u-bao', authorName: 'Bao', text: 'I can pair on it after lunch.', at: ago(80) });
          const issues = [
            ['DEMO-12', 'Billing page shows the old plan after upgrade', 'started', 'In Progress', 'u-owner', 2 * 60],
            ['DEMO-14', 'Export to CSV drops the last row', 'started', 'In Review', 'u-chen', 5 * 60],
            ['DEMO-15', 'Safari: pay button does nothing', 'triage', 'Triage', null, 45],
            ['DEMO-9', 'Rotate the staging database password', 'unstarted', 'Todo', 'u-owner', 3 * 1440],
            ['DEMO-7', 'Add rate limit to the public search API', 'completed', 'Done', 'u-bao', 1440],
          ];
          for (const [key, title, stateType, state, assignee, min] of issues) {
            sink.issue({ key, title, state, stateType, assignee, assigneeName: assignee?.slice(2), author: 'u-alice', url: `https://tracker.example.com/${key}`, createdAt: ago(min + 600), updatedAt: ago(min) });
          }
          sink.comment({ id: 'c1', issueKey: 'DEMO-12', author: 'u-alice', authorName: 'Alice', body: 'Is this going out with today\'s release?', at: ago(70) });
          sink.alert({ id: 'API-311', title: 'TimeoutError: upstream payment provider took > 30 s', level: 'error', project: 'api', url: 'https://alerts.example.com/API-311', firstSeen: ago(240), lastSeen: ago(12), count: 41, status: 'open' });
          sink.message({ kind: 'mail', id: 'mail1', channel: 'inbox', author: 'pat@example.com', authorName: 'Pat (customer)', text: 'Invoice question\nOur last invoice charged two seats twice. Can you check?', at: ago(140), unread: true, url: 'https://mail.example.com/1' });
        });
        return { seeded: true };
      },
      async post({ channel, thread, text }) {
        const id = `out-${Date.now()}`;
        sink.message({ id, channel, thread, author: 'u-owner', authorName: 'agent', text, at: iso(Date.now()) });
        return { id };
      },
    };
  },
});
