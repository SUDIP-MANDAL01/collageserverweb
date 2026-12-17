# RemoteShell Architecture

## 1. Overview

RemoteShell enables secure, browser-based interactive shell access to an explicitly authorized Ubuntu (or Linux) machine behind restrictive NAT/Wi-Fi firewalls—without requiring `sudo`, root privileges, inbound port forwarding, or system-level VPN/tunnel daemons.

```
USER BROWSER (React + xterm.js)
       │
       │ HTTPS (REST API + HttpOnly Session Cookie + CSRF Header)
       │ WSS   (Short-lived Browser Ticket + Origin Validation)
       ▼
RENDER BACKEND (Node.js + Express + ws + PostgreSQL)
       │
       │ Persistent Outbound WSS (Device Credential Auth + Heartbeat + Generation ID)
       ▲
UBUNTU NODE.JS AGENT (User-space daemon + node-pty)
       │
       │ Local PTY (forkpty under normal Linux user account)
       ▼
ACTUAL UBUNTU SHELL (bash / zsh / vim / htop / tmux / ssh)
```

## 2. Core Design Principles

1. **Outbound-Only Agent Connectivity**: The Ubuntu agent always initiates outbound TLS/WSS connections to the Render backend. The backend never initiates inbound connections to the Ubuntu host.
2. **Zero Sudo / User-Space Isolation**: The agent installs into `$HOME/.remoteshell` and spawns PTYs strictly under the invoking Linux user account's UID/GID.
3. **Database as Source of Truth for Identity**: Persistent user accounts, sessions, device registrations, hashed device credentials, single-use enrollment tokens, terminal session metadata, and audit events are stored in PostgreSQL. Active WebSocket sockets are kept in memory for single-instance routing.
4. **Strict Security Boundaries**:
   - Browser clients authenticate via `HttpOnly`, `SameSite` session cookies (plus double-submit CSRF token for mutating requests) and obtain short-lived (60s), single-use WebSocket connection tickets.
   - Permanent device credentials are never exposed to browsers, URLs, or logs.
   - Enrollment tokens are single-use, short-lived (10m), and stored as SHA-256 hashes.
   - Device credentials are stored as SHA-256 hashes on the backend and encrypted at rest on the agent (`AES-256-GCM` with `0600` permissions).
5. **Bounded Memory & Backpressure**:
   - Terminal output is never persisted to PostgreSQL by default.
   - Scrollback ring buffer for reconnect continuity is strictly bounded (`TERMINAL_MAX_SCROLLBACK_BYTES`, default 256 KiB per session).
   - WebSocket payload sizes are capped (`MAX_WS_PAYLOAD_BYTES`, default 64 KiB) and PTY reads pause/resume based on socket backpressure.

## 3. Component Breakdown

### 3.1 `shared/` (`@remoteshell/shared`)
- Versioned WebSocket protocol (`v1`) with strict Zod schemas for every Agent, Backend, and Browser frame.
- Shared domain types, error codes, and protocol constants (payload limits, heartbeat intervals, reconnect backoff calculation).

### 3.2 `backend/` (`@remoteshell/backend`)
- **HTTP REST API** (`/api/v1/*`):
  - Auth: register, login, logout, session info, password reset request & confirm.
  - Devices: list, detail, rename, create enrollment token, rotate credential, revoke.
  - Sessions: list active terminal sessions, terminate session.
  - Audit & Diagnostics: audit event feed, system health (`/healthz`, `/readyz`), user settings.
- **WebSocket Gateway**:
  - `/ws/agent`: Authenticates outbound agent connections via device ID + bearer device secret (constant-time hash comparison), enforces connection generation IDs to evict stale sockets, handles heartbeats, and routes terminal traffic.
  - `/ws/client`: Validates `Origin` header, consumes single-use short-lived WS tickets bound to user ID + session/device ownership, and bridges browser terminal streams to the active agent socket.
- **Static Frontend Host**: Serves `frontend/dist` in production on the same origin to eliminate third-party cookie friction.

### 3.3 `agent/` (`@remoteshell/agent`)
- **Credential Manager**: Encrypted local storage (`$HOME/.remoteshell/credentials.enc`) using `AES-256-GCM`.
- **Enrollment Flow**: Consumes single-use enrollment token via HTTPS `POST /api/v1/agent/enroll`, receives `deviceId` and `deviceSecret`, and persists them locally.
- **Connection Manager**: Persistent outbound WSS client with exponential backoff + full jitter, heartbeat ping/pong watchdog, generation IDs, and graceful handling of `agent:revoke` / `4001`/`4003` close codes (stops reconnecting on revocation).
- **PTY Manager**: Manages multiple concurrent `node-pty` sessions, bounded output batching, resize (`SIGWINCH`), `SIGINT`/`SIGTERM`/`SIGHUP` handling, and clean teardown on shutdown.

### 3.4 `frontend/` (`@remoteshell/frontend`)
- React + TypeScript + Vite + Tailwind CSS + Zustand + xterm.js (`@xterm/addon-fit`, `@xterm/addon-web-links` with safe `http:`/`https:` scheme filtering).
- Dark-first developer console with Overview, Machines, Terminal Sessions, Activity, and Settings views, plus multi-tab terminal workspace with font/theme controls, latency indicator, fullscreen mode, and reconnect handling.

### 3.5 `database/`
- SQL migrations for PostgreSQL (`001_initial_schema.sql`).
- Tables: `users`, `sessions`, `password_reset_tokens`, `devices`, `device_credentials`, `enrollment_tokens`, `terminal_sessions`, `audit_events`.

## 4. Scaling & Render Free-Tier Limitations

- **Single-Instance WebSocket Routing**: Active WebSocket connections (`agentSockets`, `clientSockets`) live in Node.js process memory. Horizontal scaling across multiple backend instances would require a sticky-session load balancer or a Redis pub/sub message bus, which is intentionally omitted in v1 to keep deployment zero-cost and simple.
- **Render Free-Tier Spin-Down**: Render's free web service spins down after 15 minutes of inactivity and restarts during deploys. When this happens, active PTYs inside the agent detect the closed WebSocket; the agent enters exponential backoff with jitter and automatically re-establishes its outbound connection once Render wakes up. Browser tabs detect disconnect and guide reconnection.
- **Ephemeral Server Filesystem**: Render's container filesystem is ephemeral; all persistent state lives in Render Managed PostgreSQL.
