/**
 * A4.1 — `csi-mobile` adapter registered under the generic `ProviderAdapter`
 * port. It translates opaque references to the documented mobile operations and
 * never opens a socket on its own: the guarded transport is injected and, under
 * the current HOLD, the Core does not compose the real one.
 *
 * References stay opaque to the Core: a `parentRef` is a base64 JSON envelope
 * produced by this adapter only, and `scopeRef` is an opaque string the transport
 * understands. Domain code never sees CSI parameters.
 */
import type {
  ProviderAdapter,
  ProviderCapabilities,
  ProviderContext,
  ProviderDiagnostic,
  ProviderDiscoveryItem,
  ProviderDiscoveryPage,
  ProviderDiscoveryRequest,
  ProviderMatchRefreshRequest,
  ProviderSnapshot,
  ProviderSnapshotRequest,
} from "../contracts/provider.js";
import { CSI_MOBILE_COMMITTEE_BOOTSTRAP, CSI_MOBILE_COMMITTEE_BOOTSTRAP_AS_OF } from "./mobile/committee-bootstrap.js";
import { ProviderAccessHoldError } from "./hold-transport.js";

export const CSI_MOBILE_PROVIDER_ID = "csi-mobile";
/** Conservative, versioned manifest: every value is a documented fact category. */
export const CSI_MOBILE_CAPABILITIES_VERSION = "csi-mobile/v1";

export interface CsiMobileSnapshotFacts {
  readonly normalizedData: unknown;
  readonly validAcquisition: boolean;
  readonly officiality: "confirmed" | "unconfirmed" | "unknown";
  readonly status: "available" | "stale" | "unavailable";
  readonly diagnostics: readonly ProviderDiagnostic[];
  readonly acquiredAt?: string;
}

/**
 * Transport seam. Production injects the guarded `MobileCsiClient` glue; tests
 * inject an offline fixture. No method may be called by an HTTP request handler
 * directly — only through this adapter and the provider service.
 */
export interface CsiMobileProviderTransport {
  discover(input: { readonly envelope: CsiMobileRefEnvelope; readonly context: ProviderContext }): Promise<{
    readonly items: readonly ProviderDiscoveryItem[];
    readonly nextCursor?: string;
    readonly sourceTimestamp?: string;
    readonly stale: boolean;
    readonly diagnostics: readonly ProviderDiagnostic[];
  }>;
  snapshot(input: { readonly scopeRef: string; readonly context: ProviderContext }): Promise<CsiMobileSnapshotFacts>;
  refreshMatch?(input: {
    readonly scopeRef: string;
    readonly matchRef: string;
    readonly context: ProviderContext;
  }): Promise<CsiMobileSnapshotFacts>;
}

export interface CsiMobileRefEnvelope {
  readonly kind: "committee" | "sport" | "competition" | "group";
  readonly code: string;
  readonly parent?: CsiMobileRefEnvelope;
}

export function encodeCsiMobileRef(envelope: CsiMobileRefEnvelope): string {
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64url");
}

export function decodeCsiMobileRef(ref: string): CsiMobileRefEnvelope {
  try {
    const parsed = JSON.parse(Buffer.from(ref, "base64url").toString("utf8")) as CsiMobileRefEnvelope;
    if (!parsed || typeof parsed.code !== "string" || parsed.code.length === 0 || parsed.code.length > 128
      || parsed.code.trim() !== parsed.code || /[\u0000-\u0020\u007f]/.test(parsed.code)
      || !["committee", "sport", "competition", "group"].includes(parsed.kind)) {
      throw new Error("invalid_ref");
    }
    return parsed;
  } catch {
    throw new Error("provider_ref_invalid");
  }
}

