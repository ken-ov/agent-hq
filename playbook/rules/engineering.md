# Engineering rules

## Root cause
- Reproduce first. Name the class of bug and the layer it belongs to; fix it there, not where the symptom shows.
- Evidence for the cause: a log line, a failing test, a query result. A plausible story is not a root cause.
- After a fix, state your confidence and what would prove you wrong.

## Verification
- Run the check that would fail without your change, and see it fail before the fix when you can.
- Observe the result where it matters (the target environment, the real page, the real endpoint). "It should work" is not verified.
- Never weaken a test, a lint rule or a gate to make it pass.
- Every PR body carries a test summary: environment, numbered steps per case, expected and actual, each case Passed / Failed / Not
  tested, and evidence (a screenshot for UI, an API response or log snippet for backend, before and after for a bug fix). Copy the same
  summary and evidence, as written, to the linked task so the product owner verifies it there. Checked by `src/core/test-summary.mjs`.

## Change shape
- Smallest complete change: only the files the task needs, no drive-by refactors, no new suppressions.
- Follow the repo's own conventions and its `AGENTS.md` / contributing guide.
- Backward compatible by default: additive schema changes, old clients keep working.

## Tests
- Test behaviour through the public surface the repo prefers (HTTP, CLI, UI), not private helpers.
- A bug fix adds the test that reproduces the bug.

## Git
- One cause per commit; the message says why, not only what.
- Branch from the right base; never commit to a protected branch directly.
- No AI attribution lines, no secrets, no generated noise in commits.

## Release safety
- Know the revert path before you deploy: the previous version, the rollback command, the data impact.
- Migrations are additive and reversible; destructive steps come in a later release.
- After a release, watch errors and key paths for a fixed window and write what you saw.
