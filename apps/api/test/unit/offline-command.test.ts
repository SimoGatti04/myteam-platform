import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canonicalJson,
  decideOfflineCustody,
  offlineCommandContentHash,
  possessionProofMatches,
  prepareOfflineCommand,
  type StoredLiveSessionRecord,
} from "../../src/domain/offline-command.js";

const TERMINATED: StoredLiveSessionRecord = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  matchId: "22222222-2222-4222-8222-222222222222",
  ownerSubject: "admin-a",
  clientId: "ios-client-1",
  possessionProofHash: "a".repeat(64),
  state: "terminated",
};

const requested = {
  matchId: TERMINATED.matchId,
  clientId: TERMINATED.clientId,
  ownerSubject: TERMINATED.ownerSubject,
  possessionProofHash: TERMINATED.possessionProofHash,
};

const base = {
  sessionId: TERMINATED.sessionId,
  matchId: TERMINATED.matchId,
  clientId: TERMINATED.clientId,
  ownerSubject: TERMINATED.ownerSubject,
  commandId: "33333333-3333-4333-8333-333333333333",
  kind: "match.event.goal",
  payload: { minute: 12, playerId: "44444444-4444-4444-8444-444444444444" },
  enqueuedAt: "2026-11-19T12:10:00.000Z",
};

test("content hash is canonical: key order and repeated preparation never change it", () => {
  const first = prepareOfflineCommand({ ...base, payload: { minute: 12, playerId: "p" } });
  const reordered = prepareOfflineCommand({ ...base, payload: { playerId: "p", minute: 12 } });
  assert.equal(first.ok, true);
  assert.equal(reordered.ok, true);
  if (!first.ok || !reordered.ok) return;
  assert.equal(first.command.contentHash, reordered.command.contentHash);
  assert.equal(
    first.command.contentHash,
    offlineCommandContentHash(base.kind, canonicalJson({ minute: 12, playerId: "p" }), base.enqueuedAt),
  );
  assert.match(first.command.contentHash, /^[0-9a-f]{64}$/);

  const retitled = prepareOfflineCommand({ ...base, payload: { minute: 13, playerId: "p" } });
  assert.equal(retitled.ok && retitled.command.contentHash !== first.command.contentHash, true);
});

test("payload shape and size are bounded before any database access", () => {
  assert.deepEqual(prepareOfflineCommand({ ...base, kind: "has spaces" }), { ok: false, reason: "invalid_kind" });
  assert.deepEqual(prepareOfflineCommand({ ...base, kind: "" }), { ok: false, reason: "invalid_kind" });
  assert.deepEqual(prepareOfflineCommand({ ...base, enqueuedAt: "not-a-date" }), { ok: false, reason: "invalid_enqueued_at" });
  assert.deepEqual(prepareOfflineCommand({ ...base, payload: 10n }), { ok: false, reason: "payload_not_serializable" });
  assert.deepEqual(
    prepareOfflineCommand({ ...base, payload: "x".repeat(8193) }),
    { ok: false, reason: "payload_too_large" },
  );
  const maximal = prepareOfflineCommand({ ...base, payload: "x".repeat(8000) });
  assert.equal(maximal.ok, true);
  assert.equal(prepareOfflineCommand({ ...base, enqueuedAt: null }).ok, true);
});

test("custody accepts only the exact owner tuple of a terminated session", () => {
  assert.deepEqual(decideOfflineCustody(null, requested), { accepted: false, reason: "session_not_found" });
  assert.equal(decideOfflineCustody(TERMINATED, requested).accepted, true);
  for (const mismatch of [
    { ...requested, matchId: "55555555-5555-4555-8555-555555555555" },
    { ...requested, clientId: "ios-client-2" },
    { ...requested, ownerSubject: "admin-b" },
    { ...requested, possessionProofHash: "b".repeat(64) },
  ]) {
    assert.deepEqual(decideOfflineCustody(TERMINATED, mismatch), { accepted: false, reason: "session_owner_mismatch" });
  }
});

test("an active LIVE is refused: offline custody never pretends to apply or release", () => {
  assert.deepEqual(
    decideOfflineCustody({ ...TERMINATED, state: "active" }, requested),
    { accepted: false, reason: "live_session_active" },
  );
});

test("possession hashes compare in constant time and reject malformed values", () => {
  assert.equal(possessionProofMatches("a".repeat(64), "a".repeat(64)), true);
  assert.equal(possessionProofMatches("a".repeat(64), "a".repeat(63)), false);
  assert.equal(possessionProofMatches("a".repeat(64), "a".repeat(65)), false);
  assert.equal(possessionProofMatches("not-a-hash", "not-a-hash"), false);
});
