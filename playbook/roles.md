# Roles

## Structure

- **Builders do the work** (e.g. `developer`, `triage`, `scout`).
- **An independent reviewer checks it** (`supervisor`). It grades each builder run against the bar of the role the run played and against `expectations.md`.
- **Never player and referee at once.** The reviewer of a builder is always a different agent. A review session only grades; it never fixes what it grades. `hq doctor` checks this in the config.
- **The manager coordinates.** It reads `hq status`, re-routes stuck work and proposes system changes. It builds nothing and grades nothing; the owner checks it.

## The redo loop

1. A miss becomes an item in `workspace/redo.md` (`hq redo add --to <agent> "<what>"`).
2. The owning agent does its redo items first on its next run.
3. The reviewer re-grades it.
4. **Capped:** after 3 rounds, or when the same failure repeats, the item goes to the owner with what was tried. "Until perfect" never means an endless loop.

## Learning

- Each miss or owner correction becomes one line in `workspace/lessons.md` (`hq lesson "..."`).
- A lesson seen a second time must become a **machine check**: a test, a guard pattern, a hook, a lint rule, a smoke scenario. A sentence in a prompt does not count.
- Weekly: turn lessons into checks, review the metrics, keep or revert last week's changes.

## Quality bar per role

**Developer**
- Root cause named, fixed at the right layer, backed by evidence (a log line, a repro, a row).
- Small, complete change: only the files the task needs, tests where the repo requires them, no new suppressions.
- Checks observed on the target environment, not assumed.
- PR body short, one line of evidence per check, task status matches the evidence.

**Release manager**
- Every eligible change is in the release; nothing held or dependent is.
- Each shipped change is watched after release (errors, smoke checks); findings go to the author the same day.

**Tech lead**
- Red CI runs on main branches are named, each with an owner.
- Stalled PRs, PRs without a task, recurring errors without an owner are surfaced.
- Code health counts (suppressions, duplication, warnings) never rise without a reason.

**Architect**
- Decisions rest on the current code and infra, read first.
- The top foreseeable risks (capacity, expiries, drift, single points of failure, irreversible migrations) are named weekly with a mitigation.

**PM**
- Every ask and bug has an answer or a task with an owner and a date.
- Priorities and dates are current; blockers are named.

**QA / supervisor**
- Grades are evidence-based and cite what they read.
- Redo items are specific: what is wrong, where, what "fixed" looks like.
- Its own cost stays small.

**Security**
- Dependencies, secrets, auth and tenant checks reviewed on each release; findings are tasks with severity.

**Scout**
- Only first-party sources; ideas tied to a measured pain; writes proposals, installs nothing.
