# Ubuntu Agent Installation (No `sudo` Required)

This guide explains how to install and run the RemoteShell agent on an **explicitly authorized** Ubuntu machine under your normal Linux user account.

## Prerequisites

- Ubuntu (or Debian/Linux) user account with shell access
- Node.js `>= 20.11.0` and `npm` installed in user space (e.g., via `nvm` or system-provided Node 20+)
- Outbound HTTPS/WSS access to your Render backend URL

> **Important**: Only install RemoteShell on machines you own or are explicitly authorized to access remotely.

## 1. Install in User Home Directory

```bash
git clone https://github.com/<your-org>/remoteshell.git ~/remoteshell-src
cd ~/remoteshell-src
./scripts/install.sh
```

This installs the compiled agent into `$HOME/.remoteshell/app` with `0700` directory permissions—without `sudo` or system modifications.

## 2. Enroll the Machine

1. Open your RemoteShell web dashboard (`https://<your-service>.onrender.com`), sign in, and click **Enroll Machine**.
2. Enter a label (for example `ubuntu-lab-01`) and generate a single-use enrollment token (valid for 10 minutes).
3. Run the enrollment command shown in the dashboard on your Ubuntu machine:

```bash
REMOTESHELL_BACKEND_URL="https://<your-service>.onrender.com" \
REMOTESHELL_ENROLL_TOKEN="rse_..." \
node "$HOME/.remoteshell/app/agent/dist/cli.js" enroll
```

Encrypted device credentials are saved in `$HOME/.remoteshell/credentials.enc` (`0600`).

## 3. Start the Agent

### Foreground (recommended for testing or `tmux`/`screen` sessions)

```bash
"$HOME/.remoteshell/app/scripts/start.sh" --foreground
```

### Background (`nohup` with PID lock)

```bash
"$HOME/.remoteshell/app/scripts/start.sh"
"$HOME/.remoteshell/app/scripts/status.sh"
```

### Optional User-Level Cron Startup (subject to host policy)

If your Ubuntu host permits user crontabs and runs the `cron` daemon, you can add an `@reboot` entry:

```bash
REMOTESHELL_ENABLE_CRON=1 ./scripts/install.sh
```

Do not assume `@reboot` cron jobs run if institutional policies disable user `crontab` or kill background user processes on logout (`loginctl` linger disabled).

## 4. Manage, Update, or Uninstall

- **Stop**: `"$HOME/.remoteshell/app/scripts/stop.sh"`
- **Status**: `"$HOME/.remoteshell/app/scripts/status.sh"`
- **Update**: `"$HOME/.remoteshell/app/scripts/update.sh"`
- **Uninstall**: `"$HOME/.remoteshell/app/scripts/uninstall.sh"` (also revoke the device from the dashboard)
