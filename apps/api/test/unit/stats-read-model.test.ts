import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { QueryResultRow } from "pg";

import {
  PublicTeamVisibilityError,
  loadAdminStatsSource,
  loadPublicStats,
  loadStatsSource,
  type StatsPool,
  type StatsPoolClient,
} from "../../src/platform/stats-read-model.js";

interface QueryCall {
  text: string;
  values: unknown[] | undefined;
}

class FakePool implements StatsPool {
  readonly calls: QueryCall[] = [];
  pollTablesPresent = false;
  recognitionTablesPresent = false;
  awardRows: QueryResultRow[] = [];
  recognitionRows: QueryResultRow[] = [];
  subjectPlayerRows: QueryResultRow[] = [];
  rosterRows: QueryResultRow[] = [];
  visibilityRows: QueryResultRow[] = [];
  teamVisibility: "published" | "unpublished" | "missing" = "published";
  connects = 0;
  releases = 0;

  constructor(
    private readonly matchRows: QueryResultRow[],
    private readonly eventRows: QueryResultRow[],
  ) {}

  async connect(): Promise<StatsPoolClient> {
    this.connects++;
    return {
      query: <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) =>
        this.query<R>(text, values),
      release: () => {
        this.releases++;
      },
    };
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }> {
    this.calls.push({ text, values });

    if (text.startsWith("BEGIN") || text === "COMMIT" || text === "ROLLBACK") {
      return { rows: [] as R[] };
    }
    if (text.includes("FROM team_profile") && !text.includes("team_profile tp")) {
      const rows = this.teamVisibility === "missing"
        ? []
        : [{
            id: 1,
            published_at: this.teamVisibility === "published"
              ? "2026-01-01T00:00:00.000Z"
              : null,
          }];
      return { rows: rows as unknown as R[] };
    }
    if (text.includes("to_regclass")) {
      if (text.includes("recognition_players")) {
        const rows = this.recognitionTablesPresent
          ? [{ recognitions: "recognitions", recognition_players: "recognition_players" }]
          : [{ recognitions: null, recognition_players: null }];
        return { rows: rows as unknown as R[] };
      }
      const rows = this.pollTablesPresent
        ? [{ polls: "polls", poll_candidates: "poll_candidates", poll_winners: "poll_winners" }]
        : [{ polls: null, poll_candidates: null, poll_winners: null }];
      return { rows: rows as unknown as R[] };
    }
    if (text.includes("visibility_overrides v")) return { rows: this.visibilityRows as R[] };
    if (text.includes("FROM recognitions r")) return { rows: this.recognitionRows as R[] };
    if (text.includes("FROM match_events")) return { rows: this.eventRows as R[] };
    if (text.includes("FROM match_lineup_subjects")) return { rows: this.subjectPlayerRows as R[] };
    if (text.includes("FROM match_lineups ml")) return { rows: this.rosterRows as R[] };
    if (text.includes("FROM match_lineups")) return { rows: [] as R[] };
    if (text.includes("FROM match_participation_intervals")) return { rows: [] as R[] };
    if (text.includes("FROM match_participation_facts")) return { rows: [] as R[] };
    if (text.includes("FROM match_sport_clock")) return { rows: [] as R[] };
    if (text.includes("FROM polls")) return { rows: this.awardRows as R[] };
    if (text.includes("FROM matches")) return { rows: this.matchRows as R[] };
    throw new Error(`Unexpected SQL in fake pool: ${text.slice(0, 80)}`);
  }
}

const MATCH_WIN = {
  id: "match-win",
  season_id: "season-1",
  competition_id: "league-1",
  opponent_name: "Grb Calcio",
  is_official: true,
  status: "completed",
  scheduled_at: "2026-10-10T15:00:00.000Z",
  team_score: 2,
  opponent_score: 1,
};

const MATCH_WITHOUT_RESULT = {
  id: "match-no-result",
  season_id: "season-1",
  competition_id: "league-1",
  is_official: true,
  status: "completed",
  scheduled_at: "2026-10-17T15:00:00.000Z",
  team_score: null,
  opponent_score: null,
};

const TEAM_EVENT = {
  id: "event-goal",
  match_id: "match-win",
  kind: "goal",
  team_side: "team",
  player_id: "player-1",
  player_name: "Mario Rossi",
};

function callIsEventQuery(call: QueryCall): boolean {
  return call.text.includes("FROM match_events e");
}

