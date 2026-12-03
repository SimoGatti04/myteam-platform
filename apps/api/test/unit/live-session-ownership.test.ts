import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acquireGlobalLiveSession,
  authorizeLiveMutation,
  terminateLiveSession,
  type ActiveLiveSession,
} from "../../src/domain/live-session-ownership.js";

const session: ActiveLiveSession = {
  sessionId: "session-1",
  matchId: "match-1",
  ownerSubject: "admin-1",
  clientId: "client-1",
  possessionProofHash: "digest-1",
  state: "active",
  startedAt: "2026-11-19T12:00:00.000Z",
};
const proof = {
  sessionId: session.sessionId,
  matchId: session.matchId,
  ownerSubject: session.ownerSubject,
  clientId: session.clientId,
  possessionProofHash: session.possessionProofHash,
};

test("global acquisition refuses a second LIVE and sportingly concluded matches", () => {
  assert.deepEqual(acquireGlobalLiveSession(null, session, false), { accepted: true, session });
  assert.deepEqual(acquireGlobalLiveSession(session, { ...session, sessionId: "session-2" }, false), {
    accepted: false,
    reason: "live_already_active",
  });
  assert.deepEqual(acquireGlobalLiveSession(null, session, true), {
    accepted: false,
    reason: "match_sportingly_concluded",
  });
});

test("LIVE writes require the exact session, match, admin, client and possession proof", () => {
  assert.deepEqual(authorizeLiveMutation(session, session.matchId, proof), { allowed: true });
  assert.deepEqual(authorizeLiveMutation(session, "match-2", proof), { allowed: false, reason: "wrong_match" });
  assert.deepEqual(authorizeLiveMutation(session, session.matchId, { ...proof, clientId: "other-client" }), {
    allowed: false,
    reason: "session_owner_mismatch",
  });
  assert.deepEqual(authorizeLiveMutation(session, session.matchId, { ...proof, possessionProofHash: "old-proof" }), {
    allowed: false,
    reason: "session_owner_mismatch",
  });
});

test("owner termination and authorized emergency termination preserve the match identity", () => {
  const ownerEnd = terminateLiveSession(session, { kind: "owner", proof, endedAt: "2026-11-19T12:30:00.000Z" });
  assert.equal(ownerEnd.accepted, true);
  if (ownerEnd.accepted) {
    assert.equal(ownerEnd.session.state, "terminated");
    assert.equal(ownerEnd.session.matchId, session.matchId);
    assert.equal(ownerEnd.session.termination, "owner");
  }

  assert.deepEqual(
    terminateLiveSession(session, {
      kind: "emergency",
      actorSubject: "admin-2",
      reason: "  operator unavailable  ",
      authorizedAdmin: true,
      endedAt: "2026-11-19T12:31:00.000Z",
    }),
    {
      accepted: true,
      session: { ...session, state: "terminated", endedAt: "2026-11-19T12:31:00.000Z", endedBy: "admin-2", termination: "emergency", reason: "operator unavailable" },
    },
  );
  assert.deepEqual(
    terminateLiveSession(session, { kind: "emergency", actorSubject: "admin-2", reason: " ", authorizedAdmin: true, endedAt: "now" }),
    { accepted: false, reason: "emergency_reason_required" },
  );
  assert.deepEqual(
    terminateLiveSession(session, { kind: "emergency", actorSubject: "admin-2", reason: "reason", authorizedAdmin: false, endedAt: "now" }),
    { accepted: false, reason: "session_owner_mismatch" },
  );
});
