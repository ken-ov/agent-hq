#!/usr/bin/env bash
# Keep `hq run` (dispatcher + board) running from login, restarted if it dies.
#   bash deploy/service.sh install     macOS: launchd agent dev.agent-hq · Linux: systemd --user unit agent-hq
#   bash deploy/service.sh uninstall
#   bash deploy/service.sh logs
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
HOME_DIR=${HQ_HOME:-$ROOT}
NODE=$(command -v node)
LOG_DIR="$HOME_DIR/workspace/logs"
PATHS="$(dirname "$NODE"):$(dirname "$(command -v claude 2>/dev/null || echo /usr/local/bin/x)"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
mkdir -p "$LOG_DIR"

if [ "$(uname)" = Darwin ]; then
  PLIST="$HOME/Library/LaunchAgents/dev.agent-hq.plist"
  case "${1:-}" in
    install)
      cat > "$PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.agent-hq</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$ROOT/bin/hq.mjs</string><string>run</string></array>
  <key>WorkingDirectory</key><string>$HOME_DIR</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATHS</string><key>HQ_HOME</key><string>$HOME_DIR</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/hq.log</string><key>StandardErrorPath</key><string>$LOG_DIR/hq.log</string>
</dict></plist>
XML
      launchctl unload "$PLIST" 2>/dev/null || true; launchctl load "$PLIST"; echo "running: launchd dev.agent-hq (logs: $LOG_DIR/hq.log)" ;;
    uninstall) launchctl unload "$PLIST" 2>/dev/null || true; rm -f "$PLIST"; echo "removed" ;;
    logs) tail -f "$LOG_DIR/hq.log" ;;
    *) sed -n '2,5p' "$0"; exit 1 ;;
  esac
else
  UNIT="$HOME/.config/systemd/user/agent-hq.service"
  case "${1:-}" in
    install)
      mkdir -p "$(dirname "$UNIT")"
      cat > "$UNIT" <<U
[Unit]
Description=agent-hq dispatcher and board
After=network-online.target
[Service]
WorkingDirectory=$HOME_DIR
Environment=PATH=$PATHS
Environment=HQ_HOME=$HOME_DIR
ExecStart=$NODE $ROOT/bin/hq.mjs run
Restart=always
RestartSec=10
[Install]
WantedBy=default.target
U
      systemctl --user daemon-reload && systemctl --user enable --now agent-hq && echo "running: systemd --user agent-hq (logs: journalctl --user -u agent-hq -f)" ;;
    uninstall) systemctl --user disable --now agent-hq || true; rm -f "$UNIT"; echo "removed" ;;
    logs) journalctl --user -u agent-hq -f ;;
    *) sed -n '2,5p' "$0"; exit 1 ;;
  esac
fi
