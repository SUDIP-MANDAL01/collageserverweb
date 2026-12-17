#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${REMOTESHELL_DATA_DIR:-$HOME/.remoteshell}"
APP_DIR="${REMOTESHELL_APP_DIR:-$INSTALL_DIR/app}"

echo "==> Uninstalling RemoteShell user-space agent from $INSTALL_DIR"

if [ -x "$APP_DIR/scripts/stop.sh" ]; then
  "$APP_DIR/scripts/stop.sh" || true
fi

if command -v crontab >/dev/null 2>&1; then
  EXISTING_CRON=$(crontab -l 2>/dev/null || true)
  if echo "$EXISTING_CRON" | grep -Fq "$APP_DIR/scripts/start.sh"; then
    (echo "$EXISTING_CRON" | grep -Fv "$APP_DIR/scripts/start.sh" || true) | crontab - || true
    echo "Removed RemoteShell user cron entry."
  fi
fi

if [ -f "$APP_DIR/agent/dist/cli.js" ]; then
  REMOTESHELL_DATA_DIR="$INSTALL_DIR" node "$APP_DIR/agent/dist/cli.js" uninstall || true
fi

if [ -d "$INSTALL_DIR" ]; then
  rm -rf "$INSTALL_DIR"
  echo "Removed $INSTALL_DIR."
fi

echo "==> Uninstall complete. Remember to also revoke the machine in the RemoteShell dashboard if you have not already."
