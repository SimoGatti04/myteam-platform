import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import type { OfflineCommandInboxDetail, OfflineCommandInboxPage } from "@myteam/contracts";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";
import type { PlatformService } from "../../src/platform/service.js";
import type {
  OfflineCommandCustodyCommand,
  OfflineCommandCustodyPort,
  OfflineCustodyResult,
  OfflineCommandInboxFilter,
  OfflineCommandResolutionCommand,
  OfflineCommandResolutionResult,
} from "../../src/persistence/offline-command-postgres.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const MATCH = "22222222-2222-4222-8222-222222222222";
const COMMAND = "33333333-3333-4333-8333-333333333333";
const RECEIPT = "99999999-9999-4999-8999-999999999999";
const EVENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RAW_PROOF = "Z".repeat(43);

type CreateMatchEvent = PlatformService["createMatchEvent"];

class FakePlatform implements Pick<PlatformService, "createMatchEvent"> {
  calls: Parameters<CreateMatchEvent>[] = [];
  error: Error | null = null;
  next: Awaited<ReturnType<CreateMatchEvent>> = {
    event: {
      id: EVENT,
      matchId: MATCH,
      kind: "goal",
      side: "team",
      creditedSide: "team",
      subtype: null,
      period: 1,
      periodIndex: 1,
      minute: 12,
      player: null,
      assist: null,
      subject: null,
      scorerSubject: null,
      assistSubject: null,
      outSubject: null,
      inSubject: null,
    },
    created: true,
    createdAt: "2026-11-19T12:30:00.000Z",
    score: null,
  };

  async createMatchEvent(...args: Parameters<CreateMatchEvent>): ReturnType<CreateMatchEvent> {
    this.calls.push(args);
    if (this.error) throw this.error;
    return this.next;
  }
}

class FakeCustody implements OfflineCommandCustodyPort {
  received: OfflineCommandCustodyCommand[] = [];
  listCalls: OfflineCommandInboxFilter[] = [];
  listResult: OfflineCommandInboxPage = { items: [], nextOffset: null };
  detailCalls: string[] = [];
  detailResult: OfflineCommandInboxDetail | null = null;
  resolveCalls: OfflineCommandResolutionCommand[] = [];
  resolveResult: OfflineCommandResolutionResult = {
    resolved: true,
    resolution: {
      receiptId: "99999999-9999-4999-8999-999999999999",
      resolution: "archived",
      resolvedAt: "2026-11-19T12:30:00.000Z",
      appliedEventId: null,
    },
  };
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

  async listInbox(filter: OfflineCommandInboxFilter): Promise<OfflineCommandInboxPage> {
    this.listCalls.push(filter);
    return this.listResult;
  }

  async getInboxDetail(receiptId: string): Promise<OfflineCommandInboxDetail | null> {
    this.detailCalls.push(receiptId);
    return this.detailResult;
  }

  async resolve(command: OfflineCommandResolutionCommand): Promise<OfflineCommandResolutionResult> {
    this.resolveCalls.push(command);
    return this.resolveResult;
  }
}

const verifyAdminToken = async (header: string | undefined) => {
  if (header === "Bearer admin-a") return { subject: "admin-a" };
  if (header === "Bearer admin-b") return { subject: "admin-b" };
  if (header === "Bearer forbidden") throw new DomainError(403, "admin_role_required");
  throw new DomainError(401, "authentication_required");
};

