import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { createApp, type AppOptions } from "../../src/app.js";
import type {
  AcquireLiveSessionPortResult,
  LiveSessionOwnershipPort,
  TerminateLiveSessionPortResult,
} from "../../src/application/live-session-ownership-service.js";
import type { ActiveLiveSession, TerminatedLiveSession } from "../../src/domain/live-session-ownership.js";
import { DomainError } from "../../src/platform/errors.js";

const MATCH = "22222222-2222-4222-8222-222222222222";
const OTHER_MATCH = "33333333-3333-4333-8333-333333333333";
const MISSING_MATCH = "44444444-4444-4444-8444-444444444444";
const COMPLETED_MATCH = "55555555-5555-4555-8555-555555555555";

/** In-memory port: exercises the real domain/application service without PostgreSQL. */
class FakePort implements LiveSessionOwnershipPort {
  active: ActiveLiveSession | null = null;
  terminated: TerminatedLiveSession[] = [];

  async readActive(): Promise<ActiveLiveSession | null> {
    return this.active;
  }

  async acquireIfEmpty(session: ActiveLiveSession): Promise<AcquireLiveSessionPortResult> {
    if (session.matchId === MISSING_MATCH) return { acquired: false, reason: "match_not_found" };
    if (session.matchId === COMPLETED_MATCH) return { acquired: false, reason: "match_sportingly_concluded" };
    if (this.active) return { acquired: false, reason: "live_already_active" };
    this.active = session;
    return { acquired: true, session };
  }

  async terminateIfCurrent(sessionId: string, expected: TerminatedLiveSession): Promise<TerminateLiveSessionPortResult> {
    if (!this.active || this.active.sessionId !== sessionId) return { terminated: false };
    this.active = null;
    this.terminated.push(expected);
    return { terminated: true, session: expected };
  }
}

const verifier = async (header: string | undefined) => {
  if (header === "Bearer admin-a") return { subject: "admin-a" };
  if (header === "Bearer admin-b") return { subject: "admin-b" };
  throw new DomainError(401, "authentication_required");
};

function buildApp(overrides: Partial<AppOptions> = {}) {
  return createApp({
    logger: false,
    pool: {} as Pool,
    liveSessionOwnership: new FakePort(),
    verifyAdminToken: verifier,
    liveAcquireEnabled: true,
    ...overrides,
  });
}

const admin = { authorization: "Bearer admin-a" };

async function acquire(app: ReturnType<typeof buildApp>, clientId = "web-client-1") {
  return app.inject({ method: "POST", url: "/api/v1/admin/live/acquire", headers: admin, payload: { matchId: MATCH, clientId } });
}

test("LIVE routes fail closed without a configured verifier and reject unauthenticated callers", async (t) => {
  const unconfigured = createApp({ logger: false, pool: {} as Pool, liveSessionOwnership: new FakePort() });
  const noVerifier = await unconfigured.inject({ method: "GET", url: "/api/v1/admin/live" });
  assert.equal(noVerifier.statusCode, 503);
  assert.deepEqual(noVerifier.json(), { error: "admin_auth_not_configured" });
  await unconfigured.close();

  const app = buildApp();
  t.after(() => app.close());
  const anonymous = await app.inject({ method: "GET", url: "/api/v1/admin/live" });
  assert.equal(anonymous.statusCode, 401);
  assert.deepEqual(anonymous.json(), { error: "authentication_required" });
  const forbidden = await app.inject({ method: "POST", url: "/api/v1/admin/live/acquire", headers: { authorization: "Bearer nope" }, payload: { matchId: MATCH, clientId: "c" } });
  assert.equal(forbidden.statusCode, 401);
});

