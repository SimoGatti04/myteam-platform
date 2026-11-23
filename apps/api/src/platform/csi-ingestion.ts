import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { CsiApplyRequestSchema, CsiOverrideRequestSchema, CsiPreviewRequestSchema, type CsiSnapshot, type CsiApplyRequest } from "@myteam/contracts";
import { CSI_PROFILE_LIVE_V1, CSI_SOURCE_POLICY, MobileCsiClient,
  createCsiDocumentClient, createMobileCsiClient, defaultCsiSourceConfig, mapCsiSnapshotToCore, mobileMatchdaysToSnapshot, parseMobileMatchdays, parseMobileSourceReference, runCsiSync, validateSourceUrl, type CsiLocator, type DocumentClient } from "@myteam/integrations";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import { readAdminCsiSourceBinding, readCsiSourceBinding, saveCsiSourceBinding, type CsiSourceBindingInput, type CsiSourceBindingRequest, type CsiSourceBindingWriteInput } from "./csi-source-bindings.js";
import { canReplaceCsiField, digest, reconcileTrustedCsiPreview, strongestCsiAuthority } from "./csi-reconcile.js";
import { discoverCsiCommittees, discoverCsiContexts, discoverCsiGroups, discoverCsiTeams } from "./csi-discovery.js";
import { acquireCsiMobileNetworkLease, csiMobileStopReason, withCsiMobileLease } from "./csi-mobile-network-guard.js";
import { readCsiMobileBindingCatalog } from "./csi-mobile-catalog.js";
import { DEFAULT_CSI_MOBILE_APP_VERSION, registerCsiMobileDiscoveryRoutes } from "./csi-mobile-discovery.js";
import { DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS } from "../config.js";
import { csiMobileCampaignAllowsSnapshot, type CsiMobileCampaignPolicy } from "./csi-mobile-campaign.js";
import { isValidIanaTimeZone } from "./providers/provider-cutoff.js";

const actors = new WeakMap<FastifyRequest, AdminActor>();
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const defaultServerDocumentClient = createCsiDocumentClient({
  limits: { ...defaultCsiSourceConfig().limits, maxBytes: 2 * 1024 * 1024 },
});

export function csiObservedAtIsPlausible(observedAt: string, now = Date.now()): boolean {
  const timestamp = Date.parse(observedAt);
  return Number.isFinite(timestamp) && timestamp <= now + MAX_FUTURE_SKEW_MS && timestamp >= now - MAX_SNAPSHOT_AGE_MS;
}
type Plan = { teams: Array<{ externalId: string; name: string; localId: string | null; action: "matched" | "create" | "ambiguous" | "skip"; reasons: string[] }>; matches: Array<{ externalId: string; localId: string | null; action: "create" | "update" | "review"; reasons: string[] }>; standings: { action: "create" | "review" | "skip"; reasons: string[] }; partial: boolean; safeMatchCount: number; reviewMatchCount: number; reviewReasons: string[] };

