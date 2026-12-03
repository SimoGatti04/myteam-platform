import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { PostgresOfflineCommandCustodyPort } from "../../src/persistence/offline-command-postgres.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const MATCH = "22222222-2222-4222-8222-222222222222";
const COMMAND = "33333333-3333-4333-8333-333333333333";
const RECEIPT = "99999999-9999-4999-8999-999999999999";
const HASH = "c".repeat(64);

const command = {
  sessionId: SESSION,
  matchId: MATCH,
  clientId: "ios-client-1",
  ownerSubject: "admin-a",
  possessionProofHash: "a".repeat(64),
  commandId: COMMAND,
  kind: "match.event.goal",
  payload: { minute: 12 },
  enqueuedAt: "2026-11-19T12:10:00.000Z",
  contentHash: HASH,
};

interface Call { sql: string; values?: unknown[] }

class FakeClient {
  calls: Call[] = [];
  failAudit = false;
  constructor(private readonly replies: (sql: string, values?: unknown[]) => { rows: QueryResultRow[]; rowCount: number }) {}

  async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
    this.calls.push(values === undefined ? { sql } : { sql, values });
    if (this.failAudit && sql.includes("INSERT INTO audit_events")) throw new Error("audit unavailable");
    return this.replies(sql, values) as QueryResult<T>;
  }

  release(): void {}
}

function fakePool(client: FakeClient): Pool {
  return { connect: async () => client as unknown as PoolClient } as unknown as Pool;
}

function sessionRow(state: "active" | "terminated") {
  return {
    id: SESSION,
    match_id: MATCH,
    owner_subject: "admin-a",
    client_id: "ios-client-1",
    possession_proof_hash: "a".repeat(64),
    state,
  };
}

