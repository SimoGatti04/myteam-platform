import { parseCsiMobileCampaignPolicy, type CsiMobileCampaignPolicy } from "./platform/csi-mobile-campaign.js";
import { isIP } from "node:net";

export interface ServerConfig {
  host: string;
  port: number;
  /**
   * Admin/config plane for the single logical CSI provider: enables the
   * binding/discovery/preview routes. It is never proof of network permission.
   */
  csiIngestionEnabled: boolean;
  /**
   * `web-html` acquisition transport. Permanently blocked by default: the live
   * website stays on HOLD until an explicit future authorisation. Off means the
   * server never constructs or uses the real HTML transport.
   */
  csiHtmlNetworkEnabled: boolean;
  /**
   * `mobile-api` acquisition transport. Off by default; enabling it only arms
   * the persistent global guard (single in-flight, minimum gap, durable stop).
   */
  csiMobileNetworkEnabled: boolean;
  /**
   * Configurable minimum gap between consecutive acquisitions across every
   * binding (global and persisted, not per binding).
   */
  csiMobileCooldownSeconds: number;
  /** Optional, server-only, scoped CSI mobile campaign; absent/invalid is HOLD. */
  csiMobileCampaignPolicy?: CsiMobileCampaignPolicy;
  /**
   * D4/W9: LIVE acquisition stays disabled unless explicitly enabled. Legacy
   * sport writes are fenced fail-closed, but the owner-facing flow that can
   * present possession proof does not exist yet.
   */
  liveAcquireEnabled: boolean;
  /** A4: provider network acquisitions are off by default (HOLD). */
  providerNetworkEnabled: boolean;
  /** A3 transfer invitations are disabled unless explicitly enabled. */
  liveTransferInvitesEnabled: boolean;
  /** Server-only HMAC key; available only when invitations are enabled. */
  liveTransferInviteHmacKey?: string;
}

export interface OidcAdminConfig {
  issuer: string;
  audience: string;
  requiredScope: string;
  jwksUrl?: string;
}

/**
 * Default global gap between two `mobile-api` attempts, across every binding
 * (owner decision 19/11). The fixed call budget was revoked, the protections
 * were not: consecutive GETs are never closer than the minimum interval.
 */
export const DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS = 45;
/** Owner decision 19/11: at least 30 s between any two consecutive mobile GETs. */
export const MIN_CSI_MOBILE_COOLDOWN_SECONDS = 30;
const MAX_CSI_MOBILE_COOLDOWN_SECONDS = 86_400;

/**
 * Cooldown policy is configurable instead of a hidden fixed rate: an operator
 * may raise it to be more conservative, never below the 30 s global minimum.
 * Tests can inject a shorter gap through AppOptions, not through the
 * environment. Absent or empty means the default; anything malformed fails at
 * boot.
 */
export function loadCsiMobileCooldown(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (value === "") return DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < MIN_CSI_MOBILE_COOLDOWN_SECONDS || seconds > MAX_CSI_MOBILE_COOLDOWN_SECONDS) {
    throw new Error(
      `CSI_MOBILE_COOLDOWN_SECONDS must be an integer between ${MIN_CSI_MOBILE_COOLDOWN_SECONDS} and ${MAX_CSI_MOBILE_COOLDOWN_SECONDS}; received: ${value}`,
    );
  }
  return seconds;
}

/** @deprecated Use OidcAdminConfig. */
export type LogtoAdminConfig = OidcAdminConfig;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT ?? "3000";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`PORT must be an integer between 1 and 65535; received: ${rawPort}`);
  }

  const host = env.HOST ?? "127.0.0.1";
  if (host.trim().length === 0) {
    throw new Error("HOST must not be empty");
  }

  const csiMobileCampaignPolicy = parseCsiMobileCampaignPolicy(env.CSI_MOBILE_CAMPAIGN_POLICY);
  const liveTransferInvitesEnabled = env.LIVE_TRANSFER_INVITES_ENABLED === "true";
  const liveTransferInviteHmacKey = env.LIVE_TRANSFER_INVITE_HMAC_KEY;
  if (liveTransferInvitesEnabled && !/^[a-fA-F0-9]{64}$/.test(liveTransferInviteHmacKey ?? "")) {
    throw new Error("LIVE_TRANSFER_INVITE_HMAC_KEY must be 64 hexadecimal characters when LIVE_TRANSFER_INVITES_ENABLED=true");
  }

  return {
    host,
    port,
    csiIngestionEnabled: env.CSI_INGESTION_ENABLED === "true",
    csiHtmlNetworkEnabled: env.CSI_HTML_NETWORK_ENABLED === "true",
    csiMobileNetworkEnabled: env.CSI_MOBILE_NETWORK_ENABLED === "true",
    csiMobileCooldownSeconds: loadCsiMobileCooldown(env.CSI_MOBILE_COOLDOWN_SECONDS),
    ...(csiMobileCampaignPolicy === undefined ? {} : { csiMobileCampaignPolicy }),
    liveAcquireEnabled: env.LIVE_ACQUIRE_ENABLED === "true",
    providerNetworkEnabled: env.PROVIDER_NETWORK_ENABLED === "true",
    liveTransferInvitesEnabled,
    ...(liveTransferInvitesEnabled ? { liveTransferInviteHmacKey: liveTransferInviteHmacKey!.toLowerCase() } : {}),
  };
}

