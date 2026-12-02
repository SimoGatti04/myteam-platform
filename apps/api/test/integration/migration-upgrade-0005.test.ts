import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required");
}

const initialMigrationNames = [
  "0001-platform-core.sql",
  "0002-match-results-and-events.sql",
  "0003-voting-polls.sql",
  "0004-match-lineups.sql",
];
const migrationNames = expectedMigrationNames();
const retainedTables = [
  "seasons", "team_profile", "players", "season_roster_memberships", "opponents",
  "competitions", "matches", "match_schedule_history", "audit_events", "match_results",
  "match_events", "polls", "poll_candidates", "poll_votes", "poll_winners",
  "match_lineups", "match_lineup_entries",
];

// Columns added by migrations after 0004 or retired by 0010. They are excluded
// from the data snapshot because that schema evolution is approved and intended;
// the data that existed before the upgrade must still be byte-identical.
const schemaEvolvedColumns: Record<string, string[]> = {
  competitions: ["season_id", "our_participant_id", "number_of_periods", "period_duration_seconds"],
  season_roster_memberships: ["archived_at"],
  matches: ["venue", "played_on", "played_at_utc", "home_participant_id", "away_participant_id", "scheduled_date", "scheduled_time", "schedule_revision", "archived_at", "matchday_number", "matchday_phase", "published_at"],
  seasons: ["status", "archived_at"],
  match_schedule_history: ["scheduled_date", "scheduled_time", "venue", "schedule_revision"],
  match_results: ["source_reference", "observed_at", "live_command_id", "home_score", "away_score", "revision"],
  opponents: ["crest_url"],
  polls: ["voter_cookie_key", "scheduled_opens_at", "result_visibility", "recognition_match_ids", "recognition_scope_status"],
  poll_candidates: ["option_label"],
  team_profile: ["primary_color", "secondary_color", "social_profile_url"],
  players: ["first_name", "last_name"],
  match_lineup_entries: ["subject_id", "present", "starter", "jersey_number"],
  match_events: ["credited_side", "subtype", "subject_id", "scorer_subject_id", "assist_subject_id", "out_subject_id", "in_subject_id", "retired_at", "retired_by", "retired_reason"],
};

// Columns present in the 0001-0004 schema but retired by a later migration.
const retiredColumns = new Set(["team_profile.primary_color", "team_profile.secondary_color"]);

function snapshotProjection(table: string): string {
  const excluded = schemaEvolvedColumns[table];
  if (!excluded) return "to_jsonb(t)";
  return `to_jsonb(t) - ARRAY[${excluded.map((column) => `'${column}'`).join(", ")}]::text[]`;
}

async function snapshot(pool: Pool): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const table of retainedTables) {
    const rowData = snapshotProjection(table);
    // 0049 backfills derived score placeholders for existing results; they are
    // new intent, not a mutation of the pre-upgrade data being preserved.
    const filter = table === "match_events" ? "WHERE t.source_kind <> 'score_placeholder'" : "";
    const rows = await pool.query<{ rows: unknown }>(`
      SELECT COALESCE(jsonb_agg(row_data ORDER BY row_data::text), '[]'::jsonb) AS rows
      FROM (SELECT ${rowData} AS row_data FROM ${table} AS t ${filter}) AS captured
    `);
    result[table] = rows.rows[0]?.rows;
  }
  return result;
}

