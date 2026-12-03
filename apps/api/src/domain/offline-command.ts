import { createHash, timingSafeEqual } from "node:crypto";

/** Must stay in sync with `@myteam/contracts` and the 0012 CHECK constraints. */
export const OFFLINE_COMMAND_KIND = /^[A-Za-z0-9._-]{1,80}$/;
export const OFFLINE_COMMAND_MAX_PAYLOAD_BYTES = 8192;

export interface StoredLiveSessionRecord {
  sessionId: string;
  matchId: string;
  ownerSubject: string;
  clientId: string;
  possessionProofHash: string;
  state: "active" | "terminated";
}

export interface OfflineCommandCandidate {
  sessionId: string;
  matchId: string;
  clientId: string;
  ownerSubject: string;
  possessionProofHash: string;
  commandId: string;
  kind: string;
  payload: unknown;
  enqueuedAt: string | null;
}

export type PreparedOfflineCommand = Omit<OfflineCommandCandidate, "possessionProofHash"> & { contentHash: string };

export type OfflineCommandPreparation =
  | { ok: true; command: PreparedOfflineCommand }
  | { ok: false; reason: "invalid_kind" | "payload_not_serializable" | "payload_too_large" | "invalid_enqueued_at" };

/**
 * Deterministic JSON: object keys sorted at every level so the same command
 * content retried by the client always produces the same content hash.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  throw new TypeError("unsupported JSON value");
}

export function offlineCommandContentHash(kind: string, payload: string, enqueuedAt: string | null): string {
  return createHash("sha256").update(JSON.stringify([kind, payload, enqueuedAt]), "utf8").digest("hex");
}

/** Shape and size checks applied before any database access. */
export function prepareOfflineCommand(
  input: Omit<OfflineCommandCandidate, "possessionProofHash" | "enqueuedAt"> & { enqueuedAt?: string | null },
): OfflineCommandPreparation {
  if (!OFFLINE_COMMAND_KIND.test(input.kind)) return { ok: false, reason: "invalid_kind" };
  const enqueuedAt = input.enqueuedAt ?? null;
  if (enqueuedAt !== null && Number.isNaN(Date.parse(enqueuedAt))) return { ok: false, reason: "invalid_enqueued_at" };
  let payload: string;
  try {
    payload = canonicalJson(input.payload);
  } catch {
    return { ok: false, reason: "payload_not_serializable" };
  }
  if (Buffer.byteLength(payload, "utf8") > OFFLINE_COMMAND_MAX_PAYLOAD_BYTES) return { ok: false, reason: "payload_too_large" };
  return {
    ok: true,
    command: {
      ...input,
      enqueuedAt,
      contentHash: offlineCommandContentHash(input.kind, payload, enqueuedAt),
    },
  };
}

/** Constant-time comparison of the stored and presented proof hashes. */
export function possessionProofMatches(storedHash: string, presentedHash: string): boolean {
  const stored = Buffer.from(storedHash.trim(), "utf8");
  const presented = Buffer.from(presentedHash, "utf8");
  return stored.length === presented.length && stored.length === 64 && timingSafeEqual(stored, presented);
}

export type OfflineCustodyRejection = "session_not_found" | "session_owner_mismatch" | "live_session_active";

export type OfflineCustodyDecision = { accepted: true; session: StoredLiveSessionRecord } | { accepted: false; reason: OfflineCustodyRejection };

/**
 * D4/W9: custody is only for a session that is no longer active. An active LIVE
 * still owns its match, and offline replay for it would need the apply-and-ack
 * path that is not implemented; such a command is refused instead of being
 * silently stored as if it had been handled.
 */
export function decideOfflineCustody(
  stored: StoredLiveSessionRecord | null,
  requested: { matchId: string; clientId: string; ownerSubject: string; possessionProofHash: string },
): OfflineCustodyDecision {
  if (!stored) return { accepted: false, reason: "session_not_found" };
  if (
    stored.matchId !== requested.matchId ||
    stored.clientId !== requested.clientId ||
    stored.ownerSubject !== requested.ownerSubject ||
    !possessionProofMatches(stored.possessionProofHash, requested.possessionProofHash)
  ) {
    return { accepted: false, reason: "session_owner_mismatch" };
  }
  if (stored.state === "active") return { accepted: false, reason: "live_session_active" };
  return { accepted: true, session: stored };
}
