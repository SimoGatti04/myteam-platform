# Integrations workspace

Provider adapters for `myteam-platform`. Adapters submit source-attributed inputs through Core domain services; they never write public projections directly.

## CSI prototype (research, not wired)

`src/` contains a self-contained, dependency-free prototype of the CSI
acquisition pipeline:

- `security/`, `acquire/` — URL allowlist, DNS/private-IP guard, timeouts, size
  caps, redirect re-validation, retry/backoff, rate limiting, single-flight,
  in-memory cache.
- `html/` — tolerant tokenizer, tree builder and CSS-subset selector engine.
- `csi/` — declarative extraction profiles, parser (table rows and calendar
  cards), discovery, snapshot digest, diff, team matching, import plan,
  pipeline orchestration, **source selection** (`selection.ts`), **degradation
  states** (`degradation.ts`).
- `contracts/admin-csi.ts` — proposed admin API shapes (documentation only).
- `sql/proposed-csi-s2.sql` — proposed migration, **not applied**.
- `scripts/csi-live-probe.ts` — one-shot, audited acquisition used as evidence.

It is intentionally **not** part of the pnpm workspace yet: `pnpm-workspace.yaml`
is Core-owned. Run it directly:

```sh
node --import tsx --test packages/integrations/test/*.test.ts
node_modules/.bin/tsc -p packages/integrations/tsconfig.test.json
```

## S9B output contract (schema v1)

`src/index.ts` is the supported source barrel. `runCsiSync()` returns
`RunCsiSyncOutput`; the stable provider payload for S9B is
`RunCsiSyncOutput.snapshot` (`CsiSnapshot`, `schemaVersion: 1`), with
`CsiMatch`, `CsiStandingRow`, `CsiResultStatus` and
`CsiStandingsStatus` exported from the same barrel. Do not couple S9B to the
parser DOM or proposed admin routes.

- Source attribution: `snapshot.sourceId`, `snapshot.locator.url`, and
  `snapshot.parserProfile` identify the source, selected page, and parser.
- Observation time: `snapshot.fetchedAt` is the UTC acquisition timestamp;
  map it to S9B `observedAt` when applying the snapshot. It is snapshot-level,
  not an independently observed timestamp for each field.
- Status: each match carries `resultStatus` and `statusHints`; the table carries
  `standingsStatus`. `official` is only for an explicit source assertion;
  `provisional`, `unmarked`, and `unknown` remain distinct and are not
  publishable by themselves. Preserve these values and their source attribution
  in the S9B domain call.
- `runCsiSync()` produces a reviewable snapshot and import intents; it does
  not persist data, call Core, or publish projections. S9B owns the mapping into
  Core domain services and must retain its own audit/override rules.

The root `pnpm-workspace.yaml` intentionally does not include Integrations, so
the package name is not yet a resolvable workspace dependency. S9B should use
this barrel only after the Core-owned workspace/API wiring is coordinated; do
not import internal parser files.

## Extraction profiles

| Profile | Calibrated on | Use |
|---|---|---|
| `CSI_PROFILE_V0` | synthetic fixtures (provisional contract) | legacy fixtures and their tests |
| `CSI_PROFILE_LIVE_V1` | real public CSI Live group pages | real pages |

`CSI_PROFILE_LIVE_V1` reads one self-describing group page: committee, season,
competition tree, standings and the whole calendar, all server-rendered. It
never fetches crests and never reads player data.

Result status follows the source strictly:

| Status | When |
|---|---|
| `scheduled` | no score, kickoff not in the past |
| `provisional` | score marked with the source's provisional class (red) |
| `unmarked` | score with **no** marker — not `official`, not `provisional` |
| `official` | only when the source explicitly asserts homologation |
| `postponed` / `cancelled` | explicit source wording |
| `unknown` | no score and no future kickoff |

Nothing is promoted to `official` implicitly. The operator's FAQ documents the
convention "rosso se ufficioso, nero se omologato"; that reading is available as
`trustColourConventionForUnmarked`, **off by default**, because it is a
documented intent, not a per-match assertion. See
`docs/spikes/csi-s3c-integration-preparation.md`.

## Source selection and import

- A group is identified by the opaque `?j=` token, not by the `C…` segment:
  eleven groups share `/C203/`. `csiGroupKey()` hashes the canonical URL, so keys
  and logs never carry the token.
- Team identifiers live in separate namespaces (`team-slug`, `daily-composite`,
  `crest-file`) and are never translated. `S0276` and `S276` are the same club
  and are canonicalised; nothing else is.
- Import is two-step by construction: `buildImportPlan()` describes,
  `confirmImportPlan()` applies only with the matching `previewToken` and an
  explicit `confirmed: true`. Provenance travels with the intents.
- `assessParsedContent()` reports `ok` / `partial` / `html-drift`; a drifted page
  is **not** importable, so an empty plan is never mistaken for "nothing changed".

## Live acquisition

Ordinary HTTP `GET` only, one request per configured competition, through the
guarded client, on explicit action. No scheduler, no background polling, no
browser automation, no challenge bypass.

```sh
node --import tsx packages/integrations/scripts/csi-live-probe.ts "<group-url>" --robots
```

`robots.txt` was readable on 2026-11-01 (`Allow: /` for `*`, with `/ajx` and
`/pdf` excluded for a third-party crawler). That is **not** a licence to reuse
CSI content: no authorisation and no data-licence have been obtained, so
nothing scraped is published automatically.

Reports: `docs/spikes/csi-s2-scraper.md`, `docs/spikes/csi-s3b-live-parser.md`,
`docs/spikes/csi-s3d-api-discovery.md`, `docs/spikes/csi-s3d-b-browser-verification.md`,
`docs/spikes/csi-s3c-integration-preparation.md`.
