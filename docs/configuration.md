# Configuration

Two files next to each other (the install folder, or `HQ_HOME`):

- `hq.config.json`: everything that differs between teams. Defaults fill what you leave out (`src/core/config.mjs` → `DEFAULTS`). Validated at load; an invalid file stops with the list of errors.
- `.env`: secrets only (see `.env.example`). Values from the real environment win over the file.

Environment overrides: `HQ_HOME` (install folder), `HQ_CONFIG` (config path), `HQ_WORKSPACE` (workspace folder), `HQ_DB` (store path), `HQ_WEB_PORT`, `HQ_WEB_HOST`.

## Reference

```jsonc
{
  "owner": {                               // the person the agents work for
    "name": "Your Name",
    "ids": { "slack": "U…", "linear": "<uuid>", "github": "login" }   // one id per adapter id
  },
  "team": {                                // people agents may recognise and tag; key = short name for `hq who`
    "alice": { "name": "Alice", "role": "frontend", "ids": { "slack": "U…" } }
  },
  "teamActivity": {                        // `hq team` and the brief's Team activity section
    "silentHours": 24,                     // working hours with no message or comment before a teammate shows SILENT
    "workDays": [1, 2, 3, 4, 5],           // 0 = Sunday; other days do not age evidence or tasks
    "utcOffsetMinutes": 0,                 // the team's clock, e.g. 420 for UTC+7
    "notesDir": "workspace/task-notes",    // optional: <KEY>.md notes (blocker:, owner:, next:, updated:) name a started task's blocker
    "noteDays": 7                          // a note counts while newer than the issue update and younger than this
  },
  "adapters": {                            // see docs/adapters.md; "enabled" + the adapter's own options
    "slack":  { "enabled": true, "channels": ["#team", "C00000000"], "lookbackDays": 14 },
    "linear": { "enabled": true, "teamId": "<uuid>", "firstSyncDays": 30,
                "projects": [{ "name": "Web", "id": "<uuid>", "state": "started" }] },  // optional: set = every created issue names an open one
    "github": { "enabled": true, "repos": ["org/repo"] },
    "gmail":  { "enabled": true, "queries": ["in:inbox is:unread newer_than:3d"] },
    "sentry": { "enabled": true, "org": "org", "projects": ["web"], "baseUrl": "https://sentry.io" },
    "demo":   { "enabled": false }
  },
  "runner": {
    "type": "claude-code",                 // or "command"
    "model": "sonnet",                     // default model; an agent may set its own
    "maxSessions": 2,                      // sessions at once, all agents together
    "bashMaxOutput": 12000,                // a session's Bash output is cut here: every output is re-read on later turns
    "timeoutMin": 60,                      // a session is killed after this
    "args": ["--permission-mode", "acceptEdits"],   // extra CLI flags (claude-code)
    "tools": ["Bash", "Read", "Edit", "Write", "Agent", "Skill", "ToolSearch"],   // (claude-code, optional) built-in tools a session starts with; default: the list in src/runners/claude-code.mjs; false = all
    "nameOnlySkills": ["caveman"],         // (claude-code, optional) skills a session lists by name only, without the description; still loaded when called by name. Default: none
    "command": ["codex", "exec", "-"],     // (command runner) argv; prompt on stdin; {agent} {model} replaced
    "askCommand": ["codex", "exec", "-"]   // (command runner, optional) one tool-less call for the outcome judge
  },
  "judge": {                               // the outcome judge (src/core/judge.mjs, prompt playbook/judge.md)
    "enabled": true,
    "model": "sonnet",                     // the judge's model; a different, cheaper one than the agents is fine
    "everyMin": 30,                        // the dispatcher starts a judge pass at most this often
    "max": 8,                              // sessions per pass
    "hours": 48                            // only sessions that ended in this window
  },
  "dispatcher": { "tickSeconds": 30, "syncEveryMin": 5 },
  "agents": [
    {
      "id": "triage",                      // kebab-case; prompt defaults to playbook/agents/<id>.md
      "kind": "builder",                   // builder | reviewer | manager
      "describe": "PM / TA assistant",     // one line shown on the board and given to the outcome judge
      "stage": "triage",                   // flow view column: manage|intake|triage|find|build|review|release|evolve (default from kind/roles)
      "prompt": "playbook/agents/triage.md",
      "roles": ["pm", "ta", "devops"],     // inbox roles that wake it: pm (asks, comments, triage, mail), ta (bugs), devops (alerts)
      "every": 120,                        // cadence in minutes (optional)
      "gate": "{hq} brief | grep -q '## Tasks'",  // no-model check for cadence runs: exit 0 = work ({hq} = this CLI)
      "at": ["09:00", "15:00"],            // local time slots, once a day each (optional)
      "hours": "8-20",                     // only start inside these local hours ("22-6" wraps midnight)
      "reviewedBy": "supervisor",          // a different agent with kind "reviewer"; self-review is refused
      "reviewBatch": 5,                    // (a reviewer) start when this many builder runs wait ...
      "reviewHoldMin": 180,                // ... or when the oldest has waited this long: one session per batch
      "taskSessions": { "max": 2, "repeatMin": 240 }, // (a builder) each todo task of this agent that nobody works gets a session of its own, `max` at once,
                                           // beside the agent's own run and outside runner.maxSessions; a task waits repeatMin after its session. Off by default.
                                           // a task with an `ask:` line (a teammate waits on it) has slots of its own: `askMax` (2) beside `max`, again after
                                           // `askRepeatMin` (60); askMax 0 = it shares `max`, first in line.
                                           // a task stuck for 7 days (its `stuck:` line; a `parked:` line stops the clock) goes first, as a run that must decide it.
                                           // a task with a `live:` line and a `stuck:` line gets a session that closes it; "stuck: waits for <KEY>" ends when <KEY> closes, and a `parked:` line that names <KEY> is looked at again then.
                                           // a task with `watch-until: <ISO time>` in the future (a post-deploy watch) gets no session before it ends.
                                           // no todo task due -> tasks whose issue is in the tracker's backlog, by project priority, then milestone, then
                                           // issue priority, while fewer than `backlogWip` (3; 0 = never) of its tasks are in work;
                                           // a todo task of a low project waits there too. A `doing` task with no PR and no blocker gets a session back
                                           // `resumeMin` (10) after its last one, before any new task; after `resumeTries` (4) sessions its run must split it.
      "teamNotes": { "fromHour": 9 },      // once per working day, while teammates' started tasks sit idle with no blocker named,
                                           // start with reason "team-notes KEY,..." to refresh their notes (teamActivity.notesDir)
      "model": "haiku",                    // overrides runner.model
      "timeoutMin": 30,
      "cwd": "../my-repo",                 // folder the session starts in (relative to the install)
      "writable": ["../my-repo/**"],       // extra paths it may write (guard)
      "deny": [{ "pattern": "terraform\\s+apply", "why": "infra changes need the owner" }],
      "allowMerge": false,                 // permit `gh pr merge`; "release" = only release-please PRs (version files, CI green), so a
                                           // repo that deploys on a release is not left with merged-but-unreleased code
      "allowProdWrite": false,             // permit write calls to guard.prodHosts
      "enabled": true
    }
  ],
  "reply": {
    "minConfidence": 0.85,                 // below: hq reply keeps a draft for the owner
    "allowedChannels": ["#team"],          // the only channels hq reply / hq post may write to
    "alertChannels": [],                    // alert channels: an agent's thread verdict there is never held by slack-review-required
    "directChannels": [],                   // the team's own channels: an agent's post there is never held by slack-review-required and goes out at once
    "ownerOnlyChannels": [],                // a stakeholder's channel: only the owner's own session posts there; an agent is refused, nothing is drafted
    "reviewDigest": { "everyMin": 180, "hours": "8-18", "workDays": [1,2,3,4,5], "channel": "#team", "issueUrl": "https://linear.app/<workspace>/issue/" } // optional: review:<KEY> posts queue and go out as ONE list, at most every everyMin; one line per ping, links hidden in their labels (issueUrl links the key)
  },
  "guard": {
    "writable": ["workspace/**"],          // every agent may write here
    "protected": [],                       // added to the built-in list (config, .env, src, bin, rules, the judge prompt)
    "deny": [],                            // extra { pattern, why } shell rules for every agent
    "prodHosts": {                         // optional: curl/wget/httpie/inline-fetch writes to these hosts are refused (GET only on prod)
      "hosts": ["example.com", "*.example.com"],
      "nonProd": "^(rc|dev|staging)$|-(rc|dev|staging)$"   // a DNS label that marks a host as not production
    }
  },
  "web": { "port": 4400, "user": "admin" } // password: HQ_WEB_PASSWORD in .env
}
```

