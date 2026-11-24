/**
 * A4.1/A4.6 — static provider composition for the API process.
 *
 * The registry is composed once at boot from code, never from the network and
 * never from an HTTP request. `csi-mobile` is registered with the HOLD
 * transport: the admin plane can read its manifest and capabilities, while
 * every acquisition that would open a socket answers `503 provider_access_hold`.
 */
import {
  createCsiMobileHoldTransport,
  createCsiMobileProviderAdapter,
  createProviderRegistry,
} from "@myteam/integrations";
import type { Pool } from "pg";
import type { MobileFetchLike } from "@myteam/integrations";
import { DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS } from "../../config.js";
import type { CsiMobileCampaignPolicy } from "../csi-mobile-campaign.js";
import { createCsiMobileGuardedTransport } from "./csi-mobile-guarded-transport.js";
import type { ProviderRegistryPort } from "./provider-service.js";

export interface BootProviderRegistryOptions {
  readonly pool?: Pick<Pool, "connect">;
  readonly campaign?: CsiMobileCampaignPolicy;
  readonly cooldownSeconds?: number;
  readonly mobileFetch?: MobileFetchLike;
}

export function createBootProviderRegistry(options: BootProviderRegistryOptions = {}): ProviderRegistryPort {
  const transport = options.pool && options.campaign
    ? createCsiMobileGuardedTransport({
        pool: options.pool,
        campaign: options.campaign,
        cooldownSeconds: options.cooldownSeconds ?? DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS,
        ...(options.mobileFetch === undefined ? {} : { fetchImpl: options.mobileFetch }),
      })
    : createCsiMobileHoldTransport();
  return createProviderRegistry([createCsiMobileProviderAdapter(transport)]);
}
