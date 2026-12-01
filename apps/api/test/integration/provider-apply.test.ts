import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createProviderRegistry, type ProviderAdapter } from "@myteam/integrations";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { ProviderService } from "../../src/platform/providers/provider-service.js";
import { applyProviderSnapshot } from "../../src/platform/providers/provider-apply.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

interface PhaseFacts {
  officiality: "confirmed" | "unconfirmed" | "unknown";
  score: { team: number; opponent: number };
  goals: Array<Record<string, unknown>>;
  yellowCards: Array<Record<string, unknown>>;
}

const basePayload = {
  competition: { name: "Campionato Apply", category: "league", isOfficial: true },
  participants: [
    { ref: "team-a", displayName: "MIA" },
    { ref: "team-b", displayName: "Loro" },
    { ref: "team-c", displayName: "Terzi" },
  ],
  matches: [
    { ref: "m1", homeRef: "team-b", awayRef: "team-c", scheduledDate: "2026-11-25", scheduledTime: "18:30" },
    { ref: "m2", homeRef: "team-a", awayRef: "team-b" },
  ],
};

function buildAdapter(phase: () => PhaseFacts | null): ProviderAdapter {
  return {
    id: "stub-mobile",
    capabilities: () => ({ discoveryKinds: ["committee"], categories: ["league"], attributes: ["score"] }),
    discover: async () => ({ providerId: "stub-mobile", items: [], stale: false, diagnostics: [] }),
    snapshot: async () => {
      const facts = phase();
      const playedAtUtc = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      return {
        providerId: "stub-mobile",
        externalReferences: ["group-1"],
        acquiredAt: new Date().toISOString(),
        status: "available" as const,
        diagnostics: [],
        validAcquisition: true,
        officiality: facts?.officiality ?? "unknown",
        categories: ["league"],
        attributes: ["score"],
        normalizedData: {
          ...basePayload,
          officiality: { byMatch: { m2: facts?.officiality ?? "unknown" } },
          ...(facts
            ? {
                facts: [
                  {
                    matchRef: "m2",
                    ...(facts ? { status: "completed" } : {}),
                    playedAtUtc,
                    officiality: facts.officiality,
                    score: facts.score,
                    manifest: { score: "complete", goal: "complete", yellow_card: "complete", red_card: "unsupported" },
                    events: { goal: facts.goals, yellow_card: facts.yellowCards },
                  },
                ],
              }
            : {}),
        },
      };
    },
  };
}

