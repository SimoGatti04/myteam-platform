# MyTeam Platform Core

Generic backend for the MyTeam Platform. It provides public and protected HTTP APIs, PostgreSQL persistence, domain rules, audit records, provider synchronization and LIVE match ownership. Web and iOS clients live in separate repositories.

## Modules

- `apps/api/` — Fastify service, domain services, API routes and database migrations.
- `packages/contracts/` — shared TypeBox schemas and DTOs.
- `packages/stats/` — pure match, player and standings calculations.
- `packages/integrations/` — provider-neutral adapter contract and the CSI mobile JSON API adapter.
- `db/migrations/` — ordered PostgreSQL schema changes; migrations run explicitly, never at API boot.

The API validates authorization, ownership, input values, revisions and idempotency at the server boundary. Public projections apply the configured visibility rules before returning data.

## Local development

Requirements: Node.js `>=22.12 <27`, pnpm `10.32.1`, and PostgreSQL 16 for persistence tests.

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
pnpm db:up
pnpm db:migrate
pnpm dev
```

The API listens on `127.0.0.1:3000` by default. `GET /health` checks process liveness; `GET /ready` also checks PostgreSQL. Admin APIs fail closed when OIDC verification or the required admin role is unavailable.

## Provider synchronization

The active CSI integration uses its mobile JSON API. It does not use the retired HTML scraper or the retired preview-and-confirm import API. Provider bindings retain synchronization history and can run manually or on their configured daily slots. Automatic CSI network access requires an enabled server-side policy scoped to the exact group. The policy has no expiration date. Requests remain guarded and rate limited. An administrator can clear a binding’s daily slots to stop its scheduled runs.

## Checks

```sh
pnpm check
```

PostgreSQL integration tests require a dedicated local database whose name ends in `_test`:

```sh
TEST_DATABASE_URL=postgresql://localhost/myteam_platform_test pnpm test:integration
```

Never point integration tests at a persistent or production database. Provider tests use injected transports and local fixtures.

## Current documentation

- [Architecture](docs/ARCHITECTURE.md)
- [HTTP API](docs/API.md)
- [Current implementation status](docs/STATUS.md)
- [Remaining work](docs/ROADMAP.md)
- [Testing](docs/TESTING.md)
- [Operations](docs/OPERATIONS.md)
- [Active decisions](docs/decisions/README.md)
- [Repository instructions](AGENTS.md)