## Why an agent runs (in order)

1. It has an open redo item (at most every 30 min).
2. A new inbox item has one of its `roles`.
3. It is a reviewer and an agent it reviews logged a non-idle run.
4. A slot in `at` is due today.
5. Its `every` cadence elapsed and its `gate` (if any) exits 0. A failing gate records an `idle` job: no model starts.

It still waits in the queue while outside `hours`, while a usage limit holds, or while `maxSessions` are busy.

## What a session starts with

The prompt holds everything a session would otherwise read with its first tool calls: `playbook/rules/core.md`, `playbook/expectations.md`, the agent's procedure, why it runs, the brief, and the full thread of up to four inbox items (for its roles) that changed since its previous job. A note at the top tells the session not to read them again and to end with one `hq log` call. Every tool call re-reads the whole context, so an opening read costs a turn each time; on a live install the opening and closing turns were 15-25% of all agent tokens.

## The outcome judge

Every finished model session (not idle gate checks) gets one verdict from a separate, tool-less model call: `moved | partial | noop | harm`, `worth` true/false, a cause, and one fix. Input = a dossier: why it started, minutes, tokens, the agent's own run report (a claim) and the runner's trace (state-changing commands, edited files, last words). Every quote the verdict cites must be in the dossier, else the verdict is kept as ungrounded and not counted. A call that fails for an outside reason (usage limit, network) is retried on the next pass.

`hq judge --dry` prints the next dossier without calling a model. `hq effect` prints the numbers; the board's Effectiveness tab shows them. The Claude Code runner supports the judge out of the box; the command runner needs `askCommand`.

## doneGate (optional)

`"doneGate": { "owner": "<github org>", "stateIds": ["<tracker Done state id>"], "prodBranches": { "<repo>": "main" } }` turns on the
Done gate (`src/core/done-gate.mjs`): a tracker move to Done (MCP `update_issue` or a shell `issueUpdate` mutation) is refused while a
merged PR of the ticket sits on a non-prod branch of a listed repo with no prod-branch twin or merge carrying it. A change meant for
staging alone closes once `workspace/tasks/<KEY>.md` has `rc-only: <why>`. Off when absent. With it on, the merged production PRs are
also read every 30 minutes (`gh`), and a task left open a day after its own merged gets a session that closes it (`taskSessions`).
