import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { createApp } from "../../src/app.js";
import { createLogtoAdminTokenVerifier } from "../../src/platform/auth.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { registerLineupsRoutes } from "../../src/platform/lineups-routes.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

if (!testDatabaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required; run `pnpm db:up` and copy .env.example to .env");
}

interface Harness {
  app: FastifyInstance;
  pool: Pool;
  makeToken: (options?: { audience?: string; scope?: string; subject?: string; expires?: string }) => Promise<string>;
  restart: () => Promise<void>;
  call: (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object, authorization?: string | null) => Promise<{
    statusCode: number;
    json: <T = unknown>() => T;
  }>;
}

async function startJwks(t: { after: (fn: () => Promise<void>) => void }): Promise<{
  issuer: string;
  verifier: Awaited<ReturnType<typeof createLogtoAdminTokenVerifier>>;
  token: (options?: { audience?: string; scope?: string; subject?: string; expires?: string }) => Promise<string>;
}> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const publicJwk = { ...(await exportJWK(publicKey)), kid: "lineups-test-key", alg: "RS256", use: "sig" };
  const server: Server = createServer((request, response) => {
    if (request.url !== "/oidc/jwks") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const address = server.address() as AddressInfo;
  const issuer = `http://127.0.0.1:${address.port}/oidc`;
  const verifier = await createLogtoAdminTokenVerifier({
    issuer,
    audience: "https://api.example.test",
    requiredScope: "platform:admin",
    jwksUrl: `${issuer}/jwks`,
  });
  const token = async (options: { audience?: string; scope?: string; subject?: string; expires?: string } = {}) =>
    new SignJWT({ scope: options.scope ?? "platform:admin profile:read" })
      .setProtectedHeader({ alg: "RS256", kid: "lineups-test-key", typ: "JWT" })
      .setIssuer(issuer)
      .setAudience(options.audience ?? "https://api.example.test")
      .setSubject(options.subject ?? "admin-subject")
      .setIssuedAt()
      .setExpirationTime(options.expires ?? "5m")
      .sign(privateKey);
  return { issuer, verifier, token };
}

async function withHarness(
  t: { after: (fn: () => Promise<void>) => void },
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const databaseUrl = new URL(testDatabaseUrl!);
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, "");
  const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(hostname), "integration DB must be local");
  assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

  const jwks = await startJwks(t);
  const adminPool = new Pool({ connectionString: testDatabaseUrl });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: FastifyInstance | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());
    const startApp = async () => {
      app = createApp({ logger: false, pool: pool!, verifyAdminToken: jwks.verifier });
      await app.ready();
      return app;
    };
    await startApp();

    const restart = async () => {
      await app!.close();
      await startApp();
    };

    const defaultAuthorization = `Bearer ${await jwks.token()}`;
    const call: Harness["call"] = async (method, url, payload, authorization) => {
      const response = await app!.inject({
        method,
        url,
        headers: authorization === null ? {} : { authorization: authorization ?? defaultAuthorization },
        ...(payload === undefined ? {} : { payload }),
      });
      return {
        statusCode: response.statusCode,
        json: <T = unknown>() => response.json<T>(),
      };
    };
    await run({
      get app() { return app!; },
      pool,
      makeToken: jwks.token,
      restart,
      call,
    });
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
}

async function insertPlayer(pool: Pool, displayName: string): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [id, displayName]);
  return id;
}

async function insertSeason(pool: Pool, label: string, startsOn: string, endsOn: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)",
    [id, label, startsOn, endsOn],
  );
  return id;
}

async function insertOpponent(pool: Pool): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [id, `Opponent ${id.slice(0, 8)}`]);
  return id;
}

async function insertCompetition(
  pool: Pool,
  category: "league" | "cup" | "friendly",
  isOfficial: boolean,
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO competitions (id, name, category, is_official) VALUES ($1, $2, $3, $4)",
    [id, `Competition ${id.slice(0, 8)}`, category, isOfficial],
  );
  return id;
}

async function insertMatch(
  pool: Pool,
  input: {
    seasonId: string;
    opponentId: string;
    competitionId: string | null;
    isOfficial: boolean;
    scheduledAt: string | null;
    status: "scheduled" | "to_be_scheduled" | "postponed" | "cancelled" | "completed";
  },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO matches
      (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, input.seasonId, input.opponentId, input.competitionId, input.isOfficial, input.scheduledAt, input.status],
  );
  return id;
}

