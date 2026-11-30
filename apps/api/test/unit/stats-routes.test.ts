import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Fastify from "fastify";
import type { QueryResultRow } from "pg";

import { registerPublicStatsRoutes } from "../../src/platform/stats-routes.js";
import { adaptPublicStats } from "../../src/platform/stats-public-contract.js";
import { loadPublicStats, type StatsPool, type StatsPoolClient } from "../../src/platform/stats-read-model.js";

interface QueryCall {
  text: string;
  values: unknown[] | undefined;
}

class FakePool implements StatsPool {
  readonly calls: QueryCall[] = [];
  teamVisibility: "published" | "unpublished" | "missing" = "published";
  connects = 0;
  releases = 0;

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
      return {
        rows: [{ polls: null, poll_candidates: null, poll_winners: null }] as unknown as R[],
      };
    }
    if (text.includes("FROM match_events")) {
      return {
        rows: [{
          id: "event-goal",
          match_id: "match-win",
          kind: "goal",
          team_side: "team",
          player_id: "player-1",
          player_name: "Mario Rossi",
        }] as unknown as R[],
      };
    }
    if (text.includes("visibility_overrides v")) return { rows: [] as R[] };
    if (text.includes("FROM match_lineup_subjects")) return { rows: [] as R[] };
    if (text.includes("FROM match_lineups")) {
      return {
        rows: [{
          match_id: "match-win",
          subject_id: "subject-1",
          player_id: "player-1",
          present: true,
          starter: true,
          player_name: "Mario Rossi",
          extra_first_name: null,
          extra_last_name: null,
        }] as unknown as R[],
      };
    }
    if (text.includes("FROM match_participation_intervals")) {
      return {
        rows: [{
          match_id: "match-win",
          lineup_subject_id: "subject-1",
          entered_at_total_ms: 0,
          exited_at_total_ms: 60000,
        }] as unknown as R[],
      };
    }
    if (text.includes("FROM match_participation_facts")) return { rows: [] as R[] };
    if (text.includes("FROM match_sport_clock")) {
      return { rows: [{ match_id: "match-win" }] as unknown as R[] };
    }
    if (text.includes("FROM matches")) {
      return {
        rows: [{
          id: "match-win",
          season_id: "season-1",
          competition_id: "league-1",
          opponent_name: "Grb Calcio",
          is_official: true,
          status: "completed",
          scheduled_at: "2026-10-10T15:00:00.000Z",
          team_score: 2,
          opponent_score: 1,
        }] as unknown as R[],
      };
    }
    throw new Error(`Unexpected SQL in fake pool: ${text.slice(0, 80)}`);
  }
}

async function buildApp(pool: StatsPool) {
  const app = Fastify({ logger: false });
  registerPublicStatsRoutes(app, pool);
  await app.ready();
  return app;
}

