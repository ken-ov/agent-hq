---
name: hq-cli
description: Use when working in an agent-hq workspace and you need team context (chat asks, tracker issues, alerts, mail), want to claim a task, reply through the gate, or log a run. Teaches the `hq` CLI.
---

# hq CLI

The local store (`workspace/state/hq.db`) already holds chat, tracker, alert and mail context. Read it with `hq` instead of calling vendor APIs.

## Read
| Command | What |
|---|---|
| `hq brief [--role pm\|dev\|devops\|ta]` | Open items, tasks, claims, redo items for a role. Start here. |
| `hq inbox [--json]` | Open items only. |
| `hq show <item>` | One item with full context (thread, issue + comments, alert). |
| `hq search <words>` | Full-text search over everything synced. |
| `hq who <name>` | A person's ids per adapter (use the id to tag). |
| `hq status` | Source health, job queue, claims, last runs. |

## Work
| Command | What |
|---|---|
| `hq claim <KEY> --what "..."` | Take ownership. Refused = someone else holds it. |
| `hq release <KEY>` | Give it back when done. |
| `hq reply <item> --confidence 0.9 -` | Answer (text on stdin). Posts only above the confidence threshold and in an allowed channel; otherwise a draft for the owner. |
| `hq post --channel <name> [--thread <id>] [--key <k>] -` | Post through the gate (see the post-message skill). |
| `hq edit <channel>:<ts> -` | Correct a message you sent (the id `hq post` / `hq reply` printed). |
| `hq done <item> [--note "..."]` / `hq dismiss <item> --note "..."` | Close an item. |
| `hq lesson "<text>"` | Record a lesson. |
| `hq redo add --to <agent> "<what>"` / `hq redo close R-<n>` | Send work back to an agent / close it after re-grading. |
| `hq log --agent <id> --result done\|partial\|idle\|failed --summary "..." -` | End a run (body ≤ 30 lines on stdin). |

## Admin
`hq init` · `hq demo` · `hq sync [adapter...]` · `hq run` (dispatcher + board) · `hq web` · `hq doctor`

## Rules
- `workspace/STOP` exists → do nothing.
- Never post to chat except through `hq reply` / `hq post` / `hq edit`.
- Claim before you work; release after.
