# Backend architecture

MyTeam Platform Core is a modular TypeScript/Fastify service backed by PostgreSQL 16. The Web and iOS clients are independent consumers. The repository owns the durable domain state, authorization checks, public projections and provider synchronization.

## Modules

- `apps/api/src/app.ts` composes HTTP routes and dependencies; `src/index.ts` starts the API and periodic jobs.
- `apps/api/src/platform/` contains domain services and route groups. LIVE ownership and command processing also use dedicated `domain/`, `application/` and `persistence/` modules.
- `packages/contracts/` defines shared TypeBox request and response schemas.
- `packages/stats/` contains pure aggregation and standings calculations.
- `packages/integrations/` defines the provider adapter contract and the CSI mobile JSON API adapter.
- `db/migrations/` contains ordered, explicit schema changes. The current source chain ends at migration `0056`.

The code is a modular monolith; directory names do not imply that every use case has already been extracted from the platform service.

## Authorization and persistence

Admin reads and writes require a verified OIDC bearer identity and the configured Admin permission. Public routes return explicit DTOs after server-side publication and visibility filtering. LIVE sport writes additionally verify the current session, owner, client and possession proof in the write transaction.

Migrations run explicitly and never during API startup. The newest source migrations add per-binding daily sync slots (`0052`), remove obsolete visibility/incomplete markers (`0053–0054`), remove retired import/conflict storage (`0055`), and align own-goal credit with the awarded side while prohibiting penalty assists (`0056`). Earlier migrations remain immutable history; `0056` defines the current database shape after upgrade.

## Data flows

- **Admin:** authenticated request → schema validation → domain service → ownership/revision checks → transaction → audit → response DTO.
- **Public:** anonymous request → publication and visibility filtering → derived projection → response DTO. Hidden facts are excluded before standings or statistics are calculated.
- **LIVE:** one global active session, proof-bound sport writes, durable command receipts, count-up clock with manual pause and period changes, and offline command reconciliation. While a session is active, Core returns `in_progress` as the shared Admin/Public match status. Public `isLive` remains an operational signal for loading the LIVE scoreboard, not a second display status.
- **Provider:** a scoped adapter acquires normalized CSI mobile facts. Core validates and applies eligible results automatically, keeps provenance and durable sync history, and retains Admin edits through the ordinary match tools.

Provider results are never used as a substitute for internal identity records. The configured team profile and opponent records remain the canonical source for public identity.

## Current constraints

CSI automatic synchronization uses daily binding slots in `Europe/Rome`, defaulting to `23:00`. Admin can change the slot list. The server requires an exact active campaign policy, a current binding/season, global request pacing and persistent stop conditions. The scheduler does not use the retired CSI preview/confirm flow.

The public statistics contracts have no coverage or incomplete-data indicators. Unknown source values remain null or absent. Technical identity, authorization, privacy, range, revision, idempotency and transaction checks remain active.

See [STATUS](STATUS.md) for checks run on the current checkout and [ROADMAP](ROADMAP.md) for remaining verification.