describe("public stats route", () => {
  it("returns a contract-shaped aggregate with no raw events, assists or minutes", async () => {
    const pool = new FakePool();
    const app = await buildApp(pool);
    try {
      const response = await app.inject({ method: "GET", url: "/api/v1/public/stats" });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store", "public stats must not be cached across D6 changes");
      const body = response.json();

      assert.equal(body.scope.publishedOnly, true);
      assert.equal(body.scope.officialOnly, true);
      assert.equal(body.scope.includeFriendlies, false);
      assert.equal(body.scope.status, "completed");
      assert.equal(body.team.recordedMatches, 1);
      assert.deepEqual(body.team.recentForm, [{ outcome: "W", opponentName: "Grb Calcio" }]);
      assert.equal(body.players[0].recordedAppearances, 1);
      assert.equal(body.players[0].lineupAppearances, 1);
      assert.equal(body.players[0].goals, 1);

      // Public response snapshot: no backend coverage/diagnostic object, raw
      // match/event rows, PII or unsupported derived metrics may cross the API.
      assert.deepEqual(Object.keys(body).sort(), ["incompleteCategories", "leaderboards", "players", "scope", "team"]);
      assert.deepEqual(body.incompleteCategories, []);
      assert.deepEqual(
        Object.keys(body.scope).sort(),
        ["competitionId", "includeFriendlies", "officialOnly", "publishedOnly", "seasonId", "status"],
      );
      assert.deepEqual(
        Object.keys(body.team).sort(),
        [
          "draws",
          "goalDifference",
          "goalsAgainst",
          "goalsFor",
          "losses",
          "recentForm",
          "recordedMatches",
          "streak",
          "winRatePercentage",
          "wins",
        ],
      );
      const publicPlayerKeys = [
        "awards",
        "goals",
        "lineupAppearances",
        "playerId",
        "playerName",
        "recordedAppearances",
        "redCards",
        "yellowCards",
      ];
      assert.deepEqual(Object.keys(body.players[0]).sort(), publicPlayerKeys);
      assert.deepEqual(Object.keys(body.leaderboards).sort(), ["topAwards", "topLineupAppearances", "topRecordedAppearances", "topScorers"]);
      assert.deepEqual(Object.keys(body.players[0].awards).sort(), ["playerOfMonth", "potm", "total"]);
      for (const key of [
        "coverage",
        "matchesRead",
        "matchesWithResult",
        "matchesMissingResult",
        "resultCoverage",
        "rosterCoverage",
        "awardsSource",
        "historicalAwardsCoverage",
        "warnings",
        "lineups_not_modeled",
        "not_modeled",
        "diagnostics",
      ]) {
        assert.equal(key in body, false, `public body unexpectedly exposes ${key}`);
        assert.doesNotMatch(response.body, new RegExp(`"${key}"\s*:`));
      }
      assert.equal("matches" in body, false);
      assert.equal("goalsPerAppearance" in body.players[0], false);
      assert.doesNotMatch(response.body, /assist|minute|match_events/);

      // Exercise the adapter directly too: Fastify schema serialization must not
      // be the only thing hiding an accidental extra field.
      const direct = adaptPublicStats(await loadPublicStats(pool), { includeFriendlies: false });
      assert.deepEqual(Object.keys(direct).sort(), ["incompleteCategories", "leaderboards", "players", "scope", "team"]);
      assert.deepEqual(direct.incompleteCategories, []);
      assert.equal(direct.scope.officialOnly, true);
      assert.equal("coverage" in direct, false);
    } finally {
      await app.close();
    }
  });

  it("fails closed on a hostile publishedOnly query parameter", async () => {
    const pool = new FakePool();
    const app = await buildApp(pool);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/v1/public/stats?publishedOnly=false",
      });
      assert.equal(response.statusCode, 400);
      assert.equal(response.headers["cache-control"], "no-store", "rejected public stats requests must not be cached either");
      assert.doesNotMatch(response.body, /Mario Rossi|recordedMatches/);
      assert.equal(pool.connects, 0);
    } finally {
      await app.close();
    }
  });

  it("returns no public data when the team profile is unpublished", async () => {
    const pool = new FakePool();
    pool.teamVisibility = "unpublished";
    const app = await buildApp(pool);
    try {
      const response = await app.inject({ method: "GET", url: "/api/v1/public/stats" });
      assert.equal(response.statusCode, 404);
      assert.deepEqual(response.json(), { error: "public_team_not_found" });
      assert.doesNotMatch(response.body, /Mario Rossi|recordedMatches/);
      assert.equal(pool.calls.some((call) => call.text.includes("FROM matches")), false);
    } finally {
      await app.close();
    }
  });

  it("returns no public data when the team profile is missing", async () => {
    const pool = new FakePool();
    pool.teamVisibility = "missing";
    const app = await buildApp(pool);
    try {
      const response = await app.inject({ method: "GET", url: "/api/v1/public/stats" });
      assert.equal(response.statusCode, 404);
      assert.deepEqual(response.json(), { error: "public_team_not_found" });
      assert.doesNotMatch(response.body, /Mario Rossi|recordedMatches/);
    } finally {
      await app.close();
    }
  });

  it("passes the explicit friendly filter through to the public read model", async () => {
    const pool = new FakePool();
    const app = await buildApp(pool);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/v1/public/stats?includeFriendlies=true",
      });
      assert.equal(response.statusCode, 200);
      const matchQuery = pool.calls.find((call) => call.text.includes("FROM matches m"));
      assert.ok(matchQuery);
      assert.deepEqual(matchQuery.values, [true, null, null]);
      assert.equal(response.json().scope.includeFriendlies, true);
      assert.equal(response.json().scope.officialOnly, false);
      const direct = adaptPublicStats(await loadPublicStats(pool, { includeFriendlies: true }), {
        includeFriendlies: true,
      });
      assert.equal(direct.scope.officialOnly, false);
    } finally {
      await app.close();
    }
  });
});
