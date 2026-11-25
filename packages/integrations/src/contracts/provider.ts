/** Provider-neutral boundary for acquisition adapters. Provider-specific facts stay opaque. */
export interface ProviderContext {
  readonly now: Date;
  /** Verified server-side actor identity; never derived from provider request data. */
  readonly actorSubject?: string;
}

export interface ProviderCapabilities {
  readonly discoveryKinds: readonly string[];
  readonly categories: readonly string[];
  readonly attributes: readonly string[];
}

export interface ProviderDiscoveryRequest {
  /** Opaque reference returned by an earlier discovery step. */
  readonly parentRef?: string;
  readonly cursor?: string;
}

export interface ProviderDiscoveryItem {
  readonly ref: string;
  readonly displayName: string;
  readonly kind: string;
  readonly hasChildren: boolean;
}

export interface ProviderDiagnostic {
  readonly code: string;
  readonly severity: "info" | "warning" | "error";
}

export interface ProviderDiscoveryPage {
  readonly providerId: string;
  readonly items: readonly ProviderDiscoveryItem[];
  readonly nextCursor?: string;
  readonly sourceTimestamp?: string;
  readonly stale: boolean;
  readonly diagnostics: readonly ProviderDiagnostic[];
}

export interface ProviderSnapshotRequest {
  /** Opaque source reference selected from discovery or an existing binding. */
  readonly scopeRef: string;
}

export interface ProviderMatchRefreshRequest {
  /** Opaque binding source reference, never a provider URL. */
  readonly scopeRef: string;
  /** Opaque provider match reference already linked to the Core match. */
  readonly matchRef: string;
}

export interface ProviderSnapshot {
  readonly providerId: string;
  readonly externalReferences: readonly string[];
  readonly acquiredAt: string;
  readonly status: "available" | "stale" | "unavailable";
  readonly diagnostics: readonly ProviderDiagnostic[];
  readonly validAcquisition: boolean;
  /** Officiality is a separate assertion; an unmarked result is not official. */
  readonly officiality: "confirmed" | "unconfirmed" | "unknown";
  readonly categories: readonly string[];
  readonly attributes: readonly string[];
  /** Decoded provider facts; consumers validate these before use. Never raw traffic. */
  readonly normalizedData: unknown;
}

export interface ProviderAdapter {
  readonly id: string;
  capabilities(context: ProviderContext): ProviderCapabilities;
  discover(context: ProviderContext, request: ProviderDiscoveryRequest): Promise<ProviderDiscoveryPage>;
  snapshot(context: ProviderContext, request: ProviderSnapshotRequest): Promise<ProviderSnapshot>;
  /** Optional single-match enrichment for providers that expose a detail document. */
  refreshMatch?(context: ProviderContext, request: ProviderMatchRefreshRequest): Promise<ProviderSnapshot>;
}
