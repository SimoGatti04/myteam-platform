# Core API — current HTTP surface

This reference describes routes mounted by `apps/api/src/app.ts`. Request and response schemas live in `packages/contracts/src/` and the route modules under `apps/api/src/platform/`; those sources determine exact field-level behavior.

## Runtime and authorization

- `GET /health` checks process liveness. `GET /ready` checks PostgreSQL readiness.
- Public routes return explicit projections and apply publication and visibility rules in Core.
- `/api/v1/admin/*` routes require a verified OIDC bearer token and the configured Admin permission, including reads. LIVE sport writes also require the current session/client possession proof in dedicated headers.
- Unknown or privilege-bearing request fields are rejected on write routes. Domain writes use transactions, audit and idempotency where the operation requires them.
- Migrations are explicit and are not applied when the API starts. The current source migration chain ends at `0056-own-goal-credit-and-penalty-assist.sql`.

## Public routes

| Route | Purpose |
|---|---|
| `GET /api/v1/public/team` | Published team profile |
| `GET /api/v1/public/roster` | Public roster, optionally scoped to a season |
| `GET /api/v1/public/matches` | Published match calendar |
| `GET /api/v1/public/matches/:id` | Published match details |
| `GET /api/v1/public/matches/:id/scoreboard` | Published result and match events |
| `GET /api/v1/public/stats` | Team and player aggregates for completed matches |
| `GET /api/v1/public/player-statistics?matchId=…` | Player facts for one match |
| `GET /api/v1/public/player-statistics?competitionId=…` | Player facts for one competition |
| `GET /api/v1/public/player-statistics?seasonId=…` | Player facts for one season |
| `GET /api/v1/public/polls` and `GET /api/v1/public/polls/:id` | Published voting details |
| `POST /api/v1/public/polls/:id/votes` | Anonymous vote using the poll-scoped cookie from its detail route |
| `GET /api/v1/public/players/:id/photo` | Current public player photo |

Standings are exposed under `/api/v1/public/seasons/:seasonId/competitions/:competitionId/standings`; the compatibility route `/public/v1/seasons/:seasonId/competitions/:competitionId/standings` remains mounted. Recognition reads currently use `/public/v1/recognitions`.

The public statistics DTOs contain no coverage counters, partial/incomplete categories, or completeness warnings. A fact that is genuinely not known remains null or absent; the API does not invent a zero. Hidden values are filtered before aggregation and are not exposed through ordering or metadata.

## Admin route groups

The route modules mount protected operations for:

- Team profile, seasons, roster memberships and players.
- Opponents, competitions, competition participants, matches, schedules, results, events and participation corrections.
- Match lineups and explicit visibility overrides.
- Poll creation, candidate selection, opening, closing, announcement and administrative results.
- Manual recognitions and their publication, correction, revocation and audit.
- Player photos.
- Competition standings rules, point adjustments and manual historical standings.

The exact schemas are defined beside each route and exported from `packages/contracts/src/index.ts`.

## Provider synchronization

CSI is registered through the generic provider API and the active mobile JSON adapter. It does not use the retired HTML scraper or old CSI preview/confirm workflow.

| Route | Purpose |
|---|---|
| `GET /api/v1/admin/integrations/providers` | Current provider capabilities |
| `POST /api/v1/admin/integrations/providers/:providerId/discover` | Scoped provider discovery |
| `POST /api/v1/admin/integrations/providers/:providerId/snapshots` | Acquire a normalized source snapshot |
| `POST /api/v1/admin/competitions/import` | Create the provider binding and import a selected snapshot |
| `GET/PUT /api/v1/admin/competitions/:competitionId/provider-binding` | Read or update the binding |
| `PUT /api/v1/admin/competitions/:competitionId/provider-binding/schedule` | Set daily local-time slots for automatic sync |
| `POST /api/v1/admin/competitions/:competitionId/provider-binding/detach` | End the active binding and retain its history |
| `POST /api/v1/admin/competitions/:competitionId/sync-now` | Request a manual sync |
| `GET /api/v1/admin/integrations/provider-sync-runs/:runId` | Read durable sync status/history |
| `GET /api/v1/admin/matches/:matchId/provider-details` | Read provider match details |
| `POST /api/v1/admin/matches/:matchId/provider-refresh` | Refresh provider match details |

Some provider and standings operations also retain the `/admin/v1` compatibility prefix. The retired `/api/v1/admin/integrations/csi/*` preview/discovery routes are not mounted and return `404`.

An active server-side CSI policy must authorize the exact campaign and operation. The guarded transport enforces scope, request pacing, response limits and persistent stop conditions. A valid numeric result is applied automatically while retaining source provenance; the Core keeps durable sync history. The automatic scheduler uses the binding's configured daily slots, with `23:00 Europe/Rome` as the default. PostgreSQL deduplicates each binding/date/slot across API replicas.

## LIVE routes

Match reads use one Core-derived status across Admin and Public: while a LIVE session is active, both match DTOs return `status: "in_progress"`. The `isLive` flag on the public DTO remains an operational signal for LIVE score and clock loading; it is not used as a second displayed match status.

`GET /api/v1/admin/live/state` reloads the durable session, match, result, events, clock and period-transition history. Session acquisition, resume, close, emergency termination, manual new sessions and consensual transfer are in `live-session-routes.ts` and `live-transfer-invitation-routes.ts`.

Sport commands use `/api/v1/admin/live/commands/`:

- `match-events` for goals, cards and event facts.
- `match-score` for the live score.
- `sport-clock` for the count-up clock, manual pause/resume and manual period progression.
- `starting-lineup` to durably initialize participation when the sport clock has started but no player intervals exist yet; it is idempotent and fenced by current LIVE ownership and clock revision.
- `substitution` for a paired ordinary substitution.
- `match-clock` is the older checkpoint clock and is not the sporting clock used by current LIVE clients.

Offline commands and their reconciliation receipts use `/api/v1/admin/live/offline-commands`. Each operation checks current ownership; command retries return the durable receipt rather than applying a second write. The period clock does not stop at nominal duration. Timeout handling is a manual pause. A red card closes the player's participation without requiring an incoming player.

`PATCH /api/v1/admin/matches/:id/events/:eventId` can correct a goal's subtype as well as its timing and attribution. For an own goal, `side` identifies the team that committed it and `creditedSide` identifies the team awarded the goal; Admin selects the credited team, and the Core records the committing team as the opposite side. The score, team statistics and public event placement follow `creditedSide`. Changing a goal subtype preserves its credited team and does not change the score. Own goals and penalty goals cannot have an assist; only regular goals can.

## Source map

- Base platform routes: [`apps/api/src/platform/routes.ts`](../apps/api/src/platform/routes.ts)
- Providers: [`apps/api/src/platform/providers/provider-routes.ts`](../apps/api/src/platform/providers/provider-routes.ts)
- LIVE: [`apps/api/src/platform/live-command-routes.ts`](../apps/api/src/platform/live-command-routes.ts), [`apps/api/src/platform/live-session-routes.ts`](../apps/api/src/platform/live-session-routes.ts)
- Statistics: [`apps/api/src/platform/stats-routes.ts`](../apps/api/src/platform/stats-routes.ts)
- Shared schemas: [`packages/contracts/src/index.ts`](../packages/contracts/src/index.ts)