async function buildPlan(client: Pool | PoolClient, snapshot: CsiSnapshot): Promise<Plan> {
  const teams: Plan["teams"] = [];
  for (const team of snapshot.teams) {
    const alias = await client.query<{ local_id: string }>("SELECT local_id FROM csi_external_ids WHERE entity_type='opponent' AND season_id=$1 AND competition_id=$2 AND external_id=$3", [snapshot.seasonId, snapshot.competitionId, team.externalId]);
    if (alias.rows[0]) { teams.push({ externalId: team.externalId, name: team.name, localId: alias.rows[0].local_id, action: "matched", reasons: ["provider_identity_bound"] }); continue; }
    const names = await client.query<{ id: string; name: string }>("SELECT id,name FROM opponents WHERE lower(btrim(name))=lower(btrim($1)) ORDER BY id", [team.name]);
    if (names.rowCount === 1) teams.push({ externalId: team.externalId, name: team.name, localId: names.rows[0]!.id, action: "matched", reasons: ["unique_exact_name"] });
    else if ((names.rowCount ?? 0) > 1) teams.push({ externalId: team.externalId, name: team.name, localId: null, action: "ambiguous", reasons: ["duplicate_local_name_requires_admin_binding"] });
    else teams.push({ externalId: team.externalId, name: team.name, localId: null, action: "create", reasons: ["no_existing_opponent"] });
  }
  const teamMap = new Map(snapshot.teams.map((t) => [t.externalId, teams.find((p) => p.externalId === t.externalId)!]));
  const matches: Plan["matches"] = [];
  for (const match of snapshot.matches) {
    const alias = await client.query<{ local_id: string }>("SELECT local_id FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2 AND external_id=$3", [snapshot.seasonId, snapshot.competitionId, match.externalId]);
    const team = teamMap.get(match.opponentExternalId);
    if (match.result && (match.result.status === "unknown" || match.result.status === "unmarked")) { matches.push({ externalId: match.externalId, localId: alias.rows[0]?.local_id ?? null, action: "review", reasons: ["result_status_review_required"] }); continue; }
    if (match.calendarStatus === "unknown") { matches.push({ externalId: match.externalId, localId: alias.rows[0]?.local_id ?? null, action: "review", reasons: ["calendar_status_unknown"] }); continue; }
    if (!team || team.action === "ambiguous") { matches.push({ externalId: match.externalId, localId: alias.rows[0]?.local_id ?? null, action: "review", reasons: ["opponent_unresolved"] }); continue; }
    if (alias.rows[0]) {
      const existing = await client.query<{ id: string; season_id: string; competition_id: string | null; opponent_id: string; scheduled_at: Date | string | null; status: string; published_at: Date | string | null; schedule_source: string | null; schedule_time: Date | string | null; schedule_override: boolean; schedule_history_source: string | null; schedule_history_time: Date | string | null; result_source: string | null; result_time: Date | string | null; result_override: boolean; current_result_source: string | null; current_result_time: Date | string | null }>(
        `SELECT m.id,m.season_id,m.competition_id,m.opponent_id,m.scheduled_at,m.status,m.published_at,
          sa.source_kind AS schedule_source,sa.observed_at AS schedule_time,COALESCE(sa.is_admin_override,false) AS schedule_override,
          sh.source_kind AS schedule_history_source,sh.recorded_at AS schedule_history_time,
          ra.source_kind AS result_source,ra.observed_at AS result_time,COALESCE(ra.is_admin_override,false) AS result_override,
          mr.source_kind AS current_result_source,mr.observed_at AS current_result_time
         FROM matches m LEFT JOIN csi_field_authority sa ON sa.entity_type='match' AND sa.entity_id=m.id::text AND sa.field_name='schedule'
         LEFT JOIN LATERAL (SELECT source_kind,recorded_at FROM match_schedule_history WHERE match_id=m.id ORDER BY recorded_at DESC,id DESC LIMIT 1) sh ON true
         LEFT JOIN csi_field_authority ra ON ra.entity_type='match' AND ra.entity_id=m.id::text AND ra.field_name='result'
         LEFT JOIN match_results mr ON mr.match_id=m.id WHERE m.id=$1`, [alias.rows[0].local_id]);
      const current = existing.rows[0];
      if (!current || current.season_id !== snapshot.seasonId || current.competition_id !== snapshot.competitionId || current.opponent_id !== team.localId) {
        matches.push({ externalId: match.externalId, localId: alias.rows[0].local_id, action: "review", reasons: ["provider_alias_identity_mismatch"] }); continue;
      }
      const scheduleKind = match.calendarStatus === "official" ? "external_official" : "external_unofficial";
      const scheduleAuthority = strongestCsiAuthority(
        { sourceKind: current.schedule_source, observedAt: current.schedule_time, adminOverride: current.schedule_override },
        { sourceKind: current.schedule_history_source, observedAt: current.schedule_history_time, adminOverride: false },
      );
      const canSchedule = current.published_at === null && current.status !== "completed" && canReplaceCsiField(scheduleAuthority, scheduleKind, snapshot.observedAt);
      const resultKind = match.result ? (match.result.status === "official" ? "external_official" : match.result.status === "provisional" ? "external_unofficial" : null) : null;
      const resultAuthority = strongestCsiAuthority(
        { sourceKind: current.result_source, observedAt: current.result_time, adminOverride: current.result_override },
        { sourceKind: current.current_result_source, observedAt: current.current_result_time, adminOverride: false },
      );
      const canResult = Boolean(current.published_at === null && match.result && resultKind && canReplaceCsiField(resultAuthority, resultKind, snapshot.observedAt));
      const completionNeedsProtectedSchedule = match.status === "completed" && current.status !== "completed" && !canSchedule;
      if (current.published_at !== null) matches.push({ externalId: match.externalId, localId: current.id, action: "review", reasons: ["published_match_requires_explicit_review"] });
      else if (completionNeedsProtectedSchedule) matches.push({ externalId: match.externalId, localId: current.id, action: "review", reasons: ["completion_status_protected_by_schedule_authority"] });
      else if (canSchedule || canResult) matches.push({ externalId: match.externalId, localId: current.id, action: "update", reasons: [canSchedule ? "schedule_authority_allows_update" : "schedule_unchanged_or_protected", canResult ? "result_authority_allows_update" : "result_unchanged_or_protected"] });
      else matches.push({ externalId: match.externalId, localId: current.id, action: "review", reasons: ["no_higher_authority_field_to_update"] });
      continue;
    }
    if (!team.localId) { matches.push({ externalId: match.externalId, localId: null, action: "create", reasons: ["stable_provider_match_identity_new"] }); continue; }
    const possibleDuplicate = await client.query("SELECT 1 FROM matches WHERE season_id=$1 AND competition_id=$2 AND opponent_id=$3 AND scheduled_at IS NOT DISTINCT FROM $4 LIMIT 1", [snapshot.seasonId, snapshot.competitionId, team.localId, match.scheduledAt]);
    if (possibleDuplicate.rowCount) matches.push({ externalId: match.externalId, localId: null, action: "review", reasons: ["possible_existing_match_requires_admin_review"] });
    else matches.push({ externalId: match.externalId, localId: null, action: "create", reasons: ["stable_provider_match_identity_new", ...(match.calendarStatus === "unmarked" ? ["calendar_unmarked_not_official"] : [])] });
  }
  const standing = snapshot.standings;
  let standings: Plan["standings"];
  if (!standing || !["official", "provisional"].includes(standing.status)) standings = { action: "skip", reasons: ["standing_status_not_publishable_or_unknown"] };
  else {
    const binding = await client.query<{ expected_standings_rows: number }>("SELECT expected_standings_rows FROM csi_source_bindings WHERE season_id=$1 AND competition_id=$2 AND enabled=true", [snapshot.seasonId, snapshot.competitionId]);
    const authority = await client.query<{ source_kind: string; observed_at: Date | string | null; is_admin_override: boolean }>("SELECT source_kind,observed_at,is_admin_override FROM csi_field_authority WHERE entity_type='competition_standing' AND entity_id=$1 AND field_name='snapshot'", [`${snapshot.seasonId}:${snapshot.competitionId}`]);
    const latest = await client.query<{ source_kind: string; observed_at: Date | string }>("SELECT source_kind,observed_at FROM competition_standings WHERE season_id=$1 AND competition_id=$2 ORDER BY revision DESC LIMIT 1", [snapshot.seasonId, snapshot.competitionId]);
    const standingSource = standing.status === "official" ? "external_official" : "external_unofficial";
    const currentAuthority = strongestCsiAuthority(
      { sourceKind: authority.rows[0]?.source_kind ?? null, observedAt: authority.rows[0]?.observed_at ?? null, adminOverride: authority.rows[0]?.is_admin_override ?? false },
      { sourceKind: latest.rows[0]?.source_kind ?? null, observedAt: latest.rows[0]?.observed_at ?? null, adminOverride: false },
    );
    const canUpdateStanding = canReplaceCsiField(currentAuthority, standingSource, snapshot.observedAt);
    const mappedOpponents = standing.rows.filter((row) => !row.isOurTeam).map((row) => row.opponentExternalId);
    const validRows = standing.rows.length === binding.rows[0]?.expected_standings_rows && standing.rows.filter((row) => row.isOurTeam).length === 1 &&
      new Set(mappedOpponents).size === mappedOpponents.length && standing.rows.every((row, index) =>
        row.wins + row.draws + row.losses === row.played && (index === 0 || row.rank >= standing.rows[index - 1]!.rank) &&
        (row.isOurTeam ? row.opponentExternalId === null : row.opponentExternalId !== null && teamMap.get(row.opponentExternalId)?.localId != null && teamMap.get(row.opponentExternalId)?.action !== "ambiguous"));
    standings = currentAuthority.adminOverride ? { action: "review", reasons: ["admin_standing_override_protected"] }
      : !validRows ? { action: "review", reasons: ["standing_rows_incomplete_or_unmapped"] }
      : canUpdateStanding ? { action: "create", reasons: ["verified_private_revision"] }
      : { action: "skip", reasons: ["standing_source_not_newer_or_authoritative"] };
  }
  const safeMatches = matches.filter((match) => match.action === "create" || match.action === "update");
  const requiredTeams = new Set(safeMatches.map((match) => snapshot.matches.find((item) => item.externalId === match.externalId)?.opponentExternalId).filter((id): id is string => Boolean(id)));
  if (standings.action === "create") for (const row of snapshot.standings?.rows ?? []) if (!row.isOurTeam && row.opponentExternalId) requiredTeams.add(row.opponentExternalId);
  for (const team of teams) if (!requiredTeams.has(team.externalId) && team.action !== "ambiguous") {
    team.action = "skip";
    team.reasons = ["not_required_by_safe_import"];
  }
  const reviewedMatches = matches.filter((match) => match.action === "review");
  const reviewReasons = [...new Set([
    ...reviewedMatches.flatMap((match) => match.reasons),
    ...teams.filter((team) => team.action === "ambiguous").flatMap((team) => team.reasons),
    ...(standings.action === "review" ? standings.reasons : []),
    ...(snapshot.standings !== null && standings.action === "skip" ? standings.reasons : []),
  ])];
  const partial = reviewedMatches.length > 0 || teams.some((team) => team.action === "ambiguous") || (snapshot.standings !== null && standings.action !== "create");
  return { teams, matches, standings, partial, safeMatchCount: safeMatches.length, reviewMatchCount: reviewedMatches.length, reviewReasons };
}

