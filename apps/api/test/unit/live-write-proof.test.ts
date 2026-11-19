import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { createApp } from "../../src/app.js";
import { readLiveWriteProof } from "../../src/platform/live-write-proof.js";
import { DomainError } from "../../src/platform/errors.js";

const MATCH = "22222222-2222-4222-8222-222222222222";
const SESSION = "11111111-1111-4111-8111-111111111111";
const RAW_PROOF = "A".repeat(43);
const HASH = createHash("sha256").update(RAW_PROOF).digest("hex");

const baseHeaders = {
  "x-live-session-id": SESSION,
  "x-live-client-id": "web-client-1",
  "x-live-possession-proof": RAW_PROOF,
};

test("LIVE write proof binds trusted subject, path match, client and SHA-256 without exposing raw proof", () => {
  const parsed = readLiveWriteProof(baseHeaders, "oidc-admin-subject", MATCH);
  assert.deepEqual(parsed, {
    sessionId: SESSION, matchId: MATCH, ownerSubject: "oidc-admin-subject",
    clientId: "web-client-1", possessionProofHash: HASH,
  });
  assert.equal(JSON.stringify(parsed).includes(RAW_PROOF), false);
  assert.equal(readLiveWriteProof({}, "oidc-admin-subject", MATCH), null);
});

test("partial, repeated/invalidly-shaped proof headers fail with a generic 400", () => {
  for (const headers of [
    { "x-live-session-id": SESSION },
    { ...baseHeaders, "x-live-possession-proof": `${RAW_PROOF}!` },
    { ...baseHeaders, "x-live-session-id": [SESSION, SESSION] },
    { ...baseHeaders, "x-live-client-id": "contains spaces" },
  ]) {
    assert.throws(() => readLiveWriteProof(headers, "oidc-admin-subject", MATCH),
      (error: unknown) => error instanceof DomainError && error.statusCode === 400 && error.code === "live_session_proof_invalid");
  }
});

class FenceClient {
  calls: string[] = [];
  async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
    this.calls.push(sql);
    const rows = sql.includes("FROM live_sessions WHERE state = 'active'")
      ? [{ id: SESSION, match_id: MATCH, owner_subject: "oidc-admin-subject", client_id: "web-client-1", possession_proof_hash: HASH }]
      : [];
    return { rows: rows as unknown as T[], rowCount: rows.length, command: "SELECT", oid: 0, fields: [] };
  }
  release(): void {}
}

function appWith(client: FenceClient) {
  const pool = { connect: async () => client as unknown as PoolClient } as unknown as Pool;
  return createApp({ logger: false, pool, verifyAdminToken: async (header) => {
    if (header !== "Bearer trusted-admin") throw new DomainError(401, "authentication_required");
    return { subject: "oidc-admin-subject" };
  } });
}

test("existing admin sport route denies same OIDC admin without proof before any match write", async (t) => {
  const client = new FenceClient();
  const app = appWith(client);
  t.after(() => app.close());
  const response = await app.inject({
    method: "PATCH", url: `/api/v1/admin/matches/${MATCH}/schedule`,
    headers: { authorization: "Bearer trusted-admin" }, payload: { scheduledAt: "2026-11-20T10:00:00.000Z" },
  });
  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.json(), { error: "live_session_owner_required" });
  assert.equal(client.calls.some((sql) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql)), false);
  assert.ok(client.calls.some((sql) => sql === "ROLLBACK"));
});

test("existing admin sport route accepts only a fully matching proof tuple before continuing", async (t) => {
  const client = new FenceClient();
  const app = appWith(client);
  t.after(() => app.close());
  const response = await app.inject({
    method: "PATCH", url: `/api/v1/admin/matches/${MATCH}/schedule`,
    headers: { authorization: "Bearer trusted-admin", ...baseHeaders },
    payload: { scheduledAt: "2026-11-20T10:00:00.000Z" },
  });
  // The fake has no match row; reaching that lookup proves the transactional
  // ownership fence accepted the proof without performing any mutation.
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), { error: "match_not_found" });
  assert.ok(client.calls.some((sql) => sql.includes("FROM matches WHERE id = $1 FOR UPDATE")));
  assert.equal(client.calls.some((sql) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql)), false);
  assert.equal(response.body.includes(RAW_PROOF), false);
});

test("spoofed proof fields are never accepted from sport request JSON", async (t) => {
  const client = new FenceClient();
  const app = appWith(client);
  t.after(() => app.close());
  const response = await app.inject({
    method: "PATCH", url: `/api/v1/admin/matches/${MATCH}/schedule`,
    headers: { authorization: "Bearer trusted-admin" },
    payload: { scheduledAt: "2026-11-20T10:00:00.000Z", ownerSubject: "attacker", possessionProofHash: HASH },
  });
  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.json(), { error: "live_session_owner_required" });
  assert.equal(client.calls.some((sql) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql)), false);
});
