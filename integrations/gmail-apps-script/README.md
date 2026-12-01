# Gmail adapter: your own Apps Script (read-only)

No Google Cloud project and no OAuth app: a tiny script in your own Google account reads your inbox and answers only agent-hq.

1. Make a key and its hash:
   ```bash
   KEY=$(node -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))')
   echo "GMAIL_SCRIPT_KEY=$KEY"                                   # goes into .env
   node -e "console.log(require('crypto').createHash('sha256').update('$KEY').digest('hex'))"   # goes into Code.gs
   ```
2. Open https://script.google.com → **New project**. Paste `Code.gs`; set `KEY_SHA256` to the hash.
   Project settings → show `appsscript.json` → paste the one from this folder.
3. **Deploy → New deployment → Web app**: execute as *Me*, access *Anyone*. Authorize (read-only Gmail).
4. Copy the web app URL into `.env` as `GMAIL_SCRIPT_URL`, then enable `"gmail": { "enabled": true }` in `hq.config.json`.
5. Check: `node bin/hq.mjs sync gmail`.

"Anyone" only means the URL answers without a Google login: without the key it returns `forbidden`, and it can only read.
