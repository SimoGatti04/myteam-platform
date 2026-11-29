import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const databaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(databaseUrl);

test("public player statistics enforce scope, publication, own-team and D6 projection", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `player_stats_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const emptySeasonId = randomUUID();
    const competitionId = randomUUID();
    const friendlyId = randomUUID();
    const opponentId = randomUUID();
    const ownId = randomUUID();
    const rivalId = randomUUID();
    const thirdAId = randomUUID();
    const thirdBId = randomUUID();
    const friendlyOwnId = randomUUID();
    const friendlyRivalId = randomUUID();
    const officialMatchId = randomUUID();
    const friendlyMatchId = randomUUID();
    const thirdPartyMatchId = randomUUID();
    const thresholdMatchId = randomUUID();
    const thresholdLineupId = randomUUID();
    const thresholdScorerSubjectId = randomUUID();
    const thresholdAssistSubjectId = randomUUID();
    const unknownSubjectId = randomUUID();
    const excludedExtraSubjectId = randomUUID();
    const liveMatchId = randomUUID();
    const liveSessionId = randomUUID();
    const liveLineupId = randomUUID();
    const liveSubjectId = randomUUID();
    const liveClockCommandId = randomUUID();
    const playerId = randomUUID();
    const assistId = randomUUID();
    const unknownPlayerId = randomUUID();
    const extraSubjectId = randomUUID();
    const goalId = randomUUID();
    const thresholdGoalId = randomUUID();
    const thresholdCardId = randomUUID();
    const officialCardId = randomUUID();
    const officialAssistOverrideId = randomUUID();
    const retiredGoalId = randomUUID();
    const lineupId = randomUUID();
    const subjectId = randomUUID();
    const assistSubjectId = randomUUID();

    await pool.query(
      `INSERT INTO seasons (id,label,starts_on,ends_on) VALUES
       ($1,'2026/27','2026-08-01','2027-06-30'),($2,'empty','2027-08-01','2028-06-30')`,
      [seasonId,emptySeasonId],
    );
    await pool.query("INSERT INTO team_profile (id,name,published_at) VALUES (1,'MAPI',now())");
    await pool.query("INSERT INTO opponents (id,name) VALUES ($1,'Legacy rival')", [opponentId]);
    await pool.query(
      `INSERT INTO competitions (id,season_id,name,category,is_official) VALUES
       ($1,$3,'League','league',true),($2,$3,'Friendly','friendly',false)`, [competitionId,friendlyId,seasonId],
    );
    await pool.query(
      `INSERT INTO competition_participants (id,competition_id,display_name) VALUES
       ($1,$3,'MAPI'),($2,$3,'Rival'),($4,$3,'Third A'),($5,$3,'Third B'),
       ($6,$7,'MAPI Friendly'),($8,$7,'Friendly Rival')`,
      [ownId,rivalId,competitionId,thirdAId,thirdBId,friendlyOwnId,friendlyId,friendlyRivalId],
    );
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, ownId]);
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [friendlyId, friendlyOwnId]);
    await pool.query("INSERT INTO players (id,display_name) VALUES ($1,'Player Scorer'),($2,'Player Assist'),($3,'Player Unknown')", [playerId,assistId,unknownPlayerId]);
    await pool.query(
      `INSERT INTO matches (id,season_id,opponent_id,competition_id,is_official,status,published_at,home_participant_id,away_participant_id) VALUES
       ($1,$4,NULL,$5,true,'completed',now(),$6,$7),
       ($2,$4,NULL,$8,false,'completed',now(),$9,$10),
       ($3,$4,NULL,$5,true,'completed',now(),$11,$12)`,
      [officialMatchId,friendlyMatchId,thirdPartyMatchId,seasonId,competitionId,ownId,rivalId,
        friendlyId,friendlyOwnId,friendlyRivalId,thirdAId,thirdBId],
    );
    await pool.query(
      `INSERT INTO matches (id,season_id,opponent_id,competition_id,is_official,scheduled_at,status,published_at,home_participant_id,away_participant_id) VALUES
       ($1,$2,NULL,$3,true,NULL,'completed',now(),$4,$5),
       ($6,$2,NULL,$3,true,now(),'scheduled',now(),$4,$5)`,
      [thresholdMatchId,seasonId,competitionId,ownId,rivalId,liveMatchId],
    );

    await pool.query("INSERT INTO match_lineups (id,match_id,revision,source_kind,recorded_by,reason) VALUES ($1,$2,1,'admin_entry','test','fixture')", [lineupId,officialMatchId]);
    await pool.query(
      `INSERT INTO match_lineup_subjects (id,match_id,player_id,extra_first_name,extra_last_name)
       VALUES ($1,$3,$4,NULL,NULL),($2,$3,$5,NULL,NULL),($6,$3,NULL,'Guest','Player')`,
      [subjectId,assistSubjectId,officialMatchId,playerId,assistId,extraSubjectId],
    );
    await pool.query(
      `INSERT INTO match_lineup_entries (lineup_id,match_id,player_id,subject_id,sort_order,present,starter)
       VALUES ($1,$2,$3,$4,0,true,true),($1,$2,$5,$6,1,true,false),($1,$2,NULL,$7,2,true,false)`,
      [lineupId,officialMatchId,playerId,subjectId,assistId,assistSubjectId,extraSubjectId],
    );
    await pool.query(
      `INSERT INTO match_participation_facts (match_id,lineup_subject_id,status,minutes_override_ms,reason,actor_subject)
       VALUES ($1,$2,'confirmed',2400000,'fixture','test'),($1,$3,'confirmed',NULL,'fixture','test'),
              ($1,$4,'confirmed',1200000,'fixture extra','test')`,
      [officialMatchId,subjectId,assistSubjectId,extraSubjectId],
    );
    await pool.query(
      `INSERT INTO match_events (id,match_id,kind,team_side,period,minute,player_id,assist_player_id,source_kind,recorded_by,credited_side,scorer_subject_id,assist_subject_id)
       VALUES ($1,$2,'goal','team',1,12,$3,$4,'admin_entry','test','team',$5,$6)`,
      [goalId,officialMatchId,playerId,assistId,subjectId,assistSubjectId],
    );
    await pool.query(
      "INSERT INTO match_events (id,match_id,kind,team_side,period,minute,player_id,source_kind,recorded_by,credited_side,subject_id) VALUES ($1,$2,'yellow_card','team',1,22,$3,'admin_entry','test','team',$4)",
      [officialCardId,officialMatchId,playerId,subjectId],
    );
    await pool.query(
      `INSERT INTO match_events (id,match_id,kind,team_side,period,minute,player_id,source_kind,recorded_by,credited_side,scorer_subject_id)
       VALUES ($1,$2,'goal','team',1,18,$3,'admin_entry','test','team',$4)`,
      [retiredGoalId,officialMatchId,playerId,subjectId],
    );
    await pool.query(
      "UPDATE match_events SET retired_at=clock_timestamp(),retired_by='test',retired_reason='retired statistics fixture' WHERE id=$1",
      [retiredGoalId],
    );
    await pool.query(
      `INSERT INTO match_lineups (id,match_id,revision,source_kind,recorded_by,reason)
       VALUES ($1,$2,1,'admin_entry','test','D5 threshold fixture')`,
      [thresholdLineupId,thresholdMatchId],
    );
    await pool.query(
      `INSERT INTO match_lineup_subjects (id,match_id,player_id,extra_first_name,extra_last_name) VALUES
       ($1,$4,$5,NULL,NULL),($2,$4,$6,NULL,NULL),($3,$4,NULL,'Excluded','Guest'),($7,$4,$8,NULL,NULL)`,
      [thresholdScorerSubjectId,thresholdAssistSubjectId,excludedExtraSubjectId,thresholdMatchId,playerId,assistId,unknownSubjectId,unknownPlayerId],
    );
    await pool.query(
      `INSERT INTO match_lineup_entries (lineup_id,match_id,player_id,subject_id,sort_order,present,starter) VALUES
       ($1,$2,$3,$4,0,true,true),($1,$2,$5,$6,1,true,false),($1,$2,NULL,$7,2,true,false),($1,$2,$8,$9,3,true,false)`,
      [thresholdLineupId,thresholdMatchId,playerId,thresholdScorerSubjectId,assistId,thresholdAssistSubjectId,excludedExtraSubjectId,unknownPlayerId,unknownSubjectId],
    );
    await pool.query(
      `INSERT INTO match_events (id,match_id,kind,team_side,period,minute,player_id,assist_player_id,source_kind,recorded_by,credited_side,scorer_subject_id,assist_subject_id)
       VALUES ($1,$2,'goal','team',1,7,$3,$4,'admin_entry','test','team',$5,$6)`,
      [thresholdGoalId,thresholdMatchId,playerId,assistId,thresholdScorerSubjectId,thresholdAssistSubjectId],
    );
    await pool.query(
      "INSERT INTO match_events (id,match_id,kind,team_side,period,minute,player_id,source_kind,recorded_by,credited_side,subject_id) VALUES ($1,$2,'yellow_card','team',1,8,$3,'admin_entry','test','team',$4)",
      [thresholdCardId,thresholdMatchId,playerId,thresholdScorerSubjectId],
    );
    await pool.query(
      `INSERT INTO match_participation_facts (match_id,lineup_subject_id,status,minutes_override_ms,reason,actor_subject)
       VALUES ($1,$2,'excluded',NULL,'verified no participation','test')`,
      [thresholdMatchId,excludedExtraSubjectId],
    );
    await pool.query(
      `INSERT INTO match_participation_intervals
       (id,match_id,lineup_subject_id,entered_at_total_ms,exited_at_total_ms,start_clock_revision,end_clock_revision,source_kind,source_command_id)
       VALUES ($1,$3,$4,0,999,1,2,'admin_entry',$6),($2,$3,$5,0,1000,1,2,'admin_entry',$7)`,
      [randomUUID(),randomUUID(),thresholdMatchId,thresholdScorerSubjectId,thresholdAssistSubjectId,randomUUID(),randomUUID()],
    );
    await pool.query(
      `INSERT INTO match_lineups (id,match_id,revision,source_kind,recorded_by,reason)
       VALUES ($1,$2,1,'admin_entry','test','LIVE provisional fixture')`,
      [liveLineupId,liveMatchId],
    );
    await pool.query(
      `INSERT INTO match_lineup_subjects (id,match_id,player_id) VALUES ($1,$2,$3)`,
      [liveSubjectId,liveMatchId,playerId],
    );
    await pool.query(
      `INSERT INTO match_lineup_entries (lineup_id,match_id,player_id,subject_id,sort_order,present,starter)
       VALUES ($1,$2,$3,$4,0,true,true)`,
      [liveLineupId,liveMatchId,playerId,liveSubjectId],
    );
    await pool.query(
      `INSERT INTO live_sessions (id,match_id,owner_subject,client_id,possession_proof_hash,state)
       VALUES ($1,$2,'test-admin','web-live',$3,'active')`,
      [liveSessionId,liveMatchId,"b".repeat(64)],
    );
    await pool.query(
      `INSERT INTO live_match_sport_clock_commands
       (command_id,receipt_id,match_id,session_id,client_id,owner_subject,expected_revision,kind,period_index,elapsed_period_ms,elapsed_total_ms,running,running_since_utc)
       VALUES ($1,$2,$3,$4,'web-live','test-admin',0,'start',1,5000,5000,true,clock_timestamp()-interval '5 seconds')`,
      [liveClockCommandId,randomUUID(),liveMatchId,liveSessionId],
    );
    await pool.query(
      `INSERT INTO match_sport_clock
       (match_id,session_id,client_id,owner_subject,period_index,elapsed_period_ms,elapsed_total_ms,running_since_utc,running,revision,last_command_id)
       VALUES ($1,$2,'web-live','test-admin',1,5000,5000,clock_timestamp()-interval '5 seconds',true,1,$3)`,
      [liveMatchId,liveSessionId,liveClockCommandId],
    );
    await pool.query(
      `INSERT INTO match_participation_intervals
       (id,match_id,lineup_subject_id,entered_at_total_ms,exited_at_total_ms,start_clock_revision,end_clock_revision,source_kind,source_command_id,session_id)
       VALUES ($1,$2,$3,0,NULL,1,NULL,'live_command',$4,$5)`,
      [randomUUID(),liveMatchId,liveSubjectId,randomUUID(),liveSessionId],
    );
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject) VALUES
       ($1,'match',$2,'goals',$3,'assist','hidden','test'),
       ($4,'match',$2,'participation',$5,'minutes','hidden','test')`,
      [officialAssistOverrideId,officialMatchId,goalId,randomUUID(),subjectId],
    );

    app = createApp({ logger: false, pool });
    await app.ready();

    const match = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${officialMatchId}` });
    assert.equal(match.statusCode, 200, match.body);
    assert.equal(match.headers["cache-control"], "no-store");
    const body = match.json();
    assert.equal(body.scope.matchState, "completed");
    assert.equal(body.players.find((row: {playerId:string}) => row.playerId === playerId).minutesPlayedMs, null, "hidden minutes must not leak");
    assert.equal(body.players.find((row: {playerId:string}) => row.playerId === playerId).appearanceStatus, "confirmed", "field-level hiding of minutes does not hide appearance");
    assert.equal(body.players.find((row: {playerId:string}) => row.playerId === playerId).goals, 1);
    assert.equal(body.players.find((row: {playerId:string}) => row.playerId === assistId).assists, null, "hidden assist must not be serialized");
    assert.equal(body.players.find((row: {playerId:string}) => row.playerId === assistId).appearanceStatus, "confirmed", "confirmed without measured minutes remains an appearance");
    assert.equal(body.players.find((row: {playerId:string}) => row.playerId === assistId).minutesPlayedMs, null);
    assert.equal(body.matchExtras.length, 1);
    assert.equal(body.matchExtras[0].subjectId, extraSubjectId);
    assert.equal(body.matchExtras[0].appearanceStatus, "confirmed");
    assert.equal(body.matchExtras[0].minutesPlayedMs, 1200000);
    assert.deepEqual(JSON.parse(JSON.stringify(body)).hidden, undefined);

    for (const fieldName of ["appearance", "status"] as const) {
      const overrideId = randomUUID();
      await pool.query(
        `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject)
         VALUES ($1,'match',$2,'participation',$3,$4,'hidden','test')`,
        [overrideId,officialMatchId,extraSubjectId,fieldName],
      );
      const hiddenExtraResponse: { statusCode: number; body: string; json<T = unknown>(): T } = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${officialMatchId}` });
      assert.equal(hiddenExtraResponse.statusCode, 200, hiddenExtraResponse.body);
      const hiddenExtra = hiddenExtraResponse.json<{
        isIncomplete: boolean;
        matchExtras: Array<{ subjectId: string; appearanceStatus: string; minutesPlayedMs: number | null }>;
      }>();
      assert.equal(hiddenExtra.isIncomplete, true);
      const projectedExtra = hiddenExtra.matchExtras.find(({ subjectId }) => subjectId === extraSubjectId)!;
      assert.equal(projectedExtra.appearanceStatus, "unknown",
        `hidden participation.${fieldName} must not leak through matchExtras`);
      assert.equal(projectedExtra.minutesPlayedMs, 1200000,
        "hiding appearance status must preserve independently visible minutes");
      await pool.query("DELETE FROM visibility_overrides WHERE id=$1", [overrideId]);
    }

    const thresholds = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${thresholdMatchId}` });
    assert.equal(thresholds.statusCode, 200, thresholds.body);
    const thresholdPlayers = thresholds.json().players as Array<{playerId:string;appearanceStatus:string;recordedAppearances:number|null;lineupAppearances:number;minutesPlayedMs:number|null}>;
    const underThreshold = thresholdPlayers.find((row) => row.playerId === playerId)!;
    assert.equal(underThreshold.appearanceStatus, "unknown", "999ms is not an appearance");
    assert.equal(underThreshold.recordedAppearances, null);
    assert.equal(underThreshold.lineupAppearances, 1, "a published current-lineup entry counts for the public roster metric");
    assert.equal(underThreshold.minutesPlayedMs, 999, "measured sub-second time remains visible as time");

    const hiddenLineupId = randomUUID();
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,mode,actor_subject)
       VALUES ($1,'match',$2,'lineup',$3,'hidden','test')`,
      [hiddenLineupId,thresholdMatchId,thresholdScorerSubjectId],
    );
    const hiddenLineup = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${thresholdMatchId}` });
    assert.equal(hiddenLineup.statusCode, 200, hiddenLineup.body);
    const hiddenThresholdLineupPlayer = (hiddenLineup.json().players as typeof thresholdPlayers).find((row) => row.playerId === playerId)!;
    assert.equal(hiddenThresholdLineupPlayer.lineupAppearances, 0, "a hidden lineup entry must not enter the public display count");
    await pool.query("DELETE FROM visibility_overrides WHERE id=$1", [hiddenLineupId]);
    const atThreshold = thresholdPlayers.find((row) => row.playerId === assistId)!;
    assert.equal(atThreshold.appearanceStatus, "confirmed", "1000ms is a confirmed appearance");
    assert.equal(atThreshold.recordedAppearances, 1);
    assert.equal(atThreshold.minutesPlayedMs, 1000);
    assert.equal(thresholds.json().matchExtras[0].appearanceStatus, "excluded", "an explicit exclusion is distinct from unknown");
    assert.equal(thresholds.json().matchExtras[0].minutesPlayedMs, 0);
    const thresholdUnknown = thresholdPlayers.find((row) => row.playerId === unknownPlayerId)!;
    assert.equal(thresholdUnknown.appearanceStatus, "unknown");
    assert.equal(thresholdUnknown.recordedAppearances, null);
    assert.equal(thresholdUnknown.minutesPlayedMs, null);
    assert.equal((thresholds.json().players as Array<{ playerId: string; yellowCards: number | null }>).find((row) => row.playerId === playerId)?.yellowCards, 1);
    const d6Scopes = [
      { scopeType: "team", scopeId: "1" },
      { scopeType: "season", scopeId: seasonId },
      { scopeType: "competition", scopeId: competitionId },
      { scopeType: "match", scopeId: thresholdMatchId },
    ] as const;
    const d6Targets = [
      { category: "goals", subjectId: null, fieldName: null, outputCategory: "goals" },
      { category: "goals", subjectId: thresholdGoalId, fieldName: null, outputCategory: "goals" },
      { category: "goals", subjectId: thresholdGoalId, fieldName: "scorer", outputCategory: "goals" },
      { category: "participation", subjectId: thresholdScorerSubjectId, fieldName: null, outputCategory: "participation" },
      { category: "participation", subjectId: thresholdScorerSubjectId, fieldName: "minutes", outputCategory: "participation" },
      { category: "participation", subjectId: thresholdScorerSubjectId, fieldName: "appearance", outputCategory: "participation" },
      { category: "participation", subjectId: thresholdScorerSubjectId, fieldName: "status", outputCategory: "participation" },
      { category: "goals", subjectId: thresholdGoalId, fieldName: "assist", outputCategory: "goals" },
      { category: "goals", subjectId: thresholdGoalId, fieldName: "minute", outputCategory: "goals" },
      { category: "goals", subjectId: thresholdGoalId, fieldName: "subtype", outputCategory: "goals" },
      { category: "lineup", subjectId: thresholdScorerSubjectId, fieldName: null, outputCategory: "lineup" },
      { category: "cards", subjectId: null, fieldName: null, outputCategory: "cards" },
      { category: "cards", subjectId: thresholdCardId, fieldName: "person", outputCategory: "cards" },
      { category: "cards", subjectId: thresholdCardId, fieldName: "kind", outputCategory: "cards" },
      { category: "cards", subjectId: thresholdCardId, fieldName: "minute", outputCategory: "cards" },
    ] as const;
    for (const mode of ["hidden", "missing"] as const) {
      for (const scopeRule of d6Scopes) {
        for (const target of d6Targets) {
          const overrideId = randomUUID();
          await pool.query(
            "INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject) VALUES ($1,$2,$3,$4,$5,$6,$7,'test')",
            [overrideId,scopeRule.scopeType,scopeRule.scopeId,target.category,target.subjectId,target.fieldName,mode],
          );
          const projected: { statusCode: number; body: string; json<T = unknown>(): T } = await app!.inject({ method: "GET", url: "/api/v1/public/player-statistics?matchId=" + thresholdMatchId });
          assert.equal(projected.statusCode, 200, projected.body);
          const projectedBody = projected.json<{ isIncomplete: boolean; incompleteCategories: string[]; players: Array<{ playerId: string; goals: number | null; assists: number | null; recordedAppearances: number | null; yellowCards: number | null }> }>();
          const label = mode + " " + scopeRule.scopeType + "/" + target.category + "/" + (target.fieldName ?? "category");
          assert.equal(projectedBody.isIncomplete, true, label);
          assert.ok(projectedBody.incompleteCategories.includes(target.outputCategory), label);
          if (mode === "hidden" && target.category === "goals") {
            const scorer = projectedBody.players.find((row: {playerId:string}) => row.playerId === playerId);
            if (target.fieldName === "assist") {
              assert.equal(projectedBody.players.find((row) => row.playerId === assistId)?.assists, null, "hidden assist must not be serialized: " + label);
              assert.equal(scorer?.goals, 1, "hiding an assist must not hide the independent goal: " + label);
            } else if (target.fieldName === "minute" || target.fieldName === "subtype") {
              assert.equal(scorer?.goals, 1, "hiding a non-counted goal attribute must not hide the independent goal count: " + label);
            } else assert.equal(scorer?.goals, null, "hidden goal scorer must not be serialized: " + label);
          }
          if (mode === "hidden" && target.category === "participation" && target.fieldName !== "minutes") {
            assert.equal(projectedBody.players.find((row) => row.playerId === playerId)?.recordedAppearances, null, "hidden appearance/status must not be serialized: " + label);
          }
          if (mode === "hidden" && target.category === "cards") {
            const card = projectedBody.players.find((row) => row.playerId === playerId);
            if (target.fieldName === "minute") {
              assert.equal(card?.yellowCards, 1, "hiding a non-counted card attribute must not hide the independent card count: " + label);
            } else assert.equal(card?.yellowCards, null, "hidden card facts must not be serialized: " + label);
          }
          if (mode === "missing" && target.category === "goals") {
            assert.equal(projectedBody.players.find((row) => row.playerId === playerId)?.goals, 1,
              "missing preserves the recorded goal value and only marks it incomplete: " + label);
            assert.equal(projectedBody.players.find((row) => row.playerId === assistId)?.assists, 1,
              "missing preserves the recorded assist value and only marks it incomplete: " + label);
          }
          if (mode === "missing" && target.category === "cards") {
            assert.equal(projectedBody.players.find((row) => row.playerId === playerId)?.yellowCards, 1,
              "missing preserves the recorded card value and only marks it incomplete: " + label);
          }
          await pool.query("DELETE FROM visibility_overrides WHERE id=$1", [overrideId]);
        }
      }
    }

    const broadMissingId = randomUUID();
    const narrowHiddenId = randomUUID();
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject) VALUES
       ($1,'competition',$2,'goals',NULL,NULL,'missing','test'),
       ($3,'match',$4,'goals',$5,'scorer','hidden','test')`,
      [broadMissingId,competitionId,narrowHiddenId,thresholdMatchId,thresholdGoalId],
    );
    const hiddenOverridesMissing = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${thresholdMatchId}` });
    assert.equal(hiddenOverridesMissing.statusCode, 200, hiddenOverridesMissing.body);
    const precedenceBody = hiddenOverridesMissing.json<{
      isIncomplete: boolean;
      players: Array<{ playerId: string; goals: number | null }>;
    }>();
    assert.equal(precedenceBody.isIncomplete, true);
    assert.equal(precedenceBody.players.find((row) => row.playerId === playerId)?.goals, null,
      "a narrower hidden scorer override must suppress the fact despite a broader missing marker");
    await pool.query("DELETE FROM visibility_overrides WHERE id = ANY($1::uuid[])", [[broadMissingId,narrowHiddenId]]);

    const live = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${liveMatchId}` });
    assert.equal(live.statusCode, 200, live.body);
    assert.equal(live.json().scope.matchState, "live");
    const livePlayer = live.json().players.find((row: {playerId:string}) => row.playerId === playerId);
    assert.equal(livePlayer.appearanceStatus, "confirmed");
    assert.equal(livePlayer.minutesPlayedMs, null);
    assert.equal(livePlayer.minutesPrecision, "provisional");

    const aggregatePlayers = (await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` })).json().players as Array<{playerId:string;recordedAppearances:number|null;minutesPlayedMs:number|null;coverage:{appearance:string;minutes:string}}>;
    const aggregateScorer = aggregatePlayers.find((row) => row.playerId === playerId)!;
    assert.equal(aggregateScorer.recordedAppearances, 1, "aggregate excludes the 999ms appearance");
    assert.equal(aggregateScorer.minutesPlayedMs, 999, "hidden and unknown contributions are not added as zero");
    assert.equal(aggregateScorer.coverage.minutes, "partial");
    const aggregateUnknown = aggregatePlayers.find((row) => row.playerId === unknownPlayerId)!;
    assert.equal(aggregateUnknown.recordedAppearances, null, "unknown-only coverage must not become zero appearances");
    assert.equal(aggregateUnknown.minutesPlayedMs, null, "unknown-only coverage must not become zero minutes");
    assert.equal(aggregateUnknown.coverage.appearance, "unknown");
    assert.equal(aggregateUnknown.coverage.minutes, "unknown");

    const aggregateGoalOverrideId = randomUUID();
    const aggregateCardOverrideId = randomUUID();
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject) VALUES
       ($1,'match',$2,'goals',$3,'scorer','hidden','test'),
       ($4,'match',$5,'cards',$6,'kind','hidden','test')`,
      [aggregateGoalOverrideId,thresholdMatchId,thresholdGoalId,aggregateCardOverrideId,thresholdMatchId,thresholdCardId],
    );
    const aggregateWithHiddenFacts = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(aggregateWithHiddenFacts.statusCode, 200, aggregateWithHiddenFacts.body);
    const aggregateHiddenBody = aggregateWithHiddenFacts.json<{ isIncomplete: boolean; incompleteCategories: string[]; players: Array<{ playerId: string; goals: number | null; assists: number | null; yellowCards: number | null }> }>();
    const aggregateHiddenScorer = aggregateHiddenBody.players.find((row) => row.playerId === playerId)!;
    assert.equal(aggregateHiddenScorer.goals, 1, "aggregate sums only the goal still visible in the other match");
    assert.equal(aggregateHiddenScorer.yellowCards, 1, "aggregate sums only the card still visible in the other match");
    assert.equal(aggregateHiddenBody.players.find((row) => row.playerId === assistId)?.assists, 1,
      "the threshold match assist remains visible when only its scorer is hidden; the official-match assist remains hidden by its separate rule");
    assert.equal(aggregateHiddenBody.isIncomplete, true);
    assert.deepEqual(aggregateHiddenBody.incompleteCategories, ["cards", "goals", "participation"]);
    await pool.query("DELETE FROM visibility_overrides WHERE id = ANY($1::uuid[])", [[aggregateGoalOverrideId, aggregateCardOverrideId]]);

    const hiddenLineupOverrideId = randomUUID();
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject)
       VALUES ($1,'match',$2,'lineup',$3,NULL,'hidden','test')`,
      [hiddenLineupOverrideId,thresholdMatchId,thresholdAssistSubjectId],
    );
    const aggregateWithHiddenLineup = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(aggregateWithHiddenLineup.statusCode, 200, aggregateWithHiddenLineup.body);
    const hiddenLineupBody = aggregateWithHiddenLineup.json<{
      isIncomplete: boolean;
      incompleteCategories: string[];
      players: Array<{ playerId: string; recordedAppearances: number | null; lineupAppearances: number; assists: number | null }>;
    }>();
    const hiddenLineupPlayer = hiddenLineupBody.players.find((row) => row.playerId === assistId)!;
    assert.equal(hiddenLineupPlayer.recordedAppearances, 1,
      "a hidden lineup subject contributes no appearance, while the same player's other match remains counted");
    assert.equal(hiddenLineupPlayer.lineupAppearances, 1,
      "the same player's visible current-lineup entry in another match remains counted");
    assert.equal(hiddenLineupPlayer.assists, 1,
      "hiding lineup presence does not hide an independently visible assist fact");
    assert.equal(hiddenLineupBody.isIncomplete, true);
    assert.deepEqual(hiddenLineupBody.incompleteCategories, ["goals", "lineup", "participation"]);
    await pool.query("DELETE FROM visibility_overrides WHERE id=$1", [hiddenLineupOverrideId]);

    const hiddenAppearanceOverrideId = randomUUID();
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject)
       VALUES ($1,'match',$2,'participation',$3,'status','hidden','test')`,
      [hiddenAppearanceOverrideId,thresholdMatchId,thresholdAssistSubjectId],
    );
    const aggregateWithHiddenAppearance = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(aggregateWithHiddenAppearance.statusCode, 200, aggregateWithHiddenAppearance.body);
    const hiddenAppearanceBody = aggregateWithHiddenAppearance.json<{
      isIncomplete: boolean;
      incompleteCategories: string[];
      players: Array<{ playerId: string; recordedAppearances: number | null; appearanceStatus: string | null; minutesPlayedMs: number | null; assists: number | null; coverage: { appearance: string; minutes: string } }>;
    }>();
    const hiddenAppearancePlayer = hiddenAppearanceBody.players.find((row) => row.playerId === assistId)!;
    assert.equal(hiddenAppearancePlayer.recordedAppearances, 1,
      "the confirmed appearance in the other match remains counted when this match's status is hidden");
    assert.equal(hiddenAppearancePlayer.appearanceStatus, null, "aggregate appearance status is not inferred from a partial set");
    assert.equal(hiddenAppearancePlayer.coverage.appearance, "partial");
    assert.equal(hiddenAppearancePlayer.minutesPlayedMs, 1000, "hiding status does not hide independently visible minutes");
    assert.equal(hiddenAppearancePlayer.coverage.minutes, "partial");
    assert.equal(hiddenAppearancePlayer.assists, 1, "hiding participation status does not hide an independently visible assist");
    assert.equal(hiddenAppearanceBody.isIncomplete, true);
    assert.ok(hiddenAppearanceBody.incompleteCategories.includes("participation"));
    await pool.query("DELETE FROM visibility_overrides WHERE id=$1", [hiddenAppearanceOverrideId]);

    const hiddenThresholdAssistOverrideId = randomUUID();
    await pool.query("DELETE FROM visibility_overrides WHERE id=$1", [officialAssistOverrideId]);
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject)
       VALUES ($1,'match',$2,'goals',$3,'assist','hidden','test')`,
      [hiddenThresholdAssistOverrideId,thresholdMatchId,thresholdGoalId],
    );
    const aggregateWithHiddenAssist = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(aggregateWithHiddenAssist.statusCode, 200, aggregateWithHiddenAssist.body);
    const hiddenAssistBody = aggregateWithHiddenAssist.json<{
      isIncomplete: boolean;
      incompleteCategories: string[];
      players: Array<{ playerId: string; goals: number | null; assists: number | null }>;
    }>();
    assert.equal(hiddenAssistBody.players.find((row) => row.playerId === playerId)?.goals, 2,
      "hiding one match's assist does not hide either independently visible goal");
    assert.equal(hiddenAssistBody.players.find((row) => row.playerId === assistId)?.assists, 1,
      "the assist remains aggregated from the other match where it is visible");
    assert.equal(hiddenAssistBody.isIncomplete, true);
    assert.ok(hiddenAssistBody.incompleteCategories.includes("goals"));
    await pool.query("DELETE FROM visibility_overrides WHERE id=$1", [hiddenThresholdAssistOverrideId]);

    const aggregateMissingGoalId = randomUUID();
    const aggregateMissingCardId = randomUUID();
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject) VALUES
       ($1,'match',$2,'goals',$3,'minute','missing','test'),
       ($4,'match',$2,'cards',$5,'minute','missing','test')`,
      [aggregateMissingGoalId,thresholdMatchId,thresholdGoalId,aggregateMissingCardId,thresholdCardId],
    );
    const aggregateWithMissingFacts = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(aggregateWithMissingFacts.statusCode, 200, aggregateWithMissingFacts.body);
    const aggregateMissingBody = aggregateWithMissingFacts.json<{
      isIncomplete: boolean;
      incompleteCategories: string[];
      players: Array<{ playerId: string; goals: number | null; yellowCards: number | null }>;
    }>();
    assert.equal(aggregateMissingBody.isIncomplete, true);
    assert.ok(aggregateMissingBody.incompleteCategories.includes("goals"));
    assert.ok(aggregateMissingBody.incompleteCategories.includes("cards"));
    const missingScorer = aggregateMissingBody.players.find((row) => row.playerId === playerId)!;
    assert.equal(missingScorer.goals, 2, "missing goal minutes preserve the independently public goal count across matches");
    assert.equal(missingScorer.yellowCards, 2, "missing card minutes preserve the independently public card count across matches");
    await pool.query("DELETE FROM visibility_overrides WHERE id = ANY($1::uuid[])", [[aggregateMissingGoalId,aggregateMissingCardId]]);

    const hiddenGoalMinuteId = randomUUID();
    const hiddenGoalSubtypeId = randomUUID();
    const hiddenCardMinuteId = randomUUID();
    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject) VALUES
       ($1,'match',$2,'goals',$3,'assist','hidden','test'),
       ($4,'match',$5,'goals',$6,'minute','hidden','test'),
       ($7,'match',$5,'goals',$6,'subtype','hidden','test'),
       ($8,'match',$5,'cards',$9,'minute','hidden','test')`,
      [officialAssistOverrideId,officialMatchId,goalId,hiddenGoalMinuteId,thresholdMatchId,thresholdGoalId,
        hiddenGoalSubtypeId,hiddenCardMinuteId,thresholdCardId],
    );
    const aggregateWithHiddenNonCountedFields = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(aggregateWithHiddenNonCountedFields.statusCode, 200, aggregateWithHiddenNonCountedFields.body);
    const hiddenNonCountedBody = aggregateWithHiddenNonCountedFields.json<{
      isIncomplete: boolean;
      incompleteCategories: string[];
      players: Array<{ playerId: string; goals: number | null; yellowCards: number | null }>;
    }>();
    assert.equal(hiddenNonCountedBody.players.find((row) => row.playerId === playerId)?.goals, 2,
      "hidden goal minute/subtype do not suppress either independently visible goal in the aggregate");
    assert.equal(hiddenNonCountedBody.players.find((row) => row.playerId === playerId)?.yellowCards, 2,
      "hidden card minute does not suppress either independently visible card in the aggregate");
    assert.equal(hiddenNonCountedBody.isIncomplete, true);
    assert.ok(hiddenNonCountedBody.incompleteCategories.includes("goals"));
    assert.ok(hiddenNonCountedBody.incompleteCategories.includes("cards"));
    await pool.query("DELETE FROM visibility_overrides WHERE id = ANY($1::uuid[])", [[officialAssistOverrideId,hiddenGoalMinuteId,hiddenGoalSubtypeId,hiddenCardMinuteId]]);

    const emptySeason = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${emptySeasonId}` });
    assert.equal(emptySeason.statusCode, 200, emptySeason.body);
    assert.deepEqual(emptySeason.json().players, []);
    assert.equal(emptySeason.json().isIncomplete, false);

    const season = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(season.statusCode, 200, season.body);
    assert.equal(season.json().players.some((row: {playerId:string}) => row.playerId === playerId), true);
    assert.equal(season.json().matchExtras.length, 0);
    const withFriendlies = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}&includeFriendlies=true` });
    assert.equal(withFriendlies.statusCode, 200, withFriendlies.body);
    assert.equal(withFriendlies.json().scope.officialOnly, false);

    for (const query of ["", `matchId=${officialMatchId}&seasonId=${seasonId}`, `matchId=${randomUUID()}&publishedOnly=false`, `matchId=${randomUUID()}&includeFriendlies=maybe`]) {
      assert.equal((await app!.inject({ method: "GET", url: `/api/v1/public/player-statistics${query ? `?${query}` : ""}` })).statusCode, 400, query);
    }
    const deniedThirdParty = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${thirdPartyMatchId}` });
    assert.equal(deniedThirdParty.statusCode, 404, deniedThirdParty.body);

    await pool.query(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,actor_subject)
       VALUES ($1,'competition',$2,'goals',$3,'scorer','hidden','test')`,
      [randomUUID(),competitionId,goalId],
    );
    const d6Scoped = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${officialMatchId}` });
    assert.equal(d6Scoped.statusCode, 200, d6Scoped.body);
    const d6Body = d6Scoped.json();
    assert.equal(d6Body.players.find((row: {playerId:string}) => row.playerId === playerId).goals, null,
      "competition/subject D6 hides the scorer without changing unrelated participation facts");
    assert.equal(d6Body.players.find((row: {playerId:string}) => row.playerId === playerId).appearanceStatus, "confirmed");
    const d6Json = JSON.stringify(d6Body);
    for (const privateField of ["assist_subject_id", "assist_player_id", "actor_subject", "retired_reason", "visibility_overrides"]) {
      assert.equal(d6Json.includes(privateField), false, `public JSON must not expose ${privateField}`);
    }

    await app.close();
    app = createApp({ logger: false, pool });
    await app.ready();
    const afterRestart = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?matchId=${officialMatchId}` });
    assert.equal(afterRestart.statusCode, 200, afterRestart.body);
    assert.deepEqual(afterRestart.json(), d6Body, "persisted D6 projection must be stable after app restart");

    await pool.query("UPDATE team_profile SET published_at=NULL WHERE id=1");
    const unpublishedTeam = await app.inject({ method: "GET", url: `/api/v1/public/player-statistics?seasonId=${seasonId}` });
    assert.equal(unpublishedTeam.statusCode, 404);
    assert.deepEqual(unpublishedTeam.json(), { error: "public_team_not_found" });
  } finally {
    await app?.close().catch(() => {});
    await pool?.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
