import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import type { ActiveLiveSession } from "../../src/domain/live-session-ownership.js";
import { DomainError } from "../../src/platform/errors.js";
import { PlatformService } from "../../src/platform/service.js";
import { replaceMatchLineup } from "../../src/platform/lineups.js";
import {
  assertCsiApplyTargetsLiveAllowed,
  assertLiveSportWriteAllowed,
  readLockedActiveLive,
} from "../../src/persistence/live-session-fence.js";
import { GLOBAL_LIVE_LOCK_KEY } from "../../src/persistence/live-session-lock.js";

const MATCH = "22222222-2222-4222-8222-222222222222";
const OTHER_MATCH = "33333333-3333-4333-8333-333333333333";
const PLAYER = "66666666-6666-4666-8666-666666666666";
const HASH = "b".repeat(64);

type Reply = { rows: QueryResultRow[]; rowCount: number } | Error;
type Handler = (sql: string, values?: unknown[]) => Reply;

class ScriptedClient {
  calls: { sql: string; values?: unknown[] }[] = [];
  released = false;
  constructor(private readonly handler: Handler) {}

  async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
    this.calls.push(values === undefined ? { sql } : { sql, values });
    const reply = this.handler(sql, values);
    if (reply instanceof Error) throw reply;
    return reply as QueryResult<T>;
  }

  release(): void {
    this.released = true;
  }
}

function poolOf(client: ScriptedClient): Pool {
  return { connect: async () => client as unknown as PoolClient } as unknown as Pool;
}

function liveRow(matchId: string) {
  return { id: "11111111-1111-4111-8111-111111111111", match_id: matchId, owner_subject: "admin-a", client_id: "client-1", possession_proof_hash: HASH };
}

function isLiveRead(sql: string): boolean {
  return sql.includes("FROM live_sessions WHERE state = 'active'") && !sql.includes("auto_close_at IS NOT NULL");
}

function isLock(sql: string): boolean {
  return sql.includes("pg_advisory_xact_lock");
}

const ids = (client: ScriptedClient) => client.calls.map(({ sql }) => sql);

test("fence takes the shared global LIVE advisory lock with the acquisition key", async () => {
  const client = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [], rowCount: 0 } : { rows: [], rowCount: 0 }));
  await assertLiveSportWriteAllowed(client as unknown as PoolClient, MATCH);
  assert.equal(client.calls[0]!.sql.includes("pg_advisory_xact_lock"), true);
  assert.deepEqual(client.calls[0]!.values, [GLOBAL_LIVE_LOCK_KEY]);
  assert.equal(GLOBAL_LIVE_LOCK_KEY, "myteam-platform:live-session:global");
});

test("no active LIVE keeps legacy writes allowed without extra state reads", async () => {
  const client = new ScriptedClient(() => ({ rows: [], rowCount: 0 }));
  await assertLiveSportWriteAllowed(client as unknown as PoolClient, MATCH);
  assert.equal(client.calls.length, 3);
  assert.match(client.calls[1]!.sql, /auto_close_at IS NOT NULL/);
  assert.equal(await readLockedActiveLive(client as unknown as PoolClient), null);
});

test("a LIVE on another match does not block unrelated sport writes", async () => {
  const client = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [liveRow(OTHER_MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 }));
  await assertLiveSportWriteAllowed(client as unknown as PoolClient, MATCH);
});

test("the active LIVE match rejects legacy writes without a possession proof", async () => {
  const client = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [liveRow(MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 }));
  await assert.rejects(
    assertLiveSportWriteAllowed(client as unknown as PoolClient, MATCH),
    (error: unknown) => error instanceof DomainError && error.statusCode === 409 && error.code === "live_session_owner_required",
  );
});

test("a full matching proof is accepted; a stale hash or another session is refused", async () => {
  const own: ActiveLiveSession = {
    sessionId: "11111111-1111-4111-8111-111111111111",
    matchId: MATCH,
    ownerSubject: "admin-a",
    clientId: "client-1",
    possessionProofHash: HASH,
    state: "active",
    startedAt: "2026-11-19T12:00:00.000Z",
  };
  const allowed = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [liveRow(MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 }));
  await assertLiveSportWriteAllowed(allowed as unknown as PoolClient, MATCH, own);

  for (const proof of [
    { ...own, possessionProofHash: "c".repeat(64) },
    { ...own, sessionId: "99999999-9999-4999-8999-999999999999" },
    { ...own, matchId: OTHER_MATCH },
    { ...own, ownerSubject: "admin-b" },
    { ...own, clientId: "client-2" },
  ]) {
    const stale = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [liveRow(MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 }));
    await assert.rejects(
      assertLiveSportWriteAllowed(stale as unknown as PoolClient, MATCH, proof),
      (error: unknown) => error instanceof DomainError && error.code === "live_session_owner_required",
    );
  }
});

