# Writing an adapter

An adapter connects one outside service. The core never imports a vendor SDK or names a vendor: it only knows the contract in `src/adapters/base.mjs` and the normalized records below.

## The contract

```js
// src/adapters/chat/discord.mjs
import { defineAdapter, fetchJson, iso } from '../base.mjs';
import { kv } from '../../core/store.mjs';      // optional: small named values (sync cursors)

export default defineAdapter({
  id: 'discord',                 // the key under "adapters" in hq.config.json, and the `source` of its rows
  kind: 'chat',                  // chat | tracker | mail | alerts
  env: ['DISCORD_TOKEN'],        // secrets it needs; missing -> the adapter is skipped with a reason, never a crash
  describe: 'Discord channels',
  create({ options, env, cfg, sink, log }) {
    return {
      async sync() {                                   // required: pull new data
        const since = kv('discord:since');
        // ... call the API, then for each message:
        sink.message({ id, channel, thread, author, authorName, text, mentions: [ids], at: iso(ts), url });
        kv('discord:since', new Date().toISOString());
        return { messages: n };                        // shown in `hq sync` and the board's Sources
      },
      async post({ channel, thread, text }) {          // optional: lets the gates answer here
        return { id: '...' };
      },
      async edit({ id, text }) {                       // optional: lets `hq edit` correct a message `post` returned
        return { id };
      },
    };
  },
});
```

Then add one line to `src/adapters/index.mjs`:

```js
import discord from './chat/discord.mjs';
export const REGISTRY = Object.fromEntries([slack, discord, /* … */].map((a) => [a.id, a]));
```

And enable it: `"adapters": { "discord": { "enabled": true, "channels": ["…"] } }` + `DISCORD_TOKEN=` in `.env`.

## Normalized records (`ctx.sink`)

| Record | Fields | Used by |
|---|---|---|
| `person` | `id, name, handle, isBot` | names on the board, triage |
| `message` | `id, channel, thread, author, authorName, text, mentions[], at, url, kind ('chat'\|'mail'), unread` | rules `mention`, `bug`, `mail` |
| `issue` | `key, title, body, state, stateType, assignee, assigneeName, author, labels[], url, createdAt, updatedAt, plan` | rules `triage`, `comment`; the brief; `plan` (optional: priority, project, milestone, blockedBy, parent) orders the backlog |
| `comment` | `id, issueKey, author, authorName, body, at` | rule `comment` |
| `alert` | `id, title, level, project, url, firstSeen, lastSeen, count, status ('open'\|'resolved')` | rule `alert` |

Rules to keep the inbox right:
- `thread` is the id of the thread's first message; a top-level message has `thread = id` (the default).
- `mentions` holds the service's own user ids, the same ids people put under `ids.<adapter>` in the config.
- `stateType` is one of `triage, backlog, unstarted, started, completed, canceled`: map your tracker's states onto it.
- Mark an alert `resolved` when it leaves the source; the inbox closes its item.
- `at` is ISO 8601 (`iso()` converts seconds or milliseconds).

## Checklist

- Incremental: keep a cursor with `kv()`; the dispatcher calls `sync()` every few minutes.
- Respect rate limits: page sequentially when the API is tiered; `Promise.all` only across independent resources.
- Read-only unless the adapter offers `post` / `edit` / `createIssue`; writes happen only through the gates.
- No secret in a thrown error message (errors are shown on the board).
- A test with a mocked `fetch` (see the Slack case in `test/adapters.test.mjs`).

## Runners

An agent runner starts sessions; same idea, different contract (`src/runners/base.mjs`):

```js
export default defineRunner({
  id: 'my-agent',
  create(options) { return { start({ agent, prompt, env, cwd }) { return spawnWithPrompt('my-agent', ['--stdin'], { prompt, env, cwd }); } } },
  limitReset(output) { return /quota exceeded/.test(output) ? new Date(Date.now() + 36e5) : null; },
});
```

`HQ_AGENT` is always in `env`: it is how the guard knows which agent is calling. If your agent CLI has a hook system, call the policy (`decide()` in `src/core/guard.mjs`) from it, or run that file as the hook if it reads Claude Code's PreToolUse JSON.
