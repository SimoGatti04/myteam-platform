import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  CSI_MOBILE_COMMITTEE_BOOTSTRAP,
  csiMobileCommitteeBootstrapView,
  findCsiMobileCommittee,
  parseMobileFilterLists,
  parseMobileMatchdays,
  parseMobileMatchDetail,
  mobileScopeEchoMismatch,
  parseMobileParticipantRows,
  parseMobileScopeEcho,
  type MobileCsiClient,
  type MobileDiscoveryScope,
  type MobileField,
  type MobileMatchFacts,
  type MobileResultDocument,
} from "@myteam/integrations";
import type { AdminActor } from "./auth.js";
import { DomainError } from "./errors.js";
import { withCsiMobileLease } from "./csi-mobile-network-guard.js";
import { csiMobileCampaignAllowsDiscovery, type CsiMobileCampaignPolicy } from "./csi-mobile-campaign.js";

/** Captured `AppVersion`; server-side, never an Admin UI field. */
export const DEFAULT_CSI_MOBILE_APP_VERSION = "4.0.5+67";

export interface CsiMobileDiscoveryRuntime {
  /** `CSI_MOBILE_NETWORK_ENABLED`: off means no provider call, fail closed. */
  networkEnabled: boolean;
  cooldownSeconds: number;
  appVersion: string;
  clientFactory: () => MobileCsiClient;
  campaignPolicy?: CsiMobileCampaignPolicy;
}

type AdminGuard = (request: FastifyRequest) => Promise<unknown>;

const CODE = { type: "string", minLength: 1, maxLength: 64 } as const;
const fullScopeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["committeeCode", "groupCode", "competitionCode", "gironeCode"],
  properties: { committeeCode: CODE, groupCode: CODE, competitionCode: CODE, gironeCode: CODE },
} as const;

function value<T>(field: MobileField<T>): T | null {
  return field.state === "present" ? field.value : null;
}

function committeeLabel(code: string): string {
  const entry = findCsiMobileCommittee(code);
  if (entry === null) throw new DomainError(400, "csi_mobile_committee_unknown");
  return entry.label;
}

/** Monotonic cascade: a later level is never sent without the previous one. */
function discoveryScope(body: {
  committeeCode: string;
  groupCode?: string;
  competitionCode?: string;
  gironeCode?: string;
}): MobileDiscoveryScope {
  committeeLabel(body.committeeCode);
  if (body.competitionCode !== undefined && body.groupCode === undefined) {
    throw new DomainError(400, "csi_mobile_scope_out_of_order");
  }
  if (body.gironeCode !== undefined && body.competitionCode === undefined) {
    throw new DomainError(400, "csi_mobile_scope_out_of_order");
  }
  return {
    comitato: body.committeeCode,
    ...(body.groupCode === undefined ? {} : { gruppo: body.groupCode }),
    ...(body.competitionCode === undefined ? {} : { campionato: body.competitionCode }),
    ...(body.gironeCode === undefined ? {} : { girone: body.gironeCode }),
  };
}

function stageOf(scope: MobileDiscoveryScope): "sport" | "competition" | "group" | "complete" {
  if (scope.girone !== undefined) return "complete";
  if (scope.campionato !== undefined) return "group";
  if (scope.gruppo !== undefined) return "competition";
  return "sport";
}

function matchFacts(match: MobileMatchFacts) {
  return {
    id: value(match.matchCode),
    home: { code: value(match.home.identity)?.value ?? null, name: value(match.home.name) },
    away: { code: value(match.away.identity)?.value ?? null, name: value(match.away.name) },
    calendarDateRaw: value(match.calendarDateRaw),
    kickoffTimeRaw: value(match.kickoffTimeRaw),
    venueNameRaw: value(match.venueNameRaw),
    officialResult: match.officialResult,
  };
}

/**
 * The provider echo must name the scope that was asked for. Anything else is a
 * provider-side redirect to another group and can never be bound to the
 * selected one, so it is a fail-closed scope mismatch.
 */
