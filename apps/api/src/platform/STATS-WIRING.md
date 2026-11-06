# Public stats wiring (R3)

This slice owns only the new files:

- `stats-read-model.ts`
- `stats-public-contract.ts`
- `stats-routes.ts`

It does **not** modify Core-owned `app.ts`, `routes.ts`, `service.ts`, contracts,
`apps/web`, or `db`.

## Core wiring after QA

Core can expose the route after `options.pool` has been validated, without
changing any stats contract or query:

```ts
import { registerPublicStatsRoutes } from "./platform/stats-routes.js";

// inside createApp, after registerPlatformRoutes:
if (options.pool) {
  registerPublicStatsRoutes(app, options.pool);
}
```

The route is `GET /api/v1/public/stats`. Accepted query fields are only:

- `seasonId` (uuid)
- `competitionId` (uuid)
- `includeFriendlies` (boolean, default false)

Unknown query fields are rejected with `400 request_validation_failed`, including
a hostile `publishedOnly=false`.

## Public semantics

- Published matches only; the public loader has no publication flag and its SQL
  hard-codes `m.published_at IS NOT NULL`.
- Completed matches only; official matches by default.
- Friendlies are excluded unless `includeFriendlies=true`.
- No raw match/event rows, assists or minutes are returned.
- `recordedMatches` and `recordedAppearances` are explicitly named as recorded
  values. `coverage.resultCoverage` and the missing-result counters expose partial
  result coverage.
- Appearances are event-derived only (`confirmed_entry_only`). A roster/lineup
  row alone is never treated as an appearance.
- POTM/POM come only from announced Core polls; generic polls are ignored.
  Shared winners are preserved. Historical admin awards are not modeled yet.
- W/D/L and GF/GS are computed only for completed matches with a result; missing
  results do not invent a score.

## Current data gaps

Migrations `0001`/`0002` have no confirmed lineup/participation table, no
individual minutes model, no aggregate assist model and no historical award
table. The current read model therefore reports `lineups_not_modeled` and
`historical_awards_not_modeled`, and all match roster coverage is `result_only`.

`loadAdminStatsSource` is a separate diagnostics loader for an authenticated
admin boundary. It is intentionally not mounted by the public route.

## Merge gates

- Core must register `registerPublicStatsRoutes` in `app.ts` (cross-ownership).
- Web can consume the public DTO only after that registration.
- Root `pnpm-workspace.yaml` / `pnpm-lock.yaml` currently include
  `packages/stats`; this worktree must be merged preserving that registration
  while coordinating any CSI S6 workspace/lock change.
