# Contributing

Thanks for helping. agent-hq aims to stay small, dependency-free and easy to run.

## Before you open a pull request

1. `npm test` passes (add a test for every behaviour you add or fix).
2. `npm run check:leaks` passes: no tokens, emails, real ids or hostnames. Run `npm run prepare` once in your clone (`npm install` does it too): it turns on a pre-push hook that refuses a push whose commits hold a leak, also one that a later commit removed.
3. `npm run demo` still shows every board tab.
4. The PR says what changed, why, and how you checked it.

## Good first contributions

- A new adapter (Discord, Jira, PagerDuty, Microsoft Teams, GitLab): see [docs/adapters.md](docs/adapters.md).
- A new runner for another CLI agent: see `src/runners/`.
- A new inbox rule with its test (`src/core/inbox.mjs`).
- Playbook improvements: clearer procedures, better rules (`playbook/`).

## Style

See [AGENTS.md](AGENTS.md) (it applies to humans too): zero dependencies, vendor-free core, fail closed, one cause per commit.

## Reporting a security issue

Please do not open a public issue: see [SECURITY.md](SECURITY.md).
