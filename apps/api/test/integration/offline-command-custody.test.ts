import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool, type QueryResult } from "pg";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";
import type { ActiveLiveSession, TerminatedLiveSession } from "../../src/domain/live-session-ownership.js";
import { prepareOfflineCommand } from "../../src/domain/offline-command.js";
import { PostgresOfflineCommandCustodyPort } from "../../src/persistence/offline-command-postgres.js";
import { PostgresLiveSessionOwnershipPort } from "../../src/persistence/live-session-ownership-postgres.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

test("offline custody stores terminated-session commands durably, idempotently and without touching sport data", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "offline custody integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const matchId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `custody-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "Offline custody test"]);
    await pool.query(
      "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
      [matchId, seasonId, opponentId],
    );

    const rawProof = "integration-proof-value-0123456789abcdefghijkl";
    const session: ActiveLiveSession = {
      sessionId: randomUUID(),
      matchId,
      ownerSubject: "admin-custody",
      clientId: "ios-client-custody",
      possessionProofHash: createHash("sha256").update(rawProof, "utf8").digest("hex"),
      state: "active",
      startedAt: new Date().toISOString(),
    };
    const ownership = new PostgresLiveSessionOwnershipPort(pool);
    assert.equal((await ownership.acquireIfEmpty(session)).acquired, true);

    const custody = new PostgresOfflineCommandCustodyPort(pool);
    const prepared = prepareOfflineCommand({
      sessionId: session.sessionId,
      matchId,
      clientId: session.clientId,
      ownerSubject: session.ownerSubject,
      commandId: randomUUID(),
      kind: "match.event.goal",
      payload: { minute: 12 },
      enqueuedAt: "2026-11-19T12:10:00.000Z",
    });
    assert.equal(prepared.ok, true);
    if (!prepared.ok) return;
    const command = { ...prepared.command, possessionProofHash: session.possessionProofHash };

    // While the LIVE is active, offline replay must not be stored as if applied.
    assert.deepEqual(await custody.enqueue(command), { accepted: false, reason: "live_session_active" });
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands")).rowCount, 0);

    const terminated: TerminatedLiveSession = {
      ...session,
      state: "terminated",
      endedAt: new Date().toISOString(),
      endedBy: "admin-custody",
      termination: "owner",
      reason: null,
    };
    assert.equal((await ownership.terminateIfCurrent(session.sessionId, terminated)).terminated, true);

    // Concurrent identical retries must produce exactly one durable receipt.
    const [first, second] = await Promise.all([custody.enqueue(command), custody.enqueue(command)]);
    assert.equal(first.accepted, true);
    assert.equal(second.accepted, true);
    if (!first.accepted || !second.accepted) return;
    assert.equal(first.receipt.receiptId, second.receipt.receiptId);
    assert.equal(first.receipt.status, "acceptedForReconciliation");
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands WHERE session_id = $1", [session.sessionId])).rowCount, 1);
    assert.equal(
      (await pool.query("SELECT 1 FROM audit_events WHERE entity_type = 'live_offline_command' AND entity_id = $1", [first.receipt.receiptId])).rowCount,
      1,
    );

    // Same command ID, different content: refused, receipt unchanged.
    const changed = prepareOfflineCommand({ ...command, payload: { minute: 13 } });
    assert.equal(changed.ok, true);
    if (!changed.ok) return;
    assert.deepEqual(
      await custody.enqueue({ ...changed.command, possessionProofHash: session.possessionProofHash }),
      { accepted: false, reason: "command_conflict" },
    );
    // Wrong proof or another admin subject: refused without a row.
    assert.deepEqual(
      await custody.enqueue({ ...command, possessionProofHash: "f".repeat(64) }),
      { accepted: false, reason: "session_owner_mismatch" },
    );
    assert.deepEqual(
      await custody.enqueue({ ...command, ownerSubject: "admin-other" }),
      { accepted: false, reason: "session_owner_mismatch" },
    );

    const match = await pool.query<{ status: string; published_at: Date | null }>(
      "SELECT status, published_at FROM matches WHERE id = $1", [matchId]);
    assert.deepEqual(match.rows[0], { status: "scheduled", published_at: null });
    assert.equal((await pool.query("SELECT 1 FROM match_schedule_history WHERE match_id = $1", [matchId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM live_sessions WHERE state = 'active'")).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands")).rowCount, 1);
  } finally {
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("admin reconciliation inbox reads custody rows without exposing secrets or mutating sport data", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let anonymousVerifierApp: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "inbox integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const firstMatchId = randomUUID();
    const secondMatchId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `inbox-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "Inbox test"]);
    for (const matchId of [firstMatchId, secondMatchId]) {
      await pool.query(
        "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
        [matchId, seasonId, opponentId],
      );
    }

    const ownership = new PostgresLiveSessionOwnershipPort(pool);
    const custody = new PostgresOfflineCommandCustodyPort(pool);
    const receipts: Array<{ receiptId: string; matchId: string; rawProof: string; proofHash: string }> = [];

    // Each terminated session carries one command; only one LIVE may be active at a time.
    const enqueueFor = async (matchId: string, clientId: string, payload: unknown, rawProof: string) => {
      const proofHash = createHash("sha256").update(rawProof, "utf8").digest("hex");
      const session: ActiveLiveSession = {
        sessionId: randomUUID(),
        matchId,
        ownerSubject: "admin-inbox",
        clientId,
        possessionProofHash: proofHash,
        state: "active",
        startedAt: new Date().toISOString(),
      };
      assert.equal((await ownership.acquireIfEmpty(session)).acquired, true);
      const terminated: TerminatedLiveSession = {
        ...session,
        state: "terminated",
        endedAt: new Date().toISOString(),
        endedBy: "admin-inbox",
        termination: "owner",
        reason: null,
      };
      assert.equal((await ownership.terminateIfCurrent(session.sessionId, terminated)).terminated, true);
      const prepared = prepareOfflineCommand({
        sessionId: session.sessionId,
        matchId,
        clientId,
        ownerSubject: session.ownerSubject,
        commandId: randomUUID(),
        kind: "match.event.goal",
        payload,
        enqueuedAt: "2026-11-19T12:10:00.000Z",
      });
      assert.equal(prepared.ok, true);
      if (!prepared.ok) throw new Error("unreachable");
      const result = await custody.enqueue({ ...prepared.command, possessionProofHash: proofHash });
      assert.equal(result.accepted, true);
      if (!result.accepted) throw new Error("unreachable");
      const receipt = { receiptId: result.receipt.receiptId, matchId, rawProof, proofHash };
      receipts.push(receipt);
      return { result, receipt, command: { ...prepared.command, possessionProofHash: proofHash } };
    };

    const first = await enqueueFor(firstMatchId, "ios-client-1", { minute: 12, note: "goal" }, "first-raw-proof-0123456789abcdefghijkl");
    const second = await enqueueFor(firstMatchId, "ios-client-1", {
      minute: 30,
      possessionProof: "leaked-proof-value",
      authorization: "Bearer secret-value",
      nested: { accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl", keep: true },
    }, "second-raw-proof-0123456789abcdefghijkl");
    const third = await enqueueFor(secondMatchId, "ios-client-2", { minute: 45, reason: "card" }, "third-raw-proof-0123456789abcdefghijkl");

    // Deterministic ordering in this disposable schema: oldest timestamp (10:00) goes to
    // `first`, then 11:00 to `second`, then 12:00 to `third`, so the route's real
    // `ORDER BY received_at DESC` must return [third, second, first].
    const stamp = ["2026-11-19T10:00:00.000Z", "2026-11-19T11:00:00.000Z", "2026-11-19T12:00:00.000Z"];
    const ordered = [first, second, third];
    for (const [index, item] of ordered.entries()) {
      await pool.query("UPDATE live_offline_commands SET received_at = $2 WHERE id = $1", [item.receipt.receiptId, stamp[index]]);
    }

    // A retried command never takes a second receipt.
    const retried = await custody.enqueue(first.command);
    assert.equal(retried.accepted, true);
    if (retried.accepted) assert.equal(retried.receipt.receiptId, first.receipt.receiptId);
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands")).rowCount, 3);

    app = createApp({
      logger: false,
      pool,
      verifyAdminToken: async (header) => {
        if (header === "Bearer inbox-admin") return { subject: "admin-inbox" };
        if (header === "Bearer forbidden-admin") throw new DomainError(403, "admin_role_required");
        throw new DomainError(401, "authentication_required");
      },
    });

    const unauthenticated = await app.inject({ method: "GET", url: "/api/v1/admin/live/offline-commands" });
    assert.equal(unauthenticated.statusCode, 401);
    const forbidden = await app.inject({
      method: "GET",
      url: "/api/v1/admin/live/offline-commands",
      headers: { authorization: "Bearer forbidden-admin" },
    });
    assert.equal(forbidden.statusCode, 403);

    anonymousVerifierApp = createApp({ logger: false, pool });
    const noVerifier = await anonymousVerifierApp.inject({
      method: "GET",
      url: "/api/v1/admin/live/offline-commands",
      headers: { authorization: "Bearer inbox-admin" },
    });
    assert.equal(noVerifier.statusCode, 503);
    assert.deepEqual(noVerifier.json(), { error: "admin_auth_not_configured" });
    await anonymousVerifierApp.close();
    anonymousVerifierApp = undefined;

    const headers = { authorization: "Bearer inbox-admin" };
    const paged = await app.inject({ method: "GET", url: "/api/v1/admin/live/offline-commands?limit=2", headers });
    assert.equal(paged.statusCode, 200);
    const firstPage = paged.json<{ items: Array<{ receiptId: string; status: string }>; nextOffset: number | null }>();
    assert.deepEqual(firstPage.items.map((item) => item.receiptId), [third.receipt.receiptId, second.receipt.receiptId]);
    assert.equal(firstPage.nextOffset, 2);
    assert.ok(firstPage.items.every((item) => item.status === "acceptedForReconciliation"));
    assert.equal(paged.payload.includes("payload"), false);
    assert.equal(paged.payload.includes("possessionProof"), false);
    assert.equal(paged.payload.includes("proofHash"), false);
    assert.equal(paged.payload.includes("ownerSubject"), false);
    for (const { rawProof, proofHash } of receipts) {
      assert.equal(paged.payload.includes(rawProof), false);
      assert.equal(paged.payload.includes(proofHash), false);
    }

    const secondPage = await app.inject({ method: "GET", url: "/api/v1/admin/live/offline-commands?limit=2&offset=2", headers });
    assert.equal(secondPage.statusCode, 200);
    const rest = secondPage.json<{ items: Array<{ receiptId: string }>; nextOffset: number | null }>();
    assert.deepEqual(rest.items.map((item) => item.receiptId), [first.receipt.receiptId]);
    assert.equal(rest.nextOffset, null);

    const filtered = await app.inject({
      method: "GET",
      url: `/api/v1/admin/live/offline-commands?matchId=${firstMatchId}`,
      headers,
    });
    assert.equal(filtered.statusCode, 200);
    assert.deepEqual(
      filtered.json<{ items: Array<{ receiptId: string; matchId: string }> }>().items.map((item) => item.receiptId),
      [second.receipt.receiptId, first.receipt.receiptId],
    );
    assert.ok(filtered.json<{ items: Array<{ matchId: string }> }>().items.every((item) => item.matchId === firstMatchId));

    const unknownQuery = await app.inject({ method: "GET", url: "/api/v1/admin/live/offline-commands?unknown=1", headers });
    assert.equal(unknownQuery.statusCode, 400);

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/admin/live/offline-commands/${second.receipt.receiptId}`,
      headers,
    });
    assert.equal(detail.statusCode, 200);
    const body = detail.json<{ payload: Record<string, unknown>; status: string }>();
    assert.equal(body.status, "acceptedForReconciliation");
    assert.deepEqual(body.payload, { minute: 30, nested: { keep: true } });
    for (const { rawProof, proofHash } of receipts) {
      assert.equal(detail.payload.includes(rawProof), false);
      assert.equal(detail.payload.includes(proofHash), false);
    }

    const missingDetail = await app.inject({
      method: "GET",
      url: `/api/v1/admin/live/offline-commands/${randomUUID()}`,
      headers,
    });
    assert.equal(missingDetail.statusCode, 404);

    // The inbox is read-only: neither custody rows nor sport data received new state.
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands")).rowCount, 3);
    for (const matchId of [firstMatchId, secondMatchId]) {
      const storedMatch: QueryResult<{ status: string; published_at: Date | null }> = await pool.query(
        "SELECT status, published_at FROM matches WHERE id = $1", [matchId]);
      assert.deepEqual(storedMatch.rows[0], { status: "scheduled", published_at: null });
      assert.equal((await pool.query("SELECT 1 FROM match_schedule_history WHERE match_id = $1", [matchId])).rowCount, 0);
    }
    assert.equal((await pool.query("SELECT 1 FROM live_sessions WHERE state = 'active'")).rowCount, 0);
  } finally {
    await app?.close();
    await anonymousVerifierApp?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
