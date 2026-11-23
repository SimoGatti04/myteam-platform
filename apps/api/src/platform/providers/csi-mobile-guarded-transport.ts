import type { Pool } from "pg";
import {
  createMobileCsiClient,
  encodeCsiMobileRef,
  parseMobileFilterLists,
  parseMobileScopeEcho,
  mobileScopeEchoMismatch,
  type CsiMobileProviderTransport,
  type CsiMobileSnapshotFacts,
  type MobileFetchLike,
} from "@myteam/integrations";
import { DomainError } from "../errors.js";
import { DEFAULT_CSI_MOBILE_APP_VERSION } from "../csi-mobile-discovery.js";
import { withCsiMobileLease } from "../csi-mobile-network-guard.js";
import { csiMobileCampaignAllowsDiscovery, type CsiMobileCampaignPolicy } from "../csi-mobile-campaign.js";
import { csiMobileDiscoveryScopeFromRef } from "@myteam/integrations";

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
 * Every upstream GET owns its own global PostgreSQL lease. Snapshot remains
 * held until the full Core mapping contract can be represented without loss.
 */
export function createCsiMobileGuardedTransport(options: CsiMobileGuardedTransportOptions): CsiMobileProviderTransport {
  const clock = options.now ?? (() => new Date());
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
        { campaignId: options.campaign.campaignId, maxAttempts: options.campaign.maxAttempts },
        async () => {
          const client = createMobileCsiClient({
            maxRequests: 1,
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          });
          const document = await client.getDiscovery("filtri_list", scope, {
            appVersion: options.appVersion ?? DEFAULT_CSI_MOBILE_APP_VERSION,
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
    async snapshot(): Promise<CsiMobileSnapshotFacts> {
      // The mobile facts are not yet losslessly representable by Core's import DTO.
      throw new DomainError(503, "provider_access_hold");
    },
  };
}
