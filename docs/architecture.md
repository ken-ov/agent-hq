# Architecture

## Principles

1. **Decide without a model, act with one.** Syncing, inbox rules, queueing and gating are plain code. A model session starts only when a rule names a reason. Most ticks cost nothing.
2. **One store, many readers.** Agents read `hq brief` / `hq show` from SQLite instead of calling five APIs each run: faster, cheaper, and every agent sees the same picture.
3. **Ports and adapters.** The core (`src/core/`) knows normalized records and two contracts (adapter, runner). Vendors live only in `src/adapters/` and `src/runners/`.
4. **Fences outside the agent.** The guard hook, the gates and the reviewer are code or other agents. An agent cannot edit the files that fence it (they are protected paths).
5. **Never play and referee at once.** A builder's work is graded by a different agent; config validation enforces it.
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
| `jobs` | queued / running / done agent work and why | dispatcher |
| `runs` | one row per agent run (+ the Markdown file) | `hq log`, dispatcher |
| `claims` | who works on which key until when | `hq claim` |
| `sources` | last sync, last error, failures in a row per adapter | dispatcher, `hq sync` |
| `sent` | daily dedupe keys of posted messages | gates |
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
             else job done; no `hq log` from the agent -> the dispatcher logs what it saw
```

## Trust boundaries

| Boundary | Control |
|---|---|
| Agent → files / shell | `hooks/guard.mjs` (PreToolUse, fails closed); writable globs, protected paths, deny patterns |
| Agent → people | `hq reply` / `hq post` gates; STOP; allowed channels; known tags; confidence → draft |
| Browser → board | loopback without proxy headers is trusted; anything else needs Basic auth; POST same-origin only |
| Internet → board | Cloudflare Tunnel (no open port); optionally Cloudflare Access |
| Secrets | `.env` only; runner credentials passed to sessions, never stored or shown |