test("migrations after 0004 upgrade a populated 0001-0004 schema without changing existing data", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname), "TEST_DATABASE_URL must use loopback");
  assert.ok(url.pathname.endsWith("_test"), "TEST_DATABASE_URL database name must end in _test");

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `upgrade_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 1 });
  const migrationDirectory = await mkdtemp(join(fileURLToPath(new URL(".", import.meta.url)), ".migration-upgrade-"));

  try {
    assert.deepEqual(migrationNames.slice(0, 4), initialMigrationNames, "migrations 0001-0004 must stay the approved initial schema");
    assert.ok(migrationNames.length > 4, "the upgrade suffix must contain at least one migration");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    const sourceDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
    for (const name of migrationNames.slice(0, 4)) {
      await symlink(join(sourceDirectory, name), join(migrationDirectory, name));
    }

    assert.deepEqual(await applyMigrations(pool, migrationDirectory), migrationNames.slice(0, 4));
    assert.equal(
      (await pool.query(
        `SELECT count(*)::int AS count FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'team_profile'
           AND column_name IN ('primary_color', 'secondary_color')`,
        [schema],
      )).rows[0]?.count,
      2,
      "the 0001-0004 schema still carries the palette columns retired by 0010",
    );

    const seasonId = randomUUID();
    const playerId = randomUUID();
    const secondPlayerId = randomUUID();
    const opponentId = randomUUID();
    const competitionId = randomUUID();
    const ambiguousCompetitionId = randomUUID();
    const matchId = randomUUID();
    const ambiguousMatchId = randomUUID();
    const ambiguousSecondMatchId = randomUUID();
    const pollId = randomUUID();
    const candidateId = randomUUID();
    const lineupId1 = randomUUID();
    const lineupId2 = randomUUID();

    await pool.query(
      "INSERT INTO seasons(id,label,starts_on,ends_on) VALUES ($1,'2026-27','2026-07-01','2027-06-30')",
      [seasonId],
    );
    const secondSeasonId = randomUUID();
    await pool.query(
      "INSERT INTO seasons(id,label,starts_on,ends_on) VALUES ($1,'2027-28','2027-07-01','2028-06-30')",
      [secondSeasonId],
    );
    await pool.query(
      "INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES (1,'Existing team',$1,'2026-08-01T12:00:00Z')",
      [seasonId],
    );
    await pool.query("INSERT INTO players(id,display_name) VALUES ($1,'Synthetic Player'),($2,'Synthetic Assist')", [playerId, secondPlayerId]);
    await pool.query(
      "INSERT INTO season_roster_memberships(id,player_id,season_id,jersey_number,active_from) VALUES ($1,$2,$3,10,'2026-07-01')",
      [randomUUID(), playerId, seasonId],
    );
    await pool.query("INSERT INTO opponents(id,name) VALUES ($1,'Synthetic Opponent')", [opponentId]);
    await pool.query(
      "INSERT INTO competitions(id,name,category,is_official) VALUES ($1,'Synthetic League','league',true)",
      [competitionId],
    );
    await pool.query(
      "INSERT INTO competitions(id,name,category,is_official) VALUES ($1,'Ambiguous legacy cup','cup',true)",
      [ambiguousCompetitionId],
    );
    await pool.query(
      "INSERT INTO matches(id,season_id,opponent_id,competition_id,is_official,scheduled_at,status,published_at) VALUES ($1,$2,$3,$4,true,'2026-09-12T15:00:00Z','completed','2026-09-12T17:00:00Z')",
      [matchId, seasonId, opponentId, competitionId],
    );
    await pool.query(
      "INSERT INTO matches(id,season_id,opponent_id,competition_id,is_official,scheduled_at,status) VALUES ($1,$2,$3,$4,true,'2026-10-12T15:00:00Z','scheduled'),($5,$6,$3,$4,true,'2027-09-12T15:00:00Z','scheduled')",
      [ambiguousMatchId, seasonId, opponentId, ambiguousCompetitionId, ambiguousSecondMatchId, secondSeasonId],
    );
    await pool.query(
      "INSERT INTO match_schedule_history(id,match_id,scheduled_at,status,source_kind,actor_subject,reason) VALUES ($1,$2,'2026-09-12T15:00:00Z','completed','admin_entry','synthetic-test','final schedule')",
      [randomUUID(), matchId],
    );
    await pool.query(
      "INSERT INTO match_results(match_id,team_score,opponent_score,recorded_by) VALUES ($1,2,1,'synthetic-test')",
      [matchId],
    );
    await pool.query(
      "INSERT INTO match_events(id,match_id,kind,team_side,period,minute,player_id,assist_player_id,client_event_id,recorded_by) VALUES ($1,$2,'goal','team',1,23,$3,$4,'migration-upgrade-goal','synthetic-test')",
      [randomUUID(), matchId, playerId, secondPlayerId],
    );
    await pool.query(
      "INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes) VALUES ($1,'match',$2,'result_recorded','admin_entry','synthetic-test','fixture', '{\"score\":\"2-1\"}'::jsonb)",
      [randomUUID(), matchId],
    );
    await pool.query(
      "INSERT INTO polls(id,kind,title,status,vote_mode,match_id,opens_at,closes_at,created_by) VALUES ($1,'potm','Synthetic poll','open','anonymous',$2,'2026-09-12T17:00:00Z','2026-09-19T17:00:00Z','synthetic-test')",
      [pollId, matchId],
    );
    await pool.query("INSERT INTO poll_candidates(id,poll_id,player_id,sort_order) VALUES ($1,$2,$3,0)", [candidateId, pollId, playerId]);
    await pool.query(
      "INSERT INTO poll_votes(id,poll_id,candidate_id,voter_key_hash) VALUES ($1,$2,$3,$4)",
      [randomUUID(), pollId, candidateId, "a".repeat(64)],
    );
    await pool.query(
      "INSERT INTO match_lineups(id,match_id,revision,source_kind,recorded_by,reason) VALUES ($1,$3,1,'admin_entry','synthetic-test','initial'),($2,$3,2,'admin_correction','synthetic-test','correction')",
      [lineupId1, lineupId2, matchId],
    );
    await pool.query(
      "INSERT INTO match_lineup_entries(lineup_id,match_id,player_id,sort_order) VALUES ($1,$3,$4,0),($2,$3,$5,0)",
      [lineupId1, lineupId2, matchId, playerId, secondPlayerId],
    );

    const before = await snapshot(pool);
    const preUpgradeVisibility = await pool.query(
      "SELECT (SELECT published_at FROM team_profile WHERE id=1) AS team, (SELECT published_at FROM matches WHERE id=$1) AS match",
      [matchId],
    );
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM schema_migrations")).rows[0]?.count, 4);

    const applied = await applyMigrations(pool);
    assert.deepEqual(applied, migrationNames.slice(4));
    assert.deepEqual(await snapshot(pool), before);
    const upgradedLegacyEvent = (await pool.query<{
      team_side: string; credited_side: string; period: number | null; minute: number | null;
      player_id: string; scorer_subject_player_id: string | null; assist_player_id: string; assist_subject_player_id: string | null;
    }>(
      `SELECT e.team_side, e.credited_side, e.period, e.minute, e.player_id, scorer.player_id AS scorer_subject_player_id,
              e.assist_player_id, assister.player_id AS assist_subject_player_id
       FROM match_events e
       LEFT JOIN match_lineup_subjects scorer ON scorer.match_id=e.match_id AND scorer.id=e.scorer_subject_id
       LEFT JOIN match_lineup_subjects assister ON assister.match_id=e.match_id AND assister.id=e.assist_subject_id
       WHERE e.client_event_id='migration-upgrade-goal'`,
    )).rows[0];
    assert.deepEqual(upgradedLegacyEvent, {
      team_side: "team", credited_side: "team", period: 1, minute: 23,
      player_id: playerId, scorer_subject_player_id: playerId,
      assist_player_id: secondPlayerId, assist_subject_player_id: secondPlayerId,
    }, "legacy event identity/time remains intact and maps only to stable lineup subjects");
    const nullableUnknownPeriodEventId = randomUUID();
    await pool.query(
      `INSERT INTO match_events (id,match_id,kind,team_side,period,minute,credited_side,recorded_by)
       VALUES ($1,$2,'goal','opponent',NULL,NULL,'opponent','synthetic-test')`,
      [nullableUnknownPeriodEventId, matchId],
    );
    const nullableUnknownPeriodEvent = (await pool.query<{ period: number | null; minute: number | null; credited_side: string }>(
      "SELECT period,minute,credited_side FROM match_events WHERE id=$1", [nullableUnknownPeriodEventId],
    )).rows[0];
    assert.deepEqual(nullableUnknownPeriodEvent, { period: null, minute: null, credited_side: "opponent" });
    const ownGoalEventId = randomUUID();
    const ownGoalSubjectId = (await pool.query<{ id: string }>(
      "SELECT id FROM match_lineup_subjects WHERE match_id=$1 AND player_id=$2 LIMIT 1", [matchId, playerId],
    )).rows[0]?.id;
    assert.ok(ownGoalSubjectId, "legacy scorer must have a stable subject in the migrated lineup");
    await pool.query(
      `INSERT INTO match_events
        (id,match_id,kind,team_side,period,minute,player_id,credited_side,subtype,scorer_subject_id,recorded_by)
       VALUES ($1,$2,'goal','opponent',NULL,NULL,$3,'opponent','own_goal',$4,'synthetic-test')`,
      [ownGoalEventId, matchId, playerId, ownGoalSubjectId],
    );
    const ownGoalEvent = (await pool.query<{ player_id: string; credited_side: string; subtype: string; scorer_subject_id: string }>(
      "SELECT player_id,credited_side,subtype,scorer_subject_id FROM match_events WHERE id=$1", [ownGoalEventId],
    )).rows[0];
    assert.deepEqual(ownGoalEvent, {
      player_id: playerId, credited_side: "opponent", subtype: "own_goal", scorer_subject_id: ownGoalSubjectId,
    }, "a team subject can be retained as the legacy scorer of an own goal credited to the opponent");
    const intervalId = randomUUID();
    const intervalCommandId = randomUUID();
    await pool.query(
      `INSERT INTO match_participation_intervals
        (id,match_id,lineup_subject_id,entered_at_total_ms,exited_at_total_ms,start_clock_revision,end_clock_revision,source_kind,source_command_id)
       VALUES ($1,$2,$3,0,1000,1,2,'admin_entry',$4)`,
      [intervalId, matchId, ownGoalSubjectId, intervalCommandId],
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO match_participation_intervals
          (id,match_id,lineup_subject_id,entered_at_total_ms,exited_at_total_ms,start_clock_revision,source_kind,source_command_id)
         VALUES ($1,$2,$3,2000,1999,3,'admin_entry',$4)`,
        [randomUUID(), matchId, ownGoalSubjectId, randomUUID()],
      ),
      { code: "23514" },
      "participation intervals cannot end before they begin",
    );
    await pool.query(
      `INSERT INTO match_participation_facts
        (match_id,lineup_subject_id,status,minutes_override_ms,reason,actor_subject)
       VALUES ($1,$2,'confirmed',NULL,'manual confirmation without reliable timing','synthetic-test')`,
      [matchId, ownGoalSubjectId],
    );
    const participationFact = (await pool.query<{ status: string; minutes_override_ms: number | null }>(
      "SELECT status,minutes_override_ms FROM match_participation_facts WHERE match_id=$1 AND lineup_subject_id=$2",
      [matchId, ownGoalSubjectId],
    )).rows[0];
    assert.deepEqual(participationFact, { status: "confirmed", minutes_override_ms: null });
    const openIntervalId = randomUUID();
    await pool.query(
      `INSERT INTO match_participation_intervals
        (id,match_id,lineup_subject_id,entered_at_total_ms,start_clock_revision,source_kind,source_command_id)
       VALUES ($1,$2,$3,1000,3,'admin_entry',$4)`,
      [openIntervalId, matchId, ownGoalSubjectId, randomUUID()],
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO match_participation_intervals
          (id,match_id,lineup_subject_id,entered_at_total_ms,start_clock_revision,source_kind,source_command_id)
         VALUES ($1,$2,$3,1500,4,'admin_entry',$4)`,
        [randomUUID(), matchId, ownGoalSubjectId, randomUUID()],
      ),
      { code: "23505" },
      "a subject cannot have two open participation intervals",
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO match_participation_intervals
          (id,match_id,lineup_subject_id,entered_at_total_ms,start_clock_revision,source_kind,source_command_id)
         VALUES ($1,$2,$3,0,1,'admin_entry',$4)`,
        [randomUUID(), randomUUID(), ownGoalSubjectId, randomUUID()],
      ),
      { code: "23503" },
      "an interval subject must belong to the same match",
    );
    assert.deepEqual(
      await pool.query(
        "SELECT (SELECT published_at FROM team_profile WHERE id=1) AS team, (SELECT published_at FROM matches WHERE id=$1) AS match",
        [matchId],
      ).then((query) => query.rows),
      preUpgradeVisibility.rows,
    );

    const evolvedColumns = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = ANY($2::text[])`,
      [schema, Object.keys(schemaEvolvedColumns)],
    );
    const presentColumns = new Set(evolvedColumns.rows.map((row) => `${row.table_name}.${row.column_name}`));
    for (const [table, columns] of Object.entries(schemaEvolvedColumns)) {
      for (const column of columns) {
        const qualified = `${table}.${column}`;
        assert.equal(
          presentColumns.has(qualified),
          !retiredColumns.has(qualified),
          retiredColumns.has(qualified)
            ? `0010 must retire ${qualified} while preserving the team profile row`
            : `${qualified} must be added by the migrations after 0004`,
        );
      }
    }
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM opponents WHERE crest_url IS NOT NULL")).rows[0]?.count, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM matches WHERE venue IS NOT NULL")).rows[0]?.count, 0);
    const w10Upgrade = await pool.query<{
      competition_id: string;
      competition_season_id: string | null;
      our_participant_id: string | null;
      match_id: string;
      opponent_id: string | null;
      home_participant_id: string | null;
      away_participant_id: string | null;
      home_score: number | null;
      away_score: number | null;
    }>(
      `SELECT c.id AS competition_id, c.season_id AS competition_season_id, c.our_participant_id,
              m.id AS match_id, m.opponent_id, m.home_participant_id, m.away_participant_id,
              r.home_score, r.away_score
       FROM competitions c JOIN matches m ON m.competition_id = c.id
       LEFT JOIN match_results r ON r.match_id = m.id
       WHERE m.id = $1`,
      [matchId],
    );
    assert.deepEqual(w10Upgrade.rows[0], {
      competition_id: competitionId,
      competition_season_id: seasonId,
      our_participant_id: null,
      match_id: matchId,
      opponent_id: opponentId,
      home_participant_id: null,
      away_participant_id: null,
      home_score: null,
      away_score: null,
    }, "the upgrade must preserve legacy identity and must not infer home/away or our participant");
    assert.deepEqual(
      (await pool.query<{ season_id: string | null }>("SELECT season_id FROM competitions WHERE id = $1", [ambiguousCompetitionId])).rows,
      [{ season_id: null }],
      "a competition spanning seasons stays unresolved instead of choosing one season",
    );
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM competition_participants")).rows[0]?.count, 0);
    const ownParticipantId = randomUUID();
    const otherParticipantId = randomUUID();
    await pool.query(
      "INSERT INTO competition_participants(id,competition_id,display_name) VALUES ($1,$3,'Managed'),($2,$3,'Other')",
      [ownParticipantId, otherParticipantId, competitionId],
    );
    await pool.query("UPDATE competitions SET our_participant_id = $2 WHERE id = $1", [competitionId, ownParticipantId]);
    await assert.rejects(
      pool.query("UPDATE competitions SET our_participant_id = $2 WHERE id = $1", [competitionId, otherParticipantId]),
      { code: "23514" },
      "a finalized competition must not allow ordinary reassignment of its managed participant",
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS count FROM match_results WHERE source_reference IS NOT NULL OR observed_at IS NOT NULL OR live_command_id IS NOT NULL")).rows[0]?.count,
      0,
      "new provenance columns must stay empty for rows recorded before the upgrade",
    );

    for (const table of ["competition_standings", "competition_standing_rows", "csi_field_authority"]) {
      const exists = await pool.query("SELECT to_regclass($1) IS NOT NULL AS exists", [`${schema}.${table}`]);
      assert.equal(exists.rows[0]?.exists, true, `${table} must be created by migration 0005 or 0006`);
      const rows = await pool.query(`SELECT count(*)::int AS count FROM ${table}`);
      assert.equal(rows.rows[0]?.count, 0, `${table} must start empty`);
    }
    for (const table of ["csi_import_previews", "csi_import_runs", "csi_external_ids", "csi_source_bindings", "provider_conflicts"]) {
      const exists = await pool.query("SELECT to_regclass($1) IS NOT NULL AS exists", [`${schema}.${table}`]);
      assert.equal(exists.rows[0]?.exists, false, `${table} belongs to a retired workflow`);
    }
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema=$1 AND table_name='provider_sync_runs' AND column_name='conflict_count'",
      [schema],
    )).rows[0]?.count, 0, "sync history no longer stores conflict counters");
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM schema_migrations")).rows[0]?.count, migrationNames.length);
    assert.deepEqual(await applyMigrations(pool), [], "the upgrade must be repeatable without reapplying the migrations after 0004");
  } finally {
    await pool.end();
    try {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await adminPool.end();
      await rm(migrationDirectory, { recursive: true, force: true });
    }
  }
});
