# RemoteShell

RemoteShell is a secure, self-hosted, browser-based remote Ubuntu terminal platform. An authorized Ubuntu machine connects **outbound** over WSS to a Render-hosted backend—allowing interactive terminal access from any browser without `sudo`, root privileges, inbound port forwarding, or system-wide VPN software.

## Architecture

```
USER BROWSER (React + xterm.js)
       │  HTTPS + WSS (Short-lived single-use WS tickets, Origin checked)
       ▼
RENDER BACKEND (Node.js + Express + ws + PostgreSQL)
       ▲  Persistent outbound WSS (AES-256-GCM agent credentials + heartbeats)
       │
UBUNTU NODE.JS AGENT ($HOME/.remoteshell, no sudo)
       │  Local PTY (node-pty)
       ▼
ACTUAL UBUNTU SHELL (bash / zsh / vim / htop / tmux / ssh)
```

## Quick Start (Beginner-Friendly)

### 1. Deploy the Backend & Database on Render

1. Fork or push this repository to GitHub.
2. In Render, click **New + -> Blueprint** and select your repo (`render.yaml` configures both `remoteshell-web` and `remoteshell-db` PostgreSQL).
3. Set `PUBLIC_URL` and `ALLOWED_ORIGINS` to your Render URL (`https://<your-app>.onrender.com`).
4. Wait for the deploy and database migration (`npm run migrate && npm run start`) to succeed.

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for full details.

### 2. Create Your Account & Generate an Enrollment Token

1. Open `https://<your-app>.onrender.com` in your browser and register an account.
2. Click **Enroll Machine**, give your Ubuntu machine a label (e.g., `ubuntu-lab`), and click **Generate Single-Use Token**.

### 3. Install & Start the Ubuntu Agent (No `sudo`)

On your authorized Ubuntu machine (with Node.js `>= 20` and `npm`):

```bash
git clone <your-repo-url> ~/remoteshell-src
cd ~/remoteshell-src
./scripts/install.sh
```

Run the enrollment command shown in your dashboard, then start the agent:

```bash
"$HOME/.remoteshell/app/scripts/start.sh"
```

### 4. Open Your Terminal

Return to the RemoteShell dashboard, click **Machines**, and click **Connect** on your online Ubuntu machine to open a real interactive PTY terminal in your browser.

## Local Development

```bash
cp .env.example .env
npm install
npm run build
# Zero-config local dev using built-in SQLite:
DB_DRIVER=sqlite npm run dev:backend
# In another terminal:
npm run dev:frontend
```

## Running Tests

```bash
npm run build
npm test
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Security](docs/SECURITY.md)
- [Render Deployment](docs/DEPLOYMENT.md)
- [Ubuntu Agent Installation](docs/AGENT_INSTALLATION.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
