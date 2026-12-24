# AGENTS.md

Instructions for AI coding agents (Claude Code, Codex, Cursor…) working **on this repository's code**.
(To *use* agent-hq, read [SETUP.md](SETUP.md). The prompts of the agents agent-hq runs live in `playbook/`.)

## Commands

```bash
npm test                 # node:test, no dependencies, must stay green
npm run check:leaks      # fail-closed secret / PII scan of every tracked file
npm run demo             # manual check: http://127.0.0.1:4400
node bin/hq.mjs doctor
```

## Rules

- **Zero runtime dependencies.** Node 22.5+ built-ins only (`node:sqlite`, `node:test`, `fetch`). A new dependency needs a strong reason in the PR.
- **The core names no vendor.** `src/core/` never imports from `src/adapters/<x>` or `src/runners/<x>` directly, and never contains a service name, host, person or id. Vendor code goes in an adapter or a runner.
- **No personal or company data anywhere**: names, emails, ids, hosts, ticket keys. Use `example.com`, `U00000000`, `your-org`. `npm run check:leaks` must pass; `.githooks/pre-push` (on after `npm install`) runs it on the commits of every push.
- **A bug fix starts with a failing test** in `test/`, then the fix.
- **Small modules with a header comment** saying what the module is for and the rules it enforces. Keep functions short; no dead code; no comments that restate the code.
- **Fail closed** in anything that guards (guard, gates, web auth): on error, refuse.
- Sequential `await` only when calls depend on each other or a rate limit requires it; say which in a comment.
- Commits: one cause per commit, imperative subject, no AI attribution lines.

## Map

`bin/hq.mjs` CLI · `src/core/` engine · `src/adapters/` services · `src/runners/` agent runners · `src/web/` board · `playbook/` agent content · `docs/` · `test/`.
