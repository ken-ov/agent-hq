---
name: post-message
description: Use whenever you need to send a chat message or thread reply for the team. Posts only through the `hq post` / `hq reply` gate, never a vendor API or MCP tool directly.
---

# Post a message

## Which command
- Answering an inbox item → `hq reply <item> --confidence <0..1> -`.
- Anything else (a result, a task created, a release note) → `hq post --channel <name> [--thread <id>] [--key <dedupe-key>] -`.
- A message you sent is wrong → `hq edit <channel>:<ts> -` with the id the send printed, not a second message. Only your own messages.

Text always comes on stdin:

```bash
printf '%s' "Fixed in <PR url>: <one-line result>." | hq post --channel '#team-channel' --thread 1700000000.000100 -
```

## What the gate does
- `workspace/STOP` present → nothing is sent.
- The channel must be in the config's allowed channels; private messages go only to the owner.
- Mentions must be people from the config team (`hq who <name>` gives the id).
- `--key` already used today → refused (no duplicate reminders).
- `hq reply` below `reply.minConfidence` → kept as a draft on the board for the owner.

A refusal is an answer: do not work around it with another tool.

## Before you send
Read `playbook/rules/messaging.md`: result first, 1–3 lines, no plans, no echo, tag by id.