async function insertAudit(client: PoolClient, actor: AdminActor, entityType: string, entityId: string, operation: string, sourceKind: string, changes: unknown, reason: string): Promise<void> {
  await client.query("INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)", [randomUUID(), entityType, entityId, operation, sourceKind, actor.subject, reason, JSON.stringify(changes)]);
}

function assertCsiSnapshotValid(snapshot: CsiSnapshot): void {
  const standingRows = snapshot.standings?.rows ?? [];
  if (!snapshot.sourceReference.trim() || !csiObservedAtIsPlausible(snapshot.observedAt) || snapshot.teams.some((x) => !x.name.trim() || !x.externalId.trim()) || snapshot.matches.some((x) => !x.externalId.trim() || !x.opponentExternalId.trim()) ||
    new Set(snapshot.teams.map((x) => x.externalId)).size !== snapshot.teams.length || new Set(snapshot.matches.map((x) => x.externalId)).size !== snapshot.matches.length ||
    snapshot.matches.some((m) => !snapshot.teams.some((t) => t.externalId === m.opponentExternalId) || (m.status === "scheduled" && m.scheduledAt === null) || (m.status === "to_be_scheduled" && m.scheduledAt !== null) || (m.status === "completed" && !m.result) || (m.result !== null && m.status !== "completed")) ||
    (snapshot.standings !== null && (standingRows.filter((r) => r.isOurTeam).length !== 1 || standingRows.some((r, i) => r.wins + r.draws + r.losses !== r.played || (i > 0 && r.rank < standingRows[i - 1]!.rank) || (!r.isOurTeam && (!r.opponentExternalId || !snapshot.teams.some((t) => t.externalId === r.opponentExternalId))) || (r.isOurTeam && r.opponentExternalId !== null)) || new Set(standingRows.filter((r) => !r.isOurTeam).map((r) => r.opponentExternalId)).size !== standingRows.filter((r) => !r.isOurTeam).length))) throw new DomainError(400, "csi_snapshot_invalid");
}

