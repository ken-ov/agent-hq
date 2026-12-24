# Architecture

## Principles

1. **Decide without a model, act with one.** Syncing, inbox rules, queueing and gating are plain code. A model session starts only when a rule names a reason. Most ticks cost nothing.
2. **One store, many readers.** Agents read `hq brief` / `hq show` from SQLite instead of calling five APIs each run: faster, cheaper, and every agent sees the same picture.
3. **Ports and adapters.** The core (`src/core/`) knows normalized records and two contracts (adapter, runner). Vendors live only in `src/adapters/` and `src/runners/`.
4. **Fences outside the agent.** The guard hook, the gates and the reviewer are code or other agents. An agent cannot edit the files that fence it (they are protected paths).
5. **Never play and referee at once.** A builder's work is graded by a different agent; config validation enforces it. Its outcome is judged by yet another model call that reads what the session did, not what it says it did.
6. **Plain files for humans.** Tasks, run reports, lessons and redo items are Markdown in `workspace/`, editable by hand.

## Layers

```
bin/hq.mjs  (CLI)                       src/web/  (board)
      │                                        │
      ▼                                        ▼
┌──────────────────────── src/core ─────────────────────────┐
│ config · store · sink · inbox · dispatcher · gates ·      │
│ guard · board · brief · workspace                         │
└──────────────┬───────────────────────────────┬────────────┘
               │ adapter contract              │ runner contract
               ▼                               ▼
     src/adapters/{chat,tracker,mail,alerts}   src/runners/{claude-code,command}
```

Dependencies point inward: adapters and runners import `base.mjs` and the store helpers, the core never imports a vendor module except through the registries (`src/adapters/index.mjs`, `src/runners/index.mjs`).

## Data model (`workspace/state/hq.db`)

| Table | Holds | Written by |
|---|---|---|
| `people`, `messages`, `issues`, `comments`, `alerts` | normalized outside data | adapters (through `sink`) |
| `search` (FTS5) | text of all the above | `sink` |
| `items` | what needs someone (ask, bug, comment, triage, alert, mail) | inbox rules, gates, the board |
| `jobs` | queued / running / done agent work, why, tokens, and the runner's trace | dispatcher |
| `runs` | one row per agent run (+ the Markdown file) | `hq log`, dispatcher |
| `claims` | who works on which key until when | `hq claim` |
| `sources` | last sync, last error, failures in a row per adapter | dispatcher, `hq sync` |
| `sent` | daily dedupe keys of posted messages | gates |
| `posted_messages` | which agent sent each message, for `hq edit` | gates |
| `outcomes` | one verdict per judged session (outcome, worth, cause, fix, evidence, grounded) | the outcome judge |
| `kv` | cursors, slot marks, the usage-limit reset | everyone |

## A tick

```
tick()
 ├─ STOP?  -> return
 ├─ sync adapters due (in parallel, each isolated; failure -> sources.fails++)
 ├─ derive inbox  (open new items, resolve items whose rule stopped firing)
 ├─ plan: for each enabled agent without a queued/running job
 │        reasonFor(agent) -> redo | new items | runs to review | slot | cadence(+gate)
 │        -> INSERT job (or an 'idle' job when the gate says no work)
 └─ start: while sessions < maxSessions and no usage limit
          job in hours -> composePrompt -> runner.start(HQ_AGENT=id) -> on exit:
             limit in output -> kv limit:until, job back to queue
             credential refused -> kv auth:until, every start held 30 min (hq resume lifts it)
             else job done + trace stored; no `hq log` from the agent -> the dispatcher logs what it saw
 └─ judge (every judge.everyMin, beside the agents): finished sessions -> runner.ask -> outcomes
```

## Trust boundaries

| Boundary | Control |
|---|---|
| Agent → files / shell | `src/core/guard.mjs` (PreToolUse hook, fails closed); writable globs, protected paths, deny patterns |
| Session → git commit | `src/core/commit-guard.mjs` (Pre/PostToolUse + SessionEnd hook, fails open): records which session edited which file (Edit/Write, and a Bash before/after snapshot) and refuses a commit that takes another live session's uncommitted edits; `HQ_COMMIT_SHARED=ok` overrides once the staged content is only yours |
| Agent → people | `hq reply` / `hq post` / `hq edit` (own messages only) gates; STOP; allowed channels; known tags; confidence → draft |
| Browser → board | loopback without proxy headers is trusted; anything else needs Basic auth; POST same-origin only |
| Internet → board | Cloudflare Tunnel (no open port); optionally Cloudflare Access |
| Secrets | `.env` only; runner credentials passed to sessions, never stored or shown |
