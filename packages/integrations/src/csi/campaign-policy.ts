/**
 * Campaign policy for CSI discovery runs.
 *
 * Two rules, both fail-closed:
 *
 * 1. **Offline by default.** A run that is not explicitly asked to touch the
 *    network never does: missing pages are reported as `OFFLINE_CACHE_MISS`,
 *    not fetched. Every normal test/CI invocation is therefore offline.
 * 2. **No invented cadence.** A live run must state its own hard budget and its
 *    own request rate. The module carries no "correct" frequency to fall back
 *    on, because the right cadence depends on the source's terms and on how
 *    often the data actually changes — an owner decision, or a per-campaign
 *    override, never a constant baked into the code.
 *
 * Whatever the cadence, one rule does not vary: the first restriction signal
 * (403, 429, Retry-After, block/challenge page, transport error, anomalous
 * answer) stops the campaign for good. See `acquire/client.ts`.
 */
import { IntegrationError } from "../errors.js";

export type DiscoveryMode = "offline" | "live";

export interface DiscoveryCampaignPolicy {
  mode: DiscoveryMode;
  /** Hard ceiling on effective HTTP attempts. Always 0 in offline mode. */
  maxRequests: number;
  /** Request rate for live mode; unused offline. */
  requestsPerMinute: number;
  /** Documented, not configurable: one signal ends the run. */
  readonly stopOnFirstSignal: true;
}

export interface DiscoveryPolicyInput {
  /** `true` only when the operator explicitly asked for network access. */
  live: boolean;
  /** Required when `live` is true; there is no default budget. */
  maxRequests?: number | null;
  /** Required when `live` is true; there is no default rate. */
  requestsPerMinute?: number | null;
}

const MAX_RATE_CEILING = 30;

export function resolveDiscoveryCampaignPolicy(input: DiscoveryPolicyInput): DiscoveryCampaignPolicy {
  if (!input.live) {
    return { mode: "offline", maxRequests: 0, requestsPerMinute: 0, stopOnFirstSignal: true };
  }
  const maxRequests = input.maxRequests ?? null;
  if (maxRequests === null || !Number.isFinite(maxRequests) || maxRequests < 1) {
    throw new IntegrationError(
      "configuration_invalid",
      "A live CSI run must state an explicit --max-requests budget; the offline default applies otherwise",
    );
  }
  const requestsPerMinute = input.requestsPerMinute ?? null;
  if (requestsPerMinute === null || !Number.isFinite(requestsPerMinute) || requestsPerMinute < 1) {
    throw new IntegrationError(
      "configuration_invalid",
      "A live CSI run must state an explicit --rpm rate; no default cadence is assumed",
    );
  }
  if (requestsPerMinute > MAX_RATE_CEILING) {
    throw new IntegrationError("configuration_invalid", `--rpm must not exceed the technical ceiling of ${MAX_RATE_CEILING}`);
  }
  return { mode: "live", maxRequests, requestsPerMinute, stopOnFirstSignal: true };
}
