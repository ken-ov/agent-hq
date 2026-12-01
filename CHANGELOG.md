# Changelog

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
