# Security

## Report a vulnerability

Use GitHub's **private vulnerability reporting** (Security tab → *Report a vulnerability*). Please include steps to reproduce. We aim to answer within a week.

## Threat model in short

agent-hq runs AI agents with real credentials on your machine. Treat it like a junior teammate with your tokens.

| Risk | What agent-hq does | What you should do |
|---|---|---|
| An agent writes or runs something harmful | Guard hook: writable paths, protected files, deny patterns; fails closed; STOP switch | Give agents their own least-privilege tokens; review what they merge; keep `allowMerge` off unless needed |
| An agent posts something wrong | Gates: confidence threshold → draft, allowed channels only, known tags only, daily dedupe | Keep `allowedChannels` short; read drafts on the board |
| The board is exposed | Local-only by default; remote needs `HQ_WEB_PASSWORD`; no password = remote refused; POST same-origin | Use a Cloudflare Tunnel, ideally behind Cloudflare Access; a long random password |
| Secrets leak | Secrets only in `.env` (gitignored); never written to the store or the board; `check-leaks` on the commits of every push (git hook) and in CI | Never commit `.env`; rotate a token at once if it leaks |
| Prompt injection from chat/mail content | Content is data in the brief; gates and guard apply whatever the model decides | Do not give agents production write access |

The guard is a guard rail, not a sandbox: a determined session with a shell can evade pattern checks. For stronger isolation run agents in a container or a separate OS user.
