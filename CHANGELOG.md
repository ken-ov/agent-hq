# Changelog

## Unreleased

- Task sessions take the backlog once no todo task is due: ordered by project (started and prioritised first), then milestone, then issue priority (`src/core/backlog.mjs`, fed by the issue's optional `plan`, filled by the Linear adapter). Blocked issues, parents with open sub-issues, and paused projects wait; a milestone is an order, not a gate; a todo task of a low project waits in the same order unless it is urgent or high itself. A task left in `doing` with no PR, no blocker and no edit for `repeatMin` is resumed before any new task; nothing starts while `backlogWip` (3) tasks are in work. Issues synced before this version have no `plan` until they change: `DELETE FROM kv WHERE name = 'linear:since'` reads them again.
- Guard: `allowMerge: "release"` lets an agent merge release-please PRs ("chore(<branch>): release x.y.z", version files only, CI green, a version above the latest tag, named by full URL) and nothing else. In a repo that deploys on a release, a merge into the branch is not live until that PR lands; release PRs sat open for weeks while only the owner could merge them.
- Task sessions (opt-in per agent, `taskSessions: true` or `{ max, repeatMin }`): one coding slot per cadence run left most todo tasks waiting behind the first. Each todo task of the agent that is not stuck and that nobody claims now gets its own session (job `todo <KEY>`), a task never started first, at most `max` at once, beside the agent's own run and outside `runner.maxSessions`. A task session claims as `<agent>@<KEY>` (`HQ_TASK`), writes its own run file and run row (`runs.task`), and its end drops only its own claims. It must build the task or write `stuck:` in the task file.
- Stuck tasks are decided, not left: a task session that hits a question decides it at once when it is confident and the answer is clear (duplicate closed, or the safe reversible default built and recorded as "decided by <agent>"). A task whose `stuck:` line is older than 7 days (`stuck-since` clock; rewriting the line does not restart it, a `parked:` line stops it) goes first into the task sessions as an UNSTICK run that must end with it decided: duplicate, own decision, split, or parked.
- Twins (`src/core/twins.mjs`): when a task is stuck, started or done issues whose title says the same thing are shown to its session and marked in the audit census until the task file names them. No model, title words weighted by how rare they are.
- Audit census: "no session has written a line for N days" counts from the later of the task file and the issue's last state change in the tracker (`issues.moved_at`, set by the sync when the state differs), so an issue moved into Todo today is not marked for its weeks in the backlog.
- Auditor: a new reviewer agent audits every agent, the supervisor and the manager included, and the work nobody ran. `hq audit census` (no model) lists what it must rule on: each agent with its 7-day run counts, each open task of the owner with a mark (no task file, no line written for 7 days, a stale stuck line, done here and open in the tracker), every other open task in one cover row, open redo items, jobs owed for 6 h, each Needs-attention finding, and the host under 10 GB of free disk. `hq audit close` refuses while a row has no verdict, a verdict has no evidence or a miss has no action, and `hq log --agent auditor --result done` is refused until it passes. Off by default in the example config (`every` + the `hq audit due` gate, Opus, max effort).
- Tracker: an issue closed as a duplicate (state type `duplicate`) is no longer read as open by the audit census.
- Board: a bar on every view while a usage limit or refused credential stops all starts; posts waiting for the owner's send are listed under Needs you; a session that ends flashes its row, agent card and the Sessions tab (a still outline under reduced motion); an item action that was not saved shows why on the row; clearer button, status and tab labels.
- Dispatcher: a job that cannot start fails alone instead of blocking the queue; a second dispatcher (`hq tick` beside `hq run`) no longer requeues and reruns live sessions, and the session cap is store-wide; a usage limit or refused credential is read in a session's last words only; an ended session's claims are released; redo retries double their wait (30 min to a day, shown under Needs attention); missed slots owe the newest one only; a failing inbox rule no longer stops the agents.
- Answered judge: a model answer that is not a verdict is stored with the conversation hash and the item stays open; it was sent to the model again every pass (every 5 min) for as long as the item stayed open.
- Concurrency: `hq claim` decides in one statement (two sessions claiming at the same moment could both be told yes), a keyed post reserves its day key before sending (two could both go out) and frees it when the send fails, and store transactions begin IMMEDIATE.
- Stakeholder watch: `stakeholders[]` (name, ids, channel) watches the issue keys named in the stakeholder's channel. A watched issue with no owner, or untouched `staleHours`, is an inbox item. No thread reply, daily status post or batch hour: a person writes those. Every post to a channel in `reply.approvalChannels` waits in the outbox for the owner's send, the same as the release schedule.
- Team activity: a task note (`teamActivity.notesDir/<KEY>.md` with `blocker:`, `owner:`, `next:`, `updated:`) names a started task's blocker while it is newer than the issue's last update and younger than `teamActivity.noteDays` (7), so a stuck task leaves the list only with a written blocker, owner and next step.
- Team activity: `hq team` and a brief section show, per teammate in config `team`, the newest message or tracker comment with its age in working hours (`teamActivity.workDays`, `utcOffsetMinutes`), SILENT past `silentHours`, open tasks with their blocker, and started tasks idle past the limit with no blocker named.
- Guard: `guard.prodHosts` refuses curl/wget/httpie/inline-fetch write calls (POST/PUT/PATCH/DELETE, a body, a form, an upload) to production hosts; on production a check is GET only. `allowProdWrite` on an agent lifts it.
- Linear: `adapters.linear.projects` makes every created issue name an open project (by name or id); an unknown, closed or shared name is refused with the nearest names.
- Inbox rules hand over every guess, not only chat replies: an untagged direct message, a follow-up to an unanswered tag, an answer the owner gave to someone else in the thread, a team post with no bug word, an untagged comment on an issue the owner filed or wrote on, and mail from an address that only reads automatic (no-reply, notifications@) are `unsure` items the answered judge reads. A comment that mentions the owner (`@handle` or a profile link) is now an item on any issue.
- Sessions in the store: every job is a session row from the queue on (`in-queue`, `pending`, `in-process`, `done`, `stuck`, `failed`, `killed`) with its prompt, linked tasks and condensed conversation. The board gets a Sessions page (search, status filter, sort, newest first) and a drawer; open tasks list their sessions.

## 0.2.0 (2026-12-01)

- Outcome judge: a separate, tool-less model call grades every finished session (moved / partial / no-op / harm, worth it, cause, one fix); quotes must be in the evidence or the verdict is not counted. `hq judge`, `hq effect`.
- Runner traces: the Claude Code runner streams `stream-json` and records commands, edits, tokens and last words per session.
- Board: Overview with pipeline, Shipped timeline, Agent health, Agents flow, Effectiveness; heartbeat with Live / Stale.
- A missing or refused runner credential holds every start and shows on the board; `hq resume` lifts it.
- The guard policy and its Claude Code hook are one file: `src/core/guard.mjs` (the `hooks/` folder is gone; run `hq init` again to refresh `.claude/settings.json`).
- `hq status` lists what needs attention; a clear message when the board port is in use.
- Self-improvement: the `evolve` agent turns the judge's costliest fix into one measured playbook change; a change measured worse gets an automatic revert order (`hq evolve`). The guard keeps every agent off its own procedure, every reviewer's, and the judge.
- New playbook agents: `code-reviewer` (task expectations + reverse review + blind spots) and `release-train` (verified-only, smoke, watch, rollback).

## 0.1.0 (2026-12-01)

First public release.

- Local store (SQLite + FTS) with adapters: Slack, Linear, GitHub Issues, Gmail (Apps Script), Sentry, Demo.
- Inbox rules: ask, bug, comment, triage, alert, mail; self-resolving.
- No-model dispatcher: reasons (redo, inbox, review, slot, cadence + gate), job queue, max sessions, working hours, usage-limit pause.
- Runners: Claude Code (headless, guard passed with `--settings`), any stdin CLI agent.
- Guard hook (PreToolUse): writable paths, protected files, deny patterns, fail closed.
- Gates: `hq reply` (confidence → draft), `hq post` (allowed channels, known tags, daily dedupe), STOP.
- Claims, redo queue, lessons, run reports.
- Realtime web board (Needs you, Tasks, Agents, Activity), light/dark; Cloudflare Tunnel scripts; launchd/systemd service.
- Playbook: expectations, roles, rules, five agent procedures, two skills, templates.
