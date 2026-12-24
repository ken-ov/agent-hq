#!/usr/bin/env bash
# One command from a fresh clone to a running board:  bash scripts/setup.sh
# Checks Node, creates hq.config.json / .env / workspace / skills / guard hook settings, turns on the git hooks, then runs the doctor.
set -euo pipefail
cd "$(dirname "$0")/.."
need() { echo "missing: $1"; echo "  -> $2"; exit 1; }
command -v node >/dev/null || need node "install Node.js 22.5+ (https://nodejs.org or: brew install node)"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)' || need "Node.js 22.5+" "you have $(node -v); upgrade (node:sqlite ships with 22.5)"
node bin/hq.mjs init
node scripts/git-hooks.mjs
if ! grep -q '^HQ_WEB_PASSWORD=.' .env; then
  PW=$(node -e 'console.log(require("crypto").randomBytes(15).toString("base64url"))')
  sed -i.bak "s/^HQ_WEB_PASSWORD=.*/HQ_WEB_PASSWORD=$PW/" .env && rm -f .env.bak
  echo "generated HQ_WEB_PASSWORD in .env (board user: admin)"
fi
command -v claude >/dev/null || echo "note: the Claude Code CLI is not on PATH; agents need it (npm i -g @anthropic-ai/claude-code) or another runner in hq.config.json"
node bin/hq.mjs doctor || true
cat <<'TXT'

Next:
  1. Try it with sample data:   npm run demo            -> http://127.0.0.1:4400
  2. Make it yours:             edit hq.config.json (owner, team, adapters) and .env (tokens)
  3. Check:                     node bin/hq.mjs doctor
  4. Run:                       node bin/hq.mjs run     (or: bash deploy/service.sh install)
  5. Share the board:           bash deploy/cloudflare/tunnel.sh quick
TXT
