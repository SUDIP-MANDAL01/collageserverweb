#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${REMOTESHELL_DATA_DIR:-$HOME/.remoteshell}"
APP_DIR="${REMOTESHELL_APP_DIR:-$INSTALL_DIR/app}"
PID_FILE="$INSTALL_DIR/agent.pid"

WAS_RUNNING=0
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    WAS_RUNNING=1
    "$APP_DIR/scripts/stop.sh"
  fi
fi

if [ -d "$APP_DIR/.git" ]; then
  echo "==> Updating source from git..."
  git -C "$APP_DIR" pull --ff-only
fi

cd "$APP_DIR"
echo "==> Updating dependencies and rebuilding agent..."
if [ -f "$APP_DIR/package-lock.json" ]; then
  npm ci --workspace=shared --workspace=agent --include-workspace-root
else
  npm install --workspace=shared --workspace=agent --include-workspace-root
fi

for helper in "$APP_DIR"/node_modules/node-pty/prebuilds/*/spawn-helper; do
  if [ -f "$helper" ]; then
    chmod +x "$helper" || true
  fi
done

npm run build --workspace=shared
npm run build --workspace=agent

if [ "$WAS_RUNNING" -eq 1 ]; then
  "$APP_DIR/scripts/start.sh"
fi

echo "==> RemoteShell agent update complete."
