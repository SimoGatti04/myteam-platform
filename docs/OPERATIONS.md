# Backend operations

## Local API and database

1. Install from the lockfile and copy `.env.example` to a local `.env`.
2. `pnpm db:up` starts the development PostgreSQL 16 service; the volume persists when the container stops.
3. `pnpm db:migrate` applies the current migration chain explicitly.
4. `pnpm dev` starts the API. `GET /health` checks process liveness; `GET /ready` checks PostgreSQL.

API startup does not apply schema changes. Keep development, integration-test and deployed database URLs separate. Do not remove persistent volumes as a routine test cleanup.

## OIDC Admin access

The API accepts a generic OIDC configuration using `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL` and `OIDC_ADMIN_SCOPE`. Compatible `LOGTO_*` names are also accepted, but conflicting generic and legacy values fail closed. Admin routes return an error when the verifier or required permission is not configured. Automated tests use local signing keys; do not change a real identity provider to make a local test pass.

The Web Account Center links are client settings. Username and password changes occur on the identity provider's official account pages; the API does not collect credentials.

## Trusted proxy

`TRUST_PROXY` is empty by default, so forwarded client and scheme headers are ignored. If a deployment terminates TLS or rewrites client addresses at a proxy, configure only the known proxy IP/CIDR or a bounded hop count. Trust-all values are rejected. Cluster and ingress configuration belong to the deployment repository.

## CSI provider synchronization

The active CSI adapter reads the mobile JSON API only. No HTML scraper or retired preview/confirm route is part of the current service.

- Provider network access remains closed unless the deployment explicitly enables it and supplies an exact server-side CSI campaign policy.
- The guarded transport enforces provider scope, serial requests, the minimum request interval, response limits and persistent stop conditions.
- Automatic sync requires `automaticSync=true` in the active policy and an active provider binding and season. The binding stores local `HH:mm` slots in `Europe/Rome` and defaults to `23:00`. An empty list disables scheduled runs for that binding. The server policy has no expiration date. A valid legacy `expiresAt` field is accepted and ignored. Set `enabled=false` to revoke the campaign globally, or set `automaticSync=false` to disable its scheduler.
- Each binding/date/slot is deduplicated in PostgreSQL, including across API replicas. Durable sync history remains available to Admin.
- Tests must inject the transport. Do not use a real provider request to validate code or schema.

## Changes to deployed environments

Deployment configuration, secrets, database backups, restore drills, release images and ingress are managed outside this repository. A migration or image build here does not authorize or perform a deployment. Follow the owning deployment runbook and verify the target database before any persistent schema change.
