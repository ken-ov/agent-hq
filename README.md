# agent-hq

**A local-first control tower for AI coding agents.** It pulls your team's chat, tracker, mail and alerts into one local store, decides with no model when an agent has real work, starts that agent (Claude Code or any CLI agent), keeps it inside guard rails, has a different agent review the result, and shows all of it on one realtime board.

![Overview](docs/screenshots/overview.png)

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
| **Usage-limit aware** | The first session that hits a usage limit pauses every start until the reset; its job goes back to the queue instead of being lost. A missing or refused credential (`Not logged in`, `Invalid API key`) holds every start too and shows on the board, instead of failing run after run. | `src/core/dispatcher.mjs` |
| **Rules that know when they do not know** | The inbox rules decide only what they are sure of. A message a pattern can only guess at (you are tagged second, someone answers in your thread, your reply was "let me check") becomes an `unsure` item that starts no agent; a small model (haiku by default, one tool-less call, cached per conversation) reads the thread and the later channel messages, then opens it or closes it with the reason. It also closes asks you already answered outside the thread or that a teammate settled ("updated, thanks" after an edit). A verdict must quote the conversation; with no verdict in 20 minutes the item opens by itself. | `src/core/inbox.mjs`, `src/core/answered.mjs`, `playbook/answered.md` |
| **Effectiveness** | A separate model call (no tools) judges every finished session on what it *achieved*: moved / partial / no-op / harm, worth its cost or not, the cause, and the one system change that would fix it. It reads the runner's trace (commands, edits, tokens), not only the agent's own report; a verdict whose quotes are not in the evidence is thrown out. The board shows moved share, tokens per moved session, where the waste goes, what to fix, and whether each change to the playbook helped. | `src/core/judge.mjs`, `src/core/effect.mjs`, `playbook/judge.md` |
| **Independent review** | Each builder names a reviewer that is a *different* agent (`reviewedBy`); config validation refuses self-review. The reviewer runs when there are new runs to grade, sends misses back as redo items (done first next time) and writes lessons. | `src/core/config.mjs`, `playbook/agents/supervisor.md` |
| **Gates for every write** | `hq reply` posts only above a confidence threshold and in allowed channels, otherwise keeps a draft for you. `hq post` refuses unknown tags, other channels and duplicate reminders. `workspace/STOP` halts everything. | `src/core/gates.mjs` |
| **Guard rails** | A Claude Code `PreToolUse` hook checks every tool call of an agent session: writable paths per agent, protected files (config, guard, rules), dangerous commands (force push, `reset --hard`, merge without permission, `curl \| sh`, posting around the gates). Fails closed. | `src/core/guard.mjs` (policy + hook in one file) |
| **Claims** | `hq claim <KEY>`: one owner per task / PR / thread, for agents and humans alike; a second owner is refused with the holder's name. | `src/core/board.mjs` |
| **Realtime board** | Overview (pipeline, Needs you, Shipped) · Needs you · Open tasks · Shipped timeline · Agent health · Agents flow (stages, reviewer lane, what needs attention) · Effectiveness. Server-Sent Events with a heartbeat (Live / Stale), light and dark, phone width. | `src/web/`, `src/core/health.mjs` |
| **Self-improving team** | The `evolve` agent takes the judge's costliest open fix and makes ONE small change to how the agents work (a gate, a batching step, a missing instruction), committed with its bet. No human approval: the reviewer agent checks the change, and 24 h later the numbers decide. A change that made things worse gets an automatic revert order. What counts as waste is decided by a model reading what each session actually did, not by fixed counters. | `src/core/evolve.mjs`, `playbook/agents/evolve.md` |
| **Code review that tries to break the PR** | `code-reviewer` reads the diff before the author's summary, checks every expectation of the linked task with evidence, then reviews in reverse: assumes the change is broken, names the ways it fails, searches the callers and sibling code the diff did not touch, and judges each part on its own evidence (no rubber stamp). Approves or requests changes; never merges. | `playbook/agents/code-reviewer.md` |
| **Release train** | `release-train` ships only verified tasks on a fixed rhythm: boards the train with evidence, pre-flight, one release PR with a rollback plan, smoke check, watch window; a failed smoke or a new alert rolls back. | `playbook/agents/release-train.md` |
| **Token thrift** | A model starts only when a rule finds a reason; cadence agents run a shell gate first and record an `idle` job (no model) when it says no work. The judge flags sessions that were not worth their cost, `evolve` removes the trigger, and the board shows tokens per session that moved work. | `src/core/dispatcher.mjs`, `src/core/effect.mjs` |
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
             │  run report + trace    │──► reviewer agent grades the rules
             │  workspace/runs/...    │      ├─ pass
             └───────────┬────────────┘      └─ miss -> redo item (owner agent does it first)
                         │                             -> lesson -> machine check
                         ▼
             ┌────────────────────────┐
             │  outcome judge         │  one tool-less model call per session:
             │  (no tools, grounded)  │  moved? worth it? cause? one fix
             └───────────┬────────────┘
                         ▼
                  Effectiveness view: moved share · cost per moved session · waste by cause · did a change help
