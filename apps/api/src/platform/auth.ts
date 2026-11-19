import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { DomainError } from "./errors.js";

export interface AdminActor {
  subject: string;
}

export interface AdminTokenVerifierConfig {
  issuer: string;
  audience: string;
  requiredScope: string;
  jwksUrl?: string;
}

export type AdminTokenVerifier = (authorizationHeader: string | undefined) => Promise<AdminActor>;

const ID_TOKEN_ONLY_CLAIMS = ["nonce", "at_hash"] as const;

export async function createOidcAdminTokenVerifier(config: AdminTokenVerifierConfig): Promise<AdminTokenVerifier> {
  const issuer = config.issuer;
  const jwksUrl = config.jwksUrl ?? (await discoverJwksUrl(issuer));
  const jwks = createRemoteJWKSet(new URL(jwksUrl));

  return async (authorizationHeader) => {
    const match = /^Bearer ([^\s]+)$/i.exec(authorizationHeader ?? "");
    if (!match) throw new DomainError(401, "authentication_required");

    let payload;
    try {
      ({ payload } = await jwtVerify(match[1]!, jwks, {
        issuer,
        audience: config.audience,
        requiredClaims: ["exp"],
      }));
    } catch {
      throw new DomainError(401, "invalid_access_token");
    }

    const subject = assertAccessTokenClaims(payload);

    const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
    if (!scopes.includes(config.requiredScope)) {
      throw new DomainError(403, "insufficient_permissions");
    }

    return { subject };
  };
}

/**
 * Accepts only verified access-token payloads. OIDC ID tokens carry
 * response-only claims such as nonce/at_hash: they prove a login session to the
 * client, never authorization for this API.
 */
export function assertAccessTokenClaims(payload: JWTPayload): string {
  if (typeof payload.sub !== "string" || payload.sub.trim().length === 0) {
    throw new DomainError(401, "invalid_access_token");
  }
  if (ID_TOKEN_ONLY_CLAIMS.some((claim) => claim in payload)) {
    throw new DomainError(401, "invalid_access_token");
  }
  return payload.sub;
}

async function discoverJwksUrl(issuer: string): Promise<string> {
  const issuerBase = issuer.endsWith("/") ? issuer : `${issuer}/`;
  const discoveryUrl = new URL(".well-known/openid-configuration", issuerBase);
  const response = await fetch(discoveryUrl, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`OIDC discovery returned HTTP ${response.status}`);

  const metadata: unknown = await response.json();
  if (typeof metadata !== "object" || metadata === null || !("issuer" in metadata) || !("jwks_uri" in metadata)) {
    throw new Error("OIDC discovery is missing issuer or jwks_uri");
  }
  const issuerValue = metadata.issuer;
  const jwksValue = metadata.jwks_uri;
  if (issuerValue !== issuer || typeof jwksValue !== "string") {
    throw new Error("OIDC discovery issuer does not match configured issuer");
  }
  const jwksUrl = new URL(jwksValue);
  if (jwksUrl.protocol !== "https:") throw new Error("OIDC JWKS URI must use HTTPS");
  return jwksUrl.toString();
}

/** @deprecated Use createOidcAdminTokenVerifier. */
export const createLogtoAdminTokenVerifier = createOidcAdminTokenVerifier;