export interface CsiMobilePreviewRequest {
  seasonId: string;
  competitionId: string;
  appVersion: string;
  segreteria?: string;
  timeZone?: string;
}

/** Runtime knobs for the `mobile-api` surface; never supplied by an HTTP request. */
export interface CsiMobileRuntimeConfig {
  /** Server-only authorization for one scoped mobile campaign. */
  campaignPolicy?: CsiMobileCampaignPolicy;
  /** Prudent cooldown between two attempts on the same binding. */
  cooldownSeconds: number;
  /** Builds the transport for one guarded attempt; defaults to the real client. */
  clientFactory: () => MobileCsiClient;
}

type MobileCalendar = {
  document: Awaited<ReturnType<MobileCsiClient["get"]>>;
  parsed: ReturnType<typeof parseMobileMatchdays>;
  /** Narrowed non-null matchdays; `null` already failed closed above. */
  matchdays: NonNullable<ReturnType<typeof parseMobileMatchdays>["data"]>;
};

export { csiMobileAcquisitionError } from "./csi-mobile-network-guard.js";

async function acquireMobileCalendar(
  runtime: CsiMobileRuntimeConfig,
  scope: Parameters<MobileCsiClient["get"]>[1],
  body: CsiMobilePreviewRequest,
): Promise<MobileCalendar> {
  const client = runtime.clientFactory();
  const document = await client.get("incontro_list", scope, {
    appVersion: body.appVersion,
    ...(body.segreteria === undefined ? {} : { segreteria: body.segreteria }),
  });
  const parsed = parseMobileMatchdays(document.json);
  if (parsed.data === null) {
    throw new DomainError(502, "csi_mobile_calendar_not_parsable");
  }
  return { document, parsed, matchdays: parsed.data };
}

/**
 * Mobile-surface preview: one anonymous read-only GET of the published calendar,
 * mapped onto the same provider snapshot shape and the same preview/apply
 * pipeline. Provenance stays `mobile-api` in the review payload; identities are
 * namespaced `mobile:` so they never collide with the HTML surface.
 *
 * The enabled binding is the only source of the group scope and of our team
 * code, so a request can never acquire an arbitrary group and the snapshot
 * source reference is exactly the reference apply validates against.
 */