/**
 * Trusted reverse-proxy setting passed to Fastify.
 *
 * Only an explicit list of trusted peer IPs/CIDRs (or an explicit hop count) is
 * accepted. There is deliberately no "trust everything" mode: `true`, `*` and
 * `all` are rejected, so a misconfigured deployment fails at boot instead of
 * silently trusting a spoofable `X-Forwarded-For`. When the variable is absent
 * nothing is trusted and every `X-Forwarded-*` header is ignored (fail closed).
 */
export type TrustProxyHopCheck = (address: string, hop: number) => boolean;
export type TrustProxySetting = false | string[] | TrustProxyHopCheck;

const MAX_TRUSTED_HOPS = 10;

export function loadTrustProxy(raw: string | undefined): TrustProxySetting {
  const value = raw?.trim() ?? "";
  if (value.length === 0) return false;
  if (/^(?:true|false|\*|all)$/i.test(value)) {
    throw new Error(
      "TRUST_PROXY must list explicit trusted peer IPs/CIDRs or a hop count; trust-all values are rejected",
    );
  }
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops < 1 || hops > MAX_TRUSTED_HOPS) {
      throw new Error(`TRUST_PROXY hop count must be an integer between 1 and ${MAX_TRUSTED_HOPS}`);
    }
    // Fastify accepts only a predicate for hop-count trust.
    return (_address: string, hop: number) => hop < hops;
  }
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return false;
  return entries.map(parseTrustedProxyEntry);
}

function parseTrustedProxyEntry(entry: string): string {
  const parts = entry.split("/");
  if (parts.length > 2) throw new Error(`TRUST_PROXY entry is not a valid IP or CIDR: ${entry}`);
  const address = parts[0] ?? "";
  const family = isIP(address);
  if (family === 0) throw new Error(`TRUST_PROXY entry is not a valid IP or CIDR: ${entry}`);
  const prefix = parts[1];
  if (prefix === undefined) return entry;
  const bits = family === 4 ? 32 : 128;
  if (!/^\d+$/.test(prefix) || Number(prefix) > bits) {
    throw new Error(`TRUST_PROXY entry has an invalid prefix length: ${entry}`);
  }
  if (Number(prefix) === 0) {
    throw new Error(`TRUST_PROXY must not trust an entire address family: ${entry}`);
  }
  return entry;
}

/**
 * Loads the generic OIDC admin verifier configuration. Legacy `LOGTO_*`
 * environment names remain accepted so existing deployments can migrate
 * without a flag day; generic `OIDC_*` names are preferred. When both spellings
 * are present they must agree, otherwise boot fails closed instead of choosing
 * one provider silently.
 */
export function loadOidcAdminConfig(env: NodeJS.ProcessEnv = process.env): OidcAdminConfig | undefined {
  const issuer = readAliasedEnv(env, "OIDC_ISSUER", "LOGTO_ISSUER");
  const audience = readAliasedEnv(env, "OIDC_AUDIENCE", "LOGTO_AUDIENCE");
  const jwksUrl = readAliasedEnv(env, "OIDC_JWKS_URL", "LOGTO_JWKS_URL");
  if (!issuer && !audience && !jwksUrl) return undefined;
  if (!issuer || !audience) throw new Error("OIDC_ISSUER and OIDC_AUDIENCE must be configured together");

  const issuerUrl = new URL(issuer);
  const jwksUri = jwksUrl ? new URL(jwksUrl) : undefined;
  if (
    issuerUrl.protocol !== "https:" || issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash ||
    (jwksUri && (jwksUri.protocol !== "https:" || jwksUri.username || jwksUri.password || jwksUri.search || jwksUri.hash))
  ) {
    throw new Error("OIDC issuer and JWKS URL must be clean HTTPS URLs");
  }

  const configuredScope = readAliasedEnv(env, "OIDC_ADMIN_SCOPE", "LOGTO_ADMIN_SCOPE");
  return {
    issuer: issuerUrl.toString(),
    audience,
    requiredScope: configuredScope || "platform:admin",
    ...(jwksUri ? { jwksUrl: jwksUri.toString() } : {}),
  };
}

/** @deprecated Use loadOidcAdminConfig. */
export const loadLogtoAdminConfig = loadOidcAdminConfig;

function readAliasedEnv(env: NodeJS.ProcessEnv, preferred: string, legacy: string): string {
  const preferredValue = env[preferred]?.trim() ?? "";
  const legacyValue = env[legacy]?.trim() ?? "";
  if (preferredValue && legacyValue && preferredValue !== legacyValue) {
    throw new Error(`${preferred} and ${legacy} must not conflict`);
  }
  return preferredValue || legacyValue;
}
