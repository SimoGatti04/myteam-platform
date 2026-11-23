import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import type { ActiveLiveSession, TerminatedLiveSession } from "../../src/domain/live-session-ownership.js";
import { PostgresLiveSessionOwnershipPort } from "../../src/persistence/live-session-ownership-postgres.js";

const session: ActiveLiveSession = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  matchId: "22222222-2222-4222-8222-222222222222",
  ownerSubject: "admin-subject",
  clientId: "web-client-session",
  possessionProofHash: "a".repeat(64),
  state: "active",
  startedAt: "2026-11-19T12:00:00.000Z",
  autoCloseAt: null,
};

interface Call { sql: string; values?: unknown[] }
type Reply = { rows: QueryResultRow[]; rowCount: number };

class FakeClient {
  calls: Call[] = [];
  failAudit = false;
  constructor(private readonly replies: (sql: string, values?: unknown[]) => Reply) {}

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

function activeRow() {
  return {
    id: session.sessionId,
    match_id: session.matchId,
    owner_subject: session.ownerSubject,
    client_id: session.clientId,
    possession_proof_hash: session.possessionProofHash,
    state: "active",
    started_at: new Date(session.startedAt),
    ended_at: null,
    ended_by: null,
    termination: null,
    reason: null,
    auto_close_at: null,
  };
}

function terminatedRow(): TerminatedLiveSession {
  return {
    ...session,
    state: "terminated",
    endedAt: "2026-11-19T12:30:00.000Z",
    endedBy: "admin-subject",
    termination: "emergency",
    reason: "operator unavailable",
  };
}

test("PostgreSQL acquisition serializes globally and commits only after match/slot checks", async () => {
  const client = new FakeClient((sql) => {
    if (sql.includes("FROM matches m LEFT JOIN competitions c")) return {
      rows: [{ status: "scheduled", opponent_id: "opponent", home_participant_id: null, away_participant_id: null, our_participant_id: null }],
      rowCount: 1,
    };
    if (sql.includes("SELECT id FROM live_sessions")) return { rows: [], rowCount: 0 };
    if (sql.includes("INSERT INTO live_sessions")) return { rows: [activeRow()], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const result = await new PostgresLiveSessionOwnershipPort(fakePool(client)).acquireIfEmpty(session);
  assert.deepEqual(result, { acquired: true, session });
  assert.match(client.calls[1]!.sql, /pg_advisory_xact_lock/);
  assert.ok(client.calls.some(({ sql }) => /FOR SHARE/.test(sql)));
  assert.ok(client.calls.some(({ sql }) => /FOR UPDATE/.test(sql)));
  assert.equal(client.calls.at(-1)?.sql, "COMMIT");
  assert.equal(client.calls.filter(({ sql }) => sql === "BEGIN").length, 1);
});

test("PostgreSQL emergency close compare-and-sets ownership and audits in the same transaction", async () => {
  const closed = terminatedRow();
  const client = new FakeClient((sql) => {
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: new Date("2026-11-19T12:30:00.000Z") }], rowCount: 1 };
    if (sql.includes("FROM match_sport_clock")) return { rows: [], rowCount: 0 };
    if (sql.includes("FROM live_sessions WHERE state = 'active' FOR UPDATE")) return { rows: [activeRow()], rowCount: 1 };
    if (sql.includes("UPDATE live_sessions")) return {
      rows: [{ ...activeRow(), state: "terminated", ended_at: new Date(closed.endedAt), ended_by: closed.endedBy,
        termination: closed.termination, reason: closed.reason }], rowCount: 1,
    };
    return { rows: [], rowCount: 0 };
  });
  const result = await new PostgresLiveSessionOwnershipPort(fakePool(client)).terminateIfCurrent(session.sessionId, closed);
  assert.deepEqual(result, { terminated: true, session: closed });
  const updateIndex = client.calls.findIndex(({ sql }) => sql.includes("UPDATE live_sessions"));
  const auditIndex = client.calls.findIndex(({ sql }) => sql.includes("INSERT INTO audit_events"));
  const commitIndex = client.calls.findIndex(({ sql }) => sql === "COMMIT");
  assert.ok(updateIndex > 0 && auditIndex > updateIndex && commitIndex > auditIndex);
  assert.deepEqual(client.calls[auditIndex]!.values?.slice(1, 5), [
    session.sessionId, "admin_correction", closed.endedBy, closed.reason,
  ]);
});

test("PostgreSQL close rolls back ownership if durable audit insertion fails", async () => {
  const client = new FakeClient((sql) => {
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: new Date("2026-11-19T12:30:00.000Z") }], rowCount: 1 };
    if (sql.includes("FROM match_sport_clock")) return { rows: [], rowCount: 0 };
    if (sql.includes("FROM live_sessions WHERE state = 'active' FOR UPDATE")) return { rows: [activeRow()], rowCount: 1 };
    if (sql.includes("UPDATE live_sessions")) return {
      rows: [{ ...activeRow(), state: "terminated", ended_at: new Date(), ended_by: "admin-subject",
        termination: "emergency", reason: "operator unavailable" }], rowCount: 1,
    };
    return { rows: [], rowCount: 0 };
  });
  client.failAudit = true;
  await assert.rejects(
    new PostgresLiveSessionOwnershipPort(fakePool(client)).terminateIfCurrent(session.sessionId, terminatedRow()),
    /audit unavailable/,
  );
  assert.equal(client.calls.at(-1)?.sql, "ROLLBACK");
  assert.ok(!client.calls.some(({ sql }) => sql === "COMMIT"));
});

test("PostgreSQL adapter maps only the global-active unique index to an ownership conflict", async () => {
  const client = new FakeClient((sql) => {
    if (sql.includes("FROM matches m LEFT JOIN competitions c")) return {
      rows: [{ status: "scheduled", opponent_id: "opponent", home_participant_id: null, away_participant_id: null, our_participant_id: null }],
      rowCount: 1,
    };
    if (sql.includes("SELECT id FROM live_sessions")) return { rows: [], rowCount: 0 };
    if (sql.includes("INSERT INTO live_sessions")) {
      throw Object.assign(new Error("unique violation"), { constraint: "live_sessions_one_global_active_idx" });
    }
    return { rows: [], rowCount: 0 };
  });
  const result = await new PostgresLiveSessionOwnershipPort(fakePool(client)).acquireIfEmpty(session);
  assert.deepEqual(result, { acquired: false, reason: "live_already_active" });
  assert.equal(client.calls.at(-1)?.sql, "ROLLBACK");
});

test("PostgreSQL adapter rejects sportingly completed matches without inserting a session", async () => {
  const client = new FakeClient((sql) =>
    sql.includes("FROM matches m LEFT JOIN competitions c")
      ? { rows: [{ status: "completed", opponent_id: "opponent", home_participant_id: null, away_participant_id: null, our_participant_id: null }], rowCount: 1 }
      : { rows: [], rowCount: 0 },
  );
  assert.deepEqual(await new PostgresLiveSessionOwnershipPort(fakePool(client)).acquireIfEmpty(session), {
    acquired: false,
    reason: "match_sportingly_concluded",
  });
  assert.ok(!client.calls.some(({ sql }) => sql.includes("INSERT INTO live_sessions")));
  assert.equal(client.calls.at(-1)?.sql, "ROLLBACK");
});
