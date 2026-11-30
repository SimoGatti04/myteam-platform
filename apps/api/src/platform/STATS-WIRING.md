# Public stats wiring (R5)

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

- The singleton team profile (`team_profile.id = 1`) must exist and be published
  (`published_at IS NOT NULL`). The check, match/event queries and award queries
  run in the same `REPEATABLE READ READ ONLY` snapshot; a race cannot mix an
  unpublished team with published metrics.
- Published matches only; the public loader has no publication flag and its SQL
  hard-codes `m.published_at IS NOT NULL`. Match/event/award SQL also carries a
  defensive `EXISTS` predicate on the published team profile.
- A missing or unpublished team profile returns `404 public_team_not_found` from
  the public route, with no stats payload. Internally the read model distinguishes
  `PublicTeamVisibilityError.reason = "missing" | "unpublished"`.
- Completed matches only; official matches by default.
- Friendlies are excluded unless `includeFriendlies=true`.
- No raw match/event rows, assists or minutes are returned.
- `recordedMatches` and `recordedAppearances` are explicitly named as recorded
  values; partial coverage is not presented as a complete season total.
- The public DTO contains only `scope`, `team`, `players` and `leaderboards`.
  Backend coverage counters, warnings and source diagnostics stay internal and
  are never exposed by the public route.
- Appearances are event-derived only. A roster/lineup row alone is never treated
  as an appearance, and no assists/minutes aggregates are exposed.
- POTM/POM come only from announced Core polls; generic polls are ignored.
  Shared winners are preserved. Historical admin awards are not modeled yet.
- W/D/L and GF/GS are computed only for completed matches with a result; missing
  results do not invent a score.
- `team.streak` remains the chronological result-only series for compatibility.
  `team.recentForm` adds the latest five scored results, oldest to newest, as
  `{ outcome, opponentName }`; the name is the canonical public opponent name
  when available and `null` when the opponent identity is not registered.
  Hidden results and unpublished matches do not appear in this list.

## Current data gaps

Migrations `0001`/`0002` have no confirmed lineup/participation table, no
individual minutes model, no aggregate assist model and no historical award
table. The current read model therefore records the internal diagnostics
`lineups_not_modeled` and `historical_awards_not_modeled`, and all match roster
coverage is `result_only`. These diagnostics are not part of the public DTO.

`loadAdminStatsSource` is a separate diagnostics loader for an authenticated
admin boundary. It is intentionally not mounted by the public route.

PostgreSQL integration tests always apply the platform schema plus Core
migration `0003` in every ephemeral schema. `CORE_VOTING_MIGRATION_PATH` is a
required gate input; there is no silent compatibility-test skip.

## Merge gates

- R5 still does not mount the route in `app.ts`: the feature is not released
  until Core performs the cross-ownership wiring below.
- Core must register `registerPublicStatsRoutes` in `app.ts` (cross-ownership).
- Web can consume the public DTO only after that registration.
- Root `pnpm-workspace.yaml` / `pnpm-lock.yaml` currently include
  `packages/stats`; this worktree must be merged preserving that registration
  while coordinating any CSI S6 workspace/lock change.
