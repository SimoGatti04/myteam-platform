/**
 * A4.6 — HOLD transport for the `csi-mobile` provider.
 *
 * The adapter is still composed at boot so the admin plane can present the
 * provider's versioned manifest and discovery kinds. Every acquisition path
 * that would need the network fails closed with `provider_access_hold`: this
 * transport never opens a socket, never reads an uncertified cache and never
 * fabricates a snapshot. Removing the HOLD requires an explicit owner
 * authorisation, not a configuration flag.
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