function replyFor(options: {
  state?: "active" | "terminated";
  insert?: { rows: QueryResultRow[]; rowCount: number };
  existingHash?: string;
}) {
  return (sql: string) => {
    if (sql.includes("FROM live_sessions WHERE id")) return { rows: [sessionRow(options.state ?? "terminated")], rowCount: 1 };
    if (sql.startsWith("INSERT INTO live_offline_commands")) {
      return options.insert ?? { rows: [{ id: RECEIPT, received_at: new Date("2026-11-19T12:20:00.000Z") }], rowCount: 1 };
    }
    if (sql.includes("FROM live_offline_commands WHERE session_id")) {
      return {
        rows: options.existingHash === undefined ? [] : [{
          id: RECEIPT, command_id: COMMAND, session_id: SESSION, match_id: MATCH, client_id: "ios-client-1",
          kind: "match.event.goal", content_hash: options.existingHash, received_at: new Date("2026-11-19T12:20:00.000Z"),
        }],
        rowCount: options.existingHash === undefined ? 0 : 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };
}

test("custody commits command, audit and receipt together under the global LIVE lock", async () => {
  const client = new FakeClient(replyFor({}));
  const result = await new PostgresOfflineCommandCustodyPort(fakePool(client)).enqueue(command);

  assert.equal(result.accepted, true);
  if (!result.accepted) return;
  assert.deepEqual(result.receipt, {
    receiptId: RECEIPT,
    commandId: COMMAND,
    sessionId: SESSION,
    matchId: MATCH,
    clientId: "ios-client-1",
    kind: "match.event.goal",
    status: "acceptedForReconciliation",
    receivedAt: "2026-11-19T12:20:00.000Z",
  });
  assert.equal(client.calls[0]?.sql, "BEGIN");
  assert.match(client.calls[1]!.sql, /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/);
  assert.equal(client.calls[1]?.values?.[0], "myteam-platform:live-session:global");
  assert.equal(client.calls.at(-1)?.sql, "COMMIT");
  assert.equal(client.calls.filter(({ sql }) => sql === "COMMIT").length, 1);
  assert.equal(client.calls.filter(({ sql }) => sql.includes("INSERT INTO audit_events")).length, 1);
  // Custody must never touch sporting tables.
  assert.equal(client.calls.some(({ sql }) => /UPDATE |INSERT INTO (matches|match_|results|events)/i.test(sql)), false);
  const auditValues = client.calls.find(({ sql }) => sql.includes("INSERT INTO audit_events"))!.values!;
  assert.equal(auditValues[2], "admin-a");
  assert.equal(String(auditValues[3]).includes(HASH), true);
  assert.equal(String(auditValues[3]).includes("a".repeat(64)), false, "raw proof hash never logged in audit");
});

test("an active LIVE or a wrong owner tuple rolls back without any insert", async () => {
  for (const [reply, reason] of [
    [replyFor({ state: "active" }), "live_session_active"],
    [replyFor({ state: "terminated" }), "session_owner_mismatch"],
  ] as const) {
    const client = new FakeClient(reply);
    const attempted = reason === "session_owner_mismatch"
      ? { ...command, possessionProofHash: "b".repeat(64) }
      : command;
    const result = await new PostgresOfflineCommandCustodyPort(fakePool(client)).enqueue(attempted);
    assert.deepEqual(result, { accepted: false, reason });
    assert.equal(client.calls.some(({ sql }) => sql.startsWith("INSERT")), false);
    assert.equal(client.calls.at(-1)?.sql, "ROLLBACK");
  }

  const missing = new FakeClient((sql) => (sql.includes("FROM live_sessions WHERE id") ? { rows: [], rowCount: 0 } : { rows: [], rowCount: 0 }));
  assert.deepEqual(
    await new PostgresOfflineCommandCustodyPort(fakePool(missing)).enqueue(command),
    { accepted: false, reason: "session_not_found" },
  );
});

test("retried identical content returns the original receipt once; different content is a conflict", async () => {
  const retried = new FakeClient(replyFor({ insert: { rows: [], rowCount: 0 }, existingHash: HASH }));
  const same = await new PostgresOfflineCommandCustodyPort(fakePool(retried)).enqueue(command);
  assert.equal(same.accepted, true);
  if (same.accepted) assert.equal(same.receipt.receiptId, RECEIPT);
  assert.equal(retried.calls.filter(({ sql }) => sql === "COMMIT").length, 1);
  assert.equal(retried.calls.some(({ sql }) => sql.includes("INSERT INTO audit_events")), false);

  const changed = new FakeClient(replyFor({ insert: { rows: [], rowCount: 0 }, existingHash: "d".repeat(64) }));
  assert.deepEqual(
    await new PostgresOfflineCommandCustodyPort(fakePool(changed)).enqueue(command),
    { accepted: false, reason: "command_conflict" },
  );
  assert.equal(changed.calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(changed.calls.some(({ sql }) => sql === "COMMIT"), false);
});

test("a failing audit entry rolls the whole custody transaction back", async () => {
  const client = new FakeClient(replyFor({}));
  client.failAudit = true;
  await assert.rejects(
    new PostgresOfflineCommandCustodyPort(fakePool(client)).enqueue(command),
    /audit unavailable/,
  );
  assert.equal(client.calls.some(({ sql }) => sql === "COMMIT"), false);
  assert.equal(client.calls.some(({ sql }) => sql === "ROLLBACK"), true);
});


test("admin inbox adapter uses stable bounded ordering and omits payload and credential columns", async () => {
  const calls: Call[] = [];
  const rows = [
    {
      id: RECEIPT,
      command_id: COMMAND,
      session_id: SESSION,
      match_id: MATCH,
      client_id: "ios-client-1",
      kind: "match.event.goal",
      enqueued_at: null,
      received_at: new Date("2026-11-19T12:20:00.000Z"),
    },
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      command_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      session_id: SESSION,
      match_id: MATCH,
      client_id: "ios-client-1",
      kind: "match.event.card",
      enqueued_at: new Date("2026-11-19T12:10:00.000Z"),
      received_at: new Date("2026-11-19T12:21:00.000Z"),
    },
  ];
  const pool = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push(values === undefined ? { sql } : { sql, values });
      return { rows, rowCount: rows.length };
    },
  } as unknown as Pool;

  const page = await new PostgresOfflineCommandCustodyPort(pool).listInbox({ matchId: MATCH, limit: 1, offset: 20 });
  assert.match(calls[0]!.sql, /ORDER BY c\.received_at DESC, c\.id ASC/);
  assert.match(calls[0]!.sql, /LIMIT \$2 OFFSET \$3/);
  assert.doesNotMatch(calls[0]!.sql, /payload|owner_subject|possession_proof_hash|content_hash/);
  assert.deepEqual(calls[0]!.values, [MATCH, 2, 20]);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]!.receiptId, RECEIPT);
  assert.equal(page.items[0]!.status, "acceptedForReconciliation");
  assert.equal(page.nextOffset, 21);
  assert.equal("payload" in page.items[0]!, false);
});

test("admin inbox detail selects only the authorized receipt projection and payload", async () => {
  const calls: Call[] = [];
  const pool = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push(values === undefined ? { sql } : { sql, values });
      return {
        rows: [{
          id: RECEIPT,
          command_id: COMMAND,
          session_id: SESSION,
          match_id: MATCH,
          client_id: "ios-client-1",
          kind: "match.event.goal",
          enqueued_at: null,
          received_at: new Date("2026-11-19T12:20:00.000Z"),
          payload: { minute: 12 },
        }],
        rowCount: 1,
      };
    },
  } as unknown as Pool;
  const detail = await new PostgresOfflineCommandCustodyPort(pool).getInboxDetail(RECEIPT);
  assert.match(calls[0]!.sql, /WHERE c\.id = \$1/);
  assert.doesNotMatch(calls[0]!.sql, /owner_subject|possession_proof_hash|content_hash|audit/);
  assert.deepEqual(calls[0]!.values, [RECEIPT]);
  assert.deepEqual(detail?.payload, { minute: 12 });
  assert.equal(detail?.status, "acceptedForReconciliation");
});