test("A4.5 apply: official provider results apply while events stay candidates and calendar facts apply", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `a45_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);

    let phase: PhaseFacts | null = null;
    const adapter = buildAdapter(() => phase);
    const registry = createProviderRegistry([adapter]);
    app = createApp({
      logger: false, pool,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer a45-admin") return { subject: "a45-admin" };
        throw new Error("invalid_access_token");
      },
      providerRegistry: registry,
      providerOfflineProviderIds: ["stub-mobile"],
    });
    await app.ready();
    const service = new ProviderService(pool, registry, {
      networkEnabled: false, offlineProviderIds: new Set(["stub-mobile"]),
    });
    const headers = { authorization: "Bearer a45-admin" };

    const season = await app.inject({
      method: "POST", url: "/api/v1/admin/seasons", headers,
      payload: { label: "2026/2027", startsOn: "2026-08-01", endsOn: "2027-07-31" },
    });
    assert.equal(season.statusCode, 201, season.payload);
    const seasonId = season.json<{ id: string }>().id;
    await pool.query(
      "INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES (1,'MAPI',$1,clock_timestamp())",
      [seasonId],
    );

    const snapshot = await app.inject({
      method: "POST", url: "/api/v1/admin/integrations/providers/stub-mobile/snapshots", headers,
      payload: { scopeRef: "group-1", requestId: randomUUID() },
    });
    assert.equal(snapshot.statusCode, 201, snapshot.payload);
    const snapshotId = snapshot.json<{ snapshotId: string }>().snapshotId;

    const imported = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "group-1" }, snapshotId,
        seasonId, ourParticipantRef: "team-a", confirmedSchedule: true, requestId: randomUUID(),
      },
    });
    assert.equal(imported.statusCode, 201, imported.payload);
    const importedBody = imported.json<{ competitionId: string; matchIds: string[] }>();
    const matchId = importedBody.matchIds[1]!;

    const players = [
      { id: randomUUID(), name: "Mario Rossi" },
      { id: randomUUID(), name: "Luca Bianchi" },
      { id: randomUUID(), name: "Aldo Verdi" },
    ];
    for (const player of players) {
      await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [player.id, player.name]);
    }
    const subjectIds: string[] = [];
    for (const player of players) {
      const subjectId = randomUUID();
      subjectIds.push(subjectId);
      await pool.query("INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1, $2, $3)", [
        subjectId, matchId, player.id,
      ]);
    }
    const [mario, luca, aldo] = subjectIds as [string, string, string];

    await pool.query(
      `INSERT INTO match_events
        (id, match_id, kind, team_side, credited_side, subtype, period, minute, scorer_subject_id, source_kind, recorded_by)
       VALUES ($1,$2,'goal','team','team','regular',1,10,$3,'live_command','ios')`,
      [randomUUID(), matchId, mario],
    );
    const excessLiveGoal = randomUUID();
    await pool.query(
      `INSERT INTO match_events
        (id, match_id, kind, team_side, credited_side, subtype, period, minute, scorer_subject_id, source_kind, recorded_by)
       VALUES ($1,$2,'goal','team','team','regular',2,50,$3,'live_command','ios')`,
      [excessLiveGoal, matchId, aldo],
    );
    const excessLiveCard = randomUUID();
    await pool.query(
      `INSERT INTO match_events
        (id, match_id, kind, team_side, credited_side, subtype, period, minute, subject_id, source_kind, recorded_by)
       VALUES ($1,$2,'yellow_card','team','team',NULL,1,30,$3,'live_command','ios')`,
      [excessLiveCard, matchId, luca],
    );
    const adminGoal = randomUUID();
    await pool.query(
      `INSERT INTO match_events
        (id, match_id, kind, team_side, credited_side, subtype, period, minute, scorer_subject_id, source_kind, recorded_by)
       VALUES ($1,$2,'goal','team','team','regular',2,70,$3,'admin_entry','a45-admin')`,
      [adminGoal, matchId, luca],
    );
    await pool.query(
      `INSERT INTO match_results (match_id, team_score, opponent_score, source_kind, recorded_by)
       VALUES ($1, 1, 0, 'live_goal', 'ios')`,
      [matchId],
    );

    phase = {
      officiality: "confirmed",
      score: { team: 2, opponent: 1 },
      goals: [
        { ref: "pg1", side: "team", subtype: "regular", period: 1, minute: 10, personRef: "p1", personName: "Mario Rossi" },
      ],
      yellowCards: [],
    };

    const runOne = await service.syncNow({ subject: "a45-admin" }, importedBody.competitionId, { requestId: randomUUID() });
    const completed = await service.executeSyncRun("a45-admin", runOne.runId);
    assert.equal(completed.state, "completed");
    assert.equal(completed.appliedCount, 1);
    assert.equal(completed.conflictCount, 0);

    const result = await pool.query<{ team_score: number; opponent_score: number; source_kind: string }>(
      "SELECT team_score, opponent_score, source_kind FROM match_results WHERE match_id=$1", [matchId],
    );
    assert.deepEqual(result.rows[0], { team_score: 2, opponent_score: 1, source_kind: "external_official" });

    const liveGoal = await pool.query<{ source_kind: string; minute: number | null }>(
      "SELECT source_kind, minute FROM match_events WHERE match_id=$1 AND scorer_subject_id=$2 AND retired_at IS NULL",
      [matchId, mario],
    );
    assert.deepEqual(liveGoal.rows[0], { source_kind: "live_command", minute: 10 });

    const retired = await pool.query<{ id: string }>(
      "SELECT id FROM match_events WHERE id=ANY($1::uuid[]) AND retired_at IS NOT NULL ORDER BY id",
      [[excessLiveGoal, excessLiveCard]],
    );
    assert.equal(retired.rowCount, 0);

    const admin = await pool.query<{ source_kind: string; retired_at: Date | null }>(
      "SELECT source_kind, retired_at FROM match_events WHERE id=$1", [adminGoal],
    );
    assert.deepEqual(admin.rows[0], { source_kind: "admin_entry", retired_at: null });

    const opponentPlaceholder = await pool.query<{ id: string }>(
      `SELECT id FROM match_events
       WHERE match_id=$1 AND kind='goal' AND credited_side='opponent'
         AND source_kind='score_placeholder' AND retired_at IS NULL`,
      [matchId],
    );
    assert.equal(opponentPlaceholder.rowCount, 1);
    const opponentGoalId = opponentPlaceholder.rows[0]!.id;
    const correctedOpponentGoal = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/matches/${matchId}/events/${opponentGoalId}`,
      headers,
      payload: { period: 2, minute: 6, reason: "minuto rilevato dall'amministratore" },
    });
    assert.equal(correctedOpponentGoal.statusCode, 200, correctedOpponentGoal.payload);
    assert.deepEqual(
      (({ side, period, minute, player, assist }) => ({ side, period, minute, player, assist }))(
        correctedOpponentGoal.json(),
      ),
      { side: "opponent", period: 2, minute: 6, player: null, assist: null },
    );

    const link = await pool.query<{ internal_id: string }>(
      "SELECT l.internal_id FROM provider_external_links l WHERE l.entity_kind='event' AND l.external_ref='pg1'",
    );
    assert.equal(link.rowCount, 0);

    const authority = await pool.query<{ field_name: string; source_kind: string }>(
      "SELECT field_name, source_kind FROM csi_field_authority WHERE entity_type='match' AND entity_id=$1 ORDER BY field_name",
      [matchId],
    );
    assert.deepEqual(authority.rows.map((row) => [row.field_name, row.source_kind]), [
      ["playedAtUtc", "external_official"],
      ["result", "external_official"],
      ["status", "external_official"],
    ]);

    // Candidate event matching never changes the public Core event stream.
    const publicEvents = await pool.query(
      `SELECT 1 FROM (SELECT * FROM match_events WHERE retired_at IS NULL) e WHERE e.match_id=$1`, [matchId],
    );
    assert.equal(publicEvents.rowCount, 5);

    // Replay of the same official report must not duplicate events or links.
    const runTwo = await service.syncNow({ subject: "a45-admin" }, importedBody.competitionId, { requestId: randomUUID() });
    const replay = await service.executeSyncRun("a45-admin", runTwo.runId);
    assert.equal(replay.state, "completed");
    const activeAfterReplay = await pool.query<{ count: string }>(
      "SELECT count(*)::text FROM match_events WHERE match_id=$1 AND retired_at IS NULL", [matchId],
    );
    assert.equal(activeAfterReplay.rows[0]!.count, "5");
    const links = await pool.query<{ count: string }>(
      "SELECT count(*)::text FROM provider_external_links WHERE entity_kind='event'", [],
    );
    assert.equal(links.rows[0]!.count, "0");

    // Active LIVE session: the fence blocks the apply and records a conflict.
    await pool.query(
      `INSERT INTO live_sessions (id, match_id, owner_subject, client_id, possession_proof_hash)
       VALUES ($1,$2,'a45-admin','ios-1',$3)`,
      [randomUUID(), matchId, "a".repeat(64)],
    );
    phase = { ...phase, score: { team: 4, opponent: 2 } };
    const runBlocked = await service.syncNow({ subject: "a45-admin" }, importedBody.competitionId, { requestId: randomUUID() });
    const blocked = await service.executeSyncRun("a45-admin", runBlocked.runId);
    assert.equal(blocked.state, "completed");
    assert.equal(blocked.conflictCount, 1);
    const guarded = await pool.query<{ team_score: number }>(
      "SELECT team_score FROM match_results WHERE match_id=$1", [matchId],
    );
    assert.equal(guarded.rows[0]!.team_score, 2);
    const fenceConflict = await pool.query<{ reason_code: string }>(
      "SELECT reason_code FROM provider_conflicts WHERE reason_code='live_session_active'",
    );
    assert.equal(fenceConflict.rowCount, 1);

    // Releasing LIVE permits official provider results again.
    await pool.query("UPDATE live_sessions SET state='terminated', ended_at=now(), ended_by='a45-admin', termination='owner' WHERE match_id=$1", [matchId]);
    const runReleased = await service.syncNow({ subject: "a45-admin" }, importedBody.competitionId, { requestId: randomUUID() });
    const released = await service.executeSyncRun("a45-admin", runReleased.runId);
    assert.equal(released.state, "completed");
    const updated = await pool.query<{ team_score: number; opponent_score: number }>(
      "SELECT team_score, opponent_score FROM match_results WHERE match_id=$1", [matchId],
    );
    assert.deepEqual(updated.rows[0], { team_score: 4, opponent_score: 2 });
    const preservedCorrection = await pool.query<{
      source_kind: string; period: number | null; minute: number | null;
      scorer_subject_id: string | null; retired_at: Date | null;
    }>(
      `SELECT source_kind, period, minute, scorer_subject_id, retired_at
       FROM match_events WHERE id=$1`,
      [opponentGoalId],
    );
    assert.deepEqual(preservedCorrection.rows[0], {
      source_kind: "admin_correction", period: 2, minute: 6,
      scorer_subject_id: null, retired_at: null,
    });

    // A provisional numeric result is published with its officiality retained.
    phase = { officiality: "unconfirmed", score: { team: 9, opponent: 9 }, goals: [], yellowCards: [] };
    const runUnofficial = await service.syncNow({ subject: "a45-admin" }, importedBody.competitionId, { requestId: randomUUID() });
    const unofficial = await service.executeSyncRun("a45-admin", runUnofficial.runId);
    assert.equal(unofficial.state, "completed");
    const acceptedProvisional = await pool.query<{ team_score: number; opponent_score: number; source_kind: string }>(
      "SELECT team_score, opponent_score, source_kind FROM match_results WHERE match_id=$1", [matchId],
    );
    assert.deepEqual(acceptedProvisional.rows[0], {
      team_score: 9, opponent_score: 9, source_kind: "external_unofficial",
    });
    const preservedAfterResultSync = await pool.query<{
      source_kind: string; period: number | null; minute: number | null; retired_at: Date | null;
    }>(
      "SELECT source_kind, period, minute, retired_at FROM match_events WHERE id=$1",
      [opponentGoalId],
    );
    assert.deepEqual(preservedAfterResultSync.rows[0], {
      source_kind: "admin_correction", period: 2, minute: 6, retired_at: null,
    }, "result synchronization must retain the Admin's period and minute correction");
    const stillActive = await pool.query<{ count: string }>(
      "SELECT count(*)::text FROM match_events WHERE match_id=$1 AND retired_at IS NULL AND source_kind <> 'score_placeholder'", [matchId],
    );
    assert.equal(stillActive.rows[0]!.count, "5");
    const stillPlaceholder = await pool.query<{ count: string }>(
      "SELECT count(*)::text FROM match_events WHERE match_id=$1 AND retired_at IS NULL AND source_kind = 'score_placeholder'", [matchId],
    );
    assert.equal(stillPlaceholder.rows[0]!.count, "14");
    const goalTotalsBySide = await pool.query<{ credited_side: string; count: string }>(
      `SELECT credited_side, count(*)::text
       FROM match_events
       WHERE match_id=$1 AND kind='goal' AND retired_at IS NULL
       GROUP BY credited_side`,
      [matchId],
    );
    assert.deepEqual(
      Object.fromEntries(goalTotalsBySide.rows.map((row) => [row.credited_side, row.count])),
      { team: "9", opponent: "9" },
      "a provisional provider score must create unattributed goals for both sides",
    );
    const publicScoreboard = await app.inject({
      method: "GET", url: `/api/v1/public/matches/${matchId}/scoreboard`,
    });
    assert.equal(publicScoreboard.statusCode, 200, publicScoreboard.payload);
    const publicScoreboardBody = publicScoreboard.json<{
      teamScore: number; opponentScore: number; events: Array<{ kind: string }>;
    }>();
    assert.deepEqual([publicScoreboardBody.teamScore, publicScoreboardBody.opponentScore], [9, 9]);
    assert.equal(publicScoreboardBody.events.filter((event) => event.kind === "goal").length, 18);
  } finally {
    if (app) await app.close();
    if (pool) { await pool.end(); }
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("A4.5 apply: candidate event components never remove or promote LIVE events", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `a45b_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);

    const seasonId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1,'2026/2027','2026-08-01','2027-07-31')", [seasonId]);
    const competitionId = randomUUID();
    await pool.query(
      "INSERT INTO competitions (id, name, category, is_official, season_id) VALUES ($1,'Apply B','league',true,$2)",
      [competitionId, seasonId],
    );
    const ourParticipantId = randomUUID();
    const opponentParticipantId = randomUUID();
    await pool.query(
      `INSERT INTO competition_participants (id, competition_id, display_name, provider_key, external_ref, source_kind)
       VALUES ($1,$3,'MIA','stub','team-a','external_official'),($2,$3,'Loro','stub','team-b','external_official')`,
      [ourParticipantId, opponentParticipantId, competitionId],
    );
    // The real import flow always sets our_participant_id and the match sides;
    // the legacy team/opponent score shape needs them to orient the match.
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, ourParticipantId]);
    const matchId = randomUUID();
    await pool.query(
      `INSERT INTO matches (id, season_id, opponent_id, competition_id, is_official, status, home_participant_id, away_participant_id)
       VALUES ($1,$2,NULL,$3,true,'completed',$4,$5)`,
      [matchId, seasonId, competitionId, ourParticipantId, opponentParticipantId],
    );
    const bindingId = randomUUID();
    await pool.query(
      `INSERT INTO provider_bindings
        (id, competition_id, provider_id, source_ref, our_external_participant_ref, bound_at_utc, cutoff_at_utc, actor_subject, request_id)
       VALUES ($1,$2,'stub-mobile',$3::jsonb,'team-a',now() - interval '30 days',now() - interval '30 days','a45-admin',$4)`,
      [bindingId, competitionId, JSON.stringify({ ref: "group-1" }), randomUUID()],
    );
    await pool.query(
      `INSERT INTO provider_external_links (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
       VALUES ($1,$2,'match','m2',$3,'confirmed',1)`,
      [randomUUID(), bindingId, matchId],
    );
    const playerId = randomUUID();
    await pool.query("INSERT INTO players (id, display_name) VALUES ($1,'Mario Rossi')", [playerId]);
    const subjectId = randomUUID();
    await pool.query("INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1,$2,$3)", [subjectId, matchId, playerId]);
    for (const minute of [11, 12]) {
      const eventId = randomUUID();
      await pool.query(
        `INSERT INTO match_events
          (id, match_id, kind, team_side, credited_side, subtype, period, minute, scorer_subject_id, source_kind, recorded_by)
         VALUES ($1,$2,'goal','team','team','regular',1,$3,$4,'live_command','ios')`,
        [eventId, matchId, minute, subjectId],
      );
    }
    const liveCard = randomUUID();
    await pool.query(
      `INSERT INTO match_events
        (id, match_id, kind, team_side, credited_side, subtype, period, minute, subject_id, source_kind, recorded_by)
       VALUES ($1,$2,'yellow_card','team','team',NULL,1,30,$3,'live_command','ios')`,
      [liveCard, matchId, subjectId],
    );
    await pool.query(
      `INSERT INTO match_results (match_id, team_score, opponent_score, source_kind, recorded_by)
       VALUES ($1, 2, 0, 'live_goal', 'ios')`,
      [matchId],
    );

    const snapshotId = randomUUID();
    const normalized = {
      competition: { name: "Apply B", category: "league", isOfficial: true },
      participants: [{ ref: "team-a", displayName: "MIA" }, { ref: "team-b", displayName: "Loro" }],
      matches: [],
      officiality: { byMatch: { m2: "confirmed" } },
      facts: [{
        matchRef: "m2",
        playedAtUtc: new Date(Date.now() - 60_000).toISOString(),
        officiality: "confirmed",
        score: { team: 3, opponent: 0 },
        manifest: { score: "complete", goal: "complete", yellow_card: "incomplete", red_card: "unsupported" },
        events: {
          goal: [
            { ref: "pg1", side: "team", subtype: "regular", period: 1, minute: 11, personRef: null, personName: "Mario Rossi" },
            { ref: "pg2", side: "team", subtype: "regular", period: 1, minute: 12, personRef: null, personName: "Mario Rossi" },
          ],
          yellow_card: [],
        },
      }],
    };
    await pool.query(
      `INSERT INTO provider_snapshots
        (id, binding_id, provider_id, scope_ref, acquired_at, valid_acquisition, officiality_by_match,
         capabilities_version, normalized_payload_digest, normalized_data, status)
       VALUES ($1,$2,'stub-mobile','group-1',now(),true,$3::jsonb,'1',$4,$5::jsonb,'available')`,
      [snapshotId, bindingId, JSON.stringify({ m2: "confirmed" }), "0".repeat(64), JSON.stringify(normalized)],
    );

    const outcome = await applyProviderSnapshot(pool, {
      bindingId, competitionId, snapshotId, providerId: "stub-mobile", actorSubject: "a45-admin",
    });
    assert.equal(outcome.appliedMatches, 1);
    assert.equal(outcome.conflicts, 0);

    const active = await pool.query<{ count: string }>(
      "SELECT count(*)::text FROM match_events WHERE match_id=$1 AND retired_at IS NULL AND source_kind <> 'score_placeholder'", [matchId],
    );
    assert.equal(active.rows[0]!.count, "3");
    const placeholders = await pool.query<{ count: string }>(
      "SELECT count(*)::text FROM match_events WHERE match_id=$1 AND retired_at IS NULL AND source_kind = 'score_placeholder'", [matchId],
    );
    assert.equal(placeholders.rows[0]!.count, "1", "the team score keeps its unattributed remainder");
    const card = await pool.query<{ retired_at: Date | null }>("SELECT retired_at FROM match_events WHERE id=$1", [liveCard]);
    assert.equal(card.rows[0]!.retired_at, null);
    const conflicts = await pool.query("SELECT 1 FROM provider_conflicts");
    assert.equal(conflicts.rowCount, 0);
    const links = await pool.query("SELECT 1 FROM provider_external_links WHERE entity_kind='event'");
    assert.equal(links.rowCount, 0);
    const result = await pool.query<{ team_score: number }>("SELECT team_score FROM match_results WHERE match_id=$1", [matchId]);
    assert.equal(result.rows[0]!.team_score, 3);
  } finally {
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("A4.5a apply: official score pairs are applied and third-party scores remain valid", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `a45c_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    const db = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    pool = db;
    await applyMigrations(db);

    const seasonId = randomUUID();
    await db.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'2026/27','2026-08-01','2027-07-31')", [seasonId]);
    const competitionId = randomUUID();
    await db.query(
      "INSERT INTO competitions (id,season_id,name,category,is_official) VALUES ($1,$2,'A4.5a','league',true)",
      [competitionId, seasonId],
    );
    const [teamA, teamB, teamC, teamD] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO competition_participants (id,competition_id,display_name)
       VALUES ($1,$5,'MIA'),($2,$5,'Loro'),($3,$5,'Terzi C'),($4,$5,'Terzi D')`,
      [teamA, teamB, teamC, teamD, competitionId],
    );
    await db.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, teamA]);

    const ownHome = randomUUID();
    const ownAway = randomUUID();
    const thirdParty = randomUUID();
    const insertMatch = (id: string, home: string, away: string) => db.query(
      `INSERT INTO matches (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,status)
       VALUES ($1,$2,$3,$4,$5,true,'unknown')`,
      [id, seasonId, competitionId, home, away],
    );
    await insertMatch(ownHome, teamA, teamB);
    await insertMatch(ownAway, teamB, teamA);
    await insertMatch(thirdParty, teamC, teamD);

    const bindingId = randomUUID();
    await db.query(
      `INSERT INTO provider_bindings
        (id,competition_id,provider_id,source_ref,our_external_participant_ref,bound_at_utc,cutoff_at_utc,actor_subject,request_id)
       VALUES ($1,$2,'stub-mobile',$3::jsonb,'team-a',now() - interval '30 days',now() - interval '30 days','a45-admin',$4)`,
      [bindingId, competitionId, JSON.stringify({ ref: "group-1" }), randomUUID()],
    );
    const link = (kind: string, ref: string, internalId: string) => db.query(
      `INSERT INTO provider_external_links (id,binding_id,entity_kind,external_ref,internal_id,status,confidence)
       VALUES ($1,$2,$3,$4,$5,'confirmed',1)`,
      [randomUUID(), bindingId, kind, ref, internalId],
    );
    await link("participant", "team-a", teamA);
    await link("participant", "team-b", teamB);
    await link("participant", "team-c", teamC);
    await link("participant", "team-d", teamD);
    await link("match", "m-own-home", ownHome);
    await link("match", "m-own-away", ownAway);
    await link("match", "m-third", thirdParty);

    const manifest = { score: "complete", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" };
    const insertSnapshot = async (facts: unknown[]): Promise<string> => {
      const snapshotId = randomUUID();
      const normalized = {
        competition: { name: "A4.5a", category: "league", isOfficial: true },
        participants: [
          { ref: "team-a", displayName: "MIA" },
          { ref: "team-b", displayName: "Loro" },
          { ref: "team-c", displayName: "Terzi C" },
          { ref: "team-d", displayName: "Terzi D" },
        ],
        matches: [],
        officiality: { byMatch: { "m-own-home": "confirmed", "m-own-away": "confirmed", "m-third": "confirmed" } },
        facts,
      };
      await db.query(
        `INSERT INTO provider_snapshots
          (id,binding_id,provider_id,scope_ref,acquired_at,valid_acquisition,officiality_by_match,
           capabilities_version,normalized_payload_digest,normalized_data,status)
         VALUES ($1,$2,'stub-mobile','group-1',now(),true,$3::jsonb,'1',$4,$5::jsonb,'available')`,
        [snapshotId, bindingId, JSON.stringify(normalized.officiality.byMatch), "0".repeat(64), JSON.stringify(normalized)],
      );
      return snapshotId;
    };

    const playedAtUtc = new Date().toISOString();
    const snapshotId = await insertSnapshot([
      {
        matchRef: "m-own-home", status: "completed", playedAtUtc, officiality: "confirmed", manifest,
        score: { homeRef: "team-a", awayRef: "team-b", homeScore: 3, awayScore: 1 },
        events: { goal: [], yellow_card: [] },
      },
      {
        matchRef: "m-own-away", status: "completed", playedAtUtc, officiality: "confirmed", manifest,
        score: { homeRef: "team-b", awayRef: "team-a", homeScore: 2, awayScore: 0 },
        events: { goal: [], yellow_card: [] },
      },
      {
        matchRef: "m-third", status: "completed", playedAtUtc, officiality: "confirmed", manifest,
        score: { homeRef: "team-c", awayRef: "team-d", homeScore: 1, awayScore: 1 },
        events: { goal: [], yellow_card: [] },
      },
    ]);

    const outcome = await applyProviderSnapshot(db, {
      bindingId, competitionId, snapshotId, providerId: "stub-mobile", actorSubject: "a45-admin",
    });
    assert.equal(outcome.appliedMatches, 3);
    assert.equal(outcome.conflicts, 0);

    const results = await db.query<{ team_score: number | null; opponent_score: number | null; home_score: number | null; away_score: number | null }>(
      "SELECT team_score, opponent_score, home_score, away_score FROM match_results ORDER BY match_id",
    );
    assert.equal(results.rowCount, 3);
    assert.deepEqual(
      results.rows
        .map((row) => [row.team_score, row.opponent_score, row.home_score, row.away_score])
        .sort((a, b) => (a[0] ?? -1) - (b[0] ?? -1)),
      [
      [null, null, 1, 1],
      [0, 2, 2, 0],
      [3, 1, 3, 1],
      ],
    );
    const statuses = await db.query<{ status: string; count: string }>(
      "SELECT status, count(*)::text AS count FROM matches GROUP BY status",
    );
    assert.deepEqual(statuses.rows, [{ status: "completed", count: "3" }]);
    const conflicts = await db.query("SELECT 1 FROM provider_conflicts");
    assert.equal(conflicts.rowCount, 0);
  } finally {
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("A4.5a apply: attested calendar, venue and effective date honour admin authority and omission", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `a45d_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  let restartPool: Pool | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    const db = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    pool = db;
    await applyMigrations(db);

    const seasonId = randomUUID();
    await db.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'2026/27','2026-08-01','2027-07-31')", [seasonId]);
    const competitionId = randomUUID();
    await db.query(
      "INSERT INTO competitions (id,season_id,name,category,is_official) VALUES ($1,$2,'A4.5a fields','league',true)",
      [competitionId, seasonId],
    );
    const [teamA, teamB, teamC, teamD] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO competition_participants (id,competition_id,display_name)
       VALUES ($1,$5,'MIA'),($2,$5,'Loro'),($3,$5,'Terzi C'),($4,$5,'Terzi D')`,
      [teamA, teamB, teamC, teamD, competitionId],
    );
    await db.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, teamA]);

    const ownMatch = randomUUID();
    const awayMatch = randomUUID();
    const tbdMatch = randomUUID();
    const postponedMatch = randomUUID();
    const cutoffMatch = randomUUID();
    await db.query(
      `INSERT INTO matches
        (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,status,
         scheduled_date,scheduled_time,venue)
       VALUES ($1,$2,$3,$4,$5,true,'scheduled','2026-11-25','18:30','Old Ground')`,
      [ownMatch, seasonId, competitionId, teamA, teamB],
    );
    await db.query(
      `INSERT INTO matches
        (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,status,
         scheduled_date,scheduled_time,venue)
       VALUES ($1,$2,$3,$4,$5,true,'scheduled','2026-11-26','15:00','Old Away Ground')`,
      [awayMatch, seasonId, competitionId, teamB, teamA],
    );
    await db.query(
      `INSERT INTO matches (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,status,played_on)
       VALUES ($1,$2,$3,$4,$5,true,'to_be_scheduled','2026-12-10')`,
      [tbdMatch, seasonId, competitionId, teamC, teamD],
    );
    await db.query(
      `INSERT INTO matches (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,status,played_on)
       VALUES ($1,$2,$3,$4,$5,true,'postponed','2026-12-10')`,
      [postponedMatch, seasonId, competitionId, teamC, teamD],
    );
    await db.query(
      `INSERT INTO matches
        (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,status,
         scheduled_date,scheduled_time,venue)
       VALUES ($1,$2,$3,$4,$5,true,'scheduled','2026-11-01','15:00','Old Cutoff')`,
      [cutoffMatch, seasonId, competitionId, teamC, teamD],
    );

    const bindingId = randomUUID();
    await db.query(
      `INSERT INTO provider_bindings
        (id,competition_id,provider_id,source_ref,our_external_participant_ref,bound_at_utc,cutoff_at_utc,time_zone,actor_subject,request_id)
       VALUES ($1,$2,'stub-mobile',$3::jsonb,'team-a','2026-11-15T12:00:00Z','2026-11-15T12:00:00Z','Europe/Rome','a45-admin',$4)`,
      [bindingId, competitionId, JSON.stringify({ ref: "group-1" }), randomUUID()],
    );
    const link = (kind: string, ref: string, internalId: string) => db.query(
      `INSERT INTO provider_external_links (id,binding_id,entity_kind,external_ref,internal_id,status,confidence)
       VALUES ($1,$2,$3,$4,$5,'confirmed',1)`,
      [randomUUID(), bindingId, kind, ref, internalId],
    );
    await link("participant", "team-a", teamA);
    await link("participant", "team-b", teamB);
    await link("participant", "team-c", teamC);
    await link("participant", "team-d", teamD);
    await link("match", "m-own", ownMatch);
    await link("match", "m-away", awayMatch);
    await link("match", "m-tbd", tbdMatch);
    await link("match", "m-postponed", postponedMatch);
    await link("match", "m-cutoff", cutoffMatch);

    const manifest = { score: "complete", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" };
    const insertSnapshot = async (facts: unknown[]): Promise<string> => {
      const snapshotId = randomUUID();
      const normalized = {
        competition: { name: "A4.5a fields", category: "league", isOfficial: true },
        participants: [
          { ref: "team-a", displayName: "MIA" },
          { ref: "team-b", displayName: "Loro" },
          { ref: "team-c", displayName: "Terzi C" },
          { ref: "team-d", displayName: "Terzi D" },
        ],
        matches: [],
        officiality: {
          byMatch: {
            "m-own": "confirmed", "m-away": "confirmed",
            "m-tbd": "confirmed", "m-postponed": "confirmed", "m-cutoff": "confirmed",
          },
        },
        facts,
      };
      await db.query(
        `INSERT INTO provider_snapshots
          (id,binding_id,provider_id,scope_ref,acquired_at,valid_acquisition,officiality_by_match,
           capabilities_version,normalized_payload_digest,normalized_data,status)
         VALUES ($1,$2,'stub-mobile','group-1',now(),true,$3::jsonb,'1',$4,$5::jsonb,'available')`,
        [snapshotId, bindingId, JSON.stringify(normalized.officiality.byMatch), "0".repeat(64), JSON.stringify(normalized)],
      );
      return snapshotId;
    };

    const apply = (snapshotId: string) => applyProviderSnapshot(db, {
      bindingId, competitionId, snapshotId, providerId: "stub-mobile", actorSubject: "a45-admin",
    });

    // First snapshot: every attested field is written once.
    const first = await insertSnapshot([
      {
        matchRef: "m-own",
        scheduledDate: "2026-12-01",
        scheduledTime: "20:45",
        venue: "New Ground",
        playedOn: "2026-12-01",
        playedAtUtc: "2026-12-01T19:45:00.000Z",
        officiality: "confirmed",
        manifest,
        score: { homeRef: "team-a", awayRef: "team-b", homeScore: 3, awayScore: 1 },
        events: { goal: [], yellow_card: [] },
      },
      {
        matchRef: "m-away",
        scheduledDate: "2026-12-02",
        scheduledTime: "18:15",
        venue: "Away New Ground",
        playedOn: "2026-12-02",
        playedAtUtc: "2026-12-02T17:15:00.000Z",
        officiality: "confirmed",
        manifest,
        score: { homeRef: "team-b", awayRef: "team-a", homeScore: 2, awayScore: 0 },
        events: { goal: [], yellow_card: [] },
      },
    ]);
    const firstOutcome = await apply(first);
    assert.equal(firstOutcome.appliedMatches, 2);
    assert.equal(firstOutcome.conflicts, 0);

    const readMatch = async (id: string) => (await db.query<{
      status: string; scheduled_date: string | null; scheduled_time: string | null; venue: string | null;
      scheduled_at: Date | null; played_on: string | null; played_at_utc: Date | null; schedule_revision: number;
    }>(
      `SELECT status, scheduled_date::text AS scheduled_date, scheduled_time, venue, scheduled_at,
              played_on::text AS played_on, played_at_utc, schedule_revision
       FROM matches WHERE id=$1`,
      [id],
    )).rows[0]!;

    const afterFirst = await readMatch(ownMatch);
    assert.equal(afterFirst.scheduled_date, "2026-12-01");
    assert.equal(afterFirst.scheduled_time, "20:45");
    assert.equal(afterFirst.venue, "New Ground");
    assert.equal(afterFirst.played_on, "2026-12-01");
    assert.equal(afterFirst.played_at_utc?.toISOString(), "2026-12-01T19:45:00.000Z");
    assert.equal(afterFirst.scheduled_at?.toISOString(), "2026-12-01T19:45:00.000Z");
    assert.equal(afterFirst.schedule_revision, 2);

    const afterFirstAway = await readMatch(awayMatch);
    assert.equal(afterFirstAway.scheduled_date, "2026-12-02");
    assert.equal(afterFirstAway.scheduled_time, "18:15");
    assert.equal(afterFirstAway.venue, "Away New Ground");
    assert.equal(afterFirstAway.played_on, "2026-12-02");
    assert.equal(afterFirstAway.played_at_utc?.toISOString(), "2026-12-02T17:15:00.000Z");
    assert.equal(afterFirstAway.scheduled_at?.toISOString(), "2026-12-02T17:15:00.000Z");
    assert.equal(afterFirstAway.schedule_revision, 2);

    const history = await db.query<{
      source_kind: string; scheduled_date: string; scheduled_time: string; venue: string; schedule_revision: number; status: string;
    }>(
      `SELECT source_kind, scheduled_date::text AS scheduled_date, scheduled_time, venue, schedule_revision, status
       FROM match_schedule_history WHERE match_id=$1 ORDER BY recorded_at DESC, id DESC LIMIT 1`,
      [ownMatch],
    );
    assert.deepEqual(history.rows[0], {
      source_kind: "external_official", scheduled_date: "2026-12-01", scheduled_time: "20:45",
      venue: "New Ground", schedule_revision: 2, status: "scheduled",
    });

    const authority = await db.query<{ field_name: string; source_kind: string; is_admin_override: boolean }>(
      `SELECT field_name, source_kind, is_admin_override FROM csi_field_authority
       WHERE entity_type='match' AND entity_id=$1 ORDER BY field_name`,
      [ownMatch],
    );
    const authorityByField = new Map(authority.rows.map((row) => [row.field_name, row]));
    for (const field of ["scheduledDate", "scheduledTime", "venue", "playedOn", "playedAtUtc"]) {
      assert.deepEqual(authorityByField.get(field), { field_name: field, source_kind: "external_official", is_admin_override: false });
    }

    const audit = await db.query<{ operation: string }>(
      "SELECT operation FROM audit_events WHERE entity_id=$1 ORDER BY recorded_at, id",
      [ownMatch],
    );
    const operations = new Set(audit.rows.map((row) => row.operation));
    for (const operation of ["provider_schedule_applied", "provider_venue_applied", "provider_played_date_applied", "provider_played_instant_applied"]) {
      assert.ok(operations.has(operation), `missing audit ${operation}`);
    }

    // Second snapshot: omitted fields keep the stored value.
    const second = await insertSnapshot([{
      matchRef: "m-own",
      scheduledDate: "2026-12-02",
      officiality: "confirmed",
      manifest,
      score: { homeRef: "team-a", awayRef: "team-b", homeScore: 3, awayScore: 1 },
      events: { goal: [], yellow_card: [] },
    }]);
    const secondOutcome = await apply(second);
    assert.equal(secondOutcome.appliedMatches, 1);
    assert.equal(secondOutcome.conflicts, 0);
    const afterSecond = await readMatch(ownMatch);
    assert.equal(afterSecond.scheduled_date, "2026-12-02");
    assert.equal(afterSecond.scheduled_time, "20:45");
    assert.equal(afterSecond.venue, "New Ground");
    assert.equal(afterSecond.played_on, "2026-12-01");
    assert.equal(afterSecond.played_at_utc?.toISOString(), "2026-12-01T19:45:00.000Z");
    assert.equal(afterSecond.schedule_revision, 3);

    // An explicit admin correction establishes per-field authority.
    app = createApp({
      logger: false, pool: db,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer a45-admin") return { subject: "a45-admin" };
        throw new Error("invalid_access_token");
      },
    });
    await app.ready();
    const adminCorrection = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${ownMatch}/reschedule`,
      headers: { authorization: "Bearer a45-admin" },
      payload: {
        expectedRevision: 3,
        scheduledDate: "2026-12-03",
        scheduledTime: "21:00",
        venue: "Admin Ground",
        reason: "admin correction",
      },
    });
    assert.equal(adminCorrection.statusCode, 200, adminCorrection.payload);
    const adminAuthority = await db.query<{ field_name: string; is_admin_override: boolean }>(
      `SELECT field_name, is_admin_override FROM csi_field_authority
       WHERE entity_type='match' AND entity_id=$1 AND field_name IN ('scheduledDate','scheduledTime','venue')`,
      [ownMatch],
    );
    assert.equal(adminAuthority.rows.length, 3);
    assert.ok(adminAuthority.rows.every((row) => row.is_admin_override));

    // A newer provider snapshot cannot overwrite admin-owned fields but still
    // applies an independent one (`playedOn`).
    const third = await insertSnapshot([{
      matchRef: "m-own",
      scheduledDate: "2026-12-09",
      scheduledTime: "09:00",
      venue: "Provider Ground",
      playedOn: "2026-12-04",
      officiality: "confirmed",
      manifest,
      score: { homeRef: "team-a", awayRef: "team-b", homeScore: 3, awayScore: 1 },
      events: { goal: [], yellow_card: [] },
    }]);
    const thirdOutcome = await apply(third);
    assert.equal(thirdOutcome.appliedMatches, 1);
    assert.equal(thirdOutcome.conflicts, 2);
    const afterThird = await readMatch(ownMatch);
    assert.equal(afterThird.scheduled_date, "2026-12-03");
    assert.equal(afterThird.scheduled_time, "21:00");
    assert.equal(afterThird.venue, "Admin Ground");
    assert.equal(afterThird.played_on, "2026-12-04");

    const overrides = await db.query<{ category: string; reason_code: string }>(
      "SELECT category, reason_code FROM provider_conflicts WHERE match_id=$1 ORDER BY category",
      [ownMatch],
    );
    assert.deepEqual(overrides.rows, [
      { category: "schedule", reason_code: "admin_override_protected" },
      { category: "venue", reason_code: "admin_override_protected" },
    ]);

    // Place this legacy fixture before the binding cutoff to exercise the
    // late-binding protection independently of the normal apply above.
    await db.query(
      `UPDATE matches SET created_at=(SELECT cutoff_at_utc FROM provider_bindings WHERE id=$2) - interval '1 second'
       WHERE id=$1`,
      [cutoffMatch, bindingId],
    );

    // An attested calendar can promote a TBD match to scheduled. A time without
    // a date remains a localized conflict, and late-bound fields keep values
    // that predate the provider binding.
    const fourth = await insertSnapshot([
      {
        matchRef: "m-tbd",
        scheduledDate: "2026-12-10",
        officiality: "confirmed",
        manifest: { score: "unsupported", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
        events: { goal: [], yellow_card: [] },
      },
      {
        matchRef: "m-postponed",
        scheduledTime: "12:00",
        officiality: "confirmed",
        manifest: { score: "unsupported", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
        events: { goal: [], yellow_card: [] },
      },
      {
        matchRef: "m-cutoff",
        scheduledDate: "2026-12-15",
        venue: "Cutoff Ground",
        playedOn: "2026-11-15",
        officiality: "confirmed",
        manifest: { score: "unsupported", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
        events: { goal: [], yellow_card: [] },
      },
    ]);
    const fourthOutcome = await apply(fourth);
    assert.equal(fourthOutcome.appliedMatches, 2);
    assert.equal(fourthOutcome.conflicts, 3);
    const tbd = await readMatch(tbdMatch);
    assert.equal(tbd.status, "scheduled");
    assert.equal(tbd.scheduled_date, "2026-12-10");
    assert.equal(tbd.scheduled_time, null);
    const postponed = await readMatch(postponedMatch);
    assert.equal(postponed.scheduled_date, null);
    assert.equal(postponed.scheduled_time, null);
    const cutoffRow = await readMatch(cutoffMatch);
    assert.equal(cutoffRow.scheduled_date, "2026-11-01");
    assert.equal(cutoffRow.venue, "Old Cutoff");
    assert.equal(cutoffRow.played_on, "2026-11-15");
    const localized = await db.query<{ reason_code: string }>(
      "SELECT reason_code FROM provider_conflicts WHERE category='schedule' ORDER BY reason_code",
    );
    assert.deepEqual(localized.rows.map((row) => row.reason_code), [
      "admin_override_protected",
      "pre_binding_value_protected",
      "scheduled_time_requires_date",
    ]);

    // Readback with a fresh connection pool (same schema) after the writes.
    restartPool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    const restarted = (await restartPool.query<{
      scheduled_date: string; scheduled_time: string; venue: string; played_on: string; played_at_utc: Date;
    }>(
      `SELECT scheduled_date::text AS scheduled_date, scheduled_time, venue, played_on::text AS played_on, played_at_utc
       FROM matches WHERE id=$1`,
      [ownMatch],
    )).rows[0]!;
    assert.deepEqual(restarted, {
      scheduled_date: "2026-12-03", scheduled_time: "21:00", venue: "Admin Ground",
      played_on: "2026-12-04", played_at_utc: new Date("2026-12-01T19:45:00.000Z"),
    });
    const restartedAway = (await restartPool.query<{
      scheduled_date: string; scheduled_time: string; venue: string; played_on: string; played_at_utc: Date;
      team_score: number | null; opponent_score: number | null; home_score: number | null; away_score: number | null;
    }>(
      `SELECT m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue,
              m.played_on::text AS played_on, m.played_at_utc,
              r.team_score, r.opponent_score, r.home_score, r.away_score
       FROM matches m
       LEFT JOIN match_results r ON r.match_id=m.id
       WHERE m.id=$1`,
      [awayMatch],
    )).rows[0]!;
    assert.deepEqual(restartedAway, {
      scheduled_date: "2026-12-02", scheduled_time: "18:15", venue: "Away New Ground",
      played_on: "2026-12-02", played_at_utc: new Date("2026-12-02T17:15:00.000Z"),
      team_score: 0, opponent_score: 2, home_score: 2, away_score: 0,
    });
  } finally {
    if (app) await app.close();
    if (restartPool) await restartPool.end();
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