test(
  "Admin lineup routes: real JWT auth, server provenance, persistent revisions and audit",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async (t) => {
    await withHarness(t, async ({ pool, makeToken, restart, call }) => {
      const seasonId = await insertSeason(pool, "2026/2027", "2026-08-01", "2027-06-30");
      const opponentId = await insertOpponent(pool);
      const leagueId = await insertCompetition(pool, "league", true);
      const matchId = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-05T15:00:00Z",
        status: "scheduled",
      });
      const playerA = await insertPlayer(pool, "Alice");
      const playerB = await insertPlayer(pool, "Bruno");
      const playerC = await insertPlayer(pool, "Carla");

      // Real auth: missing, invalid, wrong-scope tokens are denied before domain logic.
      const unauthenticated = await call("GET", `/api/v1/admin/matches/${matchId}/lineup`, undefined, null);
      assert.equal(unauthenticated.statusCode, 401);
      assert.equal(unauthenticated.json<{ error: string }>().error, "authentication_required");

      const invalid = await call("GET", `/api/v1/admin/matches/${matchId}/lineup`, undefined, "Bearer invalid");
      assert.equal(invalid.statusCode, 401);
      assert.equal(invalid.json<{ error: string }>().error, "invalid_access_token");

      const wrongScope = await call(
        "GET",
        `/api/v1/admin/matches/${matchId}/lineup`,
        undefined,
        `Bearer ${await makeToken({ scope: "profile:read" })}`,
      );
      assert.equal(wrongScope.statusCode, 403);
      assert.equal(wrongScope.json<{ error: string }>().error, "insufficient_permissions");

      const wrongAudience = await call(
        "GET",
        `/api/v1/admin/matches/${matchId}/lineup`,
        undefined,
        `Bearer ${await makeToken({ audience: "web-client-id" })}`,
      );
      assert.equal(wrongAudience.statusCode, 401);
      assert.equal(wrongAudience.json<{ error: string }>().error, "invalid_access_token");

      const empty = await call("GET", `/api/v1/admin/matches/${matchId}/lineup`);
      assert.equal(empty.statusCode, 200);
      assert.equal(empty.json(), null);

      const absentMatch = await call("GET", `/api/v1/admin/matches/${randomUUID()}/lineup`);
      assert.equal(absentMatch.statusCode, 404);
      assert.equal(absentMatch.json<{ error: string }>().error, "match_not_found");

      // Client provenance is rejected: sourceKind and recordedBy are server-owned.
      const forgedSource = await call("PUT", `/api/v1/admin/matches/${matchId}/lineup`, {
        expectedRevision: 0,
        playerIds: [playerA, playerB],
        sourceKind: "external_official",
      });
      assert.equal(forgedSource.statusCode, 400);
      assert.equal(forgedSource.json<{ error: string }>().error, "lineup_provenance_not_client_controlled");

      const forgedActor = await call("PUT", `/api/v1/admin/matches/${matchId}/lineup`, {
        expectedRevision: 0,
        playerIds: [playerA, playerB],
        recordedBy: "forged-admin",
      });
      assert.equal(forgedActor.statusCode, 400);

      const legacyUnversioned = await call("PUT", `/api/v1/admin/matches/${matchId}/lineup`, {
        playerIds: [playerA, playerB],
      });
      assert.equal(legacyUnversioned.statusCode, 400, "unversioned clients must fail closed");

      const first = await call("PUT", `/api/v1/admin/matches/${matchId}/lineup`, {
        expectedRevision: 0,
        playerIds: [playerA, playerB],
        reason: "Initial lineup",
      });
      assert.equal(first.statusCode, 200, JSON.stringify(first.json()));
      const firstLineup = first.json<{
        matchId: string;
        revision: number;
        sourceKind: string;
        recordedBy: string;
        players: Array<{ id: string }>;
      }>();
      assert.equal(firstLineup.matchId, matchId);
      assert.equal(firstLineup.revision, 1);
      assert.equal(firstLineup.sourceKind, "admin_entry");
      assert.equal(firstLineup.recordedBy, "admin-subject");
      assert.deepEqual(firstLineup.players.map((player) => player.id), [playerA, playerB]);

      const second = await call("PUT", `/api/v1/admin/matches/${matchId}/lineup`, {
        expectedRevision: 1,
        playerIds: [playerB, playerC],
        reason: "Late correction",
      });
      assert.equal(second.statusCode, 200);
      const secondLineup = second.json<{ revision: number; sourceKind: string; recordedBy: string; players: Array<{ id: string }> }>();
      assert.equal(secondLineup.revision, 2);
      assert.equal(secondLineup.sourceKind, "admin_entry");
      assert.equal(secondLineup.recordedBy, "admin-subject");
      assert.deepEqual(secondLineup.players.map((player) => player.id), [playerB, playerC]);

      const staleWrite = await call("PUT", `/api/v1/admin/matches/${matchId}/lineup`, {
        expectedRevision: 1,
        playerIds: [playerA, playerC],
        reason: "Must not overwrite revision 2",
      });
      assert.equal(staleWrite.statusCode, 409);
      assert.deepEqual(staleWrite.json(), { error: "lineup_revision_conflict" });

      const current = await call("GET", `/api/v1/admin/matches/${matchId}/lineup`);
      assert.equal(current.statusCode, 200);
      const currentLineup = current.json<{ revision: number; players: Array<{ id: string }>; entries: Array<{ subjectId: string }> }>();
      assert.equal(currentLineup.revision, 2);
      assert.deepEqual(currentLineup.players.map((player) => player.id), [playerB, playerC]);

      const revisions = await pool.query<{ revision: number; entry_count: string }>(
        `SELECT ml.revision, count(e.player_id)::text AS entry_count
         FROM match_lineups ml
         LEFT JOIN match_lineup_entries e ON e.lineup_id = ml.id
         WHERE ml.match_id = $1
         GROUP BY ml.revision
         ORDER BY ml.revision`,
        [matchId],
      );
      assert.deepEqual(revisions.rows, [
        { revision: 1, entry_count: "2" },
        { revision: 2, entry_count: "2" },
      ]);

      const audit = await pool.query<{
        operation: string;
        source_kind: string;
        actor_subject: string;
        changes: { playerIds: { before: string[]; after: string[] } };
      }>(
        `SELECT operation, source_kind, actor_subject, changes
         FROM audit_events WHERE entity_type = 'match_lineup'
         ORDER BY recorded_at, id`,
      );
      assert.deepEqual(audit.rows.map((row) => row.operation), ["match_lineup_create", "match_lineup_replace"]);
      assert.deepEqual(audit.rows.map((row) => row.source_kind), ["admin_entry", "admin_entry"]);
      assert.deepEqual(audit.rows.map((row) => row.actor_subject), ["admin-subject", "admin-subject"]);
      assert.deepEqual(audit.rows[1]?.changes.playerIds, { before: [playerA, playerB], after: [playerB, playerC] });

      const currentEntries = currentLineup.entries;
      assert.equal(currentEntries.length, 2);
      const removedSubjectId = currentEntries[0]!.subjectId;
      await pool.query(
        `INSERT INTO match_participation_intervals
          (id, match_id, lineup_subject_id, entered_at_total_ms, exited_at_total_ms,
           start_clock_revision, end_clock_revision, source_kind, source_command_id)
         VALUES ($1,$2,$3,0,60000,1,2,'admin_entry',$4)`,
        [randomUUID(), matchId, removedSubjectId, randomUUID()],
      );
      await pool.query(
        `INSERT INTO match_participation_facts
          (match_id,lineup_subject_id,status,minutes_override_ms,reason,actor_subject)
         VALUES ($1,$2,'confirmed',60000,'manual attendance','admin-subject')`,
        [matchId, removedSubjectId],
      );
      const patch = await call("PATCH", `/api/v1/admin/matches/${matchId}/lineup`, {
        expectedRevision: 2,
        changes: [{ subjectId: removedSubjectId, present: false }],
        addExtras: [{ firstName: "Guest", lastName: "Player", jerseyNumber: 42 }],
        reason: "Record match attendance",
      });
      assert.equal(patch.statusCode, 200, JSON.stringify(patch.json()));
      const patched = patch.json<{
        revision: number;
        entries: Array<{ subjectId: string; playerId: string | null; present: boolean; starter: boolean; jerseyNumber: number | null; extra: unknown }>;
      }>();
      assert.equal(patched.revision, 3);
      assert.equal(patched.entries.length, 3);
      assert.equal(patched.entries[0]?.present, false);
      assert.equal(patched.entries[0]?.starter, false);
      assert.equal(patched.entries[2]?.playerId, null);
      assert.equal(patched.entries[2]?.jerseyNumber, 42);
      const cleared = await pool.query<{
        intervals: string; facts: string; audit_count: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM match_participation_intervals WHERE match_id=$1 AND lineup_subject_id=$2) AS intervals,
           (SELECT count(*)::text FROM match_participation_facts WHERE match_id=$1 AND lineup_subject_id=$2) AS facts,
           (SELECT count(*)::text FROM audit_events WHERE entity_type='match_lineup' AND operation='match_lineup_participation_cleared' AND changes->'subjectIds' ? $2::text) AS audit_count`,
        [matchId, removedSubjectId],
      );
      assert.deepEqual(cleared.rows[0], { intervals: "0", facts: "0", audit_count: "1" });

      // A fresh app instance shares only PostgreSQL: revision and subject IDs
      // must be reloaded from persistence, not from process memory.
      await restart();
      const afterRestart = await call("GET", `/api/v1/admin/matches/${matchId}/lineup`);
      assert.equal(afterRestart.statusCode, 200);
      const persisted = afterRestart.json<{
        revision: number;
        entries: Array<{ subjectId: string; playerId: string | null; present: boolean; jerseyNumber: number | null }>;
      }>();
      assert.equal(persisted.revision, 3);
      assert.deepEqual(persisted.entries.map((entry) => entry.subjectId), patched.entries.map((entry) => entry.subjectId));
      assert.deepEqual(persisted.entries.map((entry) => [entry.playerId, entry.jerseyNumber]), [
        [playerB, null],
        [playerC, null],
        [null, 42],
      ]);
      assert.equal(persisted.entries[0]?.present, false);

      // No public projection of the lineup or its revision/audit metadata.
      const publicLeak = await call("GET", `/api/v1/public/matches/${matchId}/lineup`, undefined, null);
      assert.equal(publicLeak.statusCode, 404);
      assert.equal(publicLeak.json<{ error: string }>().error, "route_not_found");

      const initializationMatch = await insertMatch(pool, {
        seasonId, opponentId, competitionId: leagueId, isOfficial: true,
        scheduledAt: "2026-10-06T15:00:00Z", status: "scheduled",
      });
      await pool.query(
        `INSERT INTO season_roster_memberships (id, player_id, season_id, jersey_number, active_from)
         VALUES ($1, $2, $3, 11, '2026-08-01')`,
        [randomUUID(), playerA, seasonId],
      );
      const [initialized, concurrentInitialize] = await Promise.all([
        call("POST", `/api/v1/admin/matches/${initializationMatch}/lineup/initialize`),
        call("POST", `/api/v1/admin/matches/${initializationMatch}/lineup/initialize`),
      ]);
      for (const response of [initialized, concurrentInitialize]) {
        assert.equal(response.statusCode, 200, JSON.stringify(response.json()));
      }
      const initializeResults = [initialized, concurrentInitialize].map((response) => response.json<{
        initialized: boolean; revision: number; entries: Array<{ subjectId: string; playerId: string | null }>;
      }>());
      assert.deepEqual(initializeResults.map(({ revision }) => revision), [1, 1]);
      assert.deepEqual(initializeResults.map(({ initialized: created }) => created).sort(), [false, true]);
      assert.equal(initializeResults[0]?.entries.length, 1);
      assert.deepEqual(initializeResults[0]?.entries, initializeResults[1]?.entries);

      // A roster edit after initialization must not regenerate or rewrite the match snapshot.
      await pool.query(
        `INSERT INTO season_roster_memberships (id, player_id, season_id, jersey_number, active_from)
         VALUES ($1, $2, $3, 12, '2026-08-01')`,
        [randomUUID(), playerB, seasonId],
      );
      const initializedAfterRosterChange = await call(
        "POST", `/api/v1/admin/matches/${initializationMatch}/lineup/initialize`,
      );
      assert.equal(initializedAfterRosterChange.statusCode, 200);
      const unchangedLineup = initializedAfterRosterChange.json<{
        initialized: boolean; revision: number; entries: Array<{ subjectId: string; playerId: string | null }>;
      }>();
      assert.equal(unchangedLineup.initialized, false);
      assert.equal(unchangedLineup.revision, 1);
      assert.deepEqual(unchangedLineup.entries, initializeResults[0]?.entries);

      // Jersey numbers are unique within one match lineup, not across matches.
      const sameNumberInAnotherMatch = await call("PATCH", `/api/v1/admin/matches/${initializationMatch}/lineup`, {
        expectedRevision: 1,
        changes: [],
        addExtras: [{ firstName: "Other", lastName: "Match", jerseyNumber: 42 }],
        reason: "Add local match subject",
      });
      assert.equal(sameNumberInAnotherMatch.statusCode, 200, JSON.stringify(sameNumberInAnotherMatch.json()));
      assert.equal(sameNumberInAnotherMatch.json<{ revision: number }>().revision, 2);

      const duplicateNumber = await call("PATCH", `/api/v1/admin/matches/${matchId}/lineup`, {
        expectedRevision: 3,
        changes: [],
        addExtras: [{ firstName: "Duplicate", lastName: "Number", jerseyNumber: 42 }],
        reason: "Duplicate within this match",
      });
      assert.equal(duplicateNumber.statusCode, 409, JSON.stringify(duplicateNumber.json()));
      assert.deepEqual(duplicateNumber.json(), { error: "lineup_jersey_number_conflict" });
      const unchangedAfterConflict = await call("GET", `/api/v1/admin/matches/${matchId}/lineup`);
      assert.equal(unchangedAfterConflict.json<{ revision: number; entries: unknown[] }>().revision, 3);
      assert.equal(unchangedAfterConflict.json<{ entries: unknown[] }>().entries.length, 3);
    });
  },
);

test(
  "Admin eligibility previews: POTM exact official match and POM period boundaries/officiality",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async (t) => {
    await withHarness(t, async ({ call, pool }) => {
      const seasonA = await insertSeason(pool, "2026/2027", "2026-08-01", "2027-06-30");
      const seasonB = await insertSeason(pool, "2025/2026", "2025-08-01", "2026-06-30");
      const opponentId = await insertOpponent(pool);
      const leagueId = await insertCompetition(pool, "league", true);
      const cupId = await insertCompetition(pool, "cup", true);
      const friendlyId = await insertCompetition(pool, "friendly", false);

      const playerA = await insertPlayer(pool, "Alice");
      const playerB = await insertPlayer(pool, "Bruno");
      const playerC = await insertPlayer(pool, "Carla");
      const playerD = await insertPlayer(pool, "Dario");
      const playerE = await insertPlayer(pool, "Elena");
      const playerF = await insertPlayer(pool, "Furio");
      const playerG = await insertPlayer(pool, "Gina");
      const playerH = await insertPlayer(pool, "Hugo");
      const playerI = await insertPlayer(pool, "Iris");
      const playerJ = await insertPlayer(pool, "Jole");
      const playerK = await insertPlayer(pool, "Kurt");

      const officialMatch = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-05T15:00:00Z",
        status: "completed",
      });
      const startBoundary = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-01T00:00:00Z",
        status: "completed",
      });
      const endBoundary = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: cupId,
        isOfficial: true,
        scheduledAt: "2026-10-31T23:59:59Z",
        status: "scheduled",
      });
      const otherSeason = await insertMatch(pool, {
        seasonId: seasonB,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-10T15:00:00Z",
        status: "completed",
      });
      const beforePeriod = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-09-30T23:59:59Z",
        status: "completed",
      });
      const afterPeriod = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-11-01T00:00:00Z",
        status: "completed",
      });
      const friendlyMatch = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: friendlyId,
        isOfficial: false,
        scheduledAt: "2026-10-15T15:00:00Z",
        status: "completed",
      });
      const inconsistentOfficial = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: friendlyId,
        isOfficial: true,
        scheduledAt: "2026-10-16T15:00:00Z",
        status: "completed",
      });
      const missingLineup = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-20T15:00:00Z",
        status: "completed",
      });
      const cancelledMatch = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-21T15:00:00Z",
        status: "cancelled",
      });
      const postponedMatch = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-22T15:00:00Z",
        status: "postponed",
      });
      const tbdMatch = await insertMatch(pool, {
        seasonId: seasonA,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: null,
        status: "to_be_scheduled",
      });

      for (const [matchId, playerIds] of [
        [officialMatch, [playerA, playerB]],
        [startBoundary, [playerA, playerB]],
        [endBoundary, [playerB, playerC]],
        [otherSeason, [playerK]],
        [beforePeriod, [playerD]],
        [afterPeriod, [playerE]],
        [friendlyMatch, [playerF]],
        [inconsistentOfficial, [playerG]],
        [cancelledMatch, [playerH]],
        [postponedMatch, [playerI]],
        [tbdMatch, [playerJ]],
      ] as Array<[string, string[]]>) {
        const saved = await call("PUT", `/api/v1/admin/matches/${matchId}/lineup`, { expectedRevision: 0, playerIds });
        assert.equal(saved.statusCode, 200, `${matchId}: ${JSON.stringify(saved.json())}`);
      }

      const potm = await call("GET", `/api/v1/admin/matches/${officialMatch}/potm-eligibility`);
      assert.equal(potm.statusCode, 200);
      const potmEligibility = potm.json<{ eligiblePlayers: Array<{ id: string }>; complete: boolean }>();
      assert.deepEqual(potmEligibility.eligiblePlayers.map((player) => player.id), [playerA, playerB]);
      assert.equal(potmEligibility.complete, true);

      const friendlyPotm = await call("GET", `/api/v1/admin/matches/${friendlyMatch}/potm-eligibility`);
      assert.equal(friendlyPotm.statusCode, 409);
      assert.equal(friendlyPotm.json<{ error: string }>().error, "poll_match_not_official");

      const inconsistentPotm = await call("GET", `/api/v1/admin/matches/${inconsistentOfficial}/potm-eligibility`);
      assert.equal(inconsistentPotm.statusCode, 409);
      assert.equal(inconsistentPotm.json<{ error: string }>().error, "poll_match_not_official");

      const cancelledPotm = await call("GET", `/api/v1/admin/matches/${cancelledMatch}/potm-eligibility`);
      assert.equal(cancelledPotm.statusCode, 409);
      assert.equal(cancelledPotm.json<{ error: string }>().error, "poll_match_cancelled");

      const missingPotm = await call("GET", `/api/v1/admin/matches/${missingLineup}/potm-eligibility`);
      assert.equal(missingPotm.statusCode, 200);
      assert.deepEqual(missingPotm.json<{ eligiblePlayers: unknown[]; missingLineupMatchIds: string[]; complete: boolean }>(), {
        eligiblePlayers: [],
        consideredMatchIds: [missingLineup],
        matchesWithLineup: [],
        missingLineupMatchIds: [missingLineup],
        complete: false,
      });

      const pom = await call(
        "GET",
        "/api/v1/admin/player-of-the-month/eligibility?periodStart=2026-10-01&periodEnd=2026-10-31",
      );
      assert.equal(pom.statusCode, 200);
      const pomEligibility = pom.json<{
        eligiblePlayers: Array<{ id: string }>;
        consideredMatchIds: string[];
        matchesWithLineup: string[];
        missingLineupMatchIds: string[];
        complete: boolean;
      }>();
      assert.deepEqual(
        pomEligibility.eligiblePlayers.map((player) => player.id),
        [playerA, playerB, playerC, playerK],
      );
      assert.deepEqual(new Set(pomEligibility.consideredMatchIds), new Set([
        officialMatch,
        startBoundary,
        endBoundary,
        otherSeason,
        missingLineup,
      ]));
      assert.deepEqual(new Set(pomEligibility.matchesWithLineup), new Set([
        officialMatch,
        startBoundary,
        endBoundary,
        otherSeason,
      ]));
      assert.deepEqual(pomEligibility.missingLineupMatchIds, [missingLineup]);
      assert.equal(pomEligibility.complete, false);

      const invalidDate = await call(
        "GET",
        "/api/v1/admin/player-of-the-month/eligibility?periodStart=2026-02-31&periodEnd=2026-10-31",
      );
      assert.equal(invalidDate.statusCode, 400);
      assert.equal(invalidDate.json<{ error: string }>().error, "request_validation_failed");

      const reversed = await call(
        "GET",
        "/api/v1/admin/player-of-the-month/eligibility?periodStart=2026-10-31&periodEnd=2026-10-01",
      );
      assert.equal(reversed.statusCode, 400);
      assert.equal(reversed.json<{ error: string }>().error, "poll_period_invalid");

      const missingQuery = await call("GET", "/api/v1/admin/player-of-the-month/eligibility");
      assert.equal(missingQuery.statusCode, 400);
      assert.equal(missingQuery.json<{ error: string }>().error, "request_validation_failed");
    });
  },
);

test("Admin lineup routes fail closed when admin auth is not configured", async () => {
  const pool = new Pool({ connectionString: "postgres://127.0.0.1:1/unused" });
  const app = createApp({ logger: false });
  registerLineupsRoutes(app, pool, undefined);
  await app.ready();
  try {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/admin/matches/${randomUUID()}/lineup`,
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json<{ error: string }>().error, "admin_auth_not_configured");
  } finally {
    await app.close();
    await pool.end();
  }
});
