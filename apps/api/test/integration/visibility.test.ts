import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("D6 overrides are admin-only, persistent, audited, and filtered from public match projections", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `visibility_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    const version = Number((await adminPool.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, `expected PostgreSQL 16, received ${version}`);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    const actor = { subject: "visibility-admin" };
    app = createApp({ logger: false, pool, verifyAdminToken: async (authorization) => {
      if (authorization === "Bearer visibility-admin") return actor;
      throw new DomainError(401, "invalid_access_token");
    } });
    await app.ready();

    const seasonId = randomUUID(), competitionId = randomUUID(), teamId = randomUUID(), opponentId = randomUUID();
    const matchId = randomUUID(), playerId = randomUUID(), eventId = randomUUID();
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES ($1,'visibility-season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES (1,'MAPI',$1,now())", [seasonId]);
    await pool.query("INSERT INTO competitions(id,season_id,name,category,is_official) VALUES ($1,$2,'League','league',true)", [competitionId, seasonId]);
    await pool.query("INSERT INTO competition_participants(id,competition_id,display_name) VALUES ($1,$3,'MAPI'),($2,$3,'Rivals')", [teamId, opponentId, competitionId]);
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, teamId]);
    await pool.query("INSERT INTO matches(id,season_id,competition_id,home_participant_id,away_participant_id,is_official,scheduled_at,status,published_at) VALUES ($1,$2,$3,$4,$5,true,now(),'completed',now())", [matchId, seasonId, competitionId, teamId, opponentId]);
    await pool.query("INSERT INTO players(id,display_name) VALUES ($1,'Hidden Scorer')", [playerId]);
    await pool.query("INSERT INTO match_results(match_id,team_score,opponent_score,home_score,away_score,recorded_by) VALUES ($1,1,0,1,0,$2)", [matchId, actor.subject]);
    await pool.query("INSERT INTO match_events(id,match_id,kind,team_side,period,minute,player_id,recorded_by) VALUES ($1,$2,'goal','team',1,9,$3,$4)", [eventId, matchId, playerId, actor.subject]);

    const headers = { authorization: "Bearer visibility-admin" };
    const base = { scopeType: "match", scopeId: matchId };
    const unauthenticated = await app.inject({ method: "GET", url: `/api/v1/admin/visibility?scopeType=match&scopeId=${matchId}` });
    assert.equal(unauthenticated.statusCode, 401);

    const scorerHidden = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      ...base, category: "goals", subjectId: eventId, fieldName: "scorer", mode: "hidden", reason: "Privacy correction",
    } });
    assert.equal(scorerHidden.statusCode, 200, scorerHidden.body);
    const listed = await app.inject({ method: "GET", url: `/api/v1/admin/visibility?scopeType=match&scopeId=${matchId}`, headers });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json<Array<{ actor: string }>>()[0]?.actor, actor.subject);

    const scoreboardUrl = `/api/v1/public/matches/${matchId}/scoreboard`;
    const publicRead = await app.inject({ method: "GET", url: scoreboardUrl });
    assert.equal(publicRead.statusCode, 200, publicRead.body);
    assert.equal(publicRead.headers["cache-control"], "no-store", "public scoreboard must not be cached across D6 changes");
    const publicDto = publicRead.json<{ teamScore: number | null; events: Array<{ id: string; player: unknown; minute: number | null }>; incompleteCategories: string[] }>();
    assert.equal(publicDto.teamScore, 1, "hiding scorer must not hide score");
    assert.deepEqual(publicDto.events.map((event) => event.id), [eventId]);
    assert.equal(publicDto.events[0]?.player, null);
    assert.deepEqual(publicDto.incompleteCategories, ["goals"]);
    assert.equal(publicRead.body.includes("Hidden Scorer"), false, "hidden values must not remain in serialized JSON");

    const hideEvent = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      ...base, category: "goals", subjectId: eventId, mode: "hidden",
    } });
    assert.equal(hideEvent.statusCode, 200, hideEvent.body);
    const hiddenEventRead = await app.inject({ method: "GET", url: scoreboardUrl });
    assert.equal(hiddenEventRead.statusCode, 200, hiddenEventRead.body);
    assert.equal(hiddenEventRead.json<{ events: unknown[]; teamScore: number }>().events.length, 0);
    assert.equal(hiddenEventRead.json<{ teamScore: number }>().teamScore, 1);

    const malformed = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: "not-a-uuid", category: "result", mode: "hidden",
    } });
    assert.equal(malformed.statusCode, 400);
    const crossScopeSubject = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "season", scopeId: randomUUID(), category: "goals", subjectId: eventId, mode: "hidden",
    } });
    assert.equal(crossScopeSubject.statusCode, 404);

    const cleared = await app.inject({ method: "DELETE", url: "/api/v1/admin/visibility", headers, payload: {
      ...base, category: "goals", subjectId: eventId,
    } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual(cleared.json(), { cleared: true });
    const clearedScorer = await app.inject({ method: "DELETE", url: "/api/v1/admin/visibility", headers, payload: {
      ...base, category: "goals", subjectId: eventId, fieldName: "scorer",
    } });
    assert.equal(clearedScorer.statusCode, 200, clearedScorer.body);
    const audit = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE entity_type='visibility_override'");
    assert.equal(audit.rows[0]?.n, 4);
    const restoredRead = await app.inject({ method: "GET", url: scoreboardUrl });
    assert.equal(restoredRead.json<{ events: unknown[] }>().events.length, 1);
    assert.ok(restoredRead.body.includes("Hidden Scorer"));

    const outgoingPlayerId = randomUUID();
    const incomingPlayerId = randomUUID();
    const outgoingSubjectId = randomUUID();
    const incomingSubjectId = randomUUID();
    const substitutionEventId = randomUUID();
    await pool.query(
      "INSERT INTO players(id,display_name) VALUES ($1,'Outgoing Player'),($2,'Incoming Player')",
      [outgoingPlayerId, incomingPlayerId],
    );
    await pool.query(
      "INSERT INTO match_lineup_subjects(id,match_id,player_id) VALUES ($1,$3,$4),($2,$3,$5)",
      [outgoingSubjectId, incomingSubjectId, matchId, outgoingPlayerId, incomingPlayerId],
    );
    await pool.query(
      `INSERT INTO match_events
         (id,match_id,kind,team_side,credited_side,period,minute,out_subject_id,in_subject_id,recorded_by)
       VALUES ($1,$2,'substitution','team','team',1,30,$3,$4,$5)`,
      [substitutionEventId, matchId, outgoingSubjectId, incomingSubjectId, actor.subject],
    );

    const hideOut = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/visibility",
      headers,
      payload: {
        ...base,
        category: "substitutions",
        subjectId: substitutionEventId,
        fieldName: "out",
        mode: "hidden",
      },
    });
    assert.equal(hideOut.statusCode, 200, hideOut.body);
    const publicAfterOut = await app.inject({ method: "GET", url: scoreboardUrl });
    assert.equal(publicAfterOut.statusCode, 200, publicAfterOut.body);
    const afterOut = publicAfterOut.json<{
      events: Array<{
        id: string;
        minute: number | null;
        outSubject: { subjectId: string } | null;
        inSubject: { subjectId: string } | null;
      }>;
      incompleteCategories: string[];
    }>();
    assert.equal(afterOut.events.find((event) => event.id === substitutionEventId)?.outSubject, null);
    assert.deepEqual(afterOut.events.find((event) => event.id === substitutionEventId)?.inSubject, {
      subjectId: incomingSubjectId,
      playerId: incomingPlayerId,
      displayName: "Incoming Player",
    });
    assert.deepEqual(afterOut.incompleteCategories, ["substitutions"]);
    assert.equal(publicAfterOut.body.includes("Outgoing Player"), false);

    const hideIn = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/visibility",
      headers,
      payload: {
        ...base,
        category: "substitutions",
        subjectId: substitutionEventId,
        fieldName: "in",
        mode: "hidden",
      },
    });
    assert.equal(hideIn.statusCode, 200, hideIn.body);
    const publicAfterIn = await app.inject({ method: "GET", url: scoreboardUrl });
    const afterIn = publicAfterIn.json<{
      events: Array<{
        id: string;
        minute: number | null;
        outSubject: unknown;
        inSubject: unknown;
      }>;
    }>();
    const substitutionAfterIn = afterIn.events.find((event) => event.id === substitutionEventId);
    assert.equal(substitutionAfterIn?.outSubject, null);
    assert.equal(substitutionAfterIn?.inSubject, null);
    assert.equal(publicAfterIn.body.includes("Incoming Player"), false);

    const hideMinute = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/visibility",
      headers,
      payload: {
        ...base,
        category: "substitutions",
        subjectId: substitutionEventId,
        fieldName: "minute",
        mode: "hidden",
      },
    });
    assert.equal(hideMinute.statusCode, 200, hideMinute.body);
    const publicAfterMinute = await app.inject({ method: "GET", url: scoreboardUrl });
    assert.equal(
      publicAfterMinute.json<{ events: Array<{ id: string; minute: number | null }> }>()
        .events.find((event) => event.id === substitutionEventId)?.minute,
      null,
    );

    const hideWholeSubstitution = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/visibility",
      headers,
      payload: { ...base, category: "substitutions", subjectId: substitutionEventId, mode: "hidden" },
    });
    assert.equal(hideWholeSubstitution.statusCode, 200, hideWholeSubstitution.body);
    const publicAfterWholeSubstitution = await app.inject({ method: "GET", url: scoreboardUrl });
    assert.equal(
      publicAfterWholeSubstitution.json<{ events: Array<{ id: string }> }>()
        .events.some((event) => event.id === substitutionEventId),
      false,
    );
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
