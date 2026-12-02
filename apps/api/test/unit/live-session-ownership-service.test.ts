import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LiveSessionOwnershipService,
  type LiveSessionOwnershipPort,
} from "../../src/application/live-session-ownership-service.js";
import type { ActiveLiveSession, TerminatedLiveSession } from "../../src/domain/live-session-ownership.js";

const activeSession: ActiveLiveSession = {
  sessionId: "session-1",
  matchId: "match-1",
  ownerSubject: "admin-1",
  clientId: "client-1",
  possessionProofHash: "proof-hash-1",
  state: "active",
  startedAt: "2026-11-19T12:00:00.000Z",
};

class FakeOwnershipPort implements LiveSessionOwnershipPort {
  active: ActiveLiveSession | null = null;
  terminated: TerminatedLiveSession[] = [];
  matchWrites = 0;
  acquisitionRaced = false;
  terminationRaced = false;
  failRead: Error | null = null;

  async readActive(): Promise<ActiveLiveSession | null> {
    if (this.failRead) throw this.failRead;
    return this.active;
  }

  async acquireIfEmpty(session: ActiveLiveSession) {
    if (this.acquisitionRaced || this.active) return { acquired: false as const, reason: "live_already_active" as const };
    this.active = session;
    return { acquired: true as const, session };
  }

  async terminateIfCurrent(sessionId: string, session: TerminatedLiveSession) {
    if (this.terminationRaced || this.active?.sessionId !== sessionId) return { terminated: false as const };
    this.active = null;
    this.terminated.push(session);
    return { terminated: true as const, session };
  }
}

const ownerProof = {
  sessionId: activeSession.sessionId,
  matchId: activeSession.matchId,
  ownerSubject: activeSession.ownerSubject,
  clientId: activeSession.clientId,
  possessionProofHash: activeSession.possessionProofHash,
};

test("application service uses atomic global acquisition and reports a race as conflict", async () => {
  const port = new FakeOwnershipPort();
  const service = new LiveSessionOwnershipService(port);
  assert.deepEqual(await service.acquire(activeSession, false), { accepted: true, value: activeSession });

  const racingPort = new FakeOwnershipPort();
  racingPort.acquisitionRaced = true;
  assert.deepEqual(await new LiveSessionOwnershipService(racingPort).acquire(activeSession, false), {
    accepted: false,
    reason: "live_already_active",
  });
});

test("write ownership rejects a different client even for the same admin and match", async () => {
  const port = new FakeOwnershipPort();
  port.active = activeSession;
  const decision = await new LiveSessionOwnershipService(port).authorizeMutation(activeSession.matchId, {
    ...ownerProof,
    clientId: "client-2",
  });
  assert.deepEqual(decision, { allowed: false, reason: "session_owner_mismatch" });
  assert.equal(port.matchWrites, 0);
});

test("emergency termination requires a reason and only writes session ownership state", async () => {
  const port = new FakeOwnershipPort();
  port.active = activeSession;
  const service = new LiveSessionOwnershipService(port);
  assert.deepEqual(
    await service.terminate({
      kind: "emergency",
      actorSubject: "admin-2",
      reason: " ",
      authorizedAdmin: true,
      endedAt: "2026-11-19T12:30:00.000Z",
    }),
    { accepted: false, reason: "emergency_reason_required" },
  );
  const result = await service.terminate({
    kind: "emergency",
    actorSubject: "admin-2",
    reason: "operator unavailable",
    authorizedAdmin: true,
    endedAt: "2026-11-19T12:31:00.000Z",
  });
  assert.equal(result.accepted, true);
  assert.equal(port.active, null);
  assert.equal(port.terminated[0]?.matchId, activeSession.matchId);
  assert.equal(port.terminated[0]?.reason, "operator unavailable");
  assert.equal(port.matchWrites, 0);
});

test("port failures propagate and termination compare-and-set reports stale state", async () => {
  const readFailure = new Error("store unavailable");
  const brokenPort = new FakeOwnershipPort();
  brokenPort.failRead = readFailure;
  await assert.rejects(new LiveSessionOwnershipService(brokenPort).acquire(activeSession, false), readFailure);

  const racingPort = new FakeOwnershipPort();
  racingPort.active = activeSession;
  racingPort.terminationRaced = true;
  assert.deepEqual(
    await new LiveSessionOwnershipService(racingPort).terminate({ kind: "owner", proof: ownerProof, endedAt: "now" }),
    { accepted: false, reason: "live_session_changed" },
  );
  assert.equal(racingPort.active, activeSession);
  assert.equal(racingPort.matchWrites, 0);
});

test("scoped emergency revocation cannot terminate another match or a replacement session", async () => {
  const port = new FakeOwnershipPort();
  port.active = activeSession;
  const service = new LiveSessionOwnershipService(port);
  const command = {
    kind: "emergency" as const, actorSubject: "admin-2", reason: "Revoca dal dettaglio partita",
    authorizedAdmin: true, endedAt: "2026-11-19T12:31:00.000Z",
  };
  for (const target of [
    { matchId: "another-match", sessionId: activeSession.sessionId },
    { matchId: activeSession.matchId, sessionId: "terminated-session" },
  ]) {
    assert.deepEqual(await service.terminate({ ...command, target }), {
      accepted: false, reason: "live_session_changed",
    });
    assert.equal(port.active, activeSession);
  }
  const reply = await service.terminate({
    ...command, target: { matchId: activeSession.matchId, sessionId: activeSession.sessionId },
  });
  assert.equal(reply.accepted, true);
  assert.equal(port.active, null);
  assert.equal(port.matchWrites, 0);
});
