import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DOMAIN = "mapi-live-transfer-invitation-v1:";
const DERIVATION_DOMAIN = "mapi-live-transfer-invitation-code-v1:";
const ACCEPTED_BYTE_LIMIT = 256 - (256 % ALPHABET.length);

/** Produces a uniformly sampled 10-character display code, grouped for reading. */
export function generateLiveTransferInvitationCode(): string {
  let normalized = "";
  while (normalized.length < 10) {
    for (const byte of randomBytes(16)) {
      if (byte >= ACCEPTED_BYTE_LIMIT) continue;
      normalized += ALPHABET[byte % ALPHABET.length];
      if (normalized.length === 10) break;
    }
  }
  return `${normalized.slice(0, 5)}-${normalized.slice(5)}`;
}

/** Re-derives a persisted invitation's code for an idempotent create retry. */
export function deriveLiveTransferInvitationCode(
  invitationId: string,
  nonce: number,
  keyHex: string,
): string | undefined {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invitationId)
      || !Number.isSafeInteger(nonce) || nonce < 0
      || !/^[a-fA-F0-9]{64}$/.test(keyHex)) {
    return undefined;
  }

  const digest = createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(`${DERIVATION_DOMAIN}${invitationId}:${nonce}`)
    .digest();
  let code = "";
  let bits = 0;
  let value = 0;
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && code.length < 10) {
      bits -= 5;
      code += ALPHABET[(value >>> bits) & 31];
      value &= (1 << bits) - 1;
    }
    if (code.length === 10) break;
  }
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** Accepts only the code itself, with case normalization and one optional hyphen. */
export function normalizeLiveTransferInvitationCode(value: string): string | undefined {
  const normalized = value.toUpperCase();
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/.test(normalized) &&
      !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/.test(normalized)) {
    return undefined;
  }
  return normalized.replace("-", "");
}

/** Domain-separated HMAC; persist this digest, never the display code. */
export function digestLiveTransferInvitationCode(value: string, keyHex: string): string | undefined {
  const normalized = normalizeLiveTransferInvitationCode(value);
  if (!normalized || !/^[a-fA-F0-9]{64}$/.test(keyHex)) return undefined;
  return createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(DOMAIN)
    .update(normalized)
    .digest("hex");
}

export function liveTransferInvitationDigestMatches(actual: string, expected: string): boolean {
  if (!/^[a-fA-F0-9]{64}$/.test(actual) || !/^[a-fA-F0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}
