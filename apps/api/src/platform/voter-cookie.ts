import { VOTER_COOKIE_MAX_AGE_SECONDS, VOTER_COOKIE_NAME } from "./polls.js";

/** Parses the opaque per-browser voting key from a raw Cookie header. */
export function parseVoterCookieHeader(header: string | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== VOTER_COOKIE_NAME) continue;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      ? value
      : null;
  }
  return null;
}

/** Formats the opaque voter cookie for the HTTP adapter. */
export function serializeVoterCookie(value: string, secure: boolean): string {
  const parts = [
    `${VOTER_COOKIE_NAME}=${value}`,
    "Path=/",
    `Max-Age=${VOTER_COOKIE_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
