import type { Pool } from "pg";
import {
  createMobileCsiClient,
  encodeCsiMobileRef,
  csiMobileDiscoveryScopeFromRef,
  mobileFactsToProviderNormalizedData,
  parseMobileFilterLists,
  parseMobileMatchdays,
  parseMobileMatchDetail,
  parseMobileParticipantRows,
  parseMobileScopeEcho,
  mobileScopeEchoMismatch,
  type CsiMobileProviderTransport,
  type CsiMobileSnapshotFacts,
  type MobileGroupScope,
  type MobileMatchdayFacts,
  type MobileParticipant,
  type MobileFetchLike,
} from "@myteam/integrations";
import { DomainError } from "../errors.js";
import { DEFAULT_CSI_MOBILE_APP_VERSION } from "../csi-mobile-discovery.js";
import { withCsiMobileLease } from "../csi-mobile-network-guard.js";
import { csiMobileCampaignAllowsDiscovery, csiMobileCampaignAllowsSnapshot, type CsiMobileCampaignPolicy } from "../csi-mobile-campaign.js";

export interface CsiMobileGuardedTransportOptions {
  readonly pool: Pick<Pool, "connect">;
  readonly campaign: CsiMobileCampaignPolicy;
  readonly cooldownSeconds: number;
  readonly fetchImpl?: MobileFetchLike;
  readonly appVersion?: string;
  readonly now?: () => Date;
}

/**
 * Provider-neutral bridge for the one explicitly configured mobile campaign.
 * Every upstream GET owns its own global PostgreSQL lease.
 */
