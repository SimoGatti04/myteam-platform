# Backend — API Core

- Start with the [README](README.md) and [Architecture & Domain Rules](docs/ARCHITECTURE.md), then open [API.md](docs/API.md) or [OPERATIONS.md](docs/OPERATIONS.md) as needed.
- **Immutable architectural choices:** keep `teaming-core` generic without client branding/assets, keep Public/Admin authorization strictly separated, use external OIDC only (no proprietary password auth), and keep SQL migrations explicit (never run at API boot).
- Implementation improvements, refactoring and new features inside these boundaries are welcome.
- The Core owns APIs, domain rules, authorization and persistence. Keep access checks on the server.
- If a shared DTO changes, mention the impact on Web and iOS clients.
- Add a new migration for schema changes; do not edit migrations that have shipped.
- Keep provider tests offline with fixtures. Never send real CSI requests as a test.
- Preserve existing edits and keep private workspace material and credentials out of this repository.

Use `pnpm check` when useful. For database or migration changes, run the PostgreSQL integration suite against a disposable local database ending in `_test`. CI runs automatically for pull requests.