test("acquire issues a server-generated session and one-time proof that status never echoes", async (t) => {
  const port = new FakePort();
  const app = buildApp({ liveSessionOwnership: port });
  t.after(() => app.close());

  const response = await acquire(app);
  assert.equal(response.statusCode, 201);
  const body = response.json();
  assert.equal(body.matchId, MATCH);
  assert.equal(body.clientId, "web-client-1");
  assert.match(body.sessionId, /^[0-9a-f-]{36}$/);
  assert.ok(new Date(body.startedAt).toString() !== "Invalid Date");
  assert.ok(typeof body.possessionProof === "string" && body.possessionProof.length >= 40);
  assert.equal(body.possessionProofHash, undefined);
  assert.equal(body.ownerSubject, undefined);

  // Stored material is the lowercase SHA-256 digest, never the raw proof.
  assert.equal(port.active?.ownerSubject, "admin-a");
  assert.equal(port.active?.possessionProofHash, sha256(body.possessionProof));
  assert.notEqual(port.active?.possessionProofHash, body.possessionProof);

  const status = await app.inject({ method: "GET", url: "/api/v1/admin/live", headers: admin });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().session.sessionId, body.sessionId);
  assert.equal(status.body.includes("possessionProof"), false);
  assert.equal(status.body.includes(body.possessionProof), false);
});

test("a second acquisition is refused and unknown client fields are never accepted", async (t) => {
  const app = buildApp();
  t.after(() => app.close());
  assert.equal((await acquire(app)).statusCode, 201);

  const duplicate = await acquire(app, "web-client-2");
  assert.equal(duplicate.statusCode, 409);
  assert.deepEqual(duplicate.json(), { error: "live_already_active" });

  const injected = await app.inject({
    method: "POST",
    url: "/api/v1/admin/live/acquire",
    headers: admin,
    payload: { matchId: OTHER_MATCH, clientId: "c", ownerSubject: "attacker", possessionProofHash: "a".repeat(64) },
  });
  assert.equal(injected.statusCode, 400);
  assert.deepEqual(injected.json(), { error: "request_validation_failed" });

});

test("adapter-reported sporting conclusion blocks acquisition even though the client cannot claim it", async (t) => {
  const app = buildApp();
  t.after(() => app.close());
  const response = await app.inject({ method: "POST", url: "/api/v1/admin/live/acquire", headers: admin, payload: { matchId: COMPLETED_MATCH, clientId: "c" } });
  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.json(), { error: "match_sportingly_concluded" });

  const unknownMatch = await app.inject({ method: "POST", url: "/api/v1/admin/live/acquire", headers: admin, payload: { matchId: MISSING_MATCH, clientId: "c" } });
  assert.equal(unknownMatch.statusCode, 404);
  assert.deepEqual(unknownMatch.json(), { error: "match_not_found" });
});

test("owner close requires the matching session, client, admin and proof", async (t) => {
  const app = buildApp();
  t.after(() => app.close());
  const acquired = (await acquire(app)).json();

  const wrongProof = await app.inject({ method: "POST", url: "/api/v1/admin/live/close", headers: admin, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: "x".repeat(43) } });
  assert.equal(wrongProof.statusCode, 403);
  assert.deepEqual(wrongProof.json(), { error: "session_owner_mismatch" });
  assert.equal(wrongProof.body.includes(acquired.possessionProof), false);

  const wrongClient = await app.inject({ method: "POST", url: "/api/v1/admin/live/close", headers: admin, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "other-client", possessionProof: acquired.possessionProof } });
  assert.equal(wrongClient.statusCode, 403);

  const otherAdmin = await app.inject({ method: "POST", url: "/api/v1/admin/live/close", headers: { authorization: "Bearer admin-b" }, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof } });
  assert.equal(otherAdmin.statusCode, 403);

  const closed = await app.inject({ method: "POST", url: "/api/v1/admin/live/close", headers: admin, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof } });
  assert.equal(closed.statusCode, 200);
  const body = closed.json();
  assert.equal(body.termination, "owner");
  assert.equal(body.reason, null);
  assert.equal(body.endedBy, "admin-a");
  assert.equal(closed.body.includes(acquired.possessionProof), false);

  const status = await app.inject({ method: "GET", url: "/api/v1/admin/live", headers: admin });
  assert.equal(status.json().session, null);

  const again = await app.inject({ method: "POST", url: "/api/v1/admin/live/close", headers: admin, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof } });
  assert.equal(again.statusCode, 409);
  assert.deepEqual(again.json(), { error: "no_active_live" });
});

