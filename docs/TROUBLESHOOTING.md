# Troubleshooting Guide

## Agent Cannot Connect (`WSS` / Network Errors)

- **Symptom**: Agent logs repeated reconnect attempts with `ECONNREFUSED`, `ENOTFOUND`, or `403`.
- **Checks**:
  1. Verify backend health from the Ubuntu host: `curl -fsSL https://<your-service>.onrender.com/healthz`.
  2. If your Render free-tier service was asleep, wait 30–60s for cold start; the agent's exponential backoff will retry automatically.
  3. Verify the network permits outbound TLS (`443`) WebSocket upgrades (`WSS`).

## `node-pty` Fails with `posix_spawnp failed`

- **Cause**: `npm` restricted postinstall scripts (`allow-scripts`), leaving `node_modules/node-pty/prebuilds/*/spawn-helper` without execute permission (`+x`).
- **Fix**:

```bash
chmod +x "$HOME/.remoteshell/app/node_modules/node-pty/prebuilds/"*/spawn-helper
```

## Agent Stops Immediately with `Device has been revoked` (`4003`)

- **Cause**: The machine was revoked in the RemoteShell dashboard.
- **Fix**: Re-enroll using a new single-use enrollment token from the dashboard.

## Browser Terminal Shows `403 Forbidden Origin` or `401`

- **Cause**: `PUBLIC_URL` and `ALLOWED_ORIGINS` on Render do not match the exact `https://` origin in your browser address bar.
- **Fix**: Set both `PUBLIC_URL` and `ALLOWED_ORIGINS` in Render Environment Variables to the exact `https://<app>.onrender.com` URL (no trailing slash).

## Duplicate Agent Warning

- **Symptom**: `RemoteShell agent is already running (PID ...)`.
- **Fix**: Run `"$HOME/.remoteshell/app/scripts/status.sh"` or `"$HOME/.remoteshell/app/scripts/stop.sh"` before starting again.