export async function createServerCsiMobilePreview(
  pool: Pool,
  actor: AdminActor,
  body: CsiMobilePreviewRequest,
  runtime: CsiMobileRuntimeConfig,
) {
  const binding = await readCsiSourceBinding(pool, body.seasonId, body.competitionId);
  const scope = parseMobileSourceReference(binding.canonicalSourceUrl);
  if (scope === null || binding.ourTeam.namespace !== "mobile-team-code") {
    throw new DomainError(409, "csi_mobile_binding_mismatch");
  }
  const campaignPolicy = runtime.campaignPolicy;
  if (campaignPolicy === undefined || !csiMobileCampaignAllowsSnapshot(campaignPolicy, scope)) {
    throw new DomainError(503, "provider_access_hold");
  }
  const timeZone = body.timeZone;
  if (timeZone === undefined) throw new DomainError(422, "cutoff_time_zone_missing");
  if (!isValidIanaTimeZone(timeZone)) throw new DomainError(422, "cutoff_time_zone_invalid");
  // Durable serial guard runs *before* any transport is created, so a fresh
  // per-request client can never reset the attempt budget. Parsing and critical
  // mapping stay inside the lease so an unusable 200 response also trips STOP.
  const scopeKey = `${binding.seasonId}:${binding.competitionId}`;
  const { document, parsed, mapped, snapshot } = await withCsiMobileLease(
    pool,
    scopeKey,
    runtime.cooldownSeconds,
    actor.subject,
    { campaignId: campaignPolicy.campaignId, maxAttempts: campaignPolicy.maxAttempts },
    async () => {
      const acquired = await acquireMobileCalendar(runtime, scope, body);
      const mapped = mobileMatchdaysToSnapshot({
        matchdays: acquired.matchdays,
        scope,
        ourTeamCode: binding.ourTeam.value,
        seasonId: body.seasonId,
        competitionId: body.competitionId,
        observedAt: acquired.document.fetchedAt,
        timeZone,
      });
      if (mapped.snapshot === null) {
        throw new DomainError(502, "csi_mobile_snapshot_not_mappable");
      }
      const snapshot = mapped.snapshot as unknown as CsiSnapshot;
      assertCsiSnapshotValid(snapshot);
      return { ...acquired, mapped, snapshot };
    },
  );
  const plan = await buildPlan(pool, snapshot);
  const previewId = randomUUID();
  const snapshotDigest = digest(snapshot);
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS).toISOString();
  const review = {
    mappingStatus: "mapped",
    diagnostics: [...parsed.diagnostics, ...mapped.diagnostics],
    plan,
    acquisition: {
      surface: "mobile-api",
      operation: document.operation,
      requestPath: document.requestPath,
      status: document.status,
      bytes: document.bytes,
      fetchedAt: document.fetchedAt,
      timeZone,
      stats: mapped.stats,
    },
  };
  await pool.query("INSERT INTO csi_import_previews(id,snapshot_digest,snapshot,preview,created_by,expires_at,provenance) VALUES($1,$2,$3::jsonb,$4::jsonb,$5,$6,'server_acquired')", [previewId, snapshotDigest, JSON.stringify(snapshot), JSON.stringify(review), actor.subject, expiresAt]);
  const applicable = plan.safeMatchCount > 0 || plan.standings.action === "create";
  return { previewId, digest: snapshotDigest, expiresAt, manualReviewOnly: !applicable, applicable, partial: plan.partial, safeMatchCount: plan.safeMatchCount, reviewMatchCount: plan.reviewMatchCount, reviewReasons: plan.reviewReasons, ...review };
}

export async function createServerCsiPreview(
  pool: Pool,
  actor: AdminActor,
  binding: Awaited<ReturnType<typeof readCsiSourceBinding>>,
  seasonLabel: string,
  documentClient: DocumentClient,
) {
  // The web-html path only accepts a web-html binding; a mobile binding can
  // never authorise an HTML acquisition (and vice versa).
  const { namespace: ourTeamNamespace, value: ourTeamValue, confidence: ourTeamConfidence } = binding.ourTeam;
  if (ourTeamNamespace === "mobile-team-code") throw new DomainError(409, "csi_mobile_binding_mismatch");
  const url = validateSourceUrl(binding.canonicalSourceUrl, CSI_SOURCE_POLICY);
  const locator: CsiLocator = {
    sourceId: "csi-live", seasonLabel, seasonSegment: binding.seasonSegment,
    regionSlug: null, committeeSlug: null, disciplineSlug: null,
    competitionSegment: binding.competitionSegment, groupLabel: null, url: url.toString(),
  };
  const config = { ...defaultCsiSourceConfig(), enabled: true, baseUrl: `${url.origin}/` };
  const acquired = await runCsiSync({ client: documentClient, config, locator, profile: CSI_PROFILE_LIVE_V1 });
  if (!acquired.assessment.importable) throw new DomainError(502, "csi_source_page_not_importable");
  const mapped = mapCsiSnapshotToCore(acquired.snapshot, {
    season: { id: binding.seasonId, seasonSegment: binding.seasonSegment },
    competition: { id: binding.competitionId, competitionSegment: binding.competitionSegment, groupKey: binding.groupKey, expectedStandingsRows: binding.expectedStandingsRows },
    ourTeam: { namespace: ourTeamNamespace, value: ourTeamValue, confidence: ourTeamConfidence },
  });
  const previewId = randomUUID();
  const storedSnapshot = mapped.snapshot ?? { kind: "provider_snapshot_review_only", snapshot: acquired.snapshot };
  const snapshotDigest = digest(storedSnapshot);
  const plan = mapped.snapshot ? await buildPlan(pool, mapped.snapshot) : null;
  const review = { mappingStatus: mapped.status, diagnostics: mapped.diagnostics, plan, acquisition: { status: acquired.acquisition.status, bytes: acquired.acquisition.bytes, fetchedAt: acquired.acquisition.fetchedAt, fromCache: acquired.acquisition.fromCache } };
  const safeOpponentIds = mapped.snapshot && plan
    ? new Set(mapped.snapshot.matches.filter((match) => plan.matches.some((item) => item.externalId === match.externalId && (item.action === "create" || item.action === "update"))).map((match) => match.opponentExternalId))
    : new Set<string>();
  const hasAmbiguousRequiredTeam = Boolean(plan?.teams.some((team) => safeOpponentIds.has(team.externalId) && team.action === "ambiguous"));
  const applicable = mapped.status === "mapped" && mapped.snapshot !== null && plan !== null && !hasAmbiguousRequiredTeam &&
    (plan.safeMatchCount > 0 || plan.standings.action === "create");
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS).toISOString();
  await pool.query("INSERT INTO csi_import_previews(id,snapshot_digest,snapshot,preview,created_by,expires_at,provenance) VALUES($1,$2,$3::jsonb,$4::jsonb,$5,$6,'server_acquired')", [previewId, snapshotDigest, JSON.stringify(storedSnapshot), JSON.stringify(review), actor.subject, expiresAt]);
  return { previewId, digest: snapshotDigest, expiresAt, manualReviewOnly: !applicable, applicable, partial: plan?.partial ?? false, safeMatchCount: plan?.safeMatchCount ?? 0, reviewMatchCount: plan?.reviewMatchCount ?? 0, reviewReasons: plan?.reviewReasons ?? [], ...review };
}

