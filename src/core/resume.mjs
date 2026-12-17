// A session the usage limit killed continues where it stopped. Its job goes back to the queue, but a new session read everything again
// and did not know the first one's uncommitted edits (seen live: four sessions in one day, 2.4 M tokens, each started over). The
// dispatcher keeps the killed session's trace on the job; a runner that declares `resumes` gets its session id back.

export const RESUME_MAX_H = 12; // counted from the limit's reset: an older context is stale and cheaper to rebuild

/** Pure: the runner session id to continue for this job row, else null (a fresh session). A session that made no tool call has nothing to continue. */
export function resumable(job, now = Date.now()) {
  let t; try { t = JSON.parse(job?.trace ?? 'null'); } catch { return null; }
  if (!t?.sessionId || !Object.keys(t.tools ?? {}).length) return null;
  return now - Date.parse(job.not_before ?? '') < RESUME_MAX_H * 36e5 ? t.sessionId : null;
}

/** The one message a continued session gets: the world moved while it was stopped, and a subagent it waited for is gone. */
export const resumePrompt = (reason) => `The usage limit stopped this session; it has reset. Continue the same run (${reason}) from where you stopped, do not start over.
First check what changed meanwhile: \`git status\` and the branch in the checkout you used, the PR and CI state, the task file, and your claim (claim it again; another session holds it now = stop and say so). A subagent or command that was running when the limit hit is dead: look at what it left on disk before you start it again. Commit and push work in progress before the next long step. End with your run report as the procedure says.`;
