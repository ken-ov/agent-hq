# Playbook

Everything the agents read lives here, in one place. Code never hard-codes a rule; it reads these files.

```
playbook/
├── expectations.md   the standard every agent works to and is graded against (E1–E6)
├── roles.md          who builds, who reviews, the redo loop, the quality bar per role
├── rules/            always-on rules (core.md is prepended to every agent prompt)
│   ├── core.md         run protocol, gates, safety floor
│   ├── workflow.md     ticket states and the Done gate (Done = live on prod), prepended after core.md
│   ├── engineering.md  root cause, verification, tests, git, release safety
│   └── messaging.md    how agents write to people
├── agents/           one procedure per agent id (the agent's prompt): triage, developer, supervisor, auditor, code-reviewer,
│                     release-train, evolve, scout, manager
├── judge.md          the outcome judge's prompt (protected: no agent can change how it is measured)
├── skills/           Claude Code skills any session can load (hq-cli, post-message)
└── templates/        file formats: task, run report, lesson
```

## How the engine uses it

When the dispatcher starts an agent it builds the prompt from, in order:

1. `rules/core.md`, then `rules/workflow.md`
2. `expectations.md`
3. `agents/<id>.md` (the `prompt` field of the agent in `hq.config.json`)
4. the reason the run started (new inbox items, a time slot, a cadence) and `hq brief --role <role>`

`roles.md`, `rules/engineering.md` and `rules/messaging.md` are read by the agents when their procedure says so; they are not prepended, to keep prompts small.

## Add an agent

1. Write `agents/<id>.md` with the sections **Purpose, Inputs, Steps, Output, Never** (copy an existing one).
2. Add it to `agents` in `hq.config.json`: `id`, `prompt`, `roles`, `kind` (`builder` or `reviewer`), when it runs (`every`, `at`, `hours`) and `reviewedBy`.
3. A builder must name a reviewer that is a different agent. `hq doctor` refuses a builder that reviews itself.

## Add a rule

- A rule every agent needs on every run → `rules/core.md` (keep it short: it costs tokens on every run).
- A rule for one kind of work → the matching file in `rules/`, and one line in the agents that need it ("read rules/x.md before …").
- A rule seen broken twice is not finished as prose: add a machine check (a test, a guard pattern in `hq.config.json`, a hook). See `roles.md` → Learning.

## Add a skill

Create `skills/<name>/SKILL.md` with `name` and `description` front matter. `hq init` links `playbook/skills/*` into `.claude/skills/` so Claude Code sessions in this repo find them.
