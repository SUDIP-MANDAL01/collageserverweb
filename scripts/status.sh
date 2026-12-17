#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${REMOTESHELL_DATA_DIR:-$HOME/.remoteshell}"
APP_DIR="${REMOTESHELL_APP_DIR:-$INSTALL_DIR/app}"
CLI_JS="$APP_DIR/agent/dist/cli.js"

echo "==> RemoteShell Agent Status"
echo "Node.js: $(node -v 2>/dev/null || echo 'not installed')"

if [ -f "$CLI_JS" ]; then
  REMOTESHELL_DATA_DIR="$INSTALL_DIR" node "$CLI_JS" status
else
  echo "Installation: Not installed at $APP_DIR"
fi

if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -Fq "$APP_DIR/scripts/start.sh"; then
    echo "User cron: Configured (@reboot)"
  else
    echo "User cron: Not configured"
  fi
else
  echo "User cron: crontab unavailable"
fi
