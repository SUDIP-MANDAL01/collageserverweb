#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${REMOTESHELL_DATA_DIR:-$HOME/.remoteshell}"
PID_FILE="$INSTALL_DIR/agent.pid"

if [ ! -f "$PID_FILE" ]; then
  echo "RemoteShell agent is not running (no PID file)."
  exit 0
fi

PID=$(cat "$PID_FILE" 2>/dev/null || true)
if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then
  echo "Removing stale PID file."
  rm -f "$PID_FILE"
  exit 0
fi

echo "==> Stopping RemoteShell agent (PID $PID)..."
kill -TERM "$PID"

for _ in $(seq 1 20); do
  if ! kill -0 "$PID" 2>/dev/null; then
    rm -f "$PID_FILE"
    echo "RemoteShell agent stopped."
    exit 0
  fi
  sleep 0.25
done

echo "Agent did not exit gracefully; sending SIGKILL..."
kill -KILL "$PID" 2>/dev/null || true
rm -f "$PID_FILE"
echo "RemoteShell agent terminated."