export function createCsiMobileGuardedTransport(options: CsiMobileGuardedTransportOptions): CsiMobileProviderTransport {
  const clock = options.now ?? (() => new Date());
  const appVersion = options.appVersion ?? DEFAULT_CSI_MOBILE_APP_VERSION;

  async function waitForNextLease(): Promise<void> {
    if (options.cooldownSeconds > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.cooldownSeconds * 1_000));
    }
  }

  function requireEcho(json: unknown, scope: {
    comitato: string; gruppo: string; campionato: string; girone: string;
  }): void {
    const echo = parseMobileScopeEcho(json);
    if (echo.data === null || mobileScopeEchoMismatch(echo.data, scope) !== null) {
      throw new DomainError(502, "csi_mobile_scope_mismatch");
    }
  }

  function fieldValue<T>(field: { state: "present"; value: T } | { state: "missing" | "null" | "invalid" }): T | null {
    return field.state === "present" ? field.value : null;
  }

  return {
    async discover({ envelope, context }) {
      if (!context.actorSubject || context.actorSubject.trim() === "") {
        throw new DomainError(401, "authentication_required");
      }
      const { scope } = csiMobileDiscoveryScopeFromRef(encodeCsiMobileRef(envelope));
      if (context.now.getTime() >= Date.parse(options.campaign.expiresAt)
        || !csiMobileCampaignAllowsDiscovery(options.campaign, scope, context.now)) {
        throw new DomainError(503, "provider_access_hold");
      }
      // A group is the terminal discovery level: authorize it like every other
      // scope, then return its empty child list without acquiring a GET lease.
      if (envelope.kind === "group") {
        return { items: [], stale: false, diagnostics: [] };
      }
      const leaseScope = `provider-discovery:${scope.comitato}:${scope.gruppo ?? ""}:${scope.campionato ?? ""}`;
      return withCsiMobileLease(
        options.pool,
        leaseScope,
        options.cooldownSeconds,
        context.actorSubject,
        { campaignId: options.campaign.campaignId },
        async () => {
          const client = createMobileCsiClient({
            maxRequests: 1,
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          });
          const document = await client.getDiscovery("filtri_list", scope, {
            appVersion,
          });
          const parsed = parseMobileFilterLists(document.json);
          if (parsed.data === null) {
            throw new DomainError(502, "csi_mobile_filters_not_parsable");
          }
          const echo = parseMobileScopeEcho(document.json);
          if (echo.data === null || mobileScopeEchoMismatch(echo.data, scope) !== null) {
            throw new DomainError(502, "csi_mobile_scope_mismatch");
          }
          const [childKind, entries] = envelope.kind === "committee"
            ? ["sport", parsed.data.sports] as const
            : envelope.kind === "sport"
              ? ["competition", parsed.data.competitions] as const
              : ["group", parsed.data.groups] as const;
          return {
            items: entries.map((entry) => ({
              ref: encodeCsiMobileRef({ kind: childKind, code: entry.id, parent: envelope }),
              displayName: entry.label,
              kind: childKind,
              hasChildren: childKind !== "group",
            })),
            sourceTimestamp: document.fetchedAt,
            stale: false,
            diagnostics: parsed.diagnostics.map(({ code, severity }) => ({ code, severity })),
          };
        },
      );
    },
    async snapshot({ scopeRef, context }): Promise<CsiMobileSnapshotFacts> {
      if (!context.actorSubject || context.actorSubject.trim() === "") {
        throw new DomainError(401, "authentication_required");
      }
      let decoded: ReturnType<typeof csiMobileDiscoveryScopeFromRef>;
      try {
        decoded = csiMobileDiscoveryScopeFromRef(scopeRef);
      } catch {
        throw new DomainError(400, "provider_ref_invalid");
      }
      const { envelope, scope } = decoded;
      if (envelope.kind !== "group" || scope.gruppo === undefined || scope.campionato === undefined || scope.girone === undefined
        || context.now.getTime() >= Date.parse(options.campaign.expiresAt)
        || !csiMobileCampaignAllowsSnapshot(options.campaign, {
          comitato: scope.comitato,
          gruppo: scope.gruppo,
          campionato: scope.campionato,
          girone: scope.girone,
        }, context.now)) {
        throw new DomainError(503, "provider_access_hold");
      }
      const groupScope: MobileGroupScope = {
        comitato: scope.comitato,
        gruppo: scope.gruppo,
        campionato: scope.campionato,
        girone: scope.girone,
      };

      const matchdays = await withCsiMobileLease(
        options.pool,
        `provider-snapshot:${scope.comitato}:${scope.campionato}:${scope.gruppo}:${scope.girone}:incontro_list`,
        options.cooldownSeconds,
        context.actorSubject,
        { campaignId: options.campaign.campaignId },
        async () => {
          const client = createMobileCsiClient({
            maxRequests: 1,
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          });
          const document = await client.getDiscovery("incontro_list", scope, { appVersion });
          requireEcho(document.json, scope as Required<typeof scope>);
          const parsed = parseMobileMatchdays(document.json);
          if (parsed.data === null || parsed.data.some((day) => day.matches.state !== "present")) {
            throw new DomainError(502, "csi_mobile_calendar_incomplete");
          }
          return { data: parsed.data, fetchedAt: document.fetchedAt };
        },
      );

      await waitForNextLease();
      const snapshot = await withCsiMobileLease(
        options.pool,
        `provider-snapshot:${scope.comitato}:${scope.campionato}:${scope.gruppo}:${scope.girone}:classifica`,
        options.cooldownSeconds,
        context.actorSubject,
        { campaignId: options.campaign.campaignId },
        async () => {
          const client = createMobileCsiClient({
            maxRequests: 1,
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          });
          const document = await client.getDiscovery("classifica", scope, { appVersion });
          requireEcho(document.json, scope as Required<typeof scope>);
          const parsed = parseMobileParticipantRows(document.json);
          if (parsed.data === null) throw new DomainError(502, "csi_mobile_participants_incomplete");
          const normalized = mobileFactsToProviderNormalizedData({
            scope: groupScope,
            participants: parsed.data.teams,
            matchdays: matchdays.data,
            coverage: { participants: "complete", calendar: "complete" },
            observedAt: document.fetchedAt,
          });
          if (!normalized.validAcquisition) throw new DomainError(502, "csi_mobile_snapshot_incomplete");
          return { normalizedData: normalized.normalizedData, acquiredAt: document.fetchedAt };
        },
      );

      return {
        normalizedData: snapshot.normalizedData,
        validAcquisition: true,
        officiality: "unknown",
        status: "available",
        acquiredAt: snapshot.acquiredAt,
        diagnostics: [],
      };
    },
    async refreshMatch({ scopeRef, matchRef, context }): Promise<CsiMobileSnapshotFacts> {
      if (!context.actorSubject || context.actorSubject.trim() === "") {
        throw new DomainError(401, "authentication_required");
      }
      let decoded: ReturnType<typeof csiMobileDiscoveryScopeFromRef>;
      try {
        decoded = csiMobileDiscoveryScopeFromRef(scopeRef);
      } catch {
        throw new DomainError(400, "provider_ref_invalid");
      }
      const { envelope, scope } = decoded;
      if (envelope.kind !== "group" || scope.gruppo === undefined || scope.campionato === undefined || scope.girone === undefined
        || context.now.getTime() >= Date.parse(options.campaign.expiresAt)
        || !csiMobileCampaignAllowsSnapshot(options.campaign, {
          comitato: scope.comitato,
          gruppo: scope.gruppo,
          campionato: scope.campionato,
          girone: scope.girone,
        }, context.now)) {
        throw new DomainError(503, "provider_access_hold");
      }
      const groupScope: MobileGroupScope = {
        comitato: scope.comitato,
        gruppo: scope.gruppo,
        campionato: scope.campionato,
        girone: scope.girone,
      };

      return withCsiMobileLease(
        options.pool,
        `provider-match-detail:${scope.comitato}:${scope.campionato}:${scope.gruppo}:${scope.girone}:${matchRef}`,
        options.cooldownSeconds,
        context.actorSubject,
        { campaignId: options.campaign.campaignId },
        async () => {
          const client = createMobileCsiClient({
            maxRequests: 1,
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          });
          const document = await client.getDiscovery("incontro_singolo", scope, { appVersion, incontro: matchRef });
          requireEcho(document.json, scope as Required<typeof scope>);
          const parsed = parseMobileMatchDetail(document.json);
          if (parsed.data === null) throw new DomainError(502, "csi_mobile_match_not_parsable");

          const homeCode = fieldValue(parsed.data.home.identity)?.value ?? null;
          const awayCode = fieldValue(parsed.data.away.identity)?.value ?? null;
          if (homeCode === null || awayCode === null) throw new DomainError(502, "csi_mobile_match_identity_missing");
          const participants: MobileParticipant[] = [
            {
              code: homeCode,
              name: fieldValue(parsed.data.home.name) ?? homeCode,
              club: null,
              logoUrl: fieldValue(parsed.data.home.logo),
            },
            {
              code: awayCode,
              name: fieldValue(parsed.data.away.name) ?? awayCode,
              club: null,
              logoUrl: fieldValue(parsed.data.away.logo),
            },
          ];
          const matchday: MobileMatchdayFacts = {
            sourceSurface: "mobile-api",
            matchdayKey: "detail",
            matchdayCodeRaw: { state: "missing" },
            calendarDateRaw: parsed.data.calendarDateRaw,
            matches: { state: "present", value: [parsed.data] },
          };
          const normalized = mobileFactsToProviderNormalizedData({
            scope: groupScope,
            participants,
            matchdays: [matchday],
            coverage: { participants: "complete", calendar: "complete" },
            observedAt: document.fetchedAt,
          });
          if (!normalized.validAcquisition) throw new DomainError(502, "csi_mobile_match_incomplete");
          return {
            normalizedData: normalized.normalizedData,
            validAcquisition: true,
            officiality: normalized.officiality,
            status: "available" as const,
            acquiredAt: document.fetchedAt,
            diagnostics: normalized.diagnostics.map(({ code, severity }) => ({ code, severity })),
          };
        },
      );
    },
  };
}
