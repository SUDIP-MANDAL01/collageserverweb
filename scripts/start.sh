#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${REMOTESHELL_DATA_DIR:-$HOME/.remoteshell}"
APP_DIR="${REMOTESHELL_APP_DIR:-$INSTALL_DIR/app}"
PID_FILE="$INSTALL_DIR/agent.pid"
LOG_FILE="$INSTALL_DIR/agent.log"
CLI_JS="$APP_DIR/agent/dist/cli.js"

if [ ! -f "$CLI_JS" ]; then
  echo "ERROR: Agent binary not found at $CLI_JS. Run install.sh first."
  exit 1
fi

if [ ! -f "$INSTALL_DIR/credentials.enc" ]; then
  echo "ERROR: Device is not enrolled ($INSTALL_DIR/credentials.enc missing)."
  echo "Run enrollment first with REMOTESHELL_BACKEND_URL and REMOTESHELL_ENROLL_TOKEN."
  exit 1
fi

# Detect duplicate running instance
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "RemoteShell agent is already running (PID $OLD_PID)."
    exit 0
  else
    rm -f "$PID_FILE"
  fi
fi

if [ "${1:-}" = "--foreground" ]; then
  echo "==> Starting RemoteShell agent in foreground..."
  exec env REMOTESHELL_DATA_DIR="$INSTALL_DIR" node "$CLI_JS" start
fi

echo "==> Starting RemoteShell agent in background..."
nohup env REMOTESHELL_DATA_DIR="$INSTALL_DIR" node "$CLI_JS" start >> "$LOG_FILE" 2>&1 < /dev/null &
NEW_PID=$!
sleep 1

if kill -0 "$NEW_PID" 2>/dev/null; then
  echo "RemoteShell agent started (PID $NEW_PID). Logs: $LOG_FILE"
else
  echo "ERROR: Agent exited immediately. Check logs at $LOG_FILE"
  exit 1
fi