function requireScopeEcho(document: MobileResultDocument, scope: MobileDiscoveryScope): void {
  const echo = parseMobileScopeEcho(document.json);
  if (echo.data === null || mobileScopeEchoMismatch(echo.data, scope) !== null) {
    throw new DomainError(502, "csi_mobile_scope_mismatch");
  }
}

/**
 * Mobile-only discovery endpoints. Every provider call is one guarded GET:
 * network flag, durable serial lease, global gap and durable stop apply. No
 * browser ever talks to CSI and nothing is fetched on page load.
 */
export function registerCsiMobileDiscoveryRoutes(
  app: FastifyInstance,
  pool: Pool,
  admin: AdminGuard,
  actorOf: (request: FastifyRequest) => AdminActor,
  runtime: CsiMobileDiscoveryRuntime,
): void {
  const requireNetwork = (scope: MobileDiscoveryScope): CsiMobileCampaignPolicy => {
    if (!runtime.networkEnabled) throw new DomainError(503, "csi_mobile_network_disabled");
    const policy = runtime.campaignPolicy;
    if (policy === undefined || !csiMobileCampaignAllowsDiscovery(policy, scope)) {
      throw new DomainError(503, "provider_access_hold");
    }
    return policy;
  };
  const call = <T>(
    actor: AdminActor,
    scopeKey: string,
    policy: CsiMobileCampaignPolicy,
    run: (client: MobileCsiClient) => Promise<T>,
  ): Promise<T> => withCsiMobileLease(
    pool,
    scopeKey,
    runtime.cooldownSeconds,
    actor.subject,
    { campaignId: policy.campaignId, maxAttempts: policy.maxAttempts },
    () => run(runtime.clientFactory()),
  );

  // Cached bootstrap: no provider call, so it stays usable with network off.
  app.get(
    "/api/v1/admin/integrations/csi/mobile/discovery/committees",
    { onRequest: admin },
    async () => {
      const view = csiMobileCommitteeBootstrapView();
      return {
        asOf: view.asOf,
        source: "mobile-api-capture" as const,
        refreshSupported: false,
        stale: view.stale,
        ageDays: view.ageDays,
        committees: CSI_MOBILE_COMMITTEE_BOOTSTRAP.map((entry) => ({
          code: entry.code,
          label: entry.label,
          internalId: entry.internalId,
        })),
      };
    },
  );

  app.post<{ Body: { committeeCode: string; groupCode?: string; competitionCode?: string; gironeCode?: string } }>(
    "/api/v1/admin/integrations/csi/mobile/discovery/filters",
    {
      onRequest: admin,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["committeeCode"],
          properties: { committeeCode: CODE, groupCode: CODE, competitionCode: CODE, gironeCode: CODE },
        },
      },
    },
    async (request) => {
      const scope = discoveryScope(request.body);
      const policy = requireNetwork(scope);
      // Parsing and validation live inside the lease: a syntactically valid
      // HTTP 200 with unusable lists must still trip the durable stop.
      return call(actorOf(request), `discovery:${scopeKey(scope)}`, policy, async (client) => {
        const document = await client.getDiscovery("filtri_list", scope, { appVersion: runtime.appVersion });
        const parsed = parseMobileFilterLists(document.json);
        if (parsed.data === null) {
          throw new DomainError(502, "csi_mobile_filters_not_parsable");
        }
        requireScopeEcho(document, scope);
        return {
          asOf: csiMobileCommitteeBootstrapView().asOf,
          source: "mobile-api" as const,
          stage: stageOf(scope),
          committee: { code: scope.comitato, label: committeeLabel(scope.comitato) },
          scope: { ...scope },
          sports: parsed.data.sports,
          competitions: parsed.data.competitions,
          groups: parsed.data.groups,
          competitionHeader: parsed.data.competitionHeader,
          observedAt: document.fetchedAt,
          diagnostics: safeDiagnostics(parsed.diagnostics),
        };
      });
    },
  );

  app.post<{ Body: { committeeCode: string; groupCode: string; competitionCode: string; gironeCode: string } }>(
    "/api/v1/admin/integrations/csi/mobile/discovery/participants",
    { onRequest: admin, schema: { body: fullScopeSchema } },
    async (request) => {
      const scope = discoveryScope(request.body);
      const policy = requireNetwork(scope);
      return call(actorOf(request), `discovery:${scopeKey(scope)}`, policy, async (client) => {
        const document = await client.getDiscovery("classifica", scope, { appVersion: runtime.appVersion });
        const parsed = parseMobileParticipantRows(document.json);
        if (parsed.data === null) {
          throw new DomainError(502, "csi_mobile_participants_not_parsable");
        }
        requireScopeEcho(document, scope);
        return {
          source: "mobile-api" as const,
          scope: { ...scope },
          teams: parsed.data.teams.map((team) => ({ namespace: "mobile-team-code" as const, id: team.code, label: team.name, club: team.club })),
          observedCount: parsed.data.observedCount,
          observedAt: document.fetchedAt,
          diagnostics: safeDiagnostics(parsed.diagnostics),
        };
      });
    },
  );

  app.post<{ Body: { committeeCode: string; groupCode: string; competitionCode: string; gironeCode: string } }>(
    "/api/v1/admin/integrations/csi/mobile/discovery/matches",
    { onRequest: admin, schema: { body: fullScopeSchema } },
    async (request) => {
      const scope = discoveryScope(request.body);
      const policy = requireNetwork(scope);
      return call(actorOf(request), `discovery:${scopeKey(scope)}`, policy, async (client) => {
        const document = await client.getDiscovery("incontro_list", scope, { appVersion: runtime.appVersion });
        const parsed = parseMobileMatchdays(document.json);
        if (parsed.data === null) {
          throw new DomainError(502, "csi_mobile_calendar_not_parsable");
        }
        requireScopeEcho(document, scope);
        return {
          source: "mobile-api" as const,
          scope: { ...scope },
          matchdays: parsed.data.map((matchday) => ({
            key: matchday.matchdayKey,
            calendarDateRaw: value(matchday.calendarDateRaw),
            matches: (matchday.matches.state === "present" ? matchday.matches.value : []).map(matchFacts),
          })),
          observedAt: document.fetchedAt,
          diagnostics: safeDiagnostics(parsed.diagnostics),
        };
      });
    },
  );

  app.post<{ Body: { committeeCode: string; groupCode: string; competitionCode: string; gironeCode: string; matchCode: string } }>(
    "/api/v1/admin/integrations/csi/mobile/discovery/match",
    {
      onRequest: admin,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["committeeCode", "groupCode", "competitionCode", "gironeCode", "matchCode"],
          properties: { committeeCode: CODE, groupCode: CODE, competitionCode: CODE, gironeCode: CODE, matchCode: CODE },
        },
      },
    },
    async (request) => {
      const scope = discoveryScope(request.body);
      const policy = requireNetwork(scope);
      return call(actorOf(request), `discovery:${scopeKey(scope)}:match`, policy, async (client) => {
        const document = await client.getDiscovery("incontro_singolo", scope, {
          appVersion: runtime.appVersion,
          incontro: request.body.matchCode,
        });
        const parsed = parseMobileMatchDetail(document.json);
        if (parsed.data === null) {
          throw new DomainError(502, "csi_mobile_match_not_parsable");
        }
        requireScopeEcho(document, scope);
        return {
          source: "mobile-api" as const,
          scope: { ...scope },
          match: matchFacts(parsed.data),
          observedAt: document.fetchedAt,
          diagnostics: safeDiagnostics(parsed.diagnostics),
        };
      });
    },
  );
}

function scopeKey(scope: MobileDiscoveryScope): string {
  return [scope.comitato, scope.gruppo, scope.campionato, scope.girone].filter((part) => part !== undefined).join("/");
}

/** Diagnostics carry codes and paths only: never source values. */
function safeDiagnostics(items: readonly { code: string; severity: string; message: string; path?: string }[]) {
  return items.map(({ code, severity, message, path }) => ({ code, severity, message, ...(path === undefined ? {} : { path }) }));
}
