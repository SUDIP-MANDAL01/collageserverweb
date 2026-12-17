# RemoteShell Security Architecture & Audit

## 1. Threat Model

RemoteShell provides interactive shell access to a user's Linux account. A compromise of authentication, WebSocket routing, or enrollment would grant shell execution on the target host. All layers enforce defense-in-depth.

## 2. Transport & WebSocket Security

- **TLS / HTTPS / WSS**: Production deployments use Render's TLS termination (`https://` and `wss://`). The Ubuntu agent explicitly refuses `ws://` and `http://` for non-localhost endpoints.
- **Origin Validation**: Browser WebSocket upgrades on `/ws/client` strictly check the HTTP `Origin` header against `ALLOWED_ORIGINS`, blocking Cross-Site WebSocket Hijacking (CSWSH).
- **Single-Use Short-Lived WS Tickets**: Browsers exchange an authenticated HTTPS session (with CSRF protection) for an HMAC-SHA256 signed WebSocket ticket (`60s` TTL, bound to `userId`, `deviceId`, `sessionId`, and `jti` nonce). Tickets are consumed once on upgrade and cannot be replayed.
- **Strict Payload Bounds**: WebSocket servers enforce `maxPayload` (`64 KiB` default) and Zod runtime schema validation on every incoming frame.

## 3. Authentication & Session Hygiene

- **Password Hashing**: Passwords are hashed using **Argon2id** (`64 MiB` memory cost, `3` iterations).
- **Sessions**: Stored server-side in PostgreSQL as SHA-256 hashes (`sessions.token_hash`). Cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` in production.
- **CSRF Protection**: State-changing API requests (`POST`, `PATCH`, `DELETE`) require both a valid session cookie and a matching `X-CSRF-Token` header verified via `crypto.timingSafeEqual`.
- **Rate Limiting**: Login, registration, password reset, and agent enrollment endpoints enforce IP-based rate limits (`429 Too Many Requests`).

## 4. Device Enrollment & Agent Isolation

- **Single-Use Enrollment Tokens**: Tokens expire in 10 minutes, are stored as SHA-256 hashes, and are atomically marked `used_at` inside a database transaction on first registration.
- **Credential Storage**:
  - Backend stores only the SHA-256 hash of `deviceSecret` (`device_credentials.secret_hash`) and compares via `crypto.timingSafeEqual`.
  - Ubuntu agent encrypts credentials at rest in `$HOME/.remoteshell/credentials.enc` using **AES-256-GCM** with HKDF-derived keys and `0600` file permissions (`0700` directory).
- **No Root / No Sudo**: The agent runs strictly under the user's normal Linux UID/GID. `REMOTESHELL_*` environment variables are stripped from spawned PTY environments.
- **Immediate Revocation**: Revoking a device invalidates its `device_credentials` in PostgreSQL, closes active terminal bridges, sends `agent:revoke`, and closes the WebSocket with code `4003`, causing the agent to stop reconnecting permanently.

## 5. Privacy & Logging

- **No Terminal Content Persistence**: Terminal input/output is never stored in PostgreSQL and never logged by default.
- **Log Redaction**: Pino redacts `authorization`, `cookie`, `x-csrf-token`, `password`, `deviceSecret`, `token`, `ticket`, and terminal `data` fields.
- **Safe Terminal Link Handling**: `xterm.js` `WebLinksAddon` filters clicked links to allow only `http:` and `https:` schemes with `noopener,noreferrer`.
