import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  CompetitionImportRequest,
  CompetitionImportResponse,
  MatchStatusResponse,
  ProviderBindingDetachRequest,
  ProviderBindingDto,
  ProviderBindingPutRequest,
  ProviderConflictDto,
  ProviderConflictResolveRequest,
  ProviderDiscoveryPageDto,
  ProviderInfoDto,
  ProviderSnapshotSummaryDto,
  ProviderSyncNowRequest,
  ProviderSyncRunDto,
  ProviderCapabilitiesDto,
  ProviderMatchDetailsDto,
} from "@myteam/contracts";
import type { ProviderAdapter } from "@myteam/integrations";
import { ProviderAccessHoldError } from "@myteam/integrations";
import { isPostgresErrorCode } from "../errors.js";
import { DomainError } from "../errors.js";
import type { AdminActor } from "../auth.js";
import {
  CSI_MOBILE_NORMALIZATION_VERSION,
  CSI_MOBILE_PROVIDER_ID,
  csiMobileDiscoveryScopeFromRef,
  isUsableCsiCrestUrl,
} from "@myteam/integrations";
import { csiMobileCampaignAllowsDiscovery, csiMobileCampaignAllowsSnapshot, type CsiMobileCampaignPolicy } from "../csi-mobile-campaign.js";
import { isValidIanaTimeZone } from "./provider-cutoff.js";
import { applyConflictResolution, applyProviderSnapshot } from "./provider-apply.js";

type ProviderRequest = { parentRef?: string; cursor?: string; requestId: string };

export interface ProviderRegistryPort {
  list(): readonly ProviderAdapter[];
  resolve(providerId: string): ProviderAdapter;
}

/**
 * A4.3/A4.6 — an acquisition is allowed only when the deployment enabled
 * network access or the provider is an explicitly registered offline stub.
 * Under HOLD every other acquisition answers 503 `provider_access_hold`.
 */
export interface ProviderAccessPolicy {
  readonly networkEnabled: boolean;
  readonly offlineProviderIds: ReadonlySet<string>;
  readonly csiMobileCampaignPolicy?: CsiMobileCampaignPolicy;
  readonly csiMobileCooldownSeconds?: number;
}

/**
 * A persisted CSI-mobile binding may use the network only while its exact group
 * is still authorized by the active, server-side campaign. This is checked both
 * when a manual run is queued and again when the run is executed, so an expired
 * or replaced campaign cannot keep a queued acquisition alive.
 */
