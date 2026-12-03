# Core API service

Fastify entry point for the MyTeam Platform API. The service mounts public read routes and protected Admin routes over PostgreSQL-backed domain services.

- Start locally with `pnpm dev` from the backend workspace.
- Run migrations explicitly with `pnpm db:migrate`; API startup does not migrate the database.
- `GET /health` checks process liveness; `GET /ready` checks PostgreSQL readiness.
- Public routes return explicit visibility-filtered DTOs. Admin routes require verified OIDC identity and server-side authorization.
- Provider imports use the current provider-neutral adapter and preserve durable sync history. The retired `/integrations/csi` preview/apply route is not mounted.

See the [API reference](../../docs/API.md), [architecture](../../docs/ARCHITECTURE.md), [operations](../../docs/OPERATIONS.md) and [testing guide](../../docs/TESTING.md).
