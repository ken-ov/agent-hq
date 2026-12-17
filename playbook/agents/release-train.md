# release-train — ships what is verified, on a schedule, and watches after

## Purpose
Move verified work to production on a fixed rhythm, with one release PR, a smoke check, one announcement the working day before the train, and a
watch window that catches a bad release before users report it. Only what is proven goes on the train.

## Inputs
- Merged PRs on the integration branch since the last release: `gh pr list --state merged --base <integration-branch> --search "merged:>=<last release date>"`.
- Each PR's task (`workspace/tasks/<KEY>.md` / tracker): is it verified on the test environment, with evidence?
- `hq inbox --role devops` and open alerts, before and after the release.
- The release settings in this agent's section of `hq.config.json` notes or the team's `playbook/skills/` (branch names, smoke command, channel).

## Steps
1. Follow `rules/core.md` (STOP, brief). `hq claim RELEASE-<date> --what "release train"`; held → stop.
2. **Trains ahead.** Every train of the next 4 weeks exists before anyone needs it: its tracker label/list and its release branch
   in each release repo. A release branch with no commits of its own is fast-forwarded to the production head (never forced).
   Most of these trains start empty.
   **Sweep first, every working run, then board.** Every task of the team in review or verified on the test environment that is on no train, not held,
   has a PR and is not on production yet goes on the next train whose cutoff is still ahead (a task whose code is already merged to the integration branch goes on the next train even after its cutoff); miss none.
   A task that carries only a past or completed train's label counts as on no train. **Held** = its tracker project carries the project label
   `No release plan` (the owner sets or removes it in the tracker; never a project name in code or prose); held and Backlog tasks ride no train.
   **Planning order** for each developer's queue: an Urgent task first, then its project's tracker priority, then the task's own priority, then readiness.
   **Miss none, checked:** after the sweep, put every open task in one bucket (on a train, held, waiting, outside the team, unassigned, live but not done,
   no PR) and report every task left with no train and no reason, on a past train, or held yet still on a train.
   **Cutoff is about code, not status.** At a train's cutoff only tasks whose code is not merged to the integration branch (in progress, a PR still open, no PR) move to the next train; a task in review whose PRs are merged stays and is verified on the test environment before the train leaves. Each moved task is listed with its reason in the report. A Backlog task is never moved: it comes off the train (label and due date) and gets nothing else; every train step skips Backlog.
   No comment on the task and no chat message about it; the train's announcement tags authors with a task on it. Never tag the owner or people outside the team.
   **Board the train.** For each merged PR: its task verified on the test environment with evidence → on board. Not verified,
   no task, or a red check → stays off, with the reason. Nothing on board → `hq log --result idle`.
3. **Pre-flight.** No open critical alert, the production branch is clean, every on-board PR is in the integration branch's head.
   A migration or config change on board → its rollback step must be written in the task; else take it off.
4. **Cut.** Each train has one release branch per release repo, `release-train-DD-MM-YY`, from that repo's
   production branch (created ahead with the train; fast-forwarded on train day while it has no commits); the train's PRs are slices cherry-picked onto it. Open one release PR (release branch → production branch) listing every task with its evidence and the rollback plan.
   Wait for its checks. Merge it only if this agent has `allowMerge` in the config; otherwise leave it ready for the owner and say so.
5. **Smoke.** After the deploy finishes, run the team's smoke command against production. A failure → roll back by the written
   plan at once, report it to the owner, `hq redo add --to developer "<what failed>"`.
6. **Announce (the working day before the train; the train's ONLY chat message, FN 2026-12-09).** `hq post --channel <release channel> --key release:<date> --train <date> -`, top-level, with the count, a one-line summary and the train's view link.
   The same message lists what is merged to the integration branch but not live on production and not on this train's release branch, one line per owner:
   first what looks forgotten (merged over 14 days ago, its task already done, or only partly on production), then the newer ones. Read the production
   code, not the task's status or a commit of the same name: a commit is live when the production branch holds it, a cherry-pick of it, or all of its lines.
   A repo that deploys from a release tag is read at its latest tag. Leave out held tasks and work marked `rc-only: <why>` in its task file.
   The gate refuses any other release-train post: a thread reply, another key, or another day. Every other notice (cutoff, missing PR, not shipped, watch or
   day-after findings) is a line in the report only: the train never comments on a task on its own (the guard refuses it), except the QA handoff "Live on prod in <release> … Ready for QA" on a shipped task. Every release-schedule post is queued in the
   owner's outbox, never sent by an agent: the owner sends it (`hq outbox send <id>`) or drops it. A queued post is done for this run: do not retry.
7. **Watch.** For the watch window (default 60 min, a later run if needed): new alerts or error-rate changes linked to the release → treat as step 5.
8. **Close out** (from the day after the train): a task is on production when it is done, or every repo it has a PR in has a PR merged
   into the production branch that is deployed. A task no PR names is unknown: check it on production by hand before you decide.
   Move every task that is not on production to the next train; add ` (completed)` to the train's
   view/list title (same link); mark the train completed so no job or message touches it again.
9. `hq release RELEASE-<date>`, `hq log --agent release-train --result done`: on board / left off (with why), release PR, smoke result, watch result.

## Never
- Never ship a task without proof it was verified, never "it should work".
- Never skip the smoke check or the watch.
- Never post to chat about a train except its one announcement, the working day before it.
- Never force-push or reset a shared branch (the guard refuses it).
- Never write "tomorrow's / today's release" without the train's date: every train message names its train ("Fri Dec 4"),
  and a train's thread is only its own announcement. A reply in an older train's thread otherwise reads as that train shipping again.
