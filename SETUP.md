# Setup

Written for two readers: a person following along, and an AI agent asked to "set up agent-hq". Each step has a command and a check. Stop at the first check that fails and fix it before going on.

**You need:** macOS or Linux (Windows: use WSL), Node.js 22.5 or newer, git. For real agents: the Claude Code CLI (or another CLI agent). Nothing else: there is no npm install.

## 1. Get it and try the demo (2 minutes)

```bash
git clone https://github.com/ken-ov/agent-hq && cd agent-hq
node -v                 # check: v22.5.0 or newer
npm run demo            # check: prints "board: http://127.0.0.1:4400"
```

Open http://127.0.0.1:4400. You see a sample team: asks, a bug, an alert, a mail, tasks, agents. The demo lives in `.demo/` and never touches your real config. Stop it with Ctrl-C.

## 2. Initialise your own install

```bash
npm run setup           # = bash scripts/setup.sh
```

It creates (and never overwrites):

| File | What | Commit it? |
|---|---|---|
| `hq.config.json` | owner, team, adapters, agents, gates | no (gitignored) |
| `.env` | tokens and the board password (generated) | **never** |
| `workspace/` | tasks, runs, lessons, redo, the SQLite store | no |
| `.claude/skills/` | links to `playbook/skills/*` | no |
| `.claude/settings.json` | the guard hook for sessions in this folder | no |

Check: `node bin/hq.mjs doctor` prints `ok` for node, config and guard hook. `FAIL` lines say what to do.

## 3. Describe your team (`hq.config.json`)

```jsonc
{
  "owner": { "name": "Your Name", "ids": { "slack": "U…", "linear": "<uuid>", "github": "your-login" } },
  "team": {
    "alice": { "name": "Alice", "role": "frontend", "ids": { "slack": "U…", "github": "alice" } }
  }
}
```

- `ids` are each service's own user id. They let the rules know who is "you" and who is a teammate.
  - Slack: profile → ⋮ → *Copy member ID*. Linear: Settings → Account → API, or `query { viewer { id } }`. GitHub: your login.
- Every option: [docs/configuration.md](docs/configuration.md).

Check: `node bin/hq.mjs who alice` prints Alice with her ids.

## 4. Connect services (one at a time)

Turn an adapter on in `hq.config.json` (`"enabled": true`), put its token in `.env`, then run `node bin/hq.mjs sync <adapter>`.

| Adapter | `.env` | Config | Token |
|---|---|---|---|
| `slack` | `SLACK_TOKEN` | `channels: ["#team"]` | Slack app → OAuth: `channels:history`, `channels:read`, `groups:history`, `users:read`, `chat:write`; install, invite the app to the channels |
| `linear` | `LINEAR_API_KEY` | `teamId` | Linear → Settings → Security & access → API keys |
| `github` | `GITHUB_TOKEN` | `repos: ["org/repo"]` | fine-grained token, Issues: read/write on those repos |
| `gmail` | `GMAIL_SCRIPT_URL`, `GMAIL_SCRIPT_KEY` | `queries` | [integrations/gmail-apps-script/README.md](integrations/gmail-apps-script/README.md) (5 min, no OAuth app) |
| `sentry` | `SENTRY_TOKEN` | `org`, `projects` | Sentry → Settings → Auth Tokens (`project:read`, `event:read`) |

Check after each: `node bin/hq.mjs sync <adapter>` shows counts and no `error`; `node bin/hq.mjs inbox` lists items.
Use the smallest scopes that work: the agents act with these tokens.

## 5. Choose the agents

The example config ships nine agents; `auditor`, `scout`, `manager`, `code-reviewer` and `release-train` start disabled.

