# Ticket workflow

One spec for every agent: the tracker states, what proves each one, and when a ticket is Done. Agent procedures link here and never
restate it. The dispatcher puts it in every prompt after `core.md`.

## Is it needed
- A teammate's "A or B?" is a question, not a spec. Look at what already does the job; "neither, X covers it" is an answer, and no task is made.
- A task that adds an alarm, alert, digest, team post or recipient has a line `covered: <existing channels checked> -> <what they miss>`.
  They miss nothing: do not file that part.

## States
Todo → In Progress (work started) → Code Review (PR open) → Verified in staging (PR merged to the integration branch, staging serves
that commit, every check passed there) → Ready for Prod (the prod PR or deploy is queued) → Done. Move the moment a step is proven,
never ahead of evidence, and write the evidence (merge sha, deployed version, check output) in the task file.

## Done = live on prod
- A ticket whose change is code goes Done only when that code is live on prod and its check passed there: the prod-branch PR merged
  and deployed (and, in a repo that deploys on a release, the release that carries it), with prod serving that commit. Whatever the
  ticket's own checklist says: a staging-only checklist, ticked on staging, gives Verified in staging, never Done.
- Done on staging alone only for a ticket with nothing to ship: a data or config fix in staging, an investigation, a doc. Say which.
- Merged-untested, CI-green or "should work" stays Code Review.
- GATE (`doneGate` in hq.config.json, `src/core/done-gate.mjs`): a move to Done is refused while a merged staging PR of the ticket has no
  prod-branch twin or merge; a change meant for staging alone closes once the task file has `rc-only: <why>`.

## Moving states
- A failed check never moves forward: staging fail → In Progress with what failed; prod fail rolled back → Verified in staging.
- Every run syncs open tickets with their evidence (PR state, deployed versions) and moves each to its highest proven state, forward
  or back. A blocker on a later step never holds an earlier proven state.
- A status move also walks the ticket's parent, sub-tasks and dependents; each moves only on its own evidence. Open sub-issues never
  hold a parent whose own checklist is verified.
