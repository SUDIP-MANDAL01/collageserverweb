# Database Design & Migrations

RemoteShell uses PostgreSQL in production (Render Managed PostgreSQL) and supports SQLite (`node:sqlite`) for zero-config local development and automated test isolation.

## Tables

- `users`: User accounts with Argon2id password hashes.
- `sessions`: Server-side user sessions (`token_hash`, `csrf_token`, expiration, revocation).
- `password_reset_tokens`: Short-lived single-use password reset tokens (hashed).
- `devices`: Registered Ubuntu machines owned by a user, status (`pending`, `online`, `offline`, `revoked`), platform metadata, and `last_seen_at`.
- `device_credentials`: Active and rotated SHA-256 hashes of device bearer credentials.
- `enrollment_tokens`: Single-use 10-minute enrollment tokens (hashed).
- `terminal_sessions`: Terminal session metadata (`title`, `status`, `cols`, `rows`, timestamps). **Terminal output is never stored in the database.**
- `audit_events`: Security and lifecycle audit log (`agent_connected`, `device_registered`, `device_revoked`, `auth_failed`, `terminal_created`, `terminal_closed`, etc.).

## Retention Policy

- Expired `sessions`, `enrollment_tokens`, and `password_reset_tokens` are pruned periodically (`> 7 days` past expiration).
- Closed `terminal_sessions` older than 30 days and `audit_events` older than 90 days can be purged by the scheduled cleanup job.
