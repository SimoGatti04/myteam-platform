# @myteam/stats

Pure TypeScript aggregations for completed matches, player participation, goals, cards, awards and competition standings. The package has no database, network or UI dependency.

## Current rules

- Official completed matches are included by default. Friendlies are included only when requested; season and competition filters are optional.
- A player appearance comes from a recorded start, substitution, explicit played-in-match fact, or an identified match event. Being listed on the lineup alone does not count as having played.
- Minutes stay `null` when the source facts cannot establish a duration. The package does not publish a partial-data classification or convert an unknown duration into zero.
- Awards are counted only when their match or award record establishes eligibility.
- Standings use the recorded valid results and configured tie-break rules. Unresolved ties remain tied.

Public response shapes and visibility filtering are owned by the API, not this package. See [`apps/api/src/platform/stats-read-model.ts`](../../apps/api/src/platform/stats-read-model.ts) and [`apps/api/src/platform/public-player-statistics.ts`](../../apps/api/src/platform/public-player-statistics.ts).

## Checks

```sh
pnpm --filter @myteam/stats build
pnpm --filter @myteam/stats typecheck
pnpm --filter @myteam/stats test
```