export function csiMobileDiscoveryScopeFromRef(ref: string): {
  readonly envelope: CsiMobileRefEnvelope;
  readonly scope: import("./mobile/params.js").MobileDiscoveryScope;
} {
  let current = decodeCsiMobileRef(ref);
  const nodes: CsiMobileRefEnvelope[] = [];
  for (;;) {
    nodes.push(current);
    if (current.parent === undefined) break;
    current = current.parent;
    if (nodes.length > 4) throw new Error("provider_ref_invalid");
  }
  nodes.reverse();
  const kinds = ["committee", "sport", "competition", "group"];
  if (nodes.some((node, index) => node.kind !== kinds[index]) || nodes.length < 1) {
    throw new Error("provider_ref_invalid");
  }
  const [committee, sport, competition, group] = nodes;
  return {
    envelope: nodes[nodes.length - 1]!,
    scope: {
      comitato: committee!.code,
      ...(sport === undefined ? {} : { gruppo: sport.code }),
      ...(competition === undefined ? {} : { campionato: competition.code }),
      ...(group === undefined ? {} : { girone: group.code }),
    },
  };
}

export function createCsiMobileProviderAdapter(transport: CsiMobileProviderTransport): ProviderAdapter {
  const capabilities = (): ProviderCapabilities => ({
    discoveryKinds: ["committee", "sport", "competition", "group"],
    categories: ["league", "cup", "tournament", "friendly", "other"],
    attributes: ["calendar", "participants", "matchday_facts", "official_result"],
  });

  return {
    id: CSI_MOBILE_PROVIDER_ID,
    capabilities,
    async discover(context: ProviderContext, request: ProviderDiscoveryRequest): Promise<ProviderDiscoveryPage> {
      if (request.parentRef !== undefined) {
        const envelope = decodeCsiMobileRef(request.parentRef);
        const page = await transport.discover({ envelope, context });
        return {
          providerId: CSI_MOBILE_PROVIDER_ID,
          items: [...page.items],
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          ...(page.sourceTimestamp === undefined ? {} : { sourceTimestamp: page.sourceTimestamp }),
          stale: page.stale,
          diagnostics: [...page.diagnostics],
        };
      }
      // First step: the static committee bootstrap. It is explicitly stale after
      // its documented age, never presented as a live acquisition.
      const asOf = Date.parse(CSI_MOBILE_COMMITTEE_BOOTSTRAP_AS_OF);
      const stale = context.now.getTime() - asOf > 180 * 24 * 60 * 60 * 1000;
      return {
        providerId: CSI_MOBILE_PROVIDER_ID,
        items: CSI_MOBILE_COMMITTEE_BOOTSTRAP.map((entry) => ({
          ref: encodeCsiMobileRef({ kind: "committee", code: entry.code }),
          displayName: entry.label,
          kind: "committee" as const,
          hasChildren: true,
        })),
        sourceTimestamp: CSI_MOBILE_COMMITTEE_BOOTSTRAP_AS_OF,
        stale,
        diagnostics: stale ? [{ code: "csi_committee_bootstrap_stale", severity: "warning" }] : [],
      };
    },
    async snapshot(context: ProviderContext, request: ProviderSnapshotRequest): Promise<ProviderSnapshot> {
      const facts = await transport.snapshot({ scopeRef: request.scopeRef, context });
      return {
        providerId: CSI_MOBILE_PROVIDER_ID,
        externalReferences: [request.scopeRef],
        acquiredAt: facts.acquiredAt ?? context.now.toISOString(),
        status: facts.status,
        diagnostics: [...facts.diagnostics],
        validAcquisition: facts.validAcquisition,
        officiality: facts.officiality,
        categories: [...capabilities().categories],
        attributes: [...capabilities().attributes],
        normalizedData: facts.normalizedData,
      };
    },
    async refreshMatch(context: ProviderContext, request: ProviderMatchRefreshRequest): Promise<ProviderSnapshot> {
      if (!transport.refreshMatch) throw new ProviderAccessHoldError("snapshot");
      const facts = await transport.refreshMatch({ scopeRef: request.scopeRef, matchRef: request.matchRef, context });
      return {
        providerId: CSI_MOBILE_PROVIDER_ID,
        externalReferences: [request.matchRef],
        acquiredAt: facts.acquiredAt ?? context.now.toISOString(),
        status: facts.status,
        diagnostics: [...facts.diagnostics],
        validAcquisition: facts.validAcquisition,
        officiality: facts.officiality,
        categories: capabilities().categories,
        attributes: capabilities().attributes,
        normalizedData: facts.normalizedData,
      };
    },
  };
}