function buildApp(custody: FakeCustody, extra: { verifier?: boolean; platform?: FakePlatform } = {}) {
  return createApp({
    logger: false,
    pool: {} as Pool,
    offlineCommandCustody: custody,
    ...(extra.platform === undefined ? {} : { offlineCommandPlatform: extra.platform }),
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


test("admin inbox list is authenticated, bounded, and excludes payload and private fields", async (t) => {
  const custody = new FakeCustody();
  custody.listResult = {
    items: [{
      receiptId: "99999999-9999-4999-8999-999999999999",
      commandId: COMMAND,
      sessionId: SESSION,
      matchId: MATCH,
      clientId: "ios-client-1",
      kind: "match.event.goal",
      enqueuedAt: null,
      receivedAt: "2026-11-19T12:20:00.000Z",
      status: "acceptedForReconciliation",
    }],
    nextOffset: 25,
  };
  const app = buildApp(custody);
  t.after(() => app.close());

  const anonymous = await app.inject({ method: "GET", url: "/api/v1/admin/live/offline-commands" });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(custody.listCalls.length, 0);
  const forbidden = await app.inject({
    method: "GET",
    url: "/api/v1/admin/live/offline-commands",
    headers: { authorization: "Bearer forbidden" },
  });
  assert.equal(forbidden.statusCode, 403);
  const unavailableApp = buildApp(custody, { verifier: false });
  const unavailable = await unavailableApp.inject({ method: "GET", url: "/api/v1/admin/live/offline-commands" });
  assert.equal(unavailable.statusCode, 503);
  await unavailableApp.close();
  assert.equal(custody.listCalls.length, 0);

  const response = await app.inject({
    method: "GET",
    url: `/api/v1/admin/live/offline-commands?matchId=${MATCH}&limit=25&offset=0`,
    headers: { authorization: "Bearer admin-a" },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(custody.listCalls, [{ matchId: MATCH, limit: 25, offset: 0 }]);
  assert.deepEqual(response.json(), custody.listResult);
  assert.equal(JSON.stringify(response.json()).includes("payload"), false);
  assert.equal(JSON.stringify(response.json()).includes("proof"), false);
  assert.equal(JSON.stringify(response.json()).includes("ownerSubject"), false);
});

test("admin inbox rejects malformed and unknown query parameters before reading", async (t) => {
  const custody = new FakeCustody();
  const app = buildApp(custody);
  t.after(() => app.close());
  const invalidUrls = [
    "/api/v1/admin/live/offline-commands?extra=1",
    "/api/v1/admin/live/offline-commands?matchId=not-a-uuid",
    "/api/v1/admin/live/offline-commands?limit=101",
    "/api/v1/admin/live/offline-commands?offset=-1",
  ];
  for (const url of invalidUrls) {
    const response = await app.inject({ method: "GET", url, headers: { authorization: "Bearer admin-a" } });
    assert.equal(response.statusCode, 400, url);
  }
  assert.equal(custody.listCalls.length, 0);
});

test("admin inbox detail is on-demand and redacts sensitive payload fields", async (t) => {
  const custody = new FakeCustody();
  custody.detailResult = {
    receiptId: "99999999-9999-4999-8999-999999999999",
    commandId: COMMAND,
    sessionId: SESSION,
    matchId: MATCH,
    clientId: "ios-client-1",
    kind: "match.event.goal",
    enqueuedAt: null,
    receivedAt: "2026-11-19T12:20:00.000Z",
    status: "acceptedForReconciliation",
    payload: {
      event: { type: "goal", proof: RAW_PROOF },
      authorization: "Bearer private-value",
      accessToken: "eyJhbGci.eyJzdWIi.signature",
      useful: [1, 2],
    },
  };
  const app = buildApp(custody);
  t.after(() => app.close());
  const response = await app.inject({
    method: "GET",
    url: "/api/v1/admin/live/offline-commands/99999999-9999-4999-8999-999999999999",
    headers: { authorization: "Bearer admin-a" },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(custody.detailCalls, ["99999999-9999-4999-8999-999999999999"]);
  assert.deepEqual(response.json().payload, { event: { type: "goal" }, useful: [1, 2] });
  assert.equal(JSON.stringify(response.json()).includes(RAW_PROOF), false);
  assert.equal(JSON.stringify(response.json()).includes("private-value"), false);
  assert.equal(JSON.stringify(response.json()).includes("signature"), false);
  assert.equal(response.json().status, "acceptedForReconciliation");
});

test("admin inbox detail validates receipt IDs, rejects query extras, and returns 404 when absent", async (t) => {
  const custody = new FakeCustody();
  const app = buildApp(custody);
  t.after(() => app.close());
  for (const url of [
    "/api/v1/admin/live/offline-commands/not-a-uuid",
    "/api/v1/admin/live/offline-commands/99999999-9999-4999-8999-999999999999?unexpected=yes",
  ]) {
    const response = await app.inject({ method: "GET", url, headers: { authorization: "Bearer admin-a" } });
    assert.equal(response.statusCode, 400, url);
  }
  const missing = await app.inject({
    method: "GET",
    url: "/api/v1/admin/live/offline-commands/99999999-9999-4999-8999-999999999999",
    headers: { authorization: "Bearer admin-a" },
  });
  assert.equal(missing.statusCode, 404);
});

test("admin inbox returns an empty page with safe defaults when no receipts exist", async (t) => {
  const custody = new FakeCustody();
  const app = buildApp(custody);
  t.after(() => app.close());
  const response = await app.inject({
    method: "GET",
    url: "/api/v1/admin/live/offline-commands",
    headers: { authorization: "Bearer admin-a" },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(custody.listCalls, [{ limit: 50, offset: 0 }]);
  assert.deepEqual(response.json(), { items: [], nextOffset: null });
});

test("archived reconciliation records one motivated terminal decision without touching sport data", async (t) => {
  const custody = new FakeCustody();
  custody.detailResult = {
    receiptId: RECEIPT,
    commandId: COMMAND,
    sessionId: SESSION,
    matchId: MATCH,
    clientId: "ios-client-1",
    kind: "match.event",
    enqueuedAt: null,
    receivedAt: "2026-11-19T12:20:00.000Z",
    status: "acceptedForReconciliation",
    payload: { kind: "goal", creditedSide: "team" },
  };
  const platform = new FakePlatform();
  const app = buildApp(custody, { platform });
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: `/api/v1/admin/live/offline-commands/${RECEIPT}/resolution`,
    headers: { authorization: "Bearer admin-a" },
    payload: { resolution: "archived", reason: "Doppione già inserito dall'arbitro" },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), custody.resolveResult.resolved ? custody.resolveResult.resolution : null);
  assert.deepEqual(custody.resolveCalls, [{
    receiptId: RECEIPT,
    resolution: "archived",
    reason: "Doppione già inserito dall'arbitro",
    actorSubject: "admin-a",
    appliedEventId: null,
  }]);
  assert.equal(platform.calls.length, 0);
});

test("applied reconciliation materializes one match event with the original command ID", async (t) => {
  const custody = new FakeCustody();
  custody.detailResult = {
    receiptId: RECEIPT,
    commandId: COMMAND,
    sessionId: SESSION,
    matchId: MATCH,
    clientId: "ios-client-1",
    kind: "match.event",
    enqueuedAt: null,
    receivedAt: "2026-11-19T12:20:00.000Z",
    status: "acceptedForReconciliation",
    payload: {
      kind: "goal",
      creditedSide: "team",
      periodIndex: 1,
      minute: 12,
      scorerSubjectId: "44444444-4444-4444-8444-444444444444",
    },
  };
  custody.resolveResult = {
    resolved: true,
    resolution: {
      receiptId: RECEIPT,
      resolution: "applied",
      resolvedAt: "2026-11-19T12:30:00.000Z",
      appliedEventId: EVENT,
    },
  };
  const platform = new FakePlatform();
  const app = buildApp(custody, { platform });
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: `/api/v1/admin/live/offline-commands/${RECEIPT}/resolution`,
    headers: { authorization: "Bearer admin-a" },
    payload: { resolution: "applied", reason: "Verificato sul referto cartaceo" },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), custody.resolveResult.resolved ? custody.resolveResult.resolution : null);
  assert.equal(platform.calls.length, 1);
  const [matchId, input, actor, proof, sourceKind] = platform.calls[0]!;
  assert.equal(matchId, MATCH);
  assert.deepEqual(input, {
    kind: "goal",
    creditedSide: "team",
    periodIndex: 1,
    minute: 12,
    scorerSubjectId: "44444444-4444-4444-8444-444444444444",
    clientEventId: COMMAND,
  });
  assert.deepEqual(actor, { subject: "admin-a" });
  assert.equal(proof, null);
  assert.equal(sourceKind, "admin_entry");
  assert.deepEqual(custody.resolveCalls, [{
    receiptId: RECEIPT,
    resolution: "applied",
    reason: "Verificato sul referto cartaceo",
    actorSubject: "admin-a",
    appliedEventId: EVENT,
  }]);
});

test("reconciliation fails closed for missing, unsupported, active-LIVE and already-resolved receipts", async (t) => {
  const cases: Array<{
    label: string;
    configure: (custody: FakeCustody, platform: FakePlatform) => void;
    body: { resolution: "applied" | "archived"; reason: string };
    status: number;
  }> = [
    {
      label: "missing",
      configure: () => undefined,
      body: { resolution: "archived", reason: "Non applicabile" },
      status: 404,
    },
    {
      label: "unsupported kind",
      configure: (custody) => {
        custody.detailResult = {
          receiptId: RECEIPT,
          commandId: COMMAND,
          sessionId: SESSION,
          matchId: MATCH,
          clientId: "ios-client-1",
          kind: "match.substitution",
          enqueuedAt: null,
          receivedAt: "2026-11-19T12:20:00.000Z",
          status: "acceptedForReconciliation",
          payload: { outSubjectId: "44444444-4444-4444-8444-444444444444" },
        };
      },
      body: { resolution: "applied", reason: "Applica" },
      status: 422,
    },
    {
      label: "already resolved",
      configure: (custody) => {
        custody.detailResult = {
          receiptId: RECEIPT,
          commandId: COMMAND,
          sessionId: SESSION,
          matchId: MATCH,
          clientId: "ios-client-1",
          kind: "match.event",
          enqueuedAt: null,
          receivedAt: "2026-11-19T12:20:00.000Z",
          status: "acceptedForReconciliation",
          payload: { kind: "goal", creditedSide: "team" },
        };
        custody.resolveResult = { resolved: false, reason: "already_resolved" };
      },
      body: { resolution: "archived", reason: "Già deciso" },
      status: 409,
    },
    {
      label: "active LIVE",
      configure: (custody, platform) => {
        custody.detailResult = {
          receiptId: RECEIPT,
          commandId: COMMAND,
          sessionId: SESSION,
          matchId: MATCH,
          clientId: "ios-client-1",
          kind: "match.event",
          enqueuedAt: null,
          receivedAt: "2026-11-19T12:20:00.000Z",
          status: "acceptedForReconciliation",
          payload: { kind: "goal", creditedSide: "team" },
        };
        platform.error = new DomainError(409, "live_session_owner_required");
      },
      body: { resolution: "applied", reason: "Applica" },
      status: 409,
    },
  ];

  for (const item of cases) {
    const custody = new FakeCustody();
    custody.detailResult = null;
    const platform = new FakePlatform();
    item.configure(custody, platform);
    const app = buildApp(custody, { platform });
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/admin/live/offline-commands/${RECEIPT}/resolution`,
      headers: { authorization: "Bearer admin-a" },
      payload: item.body,
    });
    await app.close();
    assert.equal(response.statusCode, item.status, item.label);
    assert.equal(custody.resolveCalls.length, item.label === "already resolved" ? 1 : 0, item.label);
  }
});

test("reconciliation rejects malformed payloads and unknown request fields before applying", async (t) => {
  const custody = new FakeCustody();
  custody.detailResult = {
    receiptId: RECEIPT,
    commandId: COMMAND,
    sessionId: SESSION,
    matchId: MATCH,
    clientId: "ios-client-1",
    kind: "match.event",
    enqueuedAt: null,
    receivedAt: "2026-11-19T12:20:00.000Z",
    status: "acceptedForReconciliation",
    payload: { kind: "goal", creditedSide: "team", unexpected: true },
  };
  const platform = new FakePlatform();
  const app = buildApp(custody, { platform });
  t.after(() => app.close());

  const invalidBodies: Array<[Record<string, unknown>, number]> = [
    [{ resolution: "applied", reason: "Applica" }, 422],
    [{ resolution: "archived", reason: "Archivia", actorSubject: "forged" }, 400],
  ];
  for (const [body, status] of invalidBodies) {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/admin/live/offline-commands/${RECEIPT}/resolution`,
      headers: { authorization: "Bearer admin-a" },
      payload: body,
    });
    assert.equal(response.statusCode, status);
  }
  assert.equal(platform.calls.length, 0);
  assert.deepEqual(custody.resolveCalls, []);
});
