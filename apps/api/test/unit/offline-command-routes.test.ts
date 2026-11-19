import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";
import type {
  OfflineCommandCustodyCommand,
  OfflineCommandCustodyPort,
  OfflineCustodyResult,
} from "../../src/persistence/offline-command-postgres.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const MATCH = "22222222-2222-4222-8222-222222222222";
const COMMAND = "33333333-3333-4333-8333-333333333333";
const RAW_PROOF = "Z".repeat(43);

class FakeCustody implements OfflineCommandCustodyPort {
  received: OfflineCommandCustodyCommand[] = [];
  next: OfflineCustodyResult = {
    accepted: true,
    receipt: {
      receiptId: "99999999-9999-4999-8999-999999999999",
      commandId: COMMAND,
      sessionId: SESSION,
      matchId: MATCH,
      clientId: "ios-client-1",
      kind: "match.event.goal",
      status: "acceptedForReconciliation",
      receivedAt: "2026-11-19T12:20:00.000Z",
    },
  };

  async enqueue(command: OfflineCommandCustodyCommand): Promise<OfflineCustodyResult> {
    this.received.push(command);
    return this.next;
  }
}

const verifyAdminToken = async (header: string | undefined) => {
  if (header === "Bearer admin-a") return { subject: "admin-a" };
  if (header === "Bearer admin-b") return { subject: "admin-b" };
  throw new DomainError(401, "authentication_required");
};

function buildApp(custody: FakeCustody, extra: { verifier?: boolean } = {}) {
  return createApp({
    logger: false,
    pool: {} as Pool,
    offlineCommandCustody: custody,
    ...(extra.verifier === false ? {} : { verifyAdminToken }),
  });
}

const payload = {
  sessionId: SESSION,
  matchId: MATCH,
  clientId: "ios-client-1",
  possessionProof: RAW_PROOF,
  commandId: COMMAND,
  kind: "match.event.goal",
  payload: { minute: 12, playerId: "44444444-4444-4444-8444-444444444444" },
  enqueuedAt: "2026-11-19T12:10:00.000Z",
};

test("custody returns a durable receipt with the verifier-derived owner and no proof material", async (t) => {
  const custody = new FakeCustody();
  const app = buildApp(custody);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/admin/live/offline-commands",
    headers: { authorization: "Bearer admin-a" },
    payload,
  });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), custody.next.accepted ? custody.next.receipt : null);
  assert.equal(response.body.includes(RAW_PROOF), false);
  assert.equal(response.body.includes(createHash("sha256").update(RAW_PROOF).digest("hex")), false);
  assert.equal(custody.received.length, 1);
  assert.equal(custody.received[0]?.ownerSubject, "admin-a");
  assert.match(custody.received[0]?.possessionProofHash ?? "", /^[0-9a-f]{64}$/);
});

test("custody rejections map to stable typed statuses without leaking proof", async (t) => {
  const cases: Array<[OfflineCustodyResult, number, string]> = [
    [{ accepted: false, reason: "session_owner_mismatch" }, 403, "session_owner_mismatch"],
    [{ accepted: false, reason: "session_not_found" }, 404, "session_not_found"],
    [{ accepted: false, reason: "live_session_active" }, 409, "live_session_active"],
    [{ accepted: false, reason: "command_conflict" }, 409, "command_conflict"],
  ];
  for (const [next, status, code] of cases) {
    const custody = new FakeCustody();
    custody.next = next;
    const app = buildApp(custody);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/offline-commands",
      headers: { authorization: "Bearer admin-a" },
      payload,
    });
    await app.close();
    assert.equal(response.statusCode, status, code);
    assert.deepEqual(response.json(), { error: code });
    assert.equal(response.body.includes(RAW_PROOF), false);
  }
});

test("client JSON cannot set owner, admin flags or server provenance", async (t) => {
  const custody = new FakeCustody();
  const app = buildApp(custody);
  t.after(() => app.close());
  for (const forged of [{ ownerSubject: "admin-a" }, { actorSubject: "admin-a" }, { audit: true }]) {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/offline-commands",
      headers: { authorization: "Bearer admin-b" },
      payload: { ...payload, ...forged },
    });
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: "request_validation_failed" });
  }
  assert.equal(custody.received.length, 0);
});

test("invalid commands are rejected before custody: kind, size, UUIDs and enqueue time", async (t) => {
  const custody = new FakeCustody();
  const app = buildApp(custody);
  t.after(() => app.close());
  const invalid = [
    { ...payload, kind: "not a slug" },
    { ...payload, commandId: "not-a-uuid" },
    { ...payload, possessionProof: "" },
    { ...payload, enqueuedAt: "yesterday-ish" },
    { ...payload, payload: "x".repeat(8193) },
  ];
  for (const body of invalid) {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/offline-commands",
      headers: { authorization: "Bearer admin-a" },
      payload: body,
    });
    assert.equal(response.statusCode, 400);
  }
  assert.equal(custody.received.length, 0);
});

test("custody requires the backend admin verifier", async (t) => {
  const custody = new FakeCustody();
  const withVerifier = buildApp(custody);
  t.after(() => withVerifier.close());
  const anonymous = await withVerifier.inject({ method: "POST", url: "/api/v1/admin/live/offline-commands", payload });
  assert.equal(anonymous.statusCode, 401);

  const withoutVerifier = buildApp(custody, { verifier: false });
  const unavailable = await withoutVerifier.inject({
    method: "POST",
    url: "/api/v1/admin/live/offline-commands",
    headers: { authorization: "Bearer admin-a" },
    payload,
  });
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { error: "admin_auth_not_configured" });
  await withoutVerifier.close();
  assert.equal(custody.received.length, 0);
});