/** Network/runtime gating for the single CSI provider routes. */
export interface CsiRouteRuntimeOptions {
  /** Server-only authorization for one scoped CSI mobile campaign. */
  mobileCampaignPolicy?: CsiMobileCampaignPolicy;
  /** Enables the real `web-html` transport; blocked by default (site on HOLD). */
  htmlNetworkEnabled?: boolean;
  /** Enables the real `mobile-api` transport; off by default. */
  mobileNetworkEnabled?: boolean;
  /** Prudent cooldown between `mobile-api` attempts on one binding. */
  mobileCooldownSeconds?: number;
  /** Captured `AppVersion`; server-side, never an Admin UI field. */
  mobileAppVersion?: string;
}

export function registerCsiIngestionRoutes(
  app: FastifyInstance,
  pool: Pool,
  verifyAdminToken?: AdminTokenVerifier,
  enabled = false,
  documentClient?: DocumentClient,
  mobileClient?: MobileCsiClient,
  runtime: CsiRouteRuntimeOptions = {},
): void {
  const htmlNetworkEnabled = runtime.htmlNetworkEnabled === true;
  const mobileNetworkEnabled = runtime.mobileNetworkEnabled === true;
  const mobileCooldownSeconds = runtime.mobileCooldownSeconds ?? DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS;
  // Any HTML route fails closed unless the transport is explicitly authorised;
  // the live website remains on HOLD and nothing is fetched by default.
  const htmlClient = (): DocumentClient => {
    if (!htmlNetworkEnabled) throw new DomainError(503, "csi_html_network_disabled");
    return documentClient ?? defaultServerDocumentClient;
  };
  const admin = async (request: FastifyRequest) => {
    if (!enabled) throw new DomainError(503, "csi_ingestion_disabled");
    if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await verifyAdminToken(request.headers.authorization));
  };
  registerCsiMobileDiscoveryRoutes(app, pool, admin, (request) => actors.get(request)!, {
    networkEnabled: mobileNetworkEnabled,
    cooldownSeconds: mobileCooldownSeconds,
    appVersion: runtime.mobileAppVersion ?? DEFAULT_CSI_MOBILE_APP_VERSION,
    clientFactory: () => mobileClient ?? createMobileCsiClient({ maxRequests: 1 }),
    ...(runtime.mobileCampaignPolicy === undefined ? {} : { campaignPolicy: runtime.mobileCampaignPolicy }),
  });
  const bindingCommon = {
    seasonSegment: { type: "string", minLength: 1, maxLength: 160 },
    expectedStandingsRows: { type: "integer", minimum: 2, maximum: 100 },
    enabled: { type: "boolean" },
  } as const;
  const bindingTeam = (namespaces: string[]) => ({ type: "object", additionalProperties: false, required: ["namespace", "value", "confidence"], properties: {
    namespace: { type: "string", enum: namespaces },
    value: { type: "string", minLength: 1, maxLength: 160 },
    confidence: { type: "string", enum: ["observed", "derived"] },
  } });
  // One logical provider, one binding table: the request declares either the
  // canonical web-html URL or the mobile-api calendar scope, never both.
  const bindingBodySchema = {
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        required: ["seasonSegment", "competitionSegment", "groupKey", "expectedStandingsRows", "ourTeam", "canonicalSourceUrl", "enabled"],
        properties: {
          ...bindingCommon,
          competitionSegment: { type: "string", minLength: 1, maxLength: 160 },
          groupKey: { type: "string", minLength: 1, maxLength: 256 },
          ourTeam: bindingTeam(["team-slug", "daily-composite", "crest-file"]),
          canonicalSourceUrl: { type: "string", minLength: 1, maxLength: 2048 },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["seasonSegment", "mobileScope", "expectedStandingsRows", "ourTeam", "enabled"],
        properties: {
          ...bindingCommon,
          mobileScope: { type: "object", additionalProperties: false, required: ["comitato", "campionato", "gruppo", "girone"], properties: {
            comitato: { type: "string", minLength: 1, maxLength: 64 },
            campionato: { type: "string", minLength: 1, maxLength: 64 },
            gruppo: { type: "string", minLength: 1, maxLength: 64 },
            girone: { type: "string", minLength: 1, maxLength: 64 },
          } },
          ourTeam: bindingTeam(["mobile-team-code"]),
        },
      },
    ],
  };
  const bindingParamsSchema = { type: "object", required: ["seasonId", "competitionId"], properties: {
    seasonId: { type: "string", format: "uuid" }, competitionId: { type: "string", format: "uuid" },
  } };
  app.put<{ Params: { seasonId: string; competitionId: string }; Body: CsiSourceBindingRequest }>(
    "/api/v1/admin/integrations/csi/bindings/:seasonId/:competitionId",
    { onRequest: admin, schema: { params: bindingParamsSchema, body: bindingBodySchema } },
    async (request) => saveCsiSourceBinding(pool, { ...request.body, seasonId: request.params.seasonId, competitionId: request.params.competitionId } as CsiSourceBindingWriteInput, actors.get(request)!),
  );
  app.get<{ Params: { seasonId: string; competitionId: string } }>(
    "/api/v1/admin/integrations/csi/bindings/:seasonId/:competitionId",
    { onRequest: admin, schema: { params: bindingParamsSchema } },
    async (request) => readAdminCsiSourceBinding(pool, request.params.seasonId, request.params.competitionId),
  );
  // Cached, binding-scoped catalog: no provider request, so it stays usable
  // while both network transports are disabled. It never enumerates the
  // provider; it only labels teams already present in the last acquisition.
  app.get<{ Params: { seasonId: string; competitionId: string } }>(
    "/api/v1/admin/integrations/csi/mobile/bindings/:seasonId/:competitionId/catalog",
    { onRequest: admin, schema: { params: bindingParamsSchema } },
    async (request) => readCsiMobileBindingCatalog(pool, request.params.seasonId, request.params.competitionId),
  );
  app.post<{ Body: Record<string, never> }>(
    "/api/v1/admin/integrations/csi/discovery-contexts",
    { onRequest: admin, schema: { body: { type: "object", additionalProperties: false, properties: {} } } },
    async () => discoverCsiContexts({}, htmlClient()),
  );
  app.post<{ Body: { seasonSegment: string; disciplineSlug: string; regionSlug: string; seedCommitteeSlug: string } }>(
    "/api/v1/admin/integrations/csi/discover-committees",
    { onRequest: admin, schema: { body: { type: "object", additionalProperties: false, required: ["seasonSegment", "disciplineSlug", "regionSlug", "seedCommitteeSlug"], properties: { seasonSegment: { type: "string", minLength: 2, maxLength: 4 }, disciplineSlug: { type: "string", minLength: 1, maxLength: 80 }, regionSlug: { type: "string", minLength: 1, maxLength: 80 }, seedCommitteeSlug: { type: "string", minLength: 1, maxLength: 80 } } } } },
    async (request) => discoverCsiCommittees(request.body, htmlClient()),
  );
  app.post<{ Body: { seasonSegment: string; disciplineSlug: string; regionSlug: string; committeeSlug: string } }>(
    "/api/v1/admin/integrations/csi/discover-groups",
    { onRequest: admin, schema: { body: { type: "object", additionalProperties: false, required: ["seasonSegment", "disciplineSlug", "regionSlug", "committeeSlug"], properties: { seasonSegment: { type: "string", minLength: 2, maxLength: 4 }, disciplineSlug: { type: "string", minLength: 1, maxLength: 80 }, regionSlug: { type: "string", minLength: 1, maxLength: 80 }, committeeSlug: { type: "string", minLength: 1, maxLength: 80 } } } } },
    async (request) => discoverCsiGroups(request.body, htmlClient()),
  );
  app.post<{ Body: { groupUrl: string } }>(
    "/api/v1/admin/integrations/csi/discover-teams",
    { onRequest: admin, schema: { body: { type: "object", additionalProperties: false, required: ["groupUrl"], properties: { groupUrl: { type: "string", minLength: 1, maxLength: 2048 } } } } },
    async (request) => discoverCsiTeams(request.body, htmlClient()),
  );
  app.post<{ Body: CsiMobilePreviewRequest }>(
    "/api/v1/admin/integrations/csi/mobile/sync-preview",
    { onRequest: admin, schema: { body: {
      type: "object",
      additionalProperties: false,
      required: ["seasonId", "competitionId", "appVersion"],
      properties: {
        seasonId: { type: "string", format: "uuid" },
        competitionId: { type: "string", format: "uuid" },
        appVersion: { type: "string", minLength: 1, maxLength: 64 },
        segreteria: { type: "string", minLength: 1, maxLength: 128 },
        timeZone: { type: "string", minLength: 1, maxLength: 64 },
      },
    } } },
    async (request) => {
      if (!mobileNetworkEnabled) throw new DomainError(503, "csi_mobile_network_disabled");
      return createServerCsiMobilePreview(pool, actors.get(request)!, request.body, {
        ...(runtime.mobileCampaignPolicy === undefined ? {} : { campaignPolicy: runtime.mobileCampaignPolicy }),
        cooldownSeconds: mobileCooldownSeconds,
        clientFactory: () => mobileClient ?? createMobileCsiClient({ maxRequests: 1 }),
      });
    },
  );

  app.post<{ Body: { seasonId: string; competitionId: string } }>(
    "/api/v1/admin/integrations/csi/sync-preview",
    { onRequest: admin, schema: { body: { type: "object", additionalProperties: false, required: ["seasonId", "competitionId"], properties: { seasonId: { type: "string", format: "uuid" }, competitionId: { type: "string", format: "uuid" } } } } },
    async (request) => {
      const binding = await readCsiSourceBinding(pool, request.body.seasonId, request.body.competitionId);
      const season = await pool.query<{ label: string }>("SELECT label FROM seasons WHERE id=$1", [binding.seasonId]);
      const seasonLabel = season.rows[0]?.label;
      if (!seasonLabel) throw new DomainError(404, "season_not_found");
      return createServerCsiPreview(pool, actors.get(request)!, binding, seasonLabel, htmlClient());
    },
  );

  app.post("/api/v1/admin/integrations/csi/preview", { onRequest: admin, schema: { body: CsiPreviewRequestSchema } }, async (request) => {
    const snapshot = (request.body as { snapshot: CsiSnapshot }).snapshot;
    assertCsiSnapshotValid(snapshot);
    const actor = actors.get(request)!;
    const scope = await pool.query("SELECT 1 FROM seasons WHERE id=$1", [snapshot.seasonId]);
    const competition = await pool.query("SELECT 1 FROM competitions WHERE id=$1", [snapshot.competitionId]);
    if (!scope.rowCount || !competition.rowCount) throw new DomainError(404, "csi_scope_not_found");
    const plan = await buildPlan(pool, snapshot);
    const previewId = randomUUID(); const snapshotDigest = digest(snapshot);
    const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS).toISOString();
    await pool.query("INSERT INTO csi_import_previews(id,snapshot_digest,snapshot,preview,created_by,expires_at) VALUES($1,$2,$3::jsonb,$4::jsonb,$5,$6)", [previewId, snapshotDigest, JSON.stringify(snapshot), JSON.stringify(plan), actor.subject, expiresAt]);
    return { previewId, digest: snapshotDigest, expiresAt, manualReviewOnly: true, applicable: false, ...plan };
  });
  app.post("/api/v1/admin/integrations/csi/overrides", { onRequest: admin, schema: { body: CsiOverrideRequestSchema } }, async (request) => {
    const body = request.body as { entityType: "match" | "competition_standing"; entityId: string; field: "schedule" | "result" | "snapshot"; reason: string };
    const actor = actors.get(request)!;
    if ((body.entityType === "match" && (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.entityId) || !["schedule", "result"].includes(body.field))) || (body.entityType === "competition_standing" && (body.field !== "snapshot" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.entityId))) || !body.reason.trim()) throw new DomainError(400, "csi_override_field_invalid");
    const exists = body.entityType === "match"
      ? await pool.query("SELECT 1 FROM matches WHERE id=$1", [body.entityId])
      : await pool.query("SELECT 1 FROM competition_standings WHERE season_id::text || ':' || competition_id::text=$1 LIMIT 1", [body.entityId]);
    if (!exists.rowCount) throw new DomainError(404, "csi_override_target_not_found");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,is_admin_override,updated_at) VALUES($1,$2,$3,'admin_correction',true,now()) ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind='admin_correction',is_admin_override=true,updated_at=now()", [body.entityType, body.entityId, body.field]);
      await insertAudit(client, actor, body.entityType, body.entityId, "mark_csi_override", "admin_correction", { field: body.field, protected: true }, body.reason.trim());
      await client.query("COMMIT"); return { entityType: body.entityType, entityId: body.entityId, field: body.field, protected: true };
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  });
  app.post<{ Body: CsiApplyRequest }>("/api/v1/admin/integrations/csi/apply", { onRequest: admin, schema: { body: CsiApplyRequestSchema } }, async (request) => {
    return reconcileTrustedCsiPreview(pool, request.body, actors.get(request)!);
  });
}
