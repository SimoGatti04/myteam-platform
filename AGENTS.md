# Backend repository instructions

This repository is the portable backend for MyTeam Platform. Before changing it, read [`README.md`](README.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/STATUS.md`](docs/STATUS.md), [`docs/TESTING.md`](docs/TESTING.md), [`docs/OPERATIONS.md`](docs/OPERATIONS.md), and the relevant active decision in [`docs/decisions/`](docs/decisions/README.md).

## Boundaries

- Core owns domain rules, persistence, public projections and protected Admin APIs. Enforce authorization and LIVE ownership on the server.
- Coordinate shared DTO changes with the Web and iOS consumers and their tests. Keep the public contract independent of any particular UI.
- Keep provider transport injected and fail closed on invalid scope, unexpected response shape, redirects, challenge responses or network errors. Tests use fixtures and must not contact a provider.
- Keep migrations explicit. Do not apply a migration to a persistent database as part of ordinary local development.
- Do not add credentials, private host details or workspace-only instructions to this repository.
- Do not modify deployment infrastructure from this repository.

## Verification

Use the checks documented in [`docs/TESTING.md`](docs/TESTING.md). PostgreSQL integration tests require an isolated local database with a name ending in `_test`. If the required test service is unavailable, report the exact check that could not run; do not substitute a persistent environment.

Update [`docs/STATUS.md`](docs/STATUS.md) only with results observed on the current working tree. Do not preserve superseded snapshots beside the current documentation; Git history records earlier versions.
