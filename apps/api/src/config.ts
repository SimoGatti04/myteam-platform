import { isIP } from "node:net";

export interface ServerConfig {
  host: string;
  port: number;
  csiIngestionEnabled: boolean;
  /**
   * D4/W9: LIVE acquisition stays disabled unless explicitly enabled. Legacy
   * sport writes are fenced fail-closed, but the owner-facing flow that can
   * present possession proof does not exist yet.
   */
  liveAcquireEnabled: boolean;
}

export interface LogtoAdminConfig {
  issuer: string;
  audience: string;
  requiredScope: string;
  jwksUrl?: string;
}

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

  return {
    host,
    port,
    csiIngestionEnabled: env.CSI_INGESTION_ENABLED === "true",
    liveAcquireEnabled: env.LIVE_ACQUIRE_ENABLED === "true",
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

export function loadLogtoAdminConfig(env: NodeJS.ProcessEnv = process.env): LogtoAdminConfig | undefined {
  const issuer = env.LOGTO_ISSUER?.trim() ?? "";
  const audience = env.LOGTO_AUDIENCE?.trim() ?? "";
  const jwksUrl = env.LOGTO_JWKS_URL?.trim() ?? "";
  if (!issuer && !audience && !jwksUrl) return undefined;
  if (!issuer || !audience) throw new Error("LOGTO_ISSUER and LOGTO_AUDIENCE must be configured together");

  const issuerUrl = new URL(issuer);
  const jwksUri = jwksUrl ? new URL(jwksUrl) : undefined;
  if (
    issuerUrl.protocol !== "https:" || issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash ||
    (jwksUri && (jwksUri.protocol !== "https:" || jwksUri.username || jwksUri.password || jwksUri.search || jwksUri.hash))
  ) {
    throw new Error("Logto issuer and JWKS URL must be clean HTTPS URLs");
  }

  return {
    issuer: issuerUrl.toString(),
    audience,
    requiredScope: env.LOGTO_ADMIN_SCOPE?.trim() || "platform:admin",
    ...(jwksUri ? { jwksUrl: jwksUri.toString() } : {}),
  };
}
