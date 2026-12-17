#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${REMOTESHELL_DATA_DIR:-$HOME/.remoteshell}"
APP_DIR="$INSTALL_DIR/app"
REPO_URL="${REMOTESHELL_REPO_URL:-}"
BACKEND_URL="${REMOTESHELL_BACKEND_URL:-}"
ENROLL_TOKEN="${REMOTESHELL_ENROLL_TOKEN:-}"
WITH_CRON="${REMOTESHELL_ENABLE_CRON:-0}"

echo "==> RemoteShell User-Space Installer (no sudo required)"

# 1. Verify not running as root unnecessarily
if [ "${EUID:-$(id -u)}" -eq 0 ]; then
  echo "WARNING: Running as root is not recommended or required. Use your normal Linux user account."
fi

# 2. Check Node.js >= 20
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js is not installed or not on PATH. Install Node.js >= 20 in user space (e.g., via nvm)."
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "ERROR: Node.js $(node -v) is unsupported. RemoteShell requires Node.js >= 20."
  exit 1
fi

# 3. Check npm
if ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: npm is not installed."
  exit 1
fi

# 4. Create user-owned directory with strict permissions
mkdir -p "$INSTALL_DIR"
chmod 700 "$INSTALL_DIR"
if [ ! -w "$INSTALL_DIR" ]; then
  echo "ERROR: $INSTALL_DIR is not writable."
  exit 1
fi

# 5. Copy or clone repository into user-owned directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL_REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -f "$LOCAL_REPO_ROOT/package.json" ] && [ -d "$LOCAL_REPO_ROOT/agent" ]; then
  echo "==> Installing agent from verified local repository: $LOCAL_REPO_ROOT"
  mkdir -p "$APP_DIR"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete --exclude node_modules --exclude .git --exclude .env "$LOCAL_REPO_ROOT/" "$APP_DIR/"
  else
    rm -rf "$APP_DIR"
    mkdir -p "$APP_DIR"
    cp -R "$LOCAL_REPO_ROOT/package.json" "$LOCAL_REPO_ROOT/package-lock.json" "$LOCAL_REPO_ROOT/tsconfig.base.json" "$APP_DIR/" 2>/dev/null || cp -R "$LOCAL_REPO_ROOT/package.json" "$LOCAL_REPO_ROOT/tsconfig.base.json" "$APP_DIR/"
    cp -R "$LOCAL_REPO_ROOT/shared" "$LOCAL_REPO_ROOT/agent" "$LOCAL_REPO_ROOT/scripts" "$APP_DIR/"
  fi
elif [ -n "$REPO_URL" ]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "ERROR: git is required when installing from REMOTESHELL_REPO_URL."
    exit 1
  fi
  if [ -d "$APP_DIR/.git" ]; then
    echo "==> Updating existing repository in $APP_DIR"
    git -C "$APP_DIR" pull --ff-only
  else
    echo "==> Cloning repository into $APP_DIR"
    git clone --depth 1 "$REPO_URL" "$APP_DIR"
  fi
else
  echo "ERROR: Could not locate RemoteShell source files. Run from repository or set REMOTESHELL_REPO_URL."
  exit 1
fi

# 6. Install dependencies and build shared + agent in user space
cd "$APP_DIR"
echo "==> Installing dependencies (shared + agent)..."
if [ -f "$APP_DIR/package-lock.json" ]; then
  npm ci --workspace=shared --workspace=agent --include-workspace-root
else
  npm install --workspace=shared --workspace=agent --include-workspace-root
fi

# Ensure node-pty spawn-helper is executable if npm install scripts were restricted
for helper in "$APP_DIR"/node_modules/node-pty/prebuilds/*/spawn-helper; do
  if [ -f "$helper" ]; then
    chmod +x "$helper" || true
  fi
done

echo "==> Building agent..."
npm run build --workspace=shared
npm run build --workspace=agent

# 7. Verify backend connectivity if BACKEND_URL provided
if [ -n "$BACKEND_URL" ]; then
  echo "==> Checking backend connectivity at $BACKEND_URL/healthz..."
  if command -v curl >/dev/null 2>&1; then
    if ! curl -fsSL --max-time 10 "${BACKEND_URL%/}/healthz" >/dev/null; then
      echo "ERROR: Could not reach ${BACKEND_URL%/}/healthz. Check network or proxy settings."
      exit 1
    fi
    echo "    Backend health check passed."
  fi
fi

# 8. Enroll device if token + backend URL provided
if [ -n "$BACKEND_URL" ] && [ -n "$ENROLL_TOKEN" ]; then
  echo "==> Enrolling device with backend..."
  REMOTESHELL_DATA_DIR="$INSTALL_DIR" \
  REMOTESHELL_BACKEND_URL="$BACKEND_URL" \
  REMOTESHELL_ENROLL_TOKEN="$ENROLL_TOKEN" \
  node "$APP_DIR/agent/dist/cli.js" enroll
else
  echo "==> Skipping enrollment (set REMOTESHELL_BACKEND_URL and REMOTESHELL_ENROLL_TOKEN to enroll)."
fi

# 9. Optional user-level cron integration (never assumed)
if [ "$WITH_CRON" = "1" ]; then
  if command -v crontab >/dev/null 2>&1; then
    CRON_CMD="@reboot $APP_DIR/scripts/start.sh >/dev/null 2>&1"
    EXISTING_CRON=$(crontab -l 2>/dev/null || true)
    if echo "$EXISTING_CRON" | grep -Fq "$APP_DIR/scripts/start.sh"; then
      echo "==> User cron entry already installed."
    else
      (printf "%s\n%s\n" "$EXISTING_CRON" "$CRON_CMD" | grep -v '^$') | crontab - && \
        echo "==> Added @reboot user cron entry. Note: host policy must permit user cron and running cron daemon." || \
        echo "WARNING: Failed to update user crontab (host policy may disallow user cron)."
    fi
  else
    echo "WARNING: crontab command not available on this host. Use foreground or screen/tmux startup."
  fi
fi

echo ""
echo "==> RemoteShell installation complete!"
echo "    Install directory: $INSTALL_DIR"
echo "    Start foreground:  $APP_DIR/scripts/start.sh --foreground"
echo "    Start background:  $APP_DIR/scripts/start.sh"
echo "    Check status:      $APP_DIR/scripts/status.sh"
