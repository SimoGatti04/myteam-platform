# Backend — API Core

Start with the [README](README.md) and open only the extra document relevant to your change.

- The Core owns APIs, domain rules, authorization and persistence. Keep access checks on the server.
- If a shared DTO changes, mention the impact on Web and iOS clients.
- Add a new migration for schema changes; do not edit migrations that have shipped.
- Keep provider tests offline with fixtures. Never send real CSI requests as a test.
- Preserve existing edits and keep private workspace material and credentials out of this repository.

Use `pnpm check` when useful. For database or migration changes, run the PostgreSQL integration suite against a disposable local database ending in `_test`. CI runs automatically for pull requests.
