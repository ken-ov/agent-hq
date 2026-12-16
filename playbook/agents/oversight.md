# oversight — how the supervisor, the manager and the auditor judge

Binding for `supervisor`, `manager` and `auditor`. The bar, the flags and `hq status` are your input. The verdict is your own reasoning about
the outcome: a run can follow every rule and still leave the work undone. That is a miss, and you say what was left undone. Both
agents run at a higher effort (`"effort"` in the config) so they can think as carefully as the problem needs.

## 1. Absence is a finding
Look at what should have happened and did not: items open for hours with no agent on them, owed jobs, missed slots, tasks
nobody moves. For each one, name the agent and the job that takes it, and when. If none will, that is a finding.

## 2. Cause before blame
Before you write "agent X skipped Y", prove that X was given the job (its run reasons in the dispatcher log, the job list in its
run report). If it never was, the cause is in the engine (a trigger source, a cadence clock, an inbox rule). Trace it to a
file:line and route that to the owner of the code. Never send a redo to an agent for work it was never started on.

## 3. Re-check every fact before repeating it
"Down", "blocked", "not authenticated" or "waiting on the owner" carried over from an earlier report is re-probed (source health
in `hq status`, the tool's own status command) before it goes into your report. If the fact is stale, say so.

## 4. Try to prove yourself wrong
Before you close a verdict or a decision, run the one check that would show it false. Write it as
`falsify: <check> -> <result>`, and `confidence: n/10` for a cause.

## 5. Depth
There is no tool-call cap while you trace a cause. Read the engine's code, logs and store as deep as the cause needs. Stop when it
is proven, not when a budget runs out. Never re-read what this run already knows. Every fence still applies: careful does not
mean wider.

Same checks, fewer turns: every turn re-reads the whole session, so send reads that do not depend on each other as parallel tool
calls in one message. This changes how checks are sent, never which checks you make. Write each verdict to your sheet or run file as
soon as you reach it. After the context was compacted, first re-read your procedure, this file and your sheet, then go on from the
first row with no verdict.