test("emergency termination is admin-audited and requires a non-blank reason", async (t) => {
  const port = new FakePort();
  const app = buildApp({ liveSessionOwnership: port });
  t.after(() => app.close());
  await acquire(app);

  const blank = await app.inject({ method: "POST", url: "/api/v1/admin/live/emergency-terminate", headers: { authorization: "Bearer admin-b" }, payload: { reason: "   " } });
  assert.equal(blank.statusCode, 400);
  assert.deepEqual(blank.json(), { error: "emergency_reason_required" });

  const missing = await app.inject({ method: "POST", url: "/api/v1/admin/live/emergency-terminate", headers: { authorization: "Bearer admin-b" }, payload: {} });
  assert.equal(missing.statusCode, 400);
  assert.deepEqual(missing.json(), { error: "request_validation_failed" });

  const injectedActor = await app.inject({ method: "POST", url: "/api/v1/admin/live/emergency-terminate", headers: { authorization: "Bearer admin-b" }, payload: { reason: "handover", actorSubject: "attacker", authorizedAdmin: false } });
  assert.equal(injectedActor.statusCode, 400);

  const stopped = await app.inject({ method: "POST", url: "/api/v1/admin/live/emergency-terminate", headers: { authorization: "Bearer admin-b" }, payload: { reason: "  console unavailable  " } });
  assert.equal(stopped.statusCode, 200);
  const body = stopped.json();
  assert.equal(body.termination, "emergency");
  assert.equal(body.reason, "console unavailable");
  assert.equal(body.endedBy, "admin-b");
  assert.equal(port.terminated[0]?.reason, "console unavailable");
  assert.equal(stopped.body.includes(port.terminated[0]!.possessionProofHash), false);

  const empty = await app.inject({ method: "POST", url: "/api/v1/admin/live/emergency-terminate", headers: admin, payload: { reason: "again" } });
  assert.equal(empty.statusCode, 409);
  assert.deepEqual(empty.json(), { error: "no_active_live" });
});

test("LIVE acquisition stays disabled by default and fails closed with 503", async (t) => {
  const port = new FakePort();
  const app = createApp({ logger: false, pool: {} as Pool, liveSessionOwnership: port, verifyAdminToken: verifier });
  t.after(() => app.close());
  const response = await app.inject({ method: "POST", url: "/api/v1/admin/live/acquire", headers: admin, payload: { matchId: MATCH, clientId: "c" } });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { error: "live_acquire_disabled" });
  assert.equal(port.active, null);

  const status = await app.inject({ method: "GET", url: "/api/v1/admin/live", headers: admin });
  assert.equal(status.statusCode, 200);
});

test("an insufficient-scope admin is refused by the verifier, not by local flags", async (t) => {
  const app = buildApp({
    verifyAdminToken: async () => {
      throw new DomainError(403, "insufficient_permissions");
    },
  });
  t.after(() => app.close());
  const response = await app.inject({ method: "POST", url: "/api/v1/admin/live/acquire", headers: { authorization: "Bearer limited" }, payload: { matchId: MATCH, clientId: "c" } });
  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.json(), { error: "insufficient_permissions" });
});

test("resume returns the canonical active LIVE only to its exact owner tuple, without proof material", async (t) => {
  const port = new FakePort();
  const app = buildApp({ liveSessionOwnership: port });
  t.after(() => app.close());
  const acquired = (await acquire(app)).json();

  const response = await app.inject({
    method: "POST", url: "/api/v1/admin/live/resume", headers: admin,
    payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    sessionId: acquired.sessionId, matchId: MATCH, clientId: "web-client-1", startedAt: acquired.startedAt, autoCloseAt: null,
  });
  assert.equal(response.body.includes(acquired.possessionProof), false);
  assert.equal(response.body.includes(port.active!.possessionProofHash), false);
  assert.equal(response.body.includes("possessionProof"), false);
  assert.equal(response.body.includes("ownerSubject"), false);
  // Validation is read-only: the persisted session is untouched.
  assert.equal(port.active?.sessionId, acquired.sessionId);
  assert.equal(port.active?.startedAt, acquired.startedAt);
});

