import { CSI_MOBILE_PROVIDER_ID, csiMobileDiscoveryScopeFromRef } from "@myteam/integrations";

/**
 * Server-only, fail-closed policy for one precisely scoped CSI mobile campaign.
 * Invalid configuration is treated as HOLD, never as a
 * broader/default-enabled policy. Automatic sync is enabled only when the
 * campaign explicitly allows snapshots and sets `automaticSync`.
 */
export interface CsiMobileCampaignPolicy {
  readonly enabled: true;
  readonly campaignId: string;
  readonly scope: {
    readonly committeeCode: string;
    readonly sportCode: string;
    readonly competitionCode: string;
    readonly groupCode: string;
  };
  readonly operations: readonly ("discover" | "snapshot")[];
  readonly automaticSync: boolean;
}

const policyKeys = ["enabled", "campaignId", "scope", "operations", "automaticSync"];
const scopeKeys = ["committeeCode", "sportCode", "competitionCode", "groupCode"];
const operationNames = new Set(["discover", "snapshot"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface CsiMobileDiscoveryScope {
  readonly comitato: string;
  readonly gruppo?: string;
  readonly campionato?: string;
  readonly girone?: string;
}

export interface CsiMobileGroupScope {
  readonly comitato: string;
  readonly gruppo: string;
  readonly campionato: string;
  readonly girone: string;
}

/** A recurring job stays inside the exact CSI group authorized by the campaign. */
export function csiMobileCampaignAllowsBindingSnapshot(
  policy: CsiMobileCampaignPolicy | undefined,
  providerId: string,
  sourceRef: unknown,
): boolean {
  if (providerId !== CSI_MOBILE_PROVIDER_ID || !campaignIsActive(policy) || !policy.operations.includes("snapshot")) {
    return false;
  }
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
    });
  } catch {
    return false;
  }
}

function campaignIsActive(policy: CsiMobileCampaignPolicy | undefined): policy is CsiMobileCampaignPolicy {
  return policy?.enabled === true;
}

/** Restrict discovery to the selected campaign's exact ancestry. */
export function csiMobileCampaignAllowsDiscovery(
  policy: CsiMobileCampaignPolicy | undefined,
  scope: CsiMobileDiscoveryScope,
): boolean {
  if (!campaignIsActive(policy) || !policy.operations.includes("discover")) return false;
  // A selected level is valid only when every parent in the discovery cascade is present.
  if ((scope.campionato !== undefined && scope.gruppo === undefined) ||
    (scope.girone !== undefined && (scope.gruppo === undefined || scope.campionato === undefined))) return false;
  return scope.comitato === policy.scope.committeeCode &&
    (scope.gruppo === undefined || scope.gruppo === policy.scope.sportCode) &&
    (scope.campionato === undefined || scope.campionato === policy.scope.competitionCode) &&
    (scope.girone === undefined || scope.girone === policy.scope.groupCode);
}

/** Snapshot acquisition is authorized only for the complete configured group. */
export function csiMobileCampaignAllowsSnapshot(
  policy: CsiMobileCampaignPolicy | undefined,
  scope: CsiMobileGroupScope,
): boolean {
  return campaignIsActive(policy) && policy.operations.includes("snapshot") &&
    scope.comitato === policy.scope.committeeCode &&
    scope.gruppo === policy.scope.sportCode &&
    scope.campionato === policy.scope.competitionCode &&
    scope.girone === policy.scope.groupCode;
}

function boundedCode(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value &&
    !/[\u0000-\u0020\u007f]/.test(value);
}

/** Invalid or disabled configuration remains HOLD. */
export function parseCsiMobileCampaignPolicy(raw: string | undefined): CsiMobileCampaignPolicy | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(candidate) || Object.keys(candidate).some((key) => key !== "expiresAt" && !policyKeys.includes(key)) ||
    policyKeys.some((key) => !(key in candidate))) return undefined;
  if (candidate.enabled !== true || !boundedCode(candidate.campaignId) || !isRecord(candidate.scope)) return undefined;
  const scope = candidate.scope;
  if (Object.keys(scope).length !== scopeKeys.length ||
    scopeKeys.some((key) => !(key in scope) || !boundedCode(scope[key]))) return undefined;
  if (!Array.isArray(candidate.operations) || candidate.operations.length === 0) return undefined;
  const operations = candidate.operations;
  if (operations.some((operation) => typeof operation !== "string" || !operationNames.has(operation)) ||
    new Set(operations).size !== operations.length) return undefined;
  // Accept the retired field so existing deployments can keep their configuration.
  if ("expiresAt" in candidate) {
    if (typeof candidate.expiresAt !== "string") return undefined;
    const legacyExpiry = new Date(candidate.expiresAt);
    if (!Number.isFinite(legacyExpiry.getTime()) || legacyExpiry.toISOString() !== candidate.expiresAt) return undefined;
  }
  if (typeof candidate.automaticSync !== "boolean") return undefined;
  if (candidate.automaticSync && !operations.includes("snapshot")) return undefined;

  return {
    enabled: true,
    campaignId: candidate.campaignId,
    scope: {
      committeeCode: scope.committeeCode as string,
      sportCode: scope.sportCode as string,
      competitionCode: scope.competitionCode as string,
      groupCode: scope.groupCode as string,
    },
    operations: operations as ("discover" | "snapshot")[],
    automaticSync: candidate.automaticSync,
  };
}
