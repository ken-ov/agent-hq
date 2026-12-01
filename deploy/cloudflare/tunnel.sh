#!/usr/bin/env bash
# Put the local board on the internet through Cloudflare Tunnel. Nothing is opened on your router or firewall.
#   bash deploy/cloudflare/tunnel.sh quick                 a random https://*.trycloudflare.com URL, no account needed (testing)
#   bash deploy/cloudflare/tunnel.sh named hq.example.com  your own hostname (a Cloudflare account + a zone you own)
#   bash deploy/cloudflare/tunnel.sh service               keep the named tunnel running at login (macOS launchd / Linux systemd)
# Both need HQ_WEB_PASSWORD in .env: the board refuses every proxied request without it.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
HOME_DIR=${HQ_HOME:-$ROOT}
ENV_FILE="$HOME_DIR/.env"
PORT=$(sed -n 's/^HQ_WEB_PORT=//p' "$ENV_FILE" 2>/dev/null || true); PORT=${PORT:-4400}
NAME=${HQ_TUNNEL_NAME:-agent-hq}
CONF="$HOME/.cloudflared/$NAME.yml"

command -v cloudflared >/dev/null || { echo "install cloudflared first: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ (macOS: brew install cloudflared)"; exit 1; }
grep -q '^HQ_WEB_PASSWORD=.' "$ENV_FILE" 2>/dev/null || { echo "set HQ_WEB_PASSWORD in $ENV_FILE first (the board refuses remote requests without it)"; exit 1; }
curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null || echo "warning: the board is not answering on :$PORT yet (start it with: node bin/hq.mjs run)"

case "${1:-}" in
  quick)
    exec cloudflared tunnel --url "http://127.0.0.1:$PORT" ;;
  named)
    HOST=${2:?usage: tunnel.sh named <hostname>}
    [ -f "$HOME/.cloudflared/cert.pem" ] || cloudflared tunnel login
    cloudflared tunnel info "$NAME" >/dev/null 2>&1 || cloudflared tunnel create "$NAME"
    ID=$(cloudflared tunnel info "$NAME" 2>/dev/null | sed -n 's/^ID: *//p' | head -1)
    [ -n "$ID" ] || ID=$(cloudflared tunnel list | awk -v n="$NAME" '$2 == n { print $1 }')
    cat > "$CONF" <<YML
tunnel: $ID
credentials-file: $HOME/.cloudflared/$ID.json
ingress:
  - hostname: $HOST
    service: http://127.0.0.1:$PORT
  - service: http_status:404
YML
    cloudflared tunnel route dns "$NAME" "$HOST" || true
    echo "tunnel $NAME -> https://$HOST (config $CONF)"
    echo "tip: add a Cloudflare Access policy on $HOST for single sign-on in front of the password"
    exec cloudflared tunnel --config "$CONF" run "$NAME" ;;
  service)
    [ -f "$CONF" ] || { echo "run 'tunnel.sh named <hostname>' once first"; exit 1; }
    if [ "$(uname)" = Darwin ]; then
      PLIST="$HOME/Library/LaunchAgents/dev.agent-hq.tunnel.plist"
      cat > "$PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.agent-hq.tunnel</string>
  <key>ProgramArguments</key><array><string>$(command -v cloudflared)</string><string>tunnel</string><string>--config</string><string>$CONF</string><string>run</string><string>$NAME</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/agent-hq-tunnel.log</string><key>StandardErrorPath</key><string>/tmp/agent-hq-tunnel.log</string>
</dict></plist>
XML
      launchctl unload "$PLIST" 2>/dev/null || true; launchctl load "$PLIST"; echo "loaded $PLIST"
    else
      mkdir -p "$HOME/.config/systemd/user"
      cat > "$HOME/.config/systemd/user/agent-hq-tunnel.service" <<UNIT
[Unit]
Description=agent-hq Cloudflare Tunnel
After=network-online.target
[Service]
ExecStart=$(command -v cloudflared) tunnel --config $CONF run $NAME
Restart=always
[Install]
WantedBy=default.target
UNIT
      systemctl --user daemon-reload && systemctl --user enable --now agent-hq-tunnel && echo "enabled agent-hq-tunnel (systemd --user)"
    fi ;;
  *) sed -n '2,6p' "$0"; exit 1 ;;
esac
