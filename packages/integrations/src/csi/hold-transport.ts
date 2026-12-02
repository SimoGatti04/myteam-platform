/**
 * A4.6 — HOLD transport for the `csi-mobile` provider.
 *
 * The adapter is still composed at boot so the admin plane can present the
 * provider's versioned manifest and discovery kinds. When no valid,
 * scope-limited server campaign is configured, every network acquisition fails
 * closed with `provider_access_hold`. This transport never opens a socket,
 * reads an unapproved cache, or fabricates a snapshot.
 */
import type { CsiMobileProviderTransport, CsiMobileSnapshotFacts } from "./provider-adapter.js";

export class ProviderAccessHoldError extends Error {
  readonly code = "provider_access_hold";

  constructor(operation: "discover" | "snapshot") {
    super(`provider_access_hold:${operation}`);
    this.name = "ProviderAccessHoldError";
  }
}

export function createCsiMobileHoldTransport(): CsiMobileProviderTransport {
  return {
    async discover(): Promise<never> {
      throw new ProviderAccessHoldError("discover");
    },
    async snapshot(): Promise<CsiMobileSnapshotFacts> {
      throw new ProviderAccessHoldError("snapshot");
    },
    async refreshMatch(): Promise<CsiMobileSnapshotFacts> {
      throw new ProviderAccessHoldError("snapshot");
    },
  };
}