test("a pending transfer freezes sport writes but not unrelated matches", async () => {
  const proof: ActiveLiveSession = {
    sessionId: "11111111-1111-4111-8111-111111111111", matchId: MATCH,
    ownerSubject: "admin-a", clientId: "client-1", possessionProofHash: HASH,
    state: "active", startedAt: "2026-11-19T12:00:00.000Z",
  };
  const pending = new ScriptedClient((sql) => {
    if (isLiveRead(sql)) return { rows: [liveRow(MATCH)], rowCount: 1 };
    if (sql.includes("FROM live_session_transfers")) return { rows: [{ id: "transfer" }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  await assert.rejects(
    assertLiveSportWriteAllowed(pending as unknown as PoolClient, MATCH, proof),
    (error: unknown) => error instanceof DomainError && error.statusCode === 409 && error.code === "live_transfer_pending",
  );
  const unrelated = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [liveRow(MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 }));
  await assert.rejects(assertLiveSportWriteAllowed(unrelated as unknown as PoolClient, OTHER_MATCH, proof));
});

test("a presented proof is rejected after termination or on a different match", async () => {
  const proof: ActiveLiveSession = {
    sessionId: "11111111-1111-4111-8111-111111111111", matchId: MATCH,
    ownerSubject: "admin-a", clientId: "client-1", possessionProofHash: HASH,
    state: "active", startedAt: "2026-11-19T12:00:00.000Z",
  };
  const noActive = new ScriptedClient(() => ({ rows: [], rowCount: 0 }));
  await assert.rejects(assertLiveSportWriteAllowed(noActive as unknown as PoolClient, MATCH, proof),
    (error: unknown) => error instanceof DomainError && error.code === "live_session_owner_required");
  const wrongMatch = new ScriptedClient((sql) => isLiveRead(sql)
    ? { rows: [liveRow(MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 });
  await assert.rejects(assertLiveSportWriteAllowed(wrongMatch as unknown as PoolClient, OTHER_MATCH, proof),
    (error: unknown) => error instanceof DomainError && error.code === "live_session_owner_required");
});

test("more than one active LIVE row is a hard invariant failure", async () => {
  const client = new ScriptedClient((sql) =>
    isLiveRead(sql) ? { rows: [liveRow(MATCH), liveRow(OTHER_MATCH)], rowCount: 2 } : { rows: [], rowCount: 0 },
  );
  await assert.rejects(readLockedActiveLive(client as unknown as PoolClient), /Multiple active LIVE sessions/);
});

test("a provider merge targeting the LIVE match is refused entirely; other targets pass", async () => {
  const blocked = new ScriptedClient((sql) => {
    if (isLiveRead(sql)) return { rows: [liveRow(MATCH)], rowCount: 1 };
    if (sql.includes("FROM csi_external_ids")) return { rows: [{ local_id: MATCH }, { local_id: OTHER_MATCH }], rowCount: 2 };
    return { rows: [], rowCount: 0 };
  });
  await assert.rejects(
    assertCsiApplyTargetsLiveAllowed(blocked as unknown as PoolClient, { seasonId: "s", competitionId: "c", externalMatchIds: ["e1", "e2"] }),
    (error: unknown) => error instanceof DomainError && error.code === "live_session_owner_required",
  );

  const unrelated = new ScriptedClient((sql) => {
    if (isLiveRead(sql)) return { rows: [liveRow(OTHER_MATCH)], rowCount: 1 };
    if (sql.includes("FROM csi_external_ids")) return { rows: [{ local_id: MATCH }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  await assertCsiApplyTargetsLiveAllowed(unrelated as unknown as PoolClient, { seasonId: "s", competitionId: "c", externalMatchIds: ["e1"] });
});

test("legacy sport writes roll back before any mutation when the match owns the LIVE", async (t) => {
  const serviceCall = (client: ScriptedClient) => new PlatformService(poolOf(client));
  const cases: Array<[string, (service: PlatformService) => Promise<unknown>]> = [
    ["updateMatchSchedule", (service) => service.updateMatchSchedule(MATCH, { status: "postponed" }, { subject: "admin-a" })],
    ["publishMatch", (service) => service.publishMatch(MATCH, { subject: "admin-a" })],
    ["upsertMatchResult", (service) => service.upsertMatchResult(MATCH, { teamScore: 1, opponentScore: 0 }, { subject: "admin-a" })],
    ["createMatchEvent", (service) => service.createMatchEvent(MATCH, { kind: "goal", side: "opponent", period: 1, minute: 10 }, { subject: "admin-a" })],
  ];

  for (const [name, run] of cases) {
    const client = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [liveRow(MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 }));
    await assert.rejects(run(serviceCall(client)), (error: unknown) => {
      assert.ok(error instanceof DomainError, `${name} must fail with DomainError`);
      assert.equal(error.code, "live_session_owner_required", name);
      return true;
    }, name);
    assert.deepEqual(ids(client), ["BEGIN", client.calls[1]!.sql, client.calls[2]!.sql, client.calls[3]!.sql, "ROLLBACK"], name);
    assert.equal(isLock(client.calls[1]!.sql), true, name);
    assert.match(client.calls[2]!.sql, /auto_close_at IS NOT NULL/, name);
    assert.equal(isLiveRead(client.calls[3]!.sql), true, name);
    assert.ok(!client.calls.some(({ sql }) => /INSERT INTO|UPDATE matches|DELETE FROM/.test(sql)), `${name} performed no sport write`);
  }
});

test("lineup replacement on the LIVE match is refused inside its transaction", async () => {
  const client = new ScriptedClient((sql) => (isLiveRead(sql) ? { rows: [liveRow(MATCH)], rowCount: 1 } : { rows: [], rowCount: 0 }));
  await assert.rejects(
    replaceMatchLineup(poolOf(client), { matchId: MATCH, playerIds: [PLAYER], expectedRevision: 0, actor: { subject: "admin-a" } }),
    (error: unknown) => error instanceof DomainError && error.code === "live_session_owner_required",
  );
  assert.ok(!client.calls.some(({ sql }) => sql.includes("INSERT INTO match_lineups")));
});

test("legacy publish still works unchanged while a LIVE owns a different match", async () => {
  const matchRow = {
    id: MATCH, season_id: "s", opponent_id: "o", competition_id: null,
    home_participant_id: null, away_participant_id: null, our_participant_id: null,
    home_display_name: null, home_provider_key: null, home_external_ref: null, home_logo_ref: null, home_source_kind: null,
    away_display_name: null, away_provider_key: null, away_external_ref: null, away_logo_ref: null, away_source_kind: null,
    is_official: false, scheduled_at: new Date("2026-12-01T18:00:00.000Z"), status: "scheduled", published_at: null as Date | null,
  };
  const client = new ScriptedClient((sql) => {
    if (sql.includes("auto_close_at IS NOT NULL")) return { rows: [], rowCount: 0 };
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
    if (isLiveRead(sql)) return { rows: [liveRow(OTHER_MATCH)], rowCount: 1 };
    if (sql.includes("FOR UPDATE")) return { rows: [matchRow], rowCount: 1 };
    if (sql.includes("UPDATE matches")) {
      matchRow.published_at = new Date("2026-11-19T12:00:00.000Z");
      return { rows: [{ ...matchRow }], rowCount: 1 };
    }
    if (sql.includes("FROM matches m") && sql.includes("WHERE m.id = $1")) return { rows: [matchRow], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const published = await new PlatformService(poolOf(client)).publishMatch(MATCH, { subject: "admin-a" });
  assert.equal(published.id, MATCH);
  assert.ok(client.calls.some(({ sql }) => sql.includes("INSERT INTO audit_events")));
  assert.equal(client.calls.at(-1)!.sql, "COMMIT");
});

test("legacy publish behaviour is unchanged when no LIVE is active", async () => {
  const matchRow = {
    id: MATCH, season_id: "s", opponent_id: "o", competition_id: null,
    home_participant_id: null, away_participant_id: null, our_participant_id: null,
    home_display_name: null, home_provider_key: null, home_external_ref: null, home_logo_ref: null, home_source_kind: null,
    away_display_name: null, away_provider_key: null, away_external_ref: null, away_logo_ref: null, away_source_kind: null,
    is_official: false, scheduled_at: new Date("2026-12-01T18:00:00.000Z"), status: "scheduled", published_at: null as Date | null,
  };
  const client = new ScriptedClient((sql) => {
    if (sql.includes("auto_close_at IS NOT NULL")) return { rows: [], rowCount: 0 };
    if (isLiveRead(sql)) return { rows: [], rowCount: 0 };
    if (sql.includes("FOR UPDATE")) return { rows: [matchRow], rowCount: 1 };
    if (sql.includes("UPDATE matches")) {
      matchRow.published_at = new Date("2026-11-19T12:00:00.000Z");
      return { rows: [{ ...matchRow }], rowCount: 1 };
    }
    if (sql.includes("FROM matches m") && sql.includes("WHERE m.id = $1")) return { rows: [matchRow], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const published = await new PlatformService(poolOf(client)).publishMatch(MATCH, { subject: "admin-a" });
  assert.equal(published.publishedAt, "2026-11-19T12:00:00.000Z");
});
