# agent-hq

**A local-first control tower for AI coding agents.** It pulls your team's chat, tracker, mail and alerts into one local store, decides with no model when an agent has real work, starts that agent (Claude Code or any CLI agent), keeps it inside guard rails, has a different agent review the result, and shows all of it on one realtime board.

![Needs you](docs/screenshots/needs-you.png)

- **Runs on your machine.** Node 22.5+, zero npm dependencies, SQLite built in. Your data stays in `workspace/`.
- **Share the board safely** through a Cloudflare Tunnel: no open port, password or Cloudflare Access in front.
- **Pluggable.** Slack, Linear, GitHub, Gmail and Sentry are adapters behind one small contract; adding a service is one file.
- **Cheap.** A model starts only when a rule finds work: a new ask, a bug report, an alert, a slot, a cadence whose gate passes.

Try it in 30 seconds with sample data, no account and no token:

```bash
git clone https://github.com/ken-ov/agent-hq && cd agent-hq
npm run demo          # -> open http://127.0.0.1:4400
```

Set it up for your team: **[SETUP.md](SETUP.md)** (written so a person or an AI agent can follow it step by step).

## Features

| | What it does | Where |
|---|---|---|
| **One store** | Adapters sync chat threads, tracker issues + comments, mail and alerts into SQLite with full-text search. Agents read `hq brief` instead of calling every API. | `src/core/store.mjs`, `src/adapters/` |
| **Inbox rules** | Fixed, explainable rules turn raw data into items: *you were tagged and did not answer*, *a bug report has no task*, *a comment on your issue waits*, *a new issue has no owner*, *an alert is open*, *a person mailed you*. An item closes itself when its condition ends. | `src/core/inbox.mjs` |
| **No-model dispatcher** | Every 30 s: sync what is due, re-derive the inbox, decide which agent has a reason to run (redo item, new item for its role, runs to review, time slot, cadence + gate), start at most N sessions, respect working hours. | `src/core/dispatcher.mjs` |
| **Usage-limit aware** | The first session that hits a usage limit pauses every start until the reset; its job goes back to the queue instead of being lost. | `src/core/dispatcher.mjs` |
| **Independent review** | Each builder names a reviewer that is a *different* agent (`reviewedBy`); config validation refuses self-review. The reviewer runs when there are new runs to grade, sends misses back as redo items (done first next time) and writes lessons. | `src/core/config.mjs`, `playbook/agents/supervisor.md` |
| **Gates for every write** | `hq reply` posts only above a confidence threshold and in allowed channels, otherwise keeps a draft for you. `hq post` refuses unknown tags, other channels and duplicate reminders. `workspace/STOP` halts everything. | `src/core/gates.mjs` |
| **Guard rails** | A Claude Code `PreToolUse` hook checks every tool call of an agent session: writable paths per agent, protected files (config, guard, rules), dangerous commands (force push, `reset --hard`, merge without permission, `curl \| sh`, posting around the gates). Fails closed. | `src/core/guard.mjs`, `hooks/guard.mjs` |
| **Claims** | `hq claim <KEY>`: one owner per task / PR / thread, for agents and humans alike; a second owner is refused with the holder's name. | `src/core/board.mjs` |
| **Realtime board** | Needs you · Tasks (kanban from `workspace/tasks/*.md`) · Agents (queue, claims, source health, redo, lessons) · Activity. Server-Sent Events, light and dark. | `src/web/` |
| **Playbook** | Expectations, roles, rules, agent procedures, skills and templates in one folder; the dispatcher builds each prompt from it. | `playbook/` |
| **Any runner** | Claude Code headless (`claude -p`) by default; any CLI agent that reads a prompt on stdin with the `command` runner (Codex, Aider, your script). | `src/runners/` |

## How it works

