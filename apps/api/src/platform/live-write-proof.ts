import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import { DomainError } from "./errors.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROOF = /^[A-Za-z0-9_-]{43}$/;
const CLIENT_ID = /^[\x21-\x7e]{1,200}$/;

/** Parse the possession tuple from dedicated headers; actor identity is always verifier-derived. */
export function readLiveWriteProof(
  headers: IncomingHttpHeaders,
  actorSubject: string,
  matchId: string,
): LiveSessionOwnership | null {
  const sessionId = headers["x-live-session-id"];
  const clientId = headers["x-live-client-id"];
  const rawProof = headers["x-live-possession-proof"];
  if (sessionId === undefined && clientId === undefined && rawProof === undefined) return null;
  if (
    typeof sessionId !== "string" || !UUID.test(sessionId) ||
    typeof clientId !== "string" || !CLIENT_ID.test(clientId) ||
    typeof rawProof !== "string" || !PROOF.test(rawProof) ||
    !actorSubject.trim() || !UUID.test(matchId)
  ) {
    throw new DomainError(400, "live_session_proof_invalid");
  }
  return {
    sessionId,
    matchId,
    ownerSubject: actorSubject,
    clientId,
    possessionProofHash: createHash("sha256").update(rawProof, "utf8").digest("hex"),
  };
}