function assertPublicSourceQueries(fake: FakePool): void {
  const sourceQueries = fake.calls.filter(
    (call) =>
      !call.text.startsWith("BEGIN") &&
      call.text !== "COMMIT" &&
      call.text !== "ROLLBACK" &&
      ((call.text.includes("FROM matches m") && !call.text.includes("visibility_overrides")) ||
        call.text.includes("FROM match_events e") ||
        call.text.includes("FROM polls p")),
  );
  assert.ok(sourceQueries.length >= 2);
  for (const call of sourceQueries) {
    assert.match(call.text, /m\.published_at IS NOT NULL/);
    assert.match(
      call.text.replace(/\s+/g, " "),
      /EXISTS \( SELECT 1 FROM team_profile tp WHERE tp\.id = 1 AND tp\.published_at IS NOT NULL \)/,
    );
    assert.doesNotMatch(call.text, /publishedOnly|\$1::boolean = false OR m\.published_at/);
  }
}

describe("Stats SQL read model", () => {
  it("counts visible current-lineup entries separately from D5 participation", async () => {
    const fake = new FakePool([MATCH_WIN], []);
    fake.rosterRows = [{
      match_id: "match-win", subject_id: "subject-listed", player_id: "player-listed",
      present: true, starter: false, player_name: "Listed Player", extra_first_name: null, extra_last_name: null,
    }];

    const result = await loadPublicStats(fake);
    const listed = result.aggregate.players.find((player) => player.playerId === "player-listed");
    assert.equal(listed?.lineupAppearances, 1);
    assert.equal(listed?.appearances, 0, "a published lineup entry is not an actual D5 appearance");
  });

  it("does not count a lineup entry hidden by D6", async () => {
    const fake = new FakePool([MATCH_WIN], []);
    fake.rosterRows = [{
      match_id: "match-win", subject_id: "subject-listed", player_id: "player-listed",
      present: true, starter: false, player_name: "Listed Player", extra_first_name: null, extra_last_name: null,
    }];
    fake.visibilityRows = [{
      match_id: "match-win", category: "lineup", subject_id: "subject-listed", field_name: null,
      mode: "hidden", scope_type: "match", scope_id: "match-win",
    }];

    const result = await loadPublicStats(fake);
    assert.equal(result.aggregate.players.some((player) => player.playerId === "player-listed"), false);
  });

  it("queries only the public default perimeter and maps lineups as result_only", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    const source = await loadStatsSource(fake);

    assertPublicSourceQueries(fake);
    for (const call of fake.calls.filter(
      (candidate) =>
        (candidate.text.includes("FROM matches m") && !candidate.text.includes("visibility_overrides")) ||
        callIsEventQuery(candidate),
    )) {
      assert.deepEqual(call.values, [false, null, null]);
      assert.match(call.text, /m\.status = 'completed'/);
      assert.match(call.text, /m\.is_official = true/);
    }

    assert.equal(source.matches.length, 1);
    assert.equal(source.matches[0]?.status, "completed");
    assert.equal(source.matches[0]?.opponentName, "Grb Calcio");
    assert.equal(source.matches[0]?.rosterCoverage, "result_only");
    assert.deepEqual(source.matches[0]?.rosterEntries, []);
    assert.equal(source.matches[0]?.events?.[0]?.player?.id, "player-1");
    assert.equal(source.diagnostics.rosterCoverage, "not_modeled");
    assert.equal(source.diagnostics.awardsCoverage, "not_available");
    assert.equal(source.diagnostics.resultCoverage, "complete");
  });

  it("fails closed before reading matches/events/awards when the team profile is unpublished", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    fake.teamVisibility = "unpublished";
    fake.pollTablesPresent = true;

    await assert.rejects(
      loadStatsSource(fake),
      (error: unknown) =>
        error instanceof PublicTeamVisibilityError && error.reason === "unpublished",
    );
    assert.equal(fake.calls.some((call) => call.text.includes("FROM matches")), false);
    assert.equal(fake.calls.some((call) => call.text.includes("FROM match_events")), false);
    assert.equal(fake.calls.some((call) => call.text.includes("FROM polls")), false);
    assert.equal(fake.calls.some((call) => call.text === "COMMIT"), false);
    assert.equal(fake.calls.some((call) => call.text === "ROLLBACK"), true);
    assert.equal(fake.releases, 1);
  });

  it("distinguishes a missing team profile from an unpublished one without leaking stats", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    fake.teamVisibility = "missing";

    await assert.rejects(
      loadPublicStats(fake),
      (error: unknown) =>
        error instanceof PublicTeamVisibilityError && error.reason === "missing",
    );
    assert.equal(fake.calls.some((call) => call.text.includes("FROM matches")), false);
    assert.equal(JSON.stringify(fake.calls).includes("player-1"), false);
  });

  it("cannot bypass team publication with a hostile publishedOnly option", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    fake.teamVisibility = "unpublished";

    await assert.rejects(
      loadPublicStats(fake, { publishedOnly: false } as never),
      (error: unknown) =>
        error instanceof PublicTeamVisibilityError && error.reason === "unpublished",
    );
    assert.equal(fake.calls.some((call) => call.text.includes("FROM matches")), false);
  });

  it("ignores a hostile publishedOnly option at runtime", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    await loadPublicStats(fake, { publishedOnly: false } as never);

    assertPublicSourceQueries(fake);
    for (const call of fake.calls.filter(
      (candidate) => candidate.text.includes("FROM matches m") && !candidate.text.includes("visibility_overrides"),
    )) {
      assert.deepEqual(call.values, [false, null, null]);
    }
  });

  it("passes an explicit friendly/include filter to both match and event queries", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    await loadStatsSource(fake, {
      includeFriendlies: true,
      seasonId: "season-1",
      competitionId: "league-1",
    });

    const matchQueries = fake.calls.filter(
      (call) =>
        (call.text.includes("FROM matches m") && !call.text.includes("visibility_overrides")) ||
        callIsEventQuery(call),
    );
    assert.equal(matchQueries.length, 2);
    for (const call of matchQueries) {
      assert.deepEqual(call.values, [true, "season-1", "league-1"]);
    }
  });

  it("does not select individual minutes or assists from match_events", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    await loadStatsSource(fake);

    const eventQuery = fake.calls.find((call) => call.text.includes("FROM match_events"));
    assert.ok(eventQuery);
    assert.doesNotMatch(eventQuery.text, /assist_player_id|assist_player_name/);
    assert.doesNotMatch(eventQuery.text, /\be\.minute\b/);
  });

  it("loads standalone recognitions with stored player IDs and enforces scope-specific status", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    fake.recognitionTablesPresent = true;
    fake.recognitionRows = [{
      recognition_id: "recognition-1",
      kind: "potm",
      reference_kind: "match",
      match_id: "match-win",
      scoped_match_id: "match-win",
      player_id: "player-actual-id",
      player_name: "Mario Rossi",
      match_season_id: "season-1",
      period_season_id: null,
      winner_count: 1,
      is_official_match: true,
    }];

    const admin = await loadAdminStatsSource(fake);
    const manualAward = admin.awards[0];
    assert.equal(manualAward?.playerId, "player-actual-id");
    assert.equal(manualAward?.kind, "potm");
    assert.equal(manualAward?.matchId, "match-win");
    assert.equal(admin.diagnostics.awardsCoverage, "manual_recognitions");
    const adminQuery = fake.calls.find((call) => call.text.includes("FROM recognitions r"));
    assert.ok(adminQuery);
    assert.match(adminQuery.text, /r\.status IN \('private', 'published'\)/);
    assert.doesNotMatch(adminQuery.text, /'revoked'/);

    const publicFake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    publicFake.recognitionTablesPresent = true;
    await loadStatsSource(publicFake);
    const publicQuery = publicFake.calls.find((call) => call.text.includes("FROM recognitions r"));
    assert.ok(publicQuery);
    assert.match(publicQuery.text, /r\.status IN \('published'\)/);
    assert.match(publicQuery.text, /direct_match\.published_at IS NOT NULL/);
  });

  it("reports missing results as partial coverage instead of inventing a score", async () => {
    const fake = new FakePool([MATCH_WIN, MATCH_WITHOUT_RESULT], [TEAM_EVENT]);
    const result = await loadPublicStats(fake);

    assert.equal(result.aggregate.team.matchesPlayed, 1);
    assert.equal(result.aggregate.team.goalsFor, 2);
    assert.deepEqual(result.aggregate.team.recentForm, [{ outcome: "W", opponentName: "Grb Calcio" }]);
    assert.equal(result.quality.completedMatchesRead, 2);
    assert.equal(result.quality.matchesWithResult, 1);
    assert.equal(result.quality.matchesMissingResult, 1);
    assert.equal(result.quality.resultCoverage, "partial");
    assert.equal(result.aggregate.coverage.totalCompletedMatches, 2);
    assert.equal(result.aggregate.coverage.hasCompleteRosterCoverage, false);
    assert.equal(result.aggregate.players[0]?.appearances, 1);
  });

  it("aggregates goals without exposing the raw match/event source", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    const result = await loadPublicStats(fake);

    assert.equal(result.aggregate.team.wins, 1);
    assert.equal(result.aggregate.players[0]?.playerId, "player-1");
    assert.equal(result.aggregate.players[0]?.goals, 1);
    assert.equal(result.quality.appearances, "event_derived_only");
    assert.equal(result.quality.appearancesAreComplete, false);
    assert.equal("matches" in result, false);

    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /assist/);
    assert.doesNotMatch(serialized, /"minutesPlayedMs":\s*\d/);
  });

  it("resolves a subject-scoped goal hide through the legacy player mapping without hiding other players", async () => {
    const otherEvent = {
      ...TEAM_EVENT,
      id: "event-goal-2",
      player_id: "player-2",
      player_name: "Luigi Bianchi",
    };
    const visibleFake = new FakePool([MATCH_WIN], [TEAM_EVENT, otherEvent]);
    visibleFake.visibilityRows = [{
      match_id: "match-win",
      category: "goals",
      subject_id: "subject-1",
      field_name: null,
      mode: "hidden",
      scope_type: "match",
      scope_id: "match-win",
    }];
    const visible = await loadPublicStats(visibleFake);
    assert.equal(visible.aggregate.players.find((player) => player.playerId === "player-1")?.goals, 1);
    assert.equal(visible.aggregate.players.find((player) => player.playerId === "player-2")?.goals, 1);

    const hiddenFake = new FakePool([MATCH_WIN], [TEAM_EVENT, otherEvent]);
    hiddenFake.visibilityRows = visibleFake.visibilityRows;
    hiddenFake.subjectPlayerRows = [{
      match_id: "match-win",
      subject_id: "subject-1",
      player_id: "player-1",
    }];
    const hidden = await loadPublicStats(hiddenFake);
    assert.equal(hidden.aggregate.players.find((player) => player.playerId === "player-1")?.goals ?? 0, 0);
    assert.equal(hidden.aggregate.players.find((player) => player.playerId === "player-2")?.goals, 1);
    assert.equal(hidden.aggregate.team.goalsFor, 2);
    const source = await loadStatsSource(hiddenFake);
    assert.deepEqual(source.matches[0]?.events?.map((event) => event.player?.id), ["player-2"]);
    const subjectQuery = hiddenFake.calls.find((call) => call.text.includes("FROM match_lineup_subjects"));
    assert.ok(subjectQuery);
    assert.deepEqual(subjectQuery.values, [["match-win"]]);
  });

  it("keeps admin diagnostics separate even when the team profile is unpublished", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    fake.teamVisibility = "unpublished";
    await loadAdminStatsSource(fake);

    assert.equal(fake.calls.some((call) => call.text.includes("FROM team_profile")), false);
    const matchQuery = fake.calls.find((call) => call.text.includes("FROM matches m"));
    assert.ok(matchQuery);
    assert.doesNotMatch(matchQuery.text, /published_at|team_profile/);
  });

  it("runs the projection inside a repeatable-read read-only transaction and releases the client", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    await loadStatsSource(fake);

    assert.equal(fake.connects, 1);
    assert.equal(fake.releases, 1);
    assert.equal(
      fake.calls.filter((call) => call.text === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").length,
      1,
    );
    assert.equal(fake.calls.filter((call) => call.text === "COMMIT").length, 1);
  });

  it("maps announced Core poll winners as shared awards and ignores generic polls", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    fake.pollTablesPresent = true;
    fake.awardRows = [
      {
        poll_id: "poll-potm",
        kind: "potm",
        match_id: "match-win",
        player_id: "player-1",
        player_name: "Mario Rossi",
        match_season_id: "season-1",
        period_season_id: null,
        winner_count: 2,
      },
      {
        poll_id: "poll-potm",
        kind: "potm",
        match_id: "match-win",
        player_id: "player-2",
        player_name: "Luigi Bianchi",
        match_season_id: "season-1",
        period_season_id: null,
        winner_count: 2,
      },
      {
        poll_id: "poll-generic",
        kind: "generic",
        match_id: null,
        player_id: "player-3",
        player_name: "Generic",
        match_season_id: null,
        period_season_id: null,
        winner_count: 1,
      },
    ];

    const source = await loadStatsSource(fake);
    assert.equal(source.awards.length, 2);
    assert.equal(source.awards.every((award) => award.kind === "potm"), true);
    assert.equal(source.awards.every((award) => award.isSharedWinner === true), true);
    assert.equal(source.awards.every((award) => award.isOfficialMatch === true), true);
    assert.equal(source.diagnostics.awardsCoverage, "announced_polls");

    const awardQuery = fake.calls.find((call) => call.text.includes("FROM polls p"));
    assert.ok(awardQuery);
    assert.match(awardQuery.text, /p\.status = 'announced'/);
    assert.match(awardQuery.text, /p\.kind IN \('potm', 'player_of_month'\)/);
    assert.match(awardQuery.text, /m\.published_at IS NOT NULL/);
    assert.match(awardQuery.text.replace(/\s+/g, " "), /FROM team_profile tp/);
  });

  it("returns no awards when Core voting tables are not present", async () => {
    const fake = new FakePool([MATCH_WIN], [TEAM_EVENT]);
    fake.pollTablesPresent = false;
    fake.awardRows = [{ poll_id: "should-not-be-read" }];

    const source = await loadStatsSource(fake);
    assert.equal(source.awards.length, 0);
    assert.equal(source.diagnostics.awardsCoverage, "not_available");
    assert.equal(fake.calls.some((call) => call.text.includes("FROM polls p")), false);
  });
});