```
  Slack   Linear   GitHub   Gmail   Sentry   (your adapter)
    │       │        │        │       │            │
    └───────┴────────┴───┬────┴───────┴────────────┘
                         │  adapter.sync()  -> normalized records (sink)
                         ▼
             ┌────────────────────────┐
             │  store  (SQLite, FTS)  │  workspace/state/hq.db
             └───────────┬────────────┘
                         │  inbox rules (no model)
                         ▼
             ┌────────────────────────┐        ┌─────────────────────────┐
             │  items: ask · bug ·    │◄──────►│  web board  (SSE)       │
             │  comment · triage ·    │        │  localhost / CF Tunnel  │
             │  alert · mail          │        └─────────────────────────┘
             └───────────┬────────────┘
                         │  dispatcher tick (every 30 s, no model)
                         │  reason? redo · new item · runs to review · slot · cadence+gate
                         ▼
             ┌────────────────────────┐   prompt = rules/core + expectations
             │  job queue             │            + agents/<id>.md + why + brief
             │  max N sessions, hours │
             │  usage-limit pause     │
             └───────────┬────────────┘
                         │  runner.start()   (HQ_AGENT=<id>)
                         ▼
             ┌────────────────────────┐  every tool call  ┌──────────────────┐
             │  agent session         │ ─────────────────►│  guard hook      │
             │  claude -p / any CLI   │ ◄──── allow/deny ─│  (fails closed)  │
             └───────────┬────────────┘                   └──────────────────┘
                         │  hq reply / hq post (gates) · hq claim · hq log
                         ▼
             ┌────────────────────────┐
             │  run report            │──► reviewer agent grades it
             │  workspace/runs/...    │      ├─ pass
             └────────────────────────┘      └─ miss -> redo item (owner agent does it first)
                                                       -> lesson -> machine check
```

The loop in one line: **sense** (adapters) → **decide** (rules, no model) → **act** (agent inside the guard) → **write** (gates) → **review** (a different agent) → **learn** (redo + lessons).

## Screenshots

| Tasks | Agents |
|---|---|
| ![Tasks](docs/screenshots/tasks.png) | ![Agents](docs/screenshots/agents.png) |

| Activity | Dark mode |
|---|---|
| ![Activity](docs/screenshots/activity.png) | ![Dark](docs/screenshots/needs-you-dark.png) |

## Repository layout

```
agent-hq/
├── bin/hq.mjs                 the CLI: the one entry point for people and agents
├── src/
│   ├── core/                  vendor-free engine
│   │   ├── config.mjs           hq.config.json + .env, validation (incl. the no-self-review rule)
│   │   ├── store.mjs            SQLite schema and helpers
│   │   ├── sink.mjs             normalized records adapters write
│   │   ├── inbox.mjs            rules: raw data -> items
│   │   ├── dispatcher.mjs       the no-model loop
│   │   ├── gates.mjs            reply / post rules
│   │   ├── guard.mjs            the fence policy (pure, tested)
│   │   ├── board.mjs            claims, source health, status
│   │   ├── brief.mjs            what an agent reads first
│   │   └── workspace.mjs        tasks, runs, lessons, redo, STOP
│   ├── adapters/              one file per service (chat/, tracker/, mail/, alerts/, demo/) + registry
│   ├── runners/               claude-code, command (+ registry)
│   └── web/                   board server + single-page UI
├── hooks/guard.mjs            Claude Code PreToolUse hook
├── playbook/                  expectations, roles, rules, agents, skills, templates
├── config/                    example and demo configs
├── deploy/                    service.sh (launchd / systemd), cloudflare/tunnel.sh
├── integrations/              Gmail Apps Script
├── scripts/                   setup.sh, check-leaks.mjs
├── docs/                      architecture, adapters, configuration, screenshots
└── test/                      node:test suites (no dependencies)
```

## Extend it

- **A new service**: write `src/adapters/<kind>/<name>.mjs` with `defineAdapter({ id, kind, env, create })`, add one line to `src/adapters/index.mjs`. Guide: [docs/adapters.md](docs/adapters.md).
- **A new agent runner**: `src/runners/<name>.mjs` with `defineRunner({ id, create, limitReset })`.
- **A new agent**: `playbook/agents/<id>.md` + an entry in `hq.config.json`.
- **A new inbox rule**: a function in `RULES` (`src/core/inbox.mjs`) plus a test.

More: [docs/architecture.md](docs/architecture.md) · [docs/configuration.md](docs/configuration.md) · [playbook/README.md](playbook/README.md).

## Safety

The guard is a guard rail, not a sandbox: an agent with a shell can still find a way around a pattern. Real safety comes from the layers together: least-privilege tokens per adapter, the gates, independent review, the STOP switch and your own review of what agents merge. See [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md). `npm test` and `npm run check:leaks` must pass.

## License

[MIT](LICENSE)
