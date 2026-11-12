# Backend status — 12 November 2026

- This is an independent Git checkout with its own pnpm workspace and lockfile. API, contracts, stats, and integrations are built/tested through root package scripts; historical `apps/web` remains in this repository snapshot but is not needed by the documented backend commands.
- The standalone commands are documented in `README.md` and `docs/OPERATIONS.md` (`pnpm install --frozen-lockfile`, `pnpm check`, and isolated `pnpm test:integration`).
- No backend install/build/test was run in this autonomy check; the checkout has no linked `node_modules`. Existing S11 test results are not evidence of a test in this checkout.
- No push, merge, or deployment was performed.

**Next:** provision dependencies from this repository's lockfile, then run the documented checks before claiming standalone build readiness.
