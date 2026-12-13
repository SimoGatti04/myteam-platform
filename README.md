# Teaming Core

[![CI](https://github.com/SimoGatti04/teaming-core/actions/workflows/ci.yml/badge.svg)](https://github.com/SimoGatti04/teaming-core/actions/workflows/ci.yml)
[![Docker CI](https://github.com/SimoGatti04/teaming-core/actions/workflows/docker-ci.yml/badge.svg)](https://github.com/SimoGatti04/teaming-core/actions/workflows/docker-ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Generic backend core (**Teaming Core**) for sports teams. It provides public and OIDC-protected HTTP APIs, PostgreSQL 16 persistence, domain rules, audit logging, CSI provider synchronization, and authoritative LIVE match ownership. Web and iOS clients live in separate repositories.

## Architecture

```mermaid
flowchart LR
  Clients["Web Public / Admin & iOS Clients"] --> API["Fastify HTTP API<br/>(apps/api)"]
  API --> Contracts["Shared Contracts<br/>(packages/contracts)"]
  API --> Stats["Stats & Standings<br/>(packages/stats)"]
  API --> CSI["CSI Mobile Adapter<br/>(packages/integrations)"]
  API --> DB[("PostgreSQL 16<br/>db/migrations 0001–0056")]
  CSI -->|Guarded Lease & Rate Limit| External["CSI Mobile API"]
```

## Core capabilities

- **Authoritative domain & security:** server-side authorization via OIDC/JWKS for `/api/v1/admin/*`, anonymous public endpoints under `/api/v1/public/*`, and `/health` / `/ready` probes.
- **LIVE match desk:** single active LIVE session worldwide with cryptographic possession proof, increasing stopwatch, participation tracking, and idempotent client device transfers.
- **Provider integration & scheduling:** guarded CSI mobile JSON adapter with PostgreSQL global lease, per-day schedule slots, and safe score/event reconciliation that preserves Admin edits.
- **Explicit schema lifecycle:** versioned SQL migrations (`0001–0056`) verified by checksum and never applied automatically at API boot.

## Workspace layout

- `apps/api/` — Fastify server, domain services (`platform/*-service.ts`), route handlers, and PostgreSQL integration.
- `packages/contracts/` — shared TypeBox schemas and DTOs.
- `packages/stats/` — pure match, player, and standings calculations.
- `packages/integrations/` — provider-neutral adapter contract and CSI mobile JSON adapter.
- `db/migrations/` — ordered PostgreSQL 16 migrations (`0001–0056`).
- `deploy/docker/` — non-root container packaging (`Dockerfile.api`).

## Local development

Requirements: Node.js `>=22.12 <27`, pnpm `10.32.1`, and PostgreSQL 16 for persistence tests.

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
pnpm db:up
pnpm db:migrate
pnpm dev
```

The API listens on `127.0.0.1:3000` by default. `GET /health` checks process liveness; `GET /ready` verifies PostgreSQL connectivity.

## Checks & testing

```sh
pnpm check
```

`pnpm check` builds all workspace packages, typechecks sources and tests, and runs unit, stats, API, and injected-provider tests (no PostgreSQL or external network required). After changing `packages/contracts/`, rebuild contracts before running targeted checks:

```sh
pnpm --filter @myteam/contracts build
```

PostgreSQL integration tests require a disposable local database whose name ends in `_test`:

```sh
TEST_DATABASE_URL=postgresql://localhost/myteam_platform_test pnpm test:integration
```

Never point integration tests at a persistent or production database. Provider tests run strictly against injected transports and offline fixtures.

## Documentation

- [Architecture & Domain Rules](docs/ARCHITECTURE.md)
- [HTTP API Reference](docs/API.md)
- [Operations & Runtime Config](docs/OPERATIONS.md)
- [Contributing](CONTRIBUTING.md)
- [Repository Rules](AGENTS.md)
- [License (MIT)](LICENSE)

> **Runtime naming:** for compatibility with deployed HTTP health contracts, OCI registries and workspace tooling, internal package scopes (`@myteam/*`), database names (`myteam_platform_test`), and the API service identifier (`myteam-platform-api`) retain their legacy `myteam` names.
