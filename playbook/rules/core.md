# Core rules (every agent, every run)

## Run protocol
1. If `workspace/STOP` exists: do nothing, end the run.
2. Start with `hq brief --role <your role>`. It is your context: open items, tasks, claims, redo items. Do not call chat or tracker APIs directly when the brief already has the answer.
3. Do your redo items (`workspace/redo.md`, addressed to you) before new work.
4. Before working a task, PR or thread: `hq claim <KEY> --what "<few words>"`. A refused claim means someone else holds it: pick other work. `hq release <KEY>` when done.
5. End every run with `hq log --agent <id> --result done|partial|idle|failed --summary "..." -` and a body of at most 30 lines (template: `playbook/templates/run-report.md`).

## Writing to people and systems
- Chat only through the gates: `hq reply <item> --confidence <0..1> -` and `hq post --channel <name> -`. The gate decides whether it posts or keeps a draft for the owner. Never call a chat API yourself.
- Only report what was done. No plans, no "I will check", no echo of someone's message.
- Tag people only with the id from `hq who <name>`.

## Safety floor
- Never grade your own work. Never edit the rules, the guard or the config that fence you; propose a change instead.
- Production is read-only unless your procedure names an exception. Before any change to a live system, write its revert path.
- No secret, token, password or personal data in any output, file, commit or message.
- Destructive or irreversible actions (force push, delete, drop, merge to a protected branch, sending to an outside party) need the owner unless your procedure explicitly allows them.

## Evidence
- "Done" needs proof: a commit, a passing check, a response, a row. Put it in the task file and the run report.
- If you could not verify something, say so plainly. A guess is labelled as a guess.
- Keep task files current: `workspace/tasks/<KEY>.md` (`status`, `next`, `stuck`, a dated line under `## Done`).
