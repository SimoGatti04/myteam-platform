import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const DAY_SECONDS = 24 * 60 * 60;
const CLOSED_COOKIE_DAYS = 15;
const MAX_BROWSER_COOKIE_DAYS = 400;

function cookieName(pollId: string): string {
  return `mp_voter_${pollId.toLowerCase()}`;
}

function signature(pollId: string, key: Buffer, voterId: string): Buffer {
  return createHmac("sha256", key).update(pollId.toLowerCase()).update(":").update(voterId).digest();
}

export function issueVoterToken(pollId: string, key: Buffer): string {
  const voterId = randomUUID();
  return `${voterId}.${signature(pollId, key, voterId).toString("hex")}`;
}

export function readVoterToken(header: string | undefined, pollId: string, key: Buffer) {
  const name = cookieName(pollId);
  let token: string | undefined;
  for (const part of header?.split(";") ?? []) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    if (token !== undefined) return null;
    token = part.slice(separator + 1).trim();
  }

  if (token === undefined) return null;
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([0-9a-f]{64})$/.exec(token);
  if (!match?.[1] || !match[2]) return null;
  const [, voterId, mac] = match;
  return timingSafeEqual(signature(pollId, key, voterId), Buffer.from(mac, "hex"))
    ? { token, voterId }
    : null;
}

export function serializeVoterCookie(
  pollId: string,
  token: string,
  closeTime: Date | string | null,
  now: Date,
  secure: boolean,
): string {
  const age = closeTime === null
    ? MAX_BROWSER_COOKIE_DAYS * DAY_SECONDS
    : Math.ceil((new Date(closeTime).getTime() - now.getTime()) / 1000) + CLOSED_COOKIE_DAYS * DAY_SECONDS;
  const maxAge = Math.max(0, Math.min(age, MAX_BROWSER_COOKIE_DAYS * DAY_SECONDS));
  return [
    `${cookieName(pollId)}=${token}`,
    `Path=/api/v1/public/polls/${pollId}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