```

The loop in one line: **sense** (adapters) → **decide** (rules, no model) → **act** (agent inside the guard) → **write** (gates) → **review** (a different agent) → **judge** (outcome, not rules) → **learn** (redo + lessons + fixes).

## How it compares

Great tools already run coding agents for you. agent-hq is the layer that decides *whether* an agent should run, checks what it did, and makes the team better over time. Descriptions of the other projects are from their own READMEs (December 2026).

| Project | What it is built around | What agent-hq adds |
|---|---|---|
| [Orca](https://github.com/stablyai/orca) | a desktop / mobile agent IDE with bots you ask from Slack, Linear or GitHub, running your own Claude Code or Codex | runs as a headless service with no app to install; starts agents on its own when a rule finds work, not only when asked |
| [Symphony](https://github.com/openai/symphony) | isolated, autonomous implementation runs per piece of project work | an independent reviewer for every run, a redo queue the builder clears first, and an outcome judge that reads what each run actually did |
| [Cyrus](https://github.com/cyrusagents/cyrus) | a Claude Code background agent for Linear, Slack and GitHub | a team of agents with roles (triage, developer, code review, release, QA, evolve) and an independence rule enforced by the config |
| [Multica](https://github.com/multica-ai/multica) | a shared task board where people and agents work as teammates | self-improvement: LLM verdicts name the fix, an agent makes one measured change, worse changes are reverted automatically |

What none of them is built around, and agent-hq is:

- **A no-model dispatcher.** Plain rules decide when a model is worth starting, so idle hours cost no tokens.
- **Quality as a loop, not a review step.** Independent QA, redo items done first, lessons that must become machine checks, an outcome judge whose quotes are checked against the evidence.
- **Self-improvement under fences.** Agents may change how the team works, never how it is measured or fenced. Every change is measured and reverted if it made things worse.
- **Zero dependencies, local-first.** Node and a SQLite file. Your data never leaves `workspace/` unless an adapter sends it.

They are not exclusive: agent-hq drives the same CLI agents (Claude Code, Codex) these tools run.

## Screenshots

| Effectiveness | Agents flow |
|---|---|
| ![Effectiveness](docs/screenshots/effectiveness.png) | ![Agents flow](docs/screenshots/flow.png) |

| Agent health | Shipped |
|---|---|
| ![Agent health](docs/screenshots/health.png) | ![Shipped](docs/screenshots/shipped.png) |

| Needs you | Open tasks |
|---|---|
| ![Needs you](docs/screenshots/needs-you.png) | ![Open tasks](docs/screenshots/tasks.png) |

| Dark mode |
|---|
| ![Effectiveness, dark](docs/screenshots/effectiveness-dark.png) |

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
│   │   ├── guard.mjs            the fence policy (pure, tested) + the Claude Code PreToolUse hook that applies it
│   │   ├── commit-guard.mjs     hook: a session may not commit another session's uncommitted edits in a shared tree
│   │   ├── judge.mjs            the outcome judge: a separate model call grades each finished session
│   │   ├── effect.mjs           Effectiveness numbers: verdicts, waste by cause, did a change help, machine counts
│   │   ├── health.mjs           agent health, the flow stages, what needs attention, the Shipped timeline
│   │   ├── board.mjs            claims, source health, status
│   │   ├── brief.mjs            what an agent reads first
│   │   └── workspace.mjs        tasks, runs, lessons, redo, STOP
│   ├── adapters/              one file per service (chat/, tracker/, mail/, alerts/, demo/) + registry
│   ├── runners/               claude-code, command (+ registry, trace.mjs: what a session really did)
│   └── web/                   board server + single-page UI
├── playbook/                  expectations, roles, rules, agents, skills, templates
├── config/                    example and demo configs
├── deploy/                    service.sh (launchd / systemd), cloudflare/tunnel.sh
├── integrations/              Gmail Apps Script
├── scripts/                   setup.sh, check-leaks.mjs, git-hooks.mjs (turns on .githooks/)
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

Autonomy is fenced in layers that sit outside the agents and that no agent can edit:

| Layer | What it stops |
|---|---|
| Guard hook (fails closed) | writes outside an agent's writable paths; edits to code, config, rules, expectations, the judge, its own procedure or any reviewer's; force push, `reset --hard`, merges without `allowMerge`, `curl \| sh`, posting around the gates |
| Independent review | a builder's work graded by a different agent (config refuses self-review); the outcome judged by yet another tool-less model call |
| Grounded verdicts | a verdict whose quotes are not in the session's evidence is discarded, so the judge cannot invent success |
| Measured change + auto-revert | every self-improvement is one commit with a bet, compared 24 h before/after; worse → revert ordered automatically |
| Gates on every message | confidence threshold (below it: a draft for the owner), allowed channels, known tags, once-a-day keys |
| Claims | one owner per task / PR / thread, so two sessions never work the same thing |
| Holds | usage limit, refused credential, working hours, `maxSessions`, per-session timeout |
| STOP | `hq stop` halts every start and every message at once |

The guard is a guard rail, not a sandbox: an agent with a shell can still find a way around a pattern. Real safety comes from the layers together: least-privilege tokens per adapter, the gates, independent review, the STOP switch and your own review of what agents merge. See [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md). `npm test` and `npm run check:leaks` must pass.

## License

[MIT](LICENSE)
