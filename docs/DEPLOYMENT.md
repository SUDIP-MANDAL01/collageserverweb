# Deploying RemoteShell on Render

This guide explains how to deploy the RemoteShell backend and web interface on Render with Managed PostgreSQL.

## Option A: Blueprint Deployment (`render.yaml`)

1. Push this repository to GitHub (ensure `.env` is **never** committed).
2. In the [Render Dashboard](https://dashboard.render.com), click **New +** -> **Blueprint**.
3. Connect your GitHub repository. Render detects `render.yaml` automatically.
4. When prompted for `PUBLIC_URL` and `ALLOWED_ORIGINS`, set both to your Render web service URL (for example, `https://remoteshell-web.onrender.com`).
5. Click **Apply** to provision both `remoteshell-db` (PostgreSQL) and `remoteshell-web` (Node.js web service).

## Option B: Manual Render Setup

1. Create a **PostgreSQL** instance on Render (`remoteshell-db`). Copy its Internal Database URL.
2. Create a **Web Service** on Render connected to your GitHub repo:
   - **Runtime**: `Node`
   - **Build Command**: `npm ci --include=dev && npm run build:server`
   - **Start Command**: `npm run migrate && npm run start`
   - **Health Check Path**: `/healthz`
3. Add environment variables in **Environment**:
   - `NODE_ENV=production`
   - `DB_DRIVER=postgres`
   - `DATABASE_URL=<Render Internal Database URL>`
   - `PUBLIC_URL=https://<your-service>.onrender.com`
   - `ALLOWED_ORIGINS=https://<your-service>.onrender.com`
   - `COOKIE_SECURE=true`
   - `COOKIE_SAME_SITE=lax`
   - `SESSION_SECRET=<64+ random hex chars>`
   - `TICKET_SECRET=<different 64+ random hex chars>`

Generate strong secrets locally with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

## Render Free-Tier Notes

- **Spin-Down**: Render's free web service sleeps after 15 minutes of inactivity. When it wakes up, the Ubuntu agent automatically reconnects using exponential backoff with jitter.
- **Cold Start Latency**: Initial web requests after sleep may take 30–60 seconds while Render boots the container.
- **Single-Instance WebSockets**: Active WebSocket connections live in backend memory. Do not scale `remoteshell-web` beyond 1 instance without adding a shared pub/sub bus.
- **Ephemeral Filesystem**: All persistent users, devices, credentials, and audit records reside in Render Managed PostgreSQL (`DATABASE_URL`).
