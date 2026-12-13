# Teaming Core — Architecture & Domain Rules

This document makes `teaming-core` self-explanatory for contributors working directly on this repository. Detailed HTTP endpoints and schemas live in [API.md](API.md) and `packages/contracts/`.

## Immutable architectural decisions

Four foundational choices define the repository boundaries and must not be altered without explicit maintainer approval:

1. **Generic public Core decoupled from branded clients:** `teaming-core` contains no team-specific branding, logos, private credentials or client UI assets. Web and native clients live in separate repositories.
2. **Isolated Public and Admin client boundaries:** Public anonymous reads/votes never require Admin code or OIDC sessions; Admin routes stay isolated under `/api/v1/admin/*` and `/admin/v1/*`.
3. **External OIDC only (no proprietary password auth):** Admin permissions (`OIDC_ADMIN_SCOPE`, default `platform:admin`) are verified via OIDC/JWKS (`OIDC_*` or `LOGTO_*`). The Core never stores passwords or manages login credentials.
4. **Explicit SQL migrations, never on boot:** Schema changes live as immutable numbered files in `db/migrations/` and are applied explicitly (`pnpm db:migrate`), never automatically when the API starts.

Everything else (internal service/module structure, optimizations, and domain enhancements) is open to improvement proposals backed by tests.

## Core domain rules

- **Canonical team & opponent identity:** Managed team name and crest come from `team_profile`; linked opponents come from `opponents`. Provider imports may fill empty metadata but never overwrite non-empty internal values.
- **Competitions & third-party matches:** Each competition is bound to one immutable internal team at creation/import. Third-party matches track only calendar, status and score; managed-team matches also support lineups, participation, events and polls.
- **Match lifecycle & deletion:** New manual and imported matches are published immediately (`to_be_scheduled` without a date, promoted to `scheduled` once a date is set even if time is null). Manual matches can be cascade-deleted; provider-imported matches are archived/restored instead.
- **Roster & lineups:** One roster per season (`active` vs `archive`). Players can be permanently deleted only when free of participation, events, polls and recognitions (`409` otherwise). Lineups manage eligible squad (`convocati`); starters are chosen in LIVE flow.
- **Scores, own goals, assists & placeholders:** Scores and events are separate facts; a known score without events produces symmetric `score_placeholder` rows without inventing scorers or timestamps, and Admin corrections survive subsequent syncs. On goal events, `creditedSide` is the awarded team (`side` is the committing team on own goals); changing goal subtype never flips the score. Assists apply only to regular goals (never penalties or own goals). Opponent goals/cards do not use an opponent lineup; there are no opponent substitutions.
- **Global LIVE session & offline sync:** Only one active LIVE session exists globally at a time. Sport writes require Admin OIDC token plus active session possession proof (`POST /api/v1/admin/live/...`). Both Admin and Public receive `status: "in_progress"` while a LIVE session is active (`isLive` on public DTOs is an operational signal to load LIVE scoreboard data). Stopwatch (`elapsed_total_ms`) counts up manually with no automatic stop at nominal duration (timeouts are manual pauses). First starter occupies the goalkeeper slot; ordinary substitutions pair outgoing/incoming players; red cards close participation alone. Consensual device transfer requires the destination to hold its new proof before `accept` and blocks while offline client commands remain pending. Offline retries use stable `commandId` idempotency and durable receipts.
- **CSI integration & scheduler:** Only the guarded CSI mobile JSON adapter (`packages/integrations/src/csi/mobile/`) is supported (no HTML scraping), protected by an active server policy, PostgreSQL global lease, >=1s pacing and fail-closed stops. Valid numeric results apply automatically preserving provenance. Daily automatic sync uses `Europe/Rome` `HH:mm` slots (default `23:00`), deduplicated in PostgreSQL across replicas.
- **Statistics, standings, polls & media:** Public stats filter `hidden` items before aggregation and leave unknown values `null`/absent (never invented zeros, `missing` markers or completeness warnings). Standings include valid completed and live matches. Polls use best-effort anonymous signed cookies scoped per poll (`hidden`, `full`, `winners`; 0 votes = 0 winners). Manual recognitions are separate and audited. Player photos are validated server-side and only the active photo is exposed.

## Client integration overview

Clients talk to Teaming Core over HTTP JSON:

- **Public reads/votes:** `GET /api/v1/public/*` (and `/public/v1/.../standings`, `/public/v1/recognitions`), `POST /api/v1/public/polls/:id/votes`, plus `GET /health` and `GET /ready`.
- **Admin & LIVE:** `OIDC` bearer token + `platform:admin` scope on `/api/v1/admin/*` and `/admin/v1/*`. Live sport mutations require active LIVE session headers/proof.
- **Local integration:** Start the API on `http://127.0.0.1:3000` (`pnpm db:up && pnpm db:migrate && pnpm dev`) and point your frontend/mobile client to `http://127.0.0.1:3000` (or same-origin dev proxy forwarding `/api`, `/public/v1`, and `/admin/v1`). Public reads work with empty `OIDC_*`; Admin routes require valid `OIDC_*` configuration (and `LIVE_ACQUIRE_ENABLED=true` to test LIVE acquisition).