export function csiMobileCampaignAllowsBindingSnapshot(
  policy: CsiMobileCampaignPolicy | undefined,
  providerId: string,
  sourceRef: unknown,
  now: Date,
): boolean {
  if (providerId !== CSI_MOBILE_PROVIDER_ID || policy === undefined) return false;
  const ref = (sourceRef as { ref?: unknown } | null | undefined)?.ref;
  if (typeof ref !== "string") return false;
  try {
    const { envelope, scope } = csiMobileDiscoveryScopeFromRef(ref);
    if (envelope.kind !== "group" || scope.gruppo === undefined
      || scope.campionato === undefined || scope.girone === undefined) return false;
    return csiMobileCampaignAllowsSnapshot(policy, {
      comitato: scope.comitato,
      gruppo: scope.gruppo,
      campionato: scope.campionato,
      girone: scope.girone,
    }, now);
  } catch {
    return false;
  }
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function providerMatchDetails(
  row: {
    provider_id: string; acquired_at: Date | string; normalized_data: unknown; external_ref: string;
    status: MatchStatusResponse; schedule_revision: number | string;
  },
): ProviderMatchDetailsDto {
  const normalized = objectValue(row.normalized_data);
  const matches = Array.isArray(normalized?.matches) ? normalized.matches : [];
  const match = matches.map(objectValue).find((candidate) => candidate?.ref === row.external_ref) ?? null;
  if (!match) return null;
  const participants = Array.isArray(normalized?.participants) ? normalized.participants.map(objectValue) : [];
  const participantNames = new Map<string, string>();
  for (const participant of participants) {
    if (typeof participant?.ref === "string" && typeof participant.displayName === "string") {
      participantNames.set(participant.ref, participant.displayName);
    }
  }
  const result = objectValue(match.providerResult);
  const reportedResult = result
    && Number.isInteger(result.homeScore) && Number.isInteger(result.awayScore)
    && Number(result.homeScore) >= 0 && Number(result.homeScore) <= 99
    && Number(result.awayScore) >= 0 && Number(result.awayScore) <= 99
    && ["confirmed", "unconfirmed", "unknown"].includes(String(result.officiality))
    ? {
        homeScore: Number(result.homeScore),
        awayScore: Number(result.awayScore),
        officiality: result.officiality as "confirmed" | "unconfirmed" | "unknown",
      }
    : null;
  const date = typeof match.scheduledDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(match.scheduledDate)
    ? match.scheduledDate : null;
  const time = typeof match.scheduledTime === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(match.scheduledTime)
    ? match.scheduledTime : null;
  return {
    providerId: row.provider_id,
    acquiredAt: iso(row.acquired_at)!,
    homeName: typeof match.homeRef === "string" ? participantNames.get(match.homeRef) ?? null : null,
    awayName: typeof match.awayRef === "string" ? participantNames.get(match.awayRef) ?? null : null,
    scheduledDate: date,
    scheduledTime: date === null ? null : time,
    venue: typeof match.venue === "string" && match.venue.trim() ? match.venue.trim() : null,
    status: row.status,
    scheduleRevision: Number(row.schedule_revision),
    reportedResult,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function stableDigest(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function csiCampaignProvenance(
  normalizedData: unknown,
  campaignId: string,
  diagnostics: ReadonlyArray<ProviderSnapshotSummaryDto["diagnostics"][number]>,
): unknown {
  if (!isRecord(normalizedData) || !isRecord(normalizedData.provenance)
    || normalizedData.provenance.providerId !== CSI_MOBILE_PROVIDER_ID
    || normalizedData.provenance.sourceSurface !== "mobile-api"
    || normalizedData.provenance.parserVersion !== CSI_MOBILE_NORMALIZATION_VERSION) {
    throw new DomainError(502, "provider_snapshot_invalid");
  }
  return {
    ...normalizedData,
    provenance: {
      ...normalizedData.provenance,
      acquisitionCampaignId: campaignId,
      acquisitionDiagnostics: diagnostics.map(({ code, severity }) => ({ code, severity })),
    },
  };
}

function storedAcquisitionDiagnostics(normalizedData: unknown): ProviderSnapshotSummaryDto["diagnostics"] {
  if (!isRecord(normalizedData) || !isRecord(normalizedData.provenance)
    || !Array.isArray(normalizedData.provenance.acquisitionDiagnostics)) return [];
  return normalizedData.provenance.acquisitionDiagnostics.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.code !== "string"
      || (entry.severity !== "info" && entry.severity !== "warning" && entry.severity !== "error")) return [];
    return [{ code: entry.code, severity: entry.severity }];
  });
}

function snapshotSummary(input: {
  snapshotId: string;
  providerId?: string;
  validAcquisition: boolean;
  officiality: ProviderSnapshotSummaryDto["officiality"];
  status: ProviderSnapshotSummaryDto["status"];
  acquiredAt: Date | string;
  expiresAt: Date | string | null;
  diagnostics: ReadonlyArray<ProviderSnapshotSummaryDto["diagnostics"][number]>;
  normalizedData: unknown;
}): ProviderSnapshotSummaryDto {
  let participants: ProviderSnapshotSummaryDto["participants"] = [];
  let matchPreview: ProviderSnapshotSummaryDto["matchPreview"] = [];
  let participantsAvailable = false;
  let requiresCompetitionMetadata = true;
  let suggestedCompetitionName: string | null = null;
  if (input.validAcquisition) {
    try {
      const payload = parseImportPayload(input.normalizedData, input.providerId);
      requiresCompetitionMetadata = payload.competition === undefined;
      suggestedCompetitionName = payload.suggestedCompetitionName ?? payload.competition?.name ?? null;
      participants = payload.participants
        .map(({ ref, displayName, clubName, logoRef }) => ({
          ref,
          displayName,
          ...(clubName === undefined ? {} : { clubName }),
          ...(logoRef === undefined ? {} : { logoRef }),
        }))
        .sort((a, b) => (a.displayName < b.displayName ? -1 : a.displayName > b.displayName ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
      const participantNames = new Map(payload.participants.map((participant) => [participant.ref, participant.displayName]));
      matchPreview = payload.matches.map((match) => ({
        homeName: participantNames.get(match.homeRef)!,
        awayName: participantNames.get(match.awayRef)!,
        scheduledDate: match.scheduledDate ?? null,
        scheduledTime: match.scheduledTime ?? null,
        venue: match.venue ?? null,
        status: match.status ?? "unknown",
        reportedResult: match.providerResult ?? null,
      }));
      participantsAvailable = true;
    } catch {
      // A snapshot without a fully validated import shape must never suggest a team identity.
    }
  }
  return {
    snapshotId: input.snapshotId,
    validAcquisition: input.validAcquisition,
    requiresCompetitionMetadata,
    suggestedCompetitionName,
    participantsAvailable,
    participants,
    matchPreview,
    officiality: input.officiality,
    status: input.status,
    acquiredAt: iso(input.acquiredAt)!,
    expiresAt: iso(input.expiresAt),
    diagnostics: input.diagnostics.map(({ code, severity }) => ({ code, severity })),
  };
}

interface BindingRow extends QueryResultRow {
  id: string; competition_id: string; provider_id: string; source_ref: unknown;
  our_external_participant_ref: string; bound_at_utc: Date; cutoff_at_utc: Date;
  unbound_at_utc: Date | null; time_zone: string | null; revision: string | number;
}

function bindingDto(row: BindingRow): ProviderBindingDto {
  return {
    bindingId: row.id,
    competitionId: row.competition_id,
    providerId: row.provider_id,
    sourceRef: (row.source_ref ?? {}) as Record<string, unknown>,
    ourExternalParticipantRef: row.our_external_participant_ref,
    boundAtUtc: iso(row.bound_at_utc)!,
    cutoffAtUtc: iso(row.cutoff_at_utc)!,
    unboundAtUtc: iso(row.unbound_at_utc),
    timeZone: row.time_zone,
    revision: Number(row.revision),
  };
}

interface SyncRunRow extends QueryResultRow {
  id: string; binding_id: string; trigger: "scheduled" | "admin";
  state: ProviderSyncRunDto["state"]; diagnostics_code: string | null;
  started_at: Date | null; completed_at: Date | null;
  applied_count: string | number; conflict_count: string | number; created_at: Date;
}

function syncRunDto(row: SyncRunRow): ProviderSyncRunDto {
  return {
    runId: row.id,
    bindingId: row.binding_id,
    trigger: row.trigger,
    state: row.state,
    diagnosticsCode: row.diagnostics_code,
    startedAt: iso(row.started_at),
    completedAt: iso(row.completed_at),
    appliedCount: Number(row.applied_count),
    conflictCount: Number(row.conflict_count),
    createdAt: iso(row.created_at)!,
  };
}

interface ConflictRow extends QueryResultRow {
  id: string; binding_id: string; snapshot_id: string; match_id: string | null;
  category: string; reason_code: string; candidate_group: unknown; state: ProviderConflictDto["state"];
  revision: string | number; resolution: unknown; actor_subject: string | null;
  resolved_at: Date | null; created_at: Date;
}

function conflictDto(row: ConflictRow): ProviderConflictDto {
  return {
    id: row.id,
    bindingId: row.binding_id,
    snapshotId: row.snapshot_id,
    matchId: row.match_id,
    category: row.category,
    reasonCode: row.reason_code,
    candidateGroup: row.candidate_group,
    state: row.state,
    revision: Number(row.revision),
    resolution: row.resolution,
    actorSubject: row.actor_subject,
    resolvedAt: iso(row.resolved_at),
    createdAt: iso(row.created_at)!,
  };
}

interface ImportParticipant { ref: string; displayName: string; clubName?: string | null; logoRef?: string | null }
interface ImportMatch {
  ref: string; homeRef: string; awayRef: string;
  matchdayPhase?: "andata" | "ritorno" | null;
  matchdayNumber?: number | null;
  scheduledDate?: string | null; scheduledTime?: string | null;
  venue?: string | null; status?: MatchStatusResponse;
  providerResult?: {
    homeScore: number;
    awayScore: number;
    officiality: "confirmed" | "unconfirmed" | "unknown";
  } | null;
}
interface ImportPayload {
  competition?: { name: string; category: string; isOfficial: boolean };
  suggestedCompetitionName?: string;
  participants: ImportParticipant[];
  matches: ImportMatch[];
  officiality?: { byMatch?: Record<string, string> };
}

const CATEGORIES = new Set(["league", "cup", "tournament", "friendly", "other"]);
const MATCH_STATUSES = new Set(["scheduled", "to_be_scheduled", "postponed", "cancelled", "completed", "unknown"]);

function parseImportPayload(data: unknown, providerId?: string): ImportPayload {
  const payload = data as Partial<ImportPayload> | null;
  const competition = payload?.competition;
  if (competition !== undefined && (!competition || typeof competition.name !== "string"
    || !competition.name.trim() || competition.name.trim().length > 120
    || typeof competition.category !== "string" || !CATEGORIES.has(competition.category)
    || typeof competition.isOfficial !== "boolean")) {
    throw new DomainError(422, "provider_snapshot_invalid");
  }
  const suggestedCompetitionName = payload?.suggestedCompetitionName;
  if (suggestedCompetitionName !== undefined && (typeof suggestedCompetitionName !== "string"
    || suggestedCompetitionName.trim().length > 120)) {
    throw new DomainError(422, "provider_snapshot_invalid");
  }
  const participants = payload?.participants;
  if (!Array.isArray(participants) || participants.length < 2) {
    throw new DomainError(422, "provider_snapshot_invalid");
  }
  const seen = new Set<string>();
  const parsedParticipants: ImportParticipant[] = participants.map((entry) => {
    if (!entry || typeof entry.ref !== "string" || !entry.ref.trim()
      || typeof entry.displayName !== "string" || !entry.displayName.trim() || seen.has(entry.ref)) {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    if ("clubName" in entry && entry.clubName !== null && typeof entry.clubName !== "string") {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    if ("logoRef" in entry && entry.logoRef !== null) {
      if (typeof entry.logoRef !== "string") throw new DomainError(422, "provider_snapshot_invalid");
      const logo = entry.logoRef.trim();
      const usable = providerId === CSI_MOBILE_PROVIDER_ID
        ? isUsableCsiCrestUrl(logo)
        : (() => {
          try {
            const parsed = new URL(logo);
            return parsed.protocol === "https:" && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
          } catch {
            return false;
          }
        })();
      if (!usable) throw new DomainError(422, "provider_snapshot_invalid");
    }
    seen.add(entry.ref);
    return {
      ref: entry.ref,
      displayName: entry.displayName.trim(),
      ...(entry.clubName === undefined ? {} : { clubName: typeof entry.clubName === "string" ? entry.clubName.trim() : null }),
      ...(entry.logoRef === undefined ? {} : { logoRef: typeof entry.logoRef === "string" ? entry.logoRef.trim() : null }),
    };
  });
  const matches = payload?.matches ?? [];
  if (!Array.isArray(matches)) throw new DomainError(422, "provider_snapshot_invalid");
  const parsedMatches: ImportMatch[] = matches.map((entry) => {
    if (!entry || typeof entry.ref !== "string" || !entry.ref.trim()
      || typeof entry.homeRef !== "string" || !seen.has(entry.homeRef)
      || typeof entry.awayRef !== "string" || !seen.has(entry.awayRef)
      || entry.homeRef === entry.awayRef) {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    if (entry.status !== undefined && !MATCH_STATUSES.has(entry.status)) {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    if (entry.scheduledTime && !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(entry.scheduledTime)) {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    if ((entry.matchdayPhase === undefined || entry.matchdayPhase === null)
      !== (entry.matchdayNumber === undefined || entry.matchdayNumber === null)
      || (entry.matchdayPhase !== undefined && entry.matchdayPhase !== null
        && !["andata", "ritorno"].includes(entry.matchdayPhase))
      || (entry.matchdayNumber !== undefined && entry.matchdayNumber !== null
        && (!Number.isInteger(entry.matchdayNumber) || entry.matchdayNumber < 1 || entry.matchdayNumber > 999))) {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    if (entry.venue !== undefined && entry.venue !== null
      && (typeof entry.venue !== "string" || !entry.venue.trim() || entry.venue.trim().length > 240)) {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    const reported = entry.providerResult;
    if (reported !== undefined && reported !== null
      && (!isRecord(reported)
        || !Number.isInteger(reported.homeScore) || Number(reported.homeScore) < 0 || Number(reported.homeScore) > 99
        || !Number.isInteger(reported.awayScore) || Number(reported.awayScore) < 0 || Number(reported.awayScore) > 99
        || !["confirmed", "unconfirmed", "unknown"].includes(String(reported.officiality)))) {
      throw new DomainError(422, "provider_snapshot_invalid");
    }
    return {
      ref: entry.ref,
      homeRef: entry.homeRef,
      awayRef: entry.awayRef,
      matchdayPhase: entry.matchdayPhase ?? null,
      matchdayNumber: entry.matchdayNumber ?? null,
      scheduledDate: entry.scheduledDate ?? null,
      scheduledTime: entry.scheduledTime ?? null,
      venue: typeof entry.venue === "string" ? entry.venue.trim() : null,
      ...(entry.status === undefined ? {} : { status: entry.status }),
      ...(reported === undefined ? {} : {
        providerResult: reported === null ? null : {
          homeScore: Number(reported.homeScore),
          awayScore: Number(reported.awayScore),
          officiality: reported.officiality as "confirmed" | "unconfirmed" | "unknown",
        },
      }),
    };
  });
  const officiality = payload?.officiality;
  return {
    ...(competition === undefined ? {} : {
      competition: { name: competition.name.trim(), category: competition.category, isOfficial: competition.isOfficial },
    }),
    ...(typeof suggestedCompetitionName === "string" && suggestedCompetitionName.trim()
      ? { suggestedCompetitionName: suggestedCompetitionName.trim() } : {}),
    participants: parsedParticipants,
    matches: parsedMatches,
    ...(officiality === undefined ? {} : { officiality: { ...officiality } }),
  };
}

async function appendAudit(
  client: PoolClient,
  actor: AdminActor,
  entityType: string,
  entityId: string,
  operation: string,
  changes: Record<string, unknown>,
  reason: string | null = null,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events
      (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes, recorded_at)
     VALUES ($1, $2, $3, $4, 'admin_entry', $5, $6, $7::jsonb, clock_timestamp())`,
    [randomUUID(), entityType, entityId, operation, actor.subject, reason, JSON.stringify(changes)],
  );
}

export class ProviderService {
  constructor(
    private readonly pool: Pool,
    private readonly registry: ProviderRegistryPort,
    private readonly policy: ProviderAccessPolicy,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private adapter(providerId: string): ProviderAdapter {
    try {
      return this.registry.resolve(providerId);
    } catch {
      throw new DomainError(404, "provider_not_found");
    }
  }

  private assertAllowed(providerId: string): void {
    if (!this.policy.networkEnabled && !this.policy.offlineProviderIds.has(providerId)) {
      throw new DomainError(503, "provider_access_hold");
    }
  }

  private async waitForCsiMobileCooldown(providerId: string): Promise<void> {
    if (providerId !== CSI_MOBILE_PROVIDER_ID) return;
    const seconds = this.policy.csiMobileCooldownSeconds ?? 1;
    if (seconds <= 0) return;
    // The guard measures the global gap between acquisition starts. Waiting
    // after the previous call prevents a follow-up E03 from being rejected by
    // its own persistent lease when a general sync performs several details.
    await new Promise((resolve) => setTimeout(resolve, seconds * 1_000 + 100));
  }

  listProviders(): ProviderInfoDto[] {
    return this.registry.list().map((adapter) => {
      const capabilities = adapter.capabilities({ now: this.clock() });
      const campaign = this.policy.csiMobileCampaignPolicy;
      const campaignAllowsWorkflow = adapter.id === CSI_MOBILE_PROVIDER_ID && campaign !== undefined
        && campaign.operations.includes("discover")
        && Date.parse(campaign.expiresAt) > this.clock().getTime();
      // A snapshot-only campaign is a narrow acquisition exception, not a
      // complete discovery-to-snapshot workflow. Advertising the provider as
      // enabled would leave the Admin on a discovery screen that fails closed.
      const enabled = this.policy.networkEnabled || this.policy.offlineProviderIds.has(adapter.id) || campaignAllowsWorkflow;
      return {
        id: adapter.id,
        capabilities: {
          discoveryKinds: [...capabilities.discoveryKinds],
          categories: [...capabilities.categories],
          attributes: [...capabilities.attributes],
        } satisfies ProviderCapabilitiesDto,
        enabled,
        ...(enabled ? {} : { holdReason: "provider_access_hold" }),
      };
    });
  }

  async getAdminMatchDetails(matchId: string): Promise<ProviderMatchDetailsDto> {
    const result = await this.pool.query<{
      provider_id: string; acquired_at: Date | string; normalized_data: unknown; external_ref: string;
      status: MatchStatusResponse; schedule_revision: number | string;
    }>(
      `SELECT candidate.provider_id, candidate.acquired_at, candidate.normalized_data, link.external_ref,
              m.status, m.schedule_revision
       FROM provider_external_links link
       JOIN provider_bindings binding ON binding.id=link.binding_id
       JOIN matches m ON m.id=link.internal_id
       JOIN LATERAL (
         SELECT snapshot.provider_id, snapshot.acquired_at, snapshot.normalized_data
         FROM provider_snapshots snapshot
         WHERE snapshot.binding_id=binding.id
         UNION ALL
         SELECT snapshot.provider_id, snapshot.acquired_at, snapshot.normalized_data
         FROM provider_import_requests imported
         JOIN provider_snapshots snapshot ON snapshot.id=imported.snapshot_id
         WHERE imported.competition_id=binding.competition_id
       ) candidate ON true
       WHERE link.entity_kind='match' AND link.internal_id=$1
       ORDER BY candidate.acquired_at DESC
       LIMIT 1`,
      [matchId],
    );
    const row = result.rows[0];
    return row ? providerMatchDetails(row) : null;
  }

  /**
   * Acquire one explicit E03-style match detail, persist it as a snapshot and
   * apply it through the same per-field authority rules as a general sync.
   * Callers remain explicit (Admin refresh or the missing-venue follow-up); no
   * plain GET triggers this path, and the adapter owns the network guard.
   */
  private async acquireAndApplyMatchDetail(
    adapter: ProviderAdapter,
    input: {
      bindingId: string;
      providerId: string;
      competitionId: string;
      scopeRef: string;
      externalRef: string;
      actorSubject: string;
    },
  ): Promise<{ appliedMatches: number; conflicts: number }> {
    if (!adapter.refreshMatch) throw new DomainError(409, "provider_match_refresh_unsupported");
    let snapshot;
    try {
      snapshot = await adapter.refreshMatch(
        { now: this.clock(), actorSubject: input.actorSubject },
        { scopeRef: input.scopeRef, matchRef: input.externalRef },
      );
    } catch (error) {
      if (error instanceof ProviderAccessHoldError) throw new DomainError(503, "provider_access_hold");
      throw error;
    }
    if (!snapshot.validAcquisition) throw new DomainError(409, "provider_snapshot_invalid");
    const officiality = aggregateOfficiality(snapshot.officiality, snapshot.normalizedData);
    const snapshotId = randomUUID();
    await this.pool.query(
      `INSERT INTO provider_snapshots
        (id, binding_id, provider_id, scope_ref, acquired_at, valid_acquisition, officiality_by_match,
         capabilities_version, normalized_payload_digest, normalized_data, source_observed_at, expires_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, '1', $8, $9::jsonb, $5, NULL, $10)`,
      [
        snapshotId, input.bindingId, input.providerId, input.scopeRef,
        snapshot.acquiredAt ?? this.clock().toISOString(), true, JSON.stringify(officiality.byMatch),
        stableDigest(snapshot.normalizedData), JSON.stringify(snapshot.normalizedData), snapshot.status,
      ],
    );
    return applyProviderSnapshot(this.pool, {
      bindingId: input.bindingId,
      competitionId: input.competitionId,
      snapshotId,
      providerId: input.providerId,
      actorSubject: input.actorSubject,
    });
  }

  /**
   * E02/E06 publish the group calendar but not the venue name. For matches of
   * our team with a missing venue, a general sync also reads the explicit E03
   * detail. Each call still passes through the adapter's persistent guard, so
   * the one-in-flight lease, global 1s gap and STOP semantics are unchanged.
   */
  private async enrichMissingOwnMatchVenues(
    adapter: ProviderAdapter,
    input: {
      bindingId: string;
      providerId: string;
      competitionId: string;
      scopeRef: string;
      actorSubject: string;
    },
  ): Promise<{ appliedMatches: number; conflicts: number }> {
    if (!adapter.refreshMatch) return { appliedMatches: 0, conflicts: 0 };
    const missing = await this.pool.query<{ id: string; external_ref: string }>(
      `SELECT DISTINCT m.id, link.external_ref
       FROM provider_external_links link
       JOIN matches m ON m.id=link.internal_id
       JOIN competitions c ON c.id=m.competition_id
       WHERE link.binding_id=$1 AND link.entity_kind='match'
         AND m.competition_id=$2 AND m.archived_at IS NULL AND m.venue IS NULL
         AND (
           (c.our_participant_id IS NOT NULL
             AND (m.home_participant_id=c.our_participant_id OR m.away_participant_id=c.our_participant_id))
           OR (m.home_participant_id IS NULL AND m.away_participant_id IS NULL AND m.opponent_id IS NOT NULL)
         )
       ORDER BY m.id`,
      [input.bindingId, input.competitionId],
    );
    let appliedMatches = 0;
    let conflicts = 0;
    for (const match of missing.rows) {
      await this.waitForCsiMobileCooldown(input.providerId);
      const outcome = await this.acquireAndApplyMatchDetail(adapter, {
        ...input,
        externalRef: match.external_ref,
      });
      appliedMatches += outcome.appliedMatches;
      conflicts += outcome.conflicts;
    }
    return { appliedMatches, conflicts };
  }

  async refreshMatchDetails(matchId: string, actor: AdminActor): Promise<ProviderMatchDetailsDto> {
    const link = await this.pool.query<{
      external_ref: string;
      binding_id: string;
      provider_id: string;
      competition_id: string;
      source_ref: unknown;
    }>(
      `SELECT link.external_ref, binding.id AS binding_id, binding.provider_id,
              binding.competition_id, binding.source_ref
       FROM provider_external_links link
       JOIN provider_bindings binding ON binding.id=link.binding_id
       WHERE link.entity_kind='match' AND link.internal_id=$1 AND binding.unbound_at_utc IS NULL
       LIMIT 1`,
      [matchId],
    );
    const row = link.rows[0];
    if (!row) throw new DomainError(404, "provider_match_link_not_found");
    const adapter = this.adapter(row.provider_id);
    if (!adapter.refreshMatch) throw new DomainError(409, "provider_match_refresh_unsupported");
    const scopeRef = (row.source_ref as { ref?: unknown } | null)?.ref;
    if (typeof scopeRef !== "string" || scopeRef.trim() === "") {
      throw new DomainError(422, "provider_binding_source_invalid");
    }

    await this.acquireAndApplyMatchDetail(adapter, {
      bindingId: row.binding_id,
      providerId: row.provider_id,
      competitionId: row.competition_id,
      scopeRef,
      externalRef: row.external_ref,
      actorSubject: actor.subject,
    });
    // `skipped` also means "nothing changed": a refresh is idempotent and must
    // still return the current provider/readback view to the Admin.
    return this.getAdminMatchDetails(matchId);
  }

  async discover(providerId: string, request: ProviderRequest, actorSubject?: string): Promise<ProviderDiscoveryPageDto> {
    const adapter = this.adapter(providerId);
    const now = this.clock();
    const campaign = this.policy.csiMobileCampaignPolicy;
    if (!this.policy.networkEnabled && !this.policy.offlineProviderIds.has(providerId)) {
      if (providerId === CSI_MOBILE_PROVIDER_ID && request.parentRef === undefined) {
        // The static committee bootstrap is offline and never opens a GET.
      } else if (providerId === CSI_MOBILE_PROVIDER_ID && request.parentRef && actorSubject && campaign) {
        let authorized = false;
        try {
          const { scope } = csiMobileDiscoveryScopeFromRef(request.parentRef);
          authorized = campaign.operations.includes("discover") && csiMobileCampaignAllowsDiscovery(campaign, scope, now);
        } catch {
          authorized = false;
        }
        if (!authorized) throw new DomainError(503, "provider_access_hold");
      } else {
        throw new DomainError(503, "provider_access_hold");
      }
    }
    const page = await adapter.discover({ now, ...(actorSubject === undefined ? {} : { actorSubject }) }, {
      ...(request.parentRef === undefined ? {} : { parentRef: request.parentRef }),
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    });
    return {
      providerId: page.providerId,
      items: page.items.map((item) => ({ ...item })),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      ...(page.sourceTimestamp === undefined ? {} : { sourceTimestamp: page.sourceTimestamp }),
      stale: page.stale,
      diagnostics: page.diagnostics.map((diagnostic) => ({ ...diagnostic })),
    };
  }

  async createSnapshot(
    providerId: string,
    request: { scopeRef: string; requestId: string },
    actorSubject?: string,
  ): Promise<ProviderSnapshotSummaryDto> {
    const adapter = this.adapter(providerId);
    const now = this.clock();
    const campaign = this.policy.csiMobileCampaignPolicy;
    let campaignAllowsSnapshot = false;
    if (providerId === CSI_MOBILE_PROVIDER_ID && actorSubject && campaign) {
      try {
        const { envelope, scope } = csiMobileDiscoveryScopeFromRef(request.scopeRef);
        campaignAllowsSnapshot = envelope.kind === "group"
          && scope.gruppo !== undefined
          && scope.campionato !== undefined
          && scope.girone !== undefined
          && campaign.operations.includes("snapshot")
          && csiMobileCampaignAllowsSnapshot(campaign, {
            comitato: scope.comitato,
            gruppo: scope.gruppo,
            campionato: scope.campionato,
            girone: scope.girone,
          }, now);
      } catch {
        campaignAllowsSnapshot = false;
      }
    }
    if (!this.policy.networkEnabled && !this.policy.offlineProviderIds.has(providerId)) {
      if (!campaignAllowsSnapshot) throw new DomainError(503, "provider_access_hold");
    }

    if (providerId === CSI_MOBILE_PROVIDER_ID && campaignAllowsSnapshot && campaign) {
      const cached = await this.pool.query<{
        id: string;
        acquired_at: Date | string;
        normalized_data: unknown;
        expires_at: Date | string;
      }>(
        `SELECT id, acquired_at, normalized_data, expires_at
         FROM provider_snapshots
         WHERE binding_id IS NULL AND provider_id=$1 AND scope_ref=$2
           AND valid_acquisition=true AND status='available' AND expires_at > $3
           AND normalized_data #>> '{provenance,acquisitionCampaignId}'=$4
           AND normalized_data #>> '{provenance,parserVersion}'=$5
         ORDER BY acquired_at DESC
         LIMIT 1`,
        [providerId, request.scopeRef, now, campaign.campaignId, CSI_MOBILE_NORMALIZATION_VERSION],
      );
      const row = cached.rows[0];
      if (row) {
        const expiresAt = new Date(Math.min(
          row.expires_at instanceof Date ? row.expires_at.getTime() : Date.parse(row.expires_at),
          Date.parse(campaign.expiresAt),
        ));
        return snapshotSummary({
          snapshotId: row.id,
          providerId,
          validAcquisition: true,
          officiality: aggregateOfficiality("unknown", row.normalized_data).summary,
          status: "available",
          acquiredAt: row.acquired_at,
          expiresAt,
          diagnostics: [
            ...storedAcquisitionDiagnostics(row.normalized_data),
            { code: "snapshot_cached", severity: "info" },
          ],
          normalizedData: row.normalized_data,
        });
      }
    }

    const snapshot = await adapter.snapshot({ now, ...(actorSubject === undefined ? {} : { actorSubject }) }, { scopeRef: request.scopeRef });
    const cacheCampaign = providerId === CSI_MOBILE_PROVIDER_ID && campaignAllowsSnapshot ? campaign : undefined;
    const cacheable = cacheCampaign !== undefined && snapshot.validAcquisition && snapshot.status === "available";
    const normalizedData = cacheable && cacheCampaign
      ? csiCampaignProvenance(snapshot.normalizedData, cacheCampaign.campaignId, snapshot.diagnostics)
      : snapshot.normalizedData;
    const expiresAt = cacheable && cacheCampaign ? cacheCampaign.expiresAt : null;
    const digest = stableDigest(normalizedData);
    const officiality = aggregateOfficiality(snapshot.officiality, normalizedData);
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO provider_snapshots
        (id, binding_id, provider_id, scope_ref, acquired_at, valid_acquisition, officiality_by_match,
         capabilities_version, normalized_payload_digest, normalized_data, source_observed_at, expires_at, status)
       VALUES ($1, NULL, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10, $11, $12)`,
      [
        id, providerId, request.scopeRef, snapshot.acquiredAt, snapshot.validAcquisition,
        JSON.stringify(officiality.byMatch), "1", digest, JSON.stringify(normalizedData),
        snapshot.acquiredAt, expiresAt, snapshot.status,
      ],
    );
    return snapshotSummary({
      snapshotId: id,
      providerId,
      validAcquisition: snapshot.validAcquisition,
      officiality: officiality.summary,
      status: snapshot.status,
      acquiredAt: snapshot.acquiredAt,
      expiresAt,
      diagnostics: snapshot.diagnostics,
      normalizedData,
    });
  }

  async getBinding(competitionId: string, includeHistory: boolean): Promise<{ binding: ProviderBindingDto | null; history: ProviderBindingDto[] }> {
    const competition = await this.pool.query("SELECT 1 FROM competitions WHERE id=$1", [competitionId]);
    if (!competition.rowCount) throw new DomainError(404, "competition_not_found");
    const active = await this.pool.query<BindingRow>(
      `SELECT id, competition_id, provider_id, source_ref, our_external_participant_ref,
              bound_at_utc, cutoff_at_utc, unbound_at_utc, time_zone, revision
       FROM provider_bindings WHERE competition_id=$1 AND unbound_at_utc IS NULL`,
      [competitionId],
    );
    const history = includeHistory
      ? (await this.pool.query<BindingRow>(
          `SELECT id, competition_id, provider_id, source_ref, our_external_participant_ref,
                  bound_at_utc, cutoff_at_utc, unbound_at_utc, time_zone, revision
           FROM provider_bindings WHERE competition_id=$1 AND unbound_at_utc IS NOT NULL
           ORDER BY bound_at_utc DESC`,
          [competitionId],
        )).rows.map(bindingDto)
      : [];
    return { binding: active.rows[0] ? bindingDto(active.rows[0]) : null, history };
  }

  async putBinding(actor: AdminActor, competitionId: string, request: ProviderBindingPutRequest): Promise<ProviderBindingDto> {
    this.adapter(request.providerId);
    if (request.timeZone !== undefined && request.timeZone !== null && !isValidIanaTimeZone(request.timeZone)) {
      throw new DomainError(422, "provider_time_zone_invalid");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const competition = await client.query("SELECT id FROM competitions WHERE id=$1 FOR UPDATE", [competitionId]);
      if (!competition.rowCount) throw new DomainError(404, "competition_not_found");

      const replay = await client.query<BindingRow>(
        `SELECT id, competition_id, provider_id, source_ref, our_external_participant_ref,
                bound_at_utc, cutoff_at_utc, unbound_at_utc, time_zone, revision
         FROM provider_bindings WHERE request_id=$1`,
        [request.requestId],
      );
      if (replay.rows[0]) {
        const row = replay.rows[0];
        if (row.competition_id !== competitionId || row.provider_id !== request.providerId
          || row.our_external_participant_ref !== request.ourExternalParticipantRef) {
          throw new DomainError(409, "provider_request_conflict");
        }
        await client.query("COMMIT");
        return bindingDto(row);
      }

      const active = await client.query("SELECT 1 FROM provider_bindings WHERE competition_id=$1 AND unbound_at_utc IS NULL", [competitionId]);
      if (active.rowCount) throw new DomainError(409, "provider_binding_already_active");
      if (request.expectedRevision !== 0) throw new DomainError(409, "provider_binding_revision_conflict");

      const bindingId = randomUUID();
      const inserted = await client.query<BindingRow>(
        `INSERT INTO provider_bindings
          (id, competition_id, provider_id, source_ref, our_external_participant_ref,
           bound_at_utc, cutoff_at_utc, time_zone, actor_subject, request_id)
         VALUES ($1, $2, $3, $4::jsonb, $5, transaction_timestamp(), transaction_timestamp(), $6, $7, $8)
         RETURNING id, competition_id, provider_id, source_ref, our_external_participant_ref,
                   bound_at_utc, cutoff_at_utc, unbound_at_utc, time_zone, revision`,
        [
          bindingId, competitionId, request.providerId, JSON.stringify(request.sourceRef),
          request.ourExternalParticipantRef, request.timeZone ?? null, actor.subject, request.requestId,
        ],
      );
      const participant = await client.query<{ id: string }>(
        "SELECT id FROM competition_participants WHERE competition_id=$1 AND external_ref=$2",
        [competitionId, request.ourExternalParticipantRef],
      );
      await client.query(
        `INSERT INTO provider_external_links
          (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
         VALUES ($1, $2, 'participant', $3, $4, $5, $6)`,
        [
          randomUUID(), bindingId, request.ourExternalParticipantRef, participant.rows[0]?.id ?? null,
          participant.rows[0] ? "confirmed" : "unmatched", participant.rows[0] ? 1 : null,
        ],
      );
      await appendAudit(client, actor, "provider_binding", bindingId, "provider_binding_bound", {
        competitionId, providerId: request.providerId, ourExternalParticipantRef: request.ourExternalParticipantRef,
        timeZone: request.timeZone ?? null,
      });
      await client.query("COMMIT");
      return bindingDto(inserted.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async detachBinding(actor: AdminActor, competitionId: string, request: ProviderBindingDetachRequest): Promise<{ bindingId: string; unboundAtUtc: string }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const competition = await client.query("SELECT id FROM competitions WHERE id=$1 FOR UPDATE", [competitionId]);
      if (!competition.rowCount) throw new DomainError(404, "competition_not_found");
      // Idempotency is checked before the active lookup: replaying a detach
      // after the binding is already terminated must return the same result.
      const replay = await client.query<{ id: string; unbound_at_utc: Date }>(
        "SELECT id, unbound_at_utc FROM provider_bindings WHERE competition_id=$1 AND detach_request_id=$2",
        [competitionId, request.requestId],
      );
      if (replay.rows[0]) {
        await client.query("COMMIT");
        return { bindingId: replay.rows[0].id, unboundAtUtc: iso(replay.rows[0].unbound_at_utc)! };
      }
      const active = await client.query<BindingRow>(
        `SELECT id, competition_id, provider_id, source_ref, our_external_participant_ref,
                bound_at_utc, cutoff_at_utc, unbound_at_utc, time_zone, revision
         FROM provider_bindings WHERE competition_id=$1 AND unbound_at_utc IS NULL FOR UPDATE`,
        [competitionId],
      );
      const row = active.rows[0];
      if (!row) throw new DomainError(404, "provider_binding_not_found");
      if (Number(row.revision) !== request.expectedRevision) {
        throw new DomainError(409, "provider_binding_revision_conflict");
      }
      const detached = await client.query<{ unbound_at_utc: Date }>(
        `UPDATE provider_bindings
         SET unbound_at_utc = transaction_timestamp(), detach_request_id = $2, detach_reason = $3
         WHERE id = $1 RETURNING unbound_at_utc`,
        [row.id, request.requestId, request.reason],
      );
      await appendAudit(client, actor, "provider_binding", row.id, "provider_binding_detached", {
        competitionId, reason: request.reason,
      }, request.reason);
      await client.query("COMMIT");
      return { bindingId: row.id, unboundAtUtc: iso(detached.rows[0]!.unbound_at_utc)! };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async importCompetition(actor: AdminActor, request: CompetitionImportRequest): Promise<CompetitionImportResponse> {
    this.adapter(request.providerId);
    if (request.confirmedSchedule !== true) throw new DomainError(400, "provider_schedule_confirmation_required");
    if (request.timeZone !== undefined && request.timeZone !== null && !isValidIanaTimeZone(request.timeZone)) {
      throw new DomainError(422, "provider_time_zone_invalid");
    }
    const competitionMetadata = request.competitionMetadata === undefined ? undefined : {
      name: request.competitionMetadata.name.trim(),
      category: request.competitionMetadata.category,
      isOfficial: request.competitionMetadata.isOfficial,
    };
    if (competitionMetadata && (!competitionMetadata.name || competitionMetadata.name.length > 120
      || !CATEGORIES.has(competitionMetadata.category) || typeof competitionMetadata.isOfficial !== "boolean")) {
      throw new DomainError(422, "provider_competition_metadata_invalid");
    }
    const digest = stableDigest({
      providerId: request.providerId, sourceRef: request.sourceRef, snapshotId: request.snapshotId,
      seasonId: request.seasonId, ourParticipantRef: request.ourParticipantRef, competitionMetadata,
      confirmedSchedule: request.confirmedSchedule,
      opponentMappings: request.opponentMappings ?? null,
      timeZone: request.timeZone ?? null,
    });
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const replay = await client.query<{ payload_digest: string; response_body: CompetitionImportResponse }>(
        "SELECT payload_digest, response_body FROM provider_import_requests WHERE request_id=$1 FOR UPDATE",
        [request.requestId],
      );
      if (replay.rows[0]) {
        if (replay.rows[0].payload_digest !== digest) throw new DomainError(409, "provider_request_conflict");
        await client.query("COMMIT");
        return replay.rows[0].response_body;
      }

      const snapshot = await client.query<{
        provider_id: string; scope_ref: string; status: string; valid_acquisition: boolean; normalized_data: unknown;
        officiality_by_match: Record<string, string>; expires_at: Date | null;
      }>(
        `SELECT provider_id, scope_ref, status, valid_acquisition, normalized_data, officiality_by_match, expires_at
         FROM provider_snapshots WHERE id=$1 FOR SHARE`,
        [request.snapshotId],
      );
      const snap = snapshot.rows[0];
      if (!snap) throw new DomainError(404, "provider_snapshot_not_found");
      if (snap.provider_id !== request.providerId) throw new DomainError(422, "provider_snapshot_scope_mismatch");
      if (typeof request.sourceRef.ref !== "string" || request.sourceRef.ref !== snap.scope_ref) {
        throw new DomainError(422, "provider_snapshot_scope_mismatch");
      }
      if (snap.status !== "available" || (snap.expires_at !== null && snap.expires_at.getTime() <= this.clock().getTime())) {
        throw new DomainError(409, "provider_snapshot_stale");
      }
      if (!snap.valid_acquisition) {
        throw new DomainError(409, "provider_snapshot_invalid");
      }
      const season = await client.query("SELECT 1 FROM seasons WHERE id=$1", [request.seasonId]);
      if (!season.rowCount) throw new DomainError(404, "season_not_found");

      const payload = parseImportPayload(snap.normalized_data, request.providerId);
      if (!payload.participants.some((participant) => participant.ref === request.ourParticipantRef)) {
        throw new DomainError(422, "provider_participant_unknown");
      }
      const nonOurRefs = payload.participants.filter((participant) => participant.ref !== request.ourParticipantRef).map((participant) => participant.ref);
      const opponentMappings = request.opponentMappings ?? [];
      const mappedRefs = new Set<string>();
      for (const mapping of opponentMappings) {
        if (mapping.participantRef === request.ourParticipantRef || !nonOurRefs.includes(mapping.participantRef) || mappedRefs.has(mapping.participantRef)) {
          throw new DomainError(422, "provider_opponent_mapping_invalid");
        }
        mappedRefs.add(mapping.participantRef);
      }
      if (request.opponentMappings !== undefined && mappedRefs.size !== nonOurRefs.length) {
        throw new DomainError(422, "provider_opponent_mapping_invalid");
      }
      const competition = competitionMetadata ?? payload.competition;
      if (!competition) throw new DomainError(422, "provider_competition_metadata_required");

      const competitionId = randomUUID();
      await client.query(
        `INSERT INTO competitions (id, name, category, is_official, season_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [competitionId, competition.name, competition.category, competition.isOfficial, request.seasonId],
      );

      const participantIds = new Map<string, string>();
      const sourceKind = snap.valid_acquisition && aggregateOfficiality("unknown", snap.normalized_data).summary === "confirmed"
        ? "external_official" : "external_unofficial";
      const selectedOpponentIdByRef = new Map(opponentMappings.map(({ participantRef, opponentId }) => [participantRef, opponentId]));
      const opponentIdByParticipantRef = new Map<string, string | null>();
      for (const participant of payload.participants) {
        const id = randomUUID();
        let opponentId: string | null = null;
        if (participant.ref !== request.ourParticipantRef) {
          const selectedOpponentId = selectedOpponentIdByRef.get(participant.ref) ?? null;
          if (selectedOpponentId) {
            const existingOpponent = await client.query<{ id: string; crest_url: string | null }>(
              "SELECT id, crest_url FROM opponents WHERE id=$1 FOR UPDATE",
              [selectedOpponentId],
            );
            const opponentRow = existingOpponent.rows[0];
            if (!opponentRow) throw new DomainError(404, "opponent_not_found");
            opponentId = selectedOpponentId;
            if (participant.logoRef && !opponentRow.crest_url) {
              await client.query("UPDATE opponents SET crest_url=$2 WHERE id=$1", [opponentId, participant.logoRef]);
              await appendAudit(client, actor, "opponent", opponentId, "provider_import_logo_added", {
                crestUrl: { before: null, after: participant.logoRef },
                providerId: request.providerId,
                externalParticipantRef: participant.ref,
              });
            }
          } else {
            opponentId = randomUUID();
            await client.query(
              "INSERT INTO opponents (id, name, crest_url) VALUES ($1, $2, $3)",
              [opponentId, participant.displayName, participant.logoRef ?? null],
            );
            await appendAudit(client, actor, "opponent", opponentId, "provider_import_create", {
              name: { before: null, after: participant.displayName },
              crestUrl: { before: null, after: participant.logoRef ?? null },
              providerId: request.providerId,
              externalParticipantRef: participant.ref,
            });
          }
        }
        opponentIdByParticipantRef.set(participant.ref, opponentId);
        await client.query(
          `INSERT INTO competition_participants
            (id, competition_id, display_name, provider_key, external_ref, logo_ref, source_kind, opponent_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [id, competitionId, participant.displayName, request.providerId, participant.ref, participant.logoRef ?? null, sourceKind, opponentId],
        );
        participantIds.set(participant.ref, id);
      }
      await client.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [
        competitionId, participantIds.get(request.ourParticipantRef)!,
      ]);

      const bindingId = randomUUID();
      await client.query(
        `INSERT INTO provider_bindings
          (id, competition_id, provider_id, source_ref, our_external_participant_ref,
           bound_at_utc, cutoff_at_utc, actor_subject, request_id, time_zone)
         VALUES ($1, $2, $3, $4::jsonb, $5, transaction_timestamp(), transaction_timestamp(), $6, $7, $8)`,
        [
          bindingId, competitionId, request.providerId, JSON.stringify(request.sourceRef),
          request.ourParticipantRef, actor.subject, request.requestId, request.timeZone ?? null,
        ],
      );

      await client.query(
        `INSERT INTO provider_external_links (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
         VALUES ($1, $2, 'competition', $3, $4, 'confirmed', 1)`,
        [randomUUID(), bindingId, String(request.sourceRef.ref ?? request.snapshotId), competitionId],
      );
      for (const [ref, id] of participantIds) {
        await client.query(
          `INSERT INTO provider_external_links (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
           VALUES ($1, $2, 'participant', $3, $4, 'confirmed', 1)`,
          [randomUUID(), bindingId, ref, id],
        );
      }

      const matchIds: string[] = [];
      for (const match of payload.matches) {
        const matchId = randomUUID();
        const homeId = participantIds.get(match.homeRef)!;
        const awayId = participantIds.get(match.awayRef)!;
        const scheduledDate = match.scheduledDate ?? null;
        const scheduledTime = match.scheduledTime ?? null;
        const status: MatchStatusResponse = match.status ?? "unknown";
        if (status === "scheduled" && !scheduledDate) throw new DomainError(422, "provider_snapshot_invalid");
        if (status === "to_be_scheduled" && scheduledDate) throw new DomainError(422, "provider_snapshot_invalid");
        const opposingParticipantRef = match.homeRef === request.ourParticipantRef
          ? match.awayRef
          : match.awayRef === request.ourParticipantRef ? match.homeRef : null;
        const matchOpponentId = opposingParticipantRef
          ? opponentIdByParticipantRef.get(opposingParticipantRef) ?? null
          : null;
        // `scheduled_at` stays NULL here: the 0033 trigger derives the absolute
        // timestamp from the calendar parts exactly like every other writer, and
        // a date without a time never invents midnight.
        await client.query(
          `INSERT INTO matches
            (id, season_id, opponent_id, competition_id, is_official, scheduled_at, scheduled_date, scheduled_time, venue, status,
             matchday_phase, matchday_number,
             home_participant_id, away_participant_id, published_at)
           VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11, $12, $13, now())`,
          [matchId, request.seasonId, matchOpponentId, competitionId, competition.isOfficial, scheduledDate, scheduledTime,
            match.venue ?? null, status, match.matchdayPhase ?? null, match.matchdayNumber ?? null, homeId, awayId],
        );
        await client.query(
          `INSERT INTO provider_external_links (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
           VALUES ($1, $2, 'match', $3, $4, 'confirmed', 1)`,
          [randomUUID(), bindingId, match.ref, matchId],
        );
        matchIds.push(matchId);
      }

      const response: CompetitionImportResponse = {
        competitionId,
        bindingId,
        matchIds,
        participantIds: [...participantIds.values()],
      };
      await client.query(
        `INSERT INTO provider_import_requests
          (request_id, provider_id, snapshot_id, payload_digest, competition_id, outcome_code, response_body)
         VALUES ($1, $2, $3, $4, $5, 'imported', $6::jsonb)`,
        [request.requestId, request.providerId, request.snapshotId, digest, competitionId, JSON.stringify(response)],
      );
      await appendAudit(client, actor, "competition", competitionId, "provider_competition_imported", {
        providerId: request.providerId, snapshotId: request.snapshotId, bindingId,
        participants: participantIds.size, matches: matchIds.length,
        competitionMetadata: competition,
        confirmedSchedule: request.confirmedSchedule,
        timeZone: request.timeZone ?? null,
      });
      await client.query("COMMIT");
      return response;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async syncNow(actor: AdminActor, competitionId: string, request: ProviderSyncNowRequest): Promise<ProviderSyncRunDto> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const binding = await client.query<BindingRow>(
        `SELECT id, competition_id, provider_id, source_ref, our_external_participant_ref,
                bound_at_utc, cutoff_at_utc, unbound_at_utc, time_zone, revision
         FROM provider_bindings WHERE competition_id=$1 AND unbound_at_utc IS NULL FOR SHARE`,
        [competitionId],
      );
      const row = binding.rows[0];
      if (!row) throw new DomainError(404, "provider_binding_not_found");

      const replay = await client.query<SyncRunRow>(
        `SELECT id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
                applied_count, conflict_count, created_at
         FROM provider_sync_runs WHERE binding_id=$1 AND request_id=$2`,
        [row.id, request.requestId],
      );
      const campaignManualSync = !this.policy.networkEnabled
        && !this.policy.offlineProviderIds.has(row.provider_id)
        && csiMobileCampaignAllowsBindingSnapshot(
          this.policy.csiMobileCampaignPolicy, row.provider_id, row.source_ref, this.clock(),
        );
      if (replay.rows[0]) {
        await client.query("COMMIT");
        if (campaignManualSync && replay.rows[0].state === "pending") {
          this.queueCampaignManualSync(actor.subject, replay.rows[0].id);
        }
        return syncRunDto(replay.rows[0]);
      }

      const allowNetwork = this.policy.networkEnabled || this.policy.offlineProviderIds.has(row.provider_id) || campaignManualSync;
      const runId = randomUUID();
      const state = allowNetwork ? "pending" : "blocked";
      await client.query("SAVEPOINT provider_sync_insert");
      let inserted;
      try {
        inserted = await client.query<SyncRunRow>(
          `INSERT INTO provider_sync_runs
            (id, binding_id, trigger, state, diagnostics_code, started_at, completed_at, request_id, dedup_key)
           VALUES ($1, $2, 'admin', $3, $4, clock_timestamp(), $5, $6, $7)
           RETURNING id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
                     applied_count, conflict_count, created_at`,
          [
            runId, row.id, state, allowNetwork ? null : "provider_access_hold",
            allowNetwork ? null : new Date(), request.requestId, `admin:${request.requestId}`,
          ],
        );
      } catch (error) {
        // One in-flight run per binding: an admin retry reuses the active run
        // instead of stacking a second queue entry.
        if (!isUniqueViolation(error)) throw error;
        await client.query("ROLLBACK TO SAVEPOINT provider_sync_insert");
        const active = await client.query<SyncRunRow>(
          `SELECT id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
                  applied_count, conflict_count, created_at
           FROM provider_sync_runs WHERE binding_id=$1 AND state IN ('pending','running')`,
          [row.id],
        );
        const activeRun = active.rows[0];
        await client.query("COMMIT");
        if (campaignManualSync && activeRun?.state === "pending") {
          this.queueCampaignManualSync(actor.subject, activeRun.id);
        }
        return syncRunDto(activeRun!);
      }
      await client.query("RELEASE SAVEPOINT provider_sync_insert");
      if (!allowNetwork) {
        await appendAudit(client, actor, "provider_sync_run", runId, "provider_sync_blocked", {
          competitionId, bindingId: row.id, reasonCode: "provider_access_hold",
        });
      }
      const insertedRun = inserted.rows[0];
      await client.query("COMMIT");
      if (campaignManualSync && insertedRun?.state === "pending") {
        this.queueCampaignManualSync(actor.subject, insertedRun.id);
      }
      return syncRunDto(insertedRun!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * An explicit Admin sync is the only execution trigger for a scoped CSI
   * campaign. It runs after the request transaction commits and still passes
   * through the normal per-request PostgreSQL guard; no timer is enabled.
   */
  private queueCampaignManualSync(actorSubject: string, runId: string): void {
    setImmediate(() => {
      void this.executeSyncRun(actorSubject, runId).catch(async () => {
        await this.failRun(runId, "provider_sync_failed").catch(() => undefined);
      });
    });
  }

  /**
   * A4.5/A4.6 — executes one queued run: acquire through the adapter, store the
   * normalised snapshot bound to the binding, then apply it match by match.
   *
   * Normal deployments use the in-process scheduler. A scoped CSI campaign can
   * also execute only after an explicit Admin `sync-now`; the HTTP route still
   * returns `202` and never performs network work inline.
   */
  async executeSyncRun(actorSubject: string, runId: string): Promise<ProviderSyncRunDto> {
    const current = await this.getSyncRunRow(runId);
    if (current.state !== "pending") return syncRunDto(current);
    const claimed = await this.pool.query<SyncRunRow>(
      `UPDATE provider_sync_runs
       SET state='running', started_at=clock_timestamp()
       WHERE id=$1 AND state='pending'
       RETURNING id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
                 applied_count, conflict_count, created_at`,
      [runId],
    );
    if (!claimed.rows[0]) return syncRunDto(await this.getSyncRunRow(runId));

    const binding = await this.pool.query<BindingRow>(
      `SELECT id, competition_id, provider_id, source_ref, our_external_participant_ref,
              bound_at_utc, cutoff_at_utc, unbound_at_utc, time_zone, revision
       FROM provider_bindings WHERE id=$1`,
      [current.binding_id],
    );
    const row = binding.rows[0];
    if (!row) {
      return this.failRun(runId, "provider_binding_missing");
    }
    if (!this.policy.networkEnabled && !this.policy.offlineProviderIds.has(row.provider_id)
      && !csiMobileCampaignAllowsBindingSnapshot(
        this.policy.csiMobileCampaignPolicy, row.provider_id, row.source_ref, this.clock(),
      )) {
      return this.failRun(runId, "provider_access_hold");
    }
    const scopeRef = typeof (row.source_ref as { ref?: unknown } | null)?.ref === "string"
      ? String((row.source_ref as { ref: string }).ref)
      : "";
    if (!scopeRef) return this.failRun(runId, "provider_scope_ref_missing");

    try {
      const adapter = this.adapter(row.provider_id);
      const snapshot = await adapter.snapshot({ now: this.clock(), actorSubject }, { scopeRef });
      const snapshotId = randomUUID();
      const officiality = aggregateOfficiality(snapshot.officiality, snapshot.normalizedData);
      await this.pool.query(
        `INSERT INTO provider_snapshots
          (id, binding_id, provider_id, scope_ref, acquired_at, valid_acquisition, officiality_by_match,
           capabilities_version, normalized_payload_digest, normalized_data, source_observed_at, expires_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, '1', $8, $9::jsonb, $10, NULL, $11)`,
        [
          snapshotId, row.id, row.provider_id, scopeRef, snapshot.acquiredAt, snapshot.validAcquisition,
          JSON.stringify(officiality.byMatch), stableDigest(snapshot.normalizedData),
          JSON.stringify(snapshot.normalizedData), snapshot.acquiredAt, snapshot.status,
        ],
      );
      const applied = await applyProviderSnapshot(this.pool, {
        bindingId: row.id,
        competitionId: row.competition_id,
        snapshotId,
        providerId: row.provider_id,
        actorSubject,
      });
      const venueDetails = await this.enrichMissingOwnMatchVenues(adapter, {
        bindingId: row.id,
        providerId: row.provider_id,
        competitionId: row.competition_id,
        scopeRef,
        actorSubject,
      });
      const updated = await this.pool.query<SyncRunRow>(
        `UPDATE provider_sync_runs
         SET state='completed', snapshot_id=$2, completed_at=clock_timestamp(),
             applied_count=$3, conflict_count=$4
         WHERE id=$1
         RETURNING id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
                   applied_count, conflict_count, created_at`,
        [runId, snapshotId, applied.appliedMatches + venueDetails.appliedMatches, applied.conflicts + venueDetails.conflicts],
      );
      return syncRunDto(updated.rows[0]!);
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "provider_sync_failed";
      return this.failRun(runId, code);
    }
  }

  private async getSyncRunRow(runId: string): Promise<SyncRunRow> {
    const run = await this.pool.query<SyncRunRow>(
      `SELECT id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
              applied_count, conflict_count, created_at
       FROM provider_sync_runs WHERE id=$1`,
      [runId],
    );
    if (!run.rows[0]) throw new DomainError(404, "provider_sync_run_not_found");
    return run.rows[0];
  }

  private async failRun(runId: string, diagnosticsCode: string): Promise<ProviderSyncRunDto> {
    const failed = await this.pool.query<SyncRunRow>(
      `UPDATE provider_sync_runs
       SET state='failed', diagnostics_code=$2, completed_at=clock_timestamp()
       WHERE id=$1
       RETURNING id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
                 applied_count, conflict_count, created_at`,
      [runId, diagnosticsCode],
    );
    return syncRunDto(failed.rows[0]!);
  }

  async getSyncRun(runId: string): Promise<ProviderSyncRunDto> {
    const run = await this.pool.query<SyncRunRow>(
      `SELECT id, binding_id, trigger, state, diagnostics_code, started_at, completed_at,
              applied_count, conflict_count, created_at
       FROM provider_sync_runs WHERE id=$1`,
      [runId],
    );
    if (!run.rows[0]) throw new DomainError(404, "provider_sync_run_not_found");
    return syncRunDto(run.rows[0]);
  }

  async listConflicts(competitionId: string): Promise<ProviderConflictDto[]> {
    const competition = await this.pool.query("SELECT 1 FROM competitions WHERE id=$1", [competitionId]);
    if (!competition.rowCount) throw new DomainError(404, "competition_not_found");
    const rows = await this.pool.query<ConflictRow>(
      `SELECT c.id, c.binding_id, c.snapshot_id, c.match_id, c.category, c.reason_code,
              c.candidate_group, c.state, c.revision, c.resolution, c.actor_subject,
              c.resolved_at, c.created_at
       FROM provider_conflicts c
       JOIN provider_bindings b ON b.id = c.binding_id
       WHERE b.competition_id = $1
       ORDER BY c.created_at DESC`,
      [competitionId],
    );
    return rows.rows.map(conflictDto);
  }

  async resolveConflict(actor: AdminActor, conflictId: string, request: ProviderConflictResolveRequest): Promise<ProviderConflictDto> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const conflict = await client.query<ConflictRow>(
        `SELECT id, binding_id, snapshot_id, match_id, category, reason_code, candidate_group,
                state, revision, resolution, actor_subject, resolved_at, created_at
         FROM provider_conflicts WHERE id=$1 FOR UPDATE`,
        [conflictId],
      );
      const row = conflict.rows[0];
      if (!row) throw new DomainError(404, "provider_conflict_not_found");
      if (row.state !== "pending") throw new DomainError(409, "provider_conflict_not_pending");
      if (Number(row.revision) !== request.expectedRevision) {
        throw new DomainError(409, "provider_conflict_revision_conflict");
      }
      if (row.match_id && ["goal", "yellow_card", "red_card"].includes(row.category)) {
        const resolution = request.resolution as {
          assignments?: Array<{ providerRef?: unknown; localEventId?: unknown }>;
          retireLocalEventIds?: unknown[];
        } | null;
        const group = row.candidate_group as { providerRefs?: unknown; localEventIds?: unknown } | null;
        const providerRefs = Array.isArray(group?.providerRefs) ? group!.providerRefs.filter((value): value is string => typeof value === "string") : [];
        const localEventIds = Array.isArray(group?.localEventIds) ? group!.localEventIds.filter((value): value is string => typeof value === "string") : [];
        const assignments = Array.isArray(resolution?.assignments)
          ? resolution!.assignments.map((entry) => {
              if (!entry || typeof entry.providerRef !== "string" || typeof entry.localEventId !== "string") {
                throw new DomainError(422, "provider_conflict_resolution_invalid");
              }
              return { providerRef: entry.providerRef, localEventId: entry.localEventId };
            })
          : [];
        const retireLocalEventIds = Array.isArray(resolution?.retireLocalEventIds)
          ? resolution!.retireLocalEventIds.filter((value): value is string => typeof value === "string")
          : [];
        if (assignments.length > 0 || retireLocalEventIds.length > 0) {
          // Resolution never bypasses an active LIVE owner.
          const live = await client.query(
            "SELECT 1 FROM live_sessions WHERE match_id=$1 AND state='active' LIMIT 1",
            [row.match_id],
          );
          if (live.rowCount) throw new DomainError(409, "provider_live_fence");
          const binding = await client.query<{ provider_id: string }>(
            "SELECT provider_id FROM provider_bindings WHERE id=$1",
            [row.binding_id],
          );
          if (binding.rows[0]?.provider_id === CSI_MOBILE_PROVIDER_ID) {
            throw new DomainError(409, "provider_csi_events_require_admin_action");
          }
          try {
            await applyConflictResolution(client, {
              bindingId: row.binding_id,
              snapshotId: row.snapshot_id,
              providerId: binding.rows[0]!.provider_id,
              actorSubject: actor.subject,
              matchId: row.match_id,
              matchRef: typeof (group as { matchRef?: unknown } | null)?.matchRef === "string"
                ? (group as { matchRef: string }).matchRef
                : "",
              kind: row.category as "goal" | "yellow_card" | "red_card",
              providerRefs,
              localEventIds,
              assignments,
              retireLocalEventIds,
            });
          } catch (error) {
            if (error instanceof DomainError) throw error;
            throw new DomainError(422, "provider_conflict_resolution_invalid");
          }
        }
      }
      const resolved = await client.query<ConflictRow>(
        `UPDATE provider_conflicts
         SET state='resolved', resolution=$2::jsonb, actor_subject=$3, resolved_at=clock_timestamp(),
             revision = revision + 1
         WHERE id=$1
         RETURNING id, binding_id, snapshot_id, match_id, category, reason_code, candidate_group,
                   state, revision, resolution, actor_subject, resolved_at, created_at`,
        [conflictId, JSON.stringify(request.resolution), actor.subject],
      );
      await appendAudit(client, actor, "provider_conflict", conflictId, "provider_conflict_resolved", {
        reason: request.reason, resolution: request.resolution,
      }, request.reason);
      await client.query("COMMIT");
      return conflictDto(resolved.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function aggregateOfficiality(
  declared: "confirmed" | "unconfirmed" | "unknown",
  data: unknown,
): { summary: "confirmed" | "unconfirmed" | "unknown"; byMatch: Record<string, string> } {
  const raw = (data as { officiality?: { byMatch?: Record<string, unknown> } } | null)?.officiality?.byMatch;
  const byMatch: Record<string, string> = {};
  if (raw && typeof raw === "object") {
    for (const [matchRef, value] of Object.entries(raw)) {
      if (value === "confirmed" || value === "unconfirmed" || value === "unknown") byMatch[matchRef] = value;
    }
  }
  const values = Object.values(byMatch);
  const summary = values.length === 0
    ? declared
    : values.includes("unconfirmed")
      ? "unconfirmed"
      : values.includes("confirmed")
        ? "confirmed"
        : "unknown";
  return { summary, byMatch };
}
