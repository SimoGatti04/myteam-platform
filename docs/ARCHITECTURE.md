# Core API — architecture and module boundaries

**Documentation reconciled: 2026-11-25.** This is a portable, code-facing description of the backend repository. Implementation and deployment may be incomplete; inspect source and tests for effective state. Historical snapshots are under `archive/`.

## Runtime and packages

The backend is one modular TypeScript/Fastify application with PostgreSQL 16, not a collection of network microservices. `apps/api/src/app.ts` composes routes, authentication and dependencies; `index.ts` boots HTTP and scheduling. `apps/api/src/config.ts` reads validated configuration. The shared `packages/contracts/src/platform.ts` TypeBox schemas define request/response DTOs; `packages/stats/src` contains pure statistical aggregators and types; `packages/integrations/src` contains adapters and contracts for external data sources.

The `apps/api/src/platform` directory currently includes reusable use cases and HTTP routing. `service.ts` still implements multiple vertical slices; newer live-ownership code is split between `domain/` (rules), `application/` (use cases), and `persistence/` (SQL, transactions, locks). This is an **incrementally modularized monolith**. A target separation of HTTP -> application -> domain/ports -> PostgreSQL/provider adapters is approved in principle, but not all modules have been extracted. Do not infer completion from directory names alone; preserve API behavior while extracting coherent use cases.

## Authorization and database

Public endpoints project only allowed fields, while all admin endpoints require validated OIDC bearer identity and the configured admin permission, including admin GETs. A live session additionally requires a valid possession proof for mutations of an owned match, checked inside the same transaction as the mutation. The single-active-session rule is backed by a PostgreSQL constraint. The client UI never authorizes a mutation by itself.

PostgreSQL migrations are versioned in `db/migrations/`, and the repository contains the chain through `0049`: 0025 competition participants and match home/away, 0026 stable lineup subjects, 0027 server sport clock, 0028/29 standings and visibility, 0030–32 event identity/participation/atomic goal score, 0033 seasons/calendar, 0034 provider bindings and snapshots, 0035 media, 0036 event retirement, 0037 LIVE transfer/new-session/custody, 0038 automatic session timeout, 0039 transfer invitations, 0040 team social URL, 0041 unknown match status, 0042 certain played-at timestamp, 0043 public-by-default matches, 0044 optional competition participant to opponent links, 0045 match archive/manual-delete graph, 0046 public matchday calendar, and 0047 seasonal roster active/archive marker, 0048 score placeholder goals, and 0049 score-placeholder backfill. Database migrations are applied separately and must be tested on a fresh and populated PG16 _test database, never inferred from HTTP health. The API does not migrate the DB implicitly at startup. Changes to a schema must preserve established IDs, audit and client state, and be tested against a dedicated PostgreSQL 16 database. A companion migration in an unmerged branch must not reuse a number already allocated on the integration branch.

## Data flows and boundaries

- **Admin:** authenticated HTTP -> TypeBox validation -> application service -> transaction/ownership/authorization -> PostgreSQL -> audit -> DTO.
- **Public:** anonymous read -> query -> server-side visibility filtering -> DTO; the voting write flow uses a signed per-poll anonymous browser cookie returned on the preceding detail GET, and PostgreSQL enforces deduplication. No API returns individual voting ballots to Admin or Public.
- **LIVE:** one global active session, owner proof per client/session, idempotent command IDs and ACK only after commit. Closed-session custody is **not** equivalent to applying a sports event.
- **External source:** an adapter returns normalized snapshots with provenance and an explicit distinction between acquisition validity, official result status and supported categories/attributes. Generic Core rules must not depend on provider names, URLs or parsers. External changes never bypass active-LIVE ownership, field precedence or audit.
- **Canonical reads:** provider snapshots are inputs, not the read model. Admin/Public DTOs and derived standings resolve team identity from internal records: `team_profile` for the managed team and `opponents` for linked participants. Provider participant name/logo is used only as a fallback when no central record exists. External logo URLs are allowed; the canonical row remains internal.
- **Player deletion:** a player with match history, lineup/participation/events, poll candidacy or recognitions is protected by `RESTRICT` and `409 player_in_use`. Roster memberships and the current portrait are owned by the player and are removed with it when no blocking reference exists. The Admin UI previews the grouped references first.

## Current technical limitations

The module layout is not evidence of delivery. [STATUS](STATUS.md) distinguishes implemented source from verified behavior and the remaining work in [ROADMAP](ROADMAP.md). Auto-close `0038`, the participant FK fix, Public player statistics and the guarded CSI transport are in the integrated source. CSI network access remains opt-in and fail-closed when no valid campaign is present; extended scheduling and production need separate approval. No test or document here certifies a deployment.

This public description intentionally contains no owner-specific domain, network address, secret topology, private workspace path, release context or privileged procedure.