| Agent | Kind | Runs when | Does |
|---|---|---|---|
| `triage` | builder | a new inbox item for `pm` / `ta` / `devops` | answers asks (through the gate), turns bugs into tasks, routes alerts |
| `developer` | builder | every 120 min, if its gate finds tasks | works open tasks, with evidence |
| `supervisor` | reviewer | builders have new runs; 12:30, 20:30 | grades runs, sends misses back, writes lessons |
| `auditor` | reviewer | from 13:00 on working days, until the day's audit is closed | rules on every row of `hq audit census` (each agent, marked tasks, redo items, owed jobs, findings, the disk); the audit cannot close with a row unjudged (off by default) |
| `scout` | builder | 14:00 | reads outside sources, writes proposals only |
| `manager` | manager | every 240 min | re-routes stuck work |
| `code-reviewer` | builder | hourly, when a PR waits for its review | checks the task's expectations, then a reverse review (off by default) |
| `release-train` | builder | 10:00, 16:00 | ships verified tasks, smoke check, watch (off by default) |
| `evolve` | builder | every 12 h, when the judge has open fixes | one measured playbook change; worse ones are reverted |

Each agent's procedure is `playbook/agents/<id>.md`. Edit it like any document.

Runner credentials: a service-run `claude -p` cannot use your terminal login. Put one of these in `.env`:
- `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, uses your subscription), or
- `ANTHROPIC_API_KEY`.

Another CLI agent instead of Claude Code: `"runner": { "type": "command", "command": ["codex", "exec", "-"] }` (the prompt arrives on stdin).

Check: `node bin/hq.mjs doctor` shows `ok runner …` and every agent's prompt.

## 6. Run it

```bash
node bin/hq.mjs run                  # dispatcher + board in the foreground (Ctrl-C to stop)
bash deploy/service.sh install       # or: always on from login (launchd on macOS, systemd --user on Linux)
bash deploy/service.sh logs
```

Check: the board's **Agents** tab shows each source `ok` within one sync interval (default 5 min), and the queue fills only when there is a reason.

Pause everything at any time: `node bin/hq.mjs stop` (resume: `node bin/hq.mjs resume`).

## 7. Open the board from anywhere (Cloudflare)

The board listens on `127.0.0.1` only. A Cloudflare Tunnel reaches it from outside without opening a port. `.env` must have `HQ_WEB_PASSWORD` (setup generated one); without it every remote request is refused.

```bash
brew install cloudflared              # Linux: see Cloudflare's downloads page
bash deploy/cloudflare/tunnel.sh quick                   # a temporary https://….trycloudflare.com URL, no account
bash deploy/cloudflare/tunnel.sh named hq.example.com    # your own hostname (Cloudflare account + zone)
bash deploy/cloudflare/tunnel.sh service                 # keep the named tunnel up from login
```

Check: the URL asks for a user (`admin`, or `web.user`) and the password from `.env`.
Stronger: add a **Cloudflare Access** application on that hostname (Zero Trust → Access → Applications) so only your team's email login reaches the password prompt.

## 8. Day to day

| You want | Do |
|---|---|
| see what needs you | the board's **Needs you** tab, or `hq brief` |
| add a task | create `workspace/tasks/KEY-1.md` from `playbook/templates/task.md` |
| send a draft the agent kept | answer it yourself, then **Done** on the board |
| teach the agents | `hq lesson "<what went wrong> -> <the check that prevents it>"` |
| send work back | `hq redo add --to developer "<what>"` |
| stop everything | `hq stop` |

(`hq` = `node bin/hq.mjs`; `npm link` puts `hq` on your PATH.)

## Troubleshooting

| Symptom | Cause → fix |
|---|---|
| `node:sqlite` not found | Node older than 22.5 → upgrade |
| `adapter slack skipped: missing SLACK_TOKEN` | token not in `.env` (next to `hq.config.json`) |
| `slack: channel #x not found` | invite the app to the channel, or give the channel id (`C0…`) |
| Sessions end with `Not logged in` | set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in `.env` |
| Board says *Remote access is off* | set `HQ_WEB_PASSWORD` in `.env`, restart |
| No agent ever starts | `hq status`: a usage limit, `workspace/STOP`, outside `hours`, or simply no reason (that is the point) |

## For an AI agent doing this setup

Follow the steps in order and run every **Check**. Do not invent ids or tokens: ask the human for each value in step 3 and 4. Never print or commit `.env`. When `doctor` is all `ok`, start with `node bin/hq.mjs run` in the foreground and report the board URL and the `doctor` output.