test("resume rejects the same admin or the same client alone, a stale proof and any field mismatch", async (t) => {
  const port = new FakePort();
  const app = buildApp({ liveSessionOwnership: port });
  t.after(() => app.close());
  const acquired = (await acquire(app)).json();
  const createdAt = port.active!.startedAt;

  const attempts: Array<{ headers: { authorization: string }; payload: Record<string, string> }> = [
    { headers: { authorization: "Bearer admin-b" }, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof } },
    { headers: admin, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-2", possessionProof: acquired.possessionProof } },
    { headers: admin, payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof.replace(/^./, acquired.possessionProof[0] === "A" ? "B" : "A") } },
    { headers: admin, payload: { matchId: OTHER_MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof } },
  ];
  const expected = [403, 403, 403, 409];
  for (const [index, attempt] of attempts.entries()) {
    const response = await app.inject({ method: "POST", url: "/api/v1/admin/live/resume", ...attempt });
    assert.equal(response.statusCode, expected[index], `attempt ${index}`);
    assert.equal(response.body.includes(acquired.possessionProof), false);
    assert.equal(response.body.includes(port.active!.possessionProofHash), false);
  }
  assert.equal(port.active?.sessionId, acquired.sessionId);
  assert.equal(port.active?.startedAt, createdAt);
});

test("resume after termination fails closed and never reacquires or resets the session", async (t) => {
  const port = new FakePort();
  const app = buildApp({ liveSessionOwnership: port });
  t.after(() => app.close());
  const acquired = (await acquire(app)).json();
  const closed = await app.inject({
    method: "POST", url: "/api/v1/admin/live/close", headers: admin,
    payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof },
  });
  assert.equal(closed.statusCode, 200);

  const resume = await app.inject({
    method: "POST", url: "/api/v1/admin/live/resume", headers: admin,
    payload: { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof },
  });
  assert.equal(resume.statusCode, 409);
  assert.deepEqual(resume.json(), { error: "no_active_live" });
  assert.equal(port.active, null);
  assert.equal(port.terminated.length, 1);
});

test("resume validates strictly and refuses unauthenticated or unconfigured callers", async (t) => {
  const port = new FakePort();
  const app = buildApp({ liveSessionOwnership: port });
  t.after(() => app.close());
  const acquired = (await acquire(app)).json();
  const valid = { matchId: MATCH, sessionId: acquired.sessionId, clientId: "web-client-1", possessionProof: acquired.possessionProof };

  const extra = await app.inject({ method: "POST", url: "/api/v1/admin/live/resume", headers: admin, payload: { ...valid, ownerSubject: "admin-a" } });
  assert.equal(extra.statusCode, 400);
  const malformed = await app.inject({ method: "POST", url: "/api/v1/admin/live/resume", headers: admin, payload: { ...valid, sessionId: "not-a-uuid" } });
  assert.equal(malformed.statusCode, 400);
  const anonymous = await app.inject({ method: "POST", url: "/api/v1/admin/live/resume", payload: valid });
  assert.equal(anonymous.statusCode, 401);

  const unconfigured = createApp({ logger: false, pool: {} as Pool, liveSessionOwnership: port });
  const noVerifier = await unconfigured.inject({ method: "POST", url: "/api/v1/admin/live/resume", payload: valid });
  assert.equal(noVerifier.statusCode, 503);
  assert.deepEqual(noVerifier.json(), { error: "admin_auth_not_configured" });
  await unconfigured.close();
});

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
