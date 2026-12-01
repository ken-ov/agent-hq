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
  "adapters": {                            // see docs/adapters.md; "enabled" + the adapter's own options
    "slack":  { "enabled": true, "channels": ["#team", "C00000000"], "lookbackDays": 14 },
    "linear": { "enabled": true, "teamId": "<uuid>", "firstSyncDays": 30 },
    "github": { "enabled": true, "repos": ["org/repo"] },
    "gmail":  { "enabled": true, "queries": ["in:inbox is:unread newer_than:3d"] },
    "sentry": { "enabled": true, "org": "org", "projects": ["web"], "baseUrl": "https://sentry.io" },
    "demo":   { "enabled": false }
  },
  "runner": {
    "type": "claude-code",                 // or "command"
    "model": "sonnet",                     // default model; an agent may set its own
    "maxSessions": 2,                      // sessions at once, all agents together
    "timeoutMin": 60,                      // a session is killed after this
    "args": ["--permission-mode", "acceptEdits"],   // extra CLI flags (claude-code)
    "command": ["codex", "exec", "-"]      // (command runner) argv; prompt on stdin; {agent} {model} replaced
  },
  "dispatcher": { "tickSeconds": 30, "syncEveryMin": 5 },
  "agents": [
    {
      "id": "triage",                      // kebab-case; prompt defaults to playbook/agents/<id>.md
      "kind": "builder",                   // builder | reviewer | manager
      "prompt": "playbook/agents/triage.md",
      "roles": ["pm", "ta", "devops"],     // inbox roles that wake it: pm (asks, comments, triage, mail), ta (bugs), devops (alerts)
      "every": 120,                        // cadence in minutes (optional)
      "gate": "{hq} brief | grep -q '## Tasks'",  // no-model check for cadence runs: exit 0 = work ({hq} = this CLI)
      "at": ["09:00", "15:00"],            // local time slots, once a day each (optional)
      "hours": "8-20",                     // only start inside these local hours ("22-6" wraps midnight)
      "reviewedBy": "supervisor",          // a different agent with kind "reviewer"; self-review is refused
      "model": "haiku",                    // overrides runner.model
      "timeoutMin": 30,
      "cwd": "../my-repo",                 // folder the session starts in (relative to the install)
      "writable": ["../my-repo/**"],       // extra paths it may write (guard)
      "deny": [{ "pattern": "terraform\\s+apply", "why": "infra changes need the owner" }],
      "allowMerge": false,                 // permit `gh pr merge`
      "enabled": true
    }
  ],
  "reply": {
    "minConfidence": 0.85,                 // below: hq reply keeps a draft for the owner
    "allowedChannels": ["#team"]           // the only channels hq reply / hq post may write to
  },
  "guard": {
    "writable": ["workspace/**"],          // every agent may write here
    "protected": [],                       // added to the built-in list (config, .env, hooks, src, bin, rules)
    "deny": []                             // extra { pattern, why } shell rules for every agent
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
