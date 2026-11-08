import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

type Method = "GET" | "POST" | "PUT";

if (!testDatabaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required; run `pnpm db:up` and copy .env.example to .env");
}

test(
  "PostgreSQL voting engine: lifecycle, one vote per browser key, audit and public privacy",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const databaseUrl = new URL(testDatabaseUrl!);
    const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, "");
    const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
    assert.ok(["localhost", "127.0.0.1", "::1"].includes(hostname), "integration DB must be local");
    assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

    const adminPool = new Pool({ connectionString: testDatabaseUrl });
    const schema = `test_${randomUUID().replaceAll("-", "")}`;
    let scopedPool: Pool | undefined;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    try {
      await adminPool.query(`CREATE SCHEMA "${schema}"`);
      scopedPool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
      assert.deepEqual(await applyMigrations(scopedPool), [
        "0001-platform-core.sql",
        "0002-match-results-and-events.sql",
        "0003-voting-polls.sql",
        "0004-match-lineups.sql",
      "0005-competition-standings.sql",
        "0006-csi-ingestion.sql",
      ]);
      assert.deepEqual(await applyMigrations(scopedPool), []);

      app = createApp({
        logger: false,
        pool: scopedPool,
        verifyAdminToken: async (authorizationHeader) => {
          if (authorizationHeader === "Bearer denied") {
            throw new DomainError(403, "admin_permission_required");
          }
          if (authorizationHeader !== "Bearer admin") {
            throw new DomainError(401, "authentication_required");
          }
          return { subject: "admin-user" };
        },
      });
      const api = app;

      const call = (method: Method, url: string, payload?: object, authorization: string | null = "Bearer admin") =>
        api.inject({
          method,
          url,
          headers: authorization === null ? {} : { authorization },
          ...(payload === undefined ? {} : { payload }),
        });

      // ---- admin setup ----
      const season = (
        await call("POST", "/api/v1/admin/seasons", {
          label: `Vote ${randomUUID().slice(0, 8)}`,
          startsOn: "2026-08-01",
          endsOn: "2027-05-31",
        })
      ).json<{ id: string }>();

      const playerA = (
        await call("POST", "/api/v1/admin/players", { displayName: "Giocatore Uno" })
      ).json<{ id: string }>();
      const playerB = (
        await call("POST", "/api/v1/admin/players", { displayName: "Giocatore Due" })
      ).json<{ id: string }>();
      const outsider = (
        await call("POST", "/api/v1/admin/players", { displayName: "Fuori Rosa" })
      ).json<{ id: string }>();

      const opponent = (
        await call("POST", "/api/v1/admin/opponents", { name: "Avversaria Vote" })
      ).json<{ id: string }>();

      const officialCompetition = (
        await call("POST", "/api/v1/admin/competitions", {
          name: "Campionato Vote",
          category: "league",
          isOfficial: true,
        })
      ).json<{ id: string }>();

      await call("PUT", "/api/v1/admin/team", {
        name: "MyTeam Vote",
        crestUrl: "https://example.com/crest.png",
        primaryColor: "#112233",
        secondaryColor: "#FFFFFF",
        currentSeasonId: season.id,
      });
      // The public voting surface is gated by team publication.
      const teamPublish = await call("POST", "/api/v1/admin/team/publish");
      assert.equal(teamPublish.statusCode, 200, teamPublish.payload);

      const createMatch = async (isOfficial: boolean, competitionId: string | null) => {
        const response = await call("POST", "/api/v1/admin/matches", {
          seasonId: season.id,
          opponentId: opponent.id,
          competitionId,
          isOfficial,
          scheduledAt: "2026-11-01T15:00:00.000Z",
        });
        assert.equal(response.statusCode, 201, response.payload);
        return response.json<{ id: string }>().id;
      };
      const officialMatchId = await createMatch(true, officialCompetition.id);
      const friendlyMatchId = await createMatch(false, null);

      // ---- authorization ----
      const unauthenticated = await call("GET", "/api/v1/admin/polls", undefined, null);
      assert.equal(unauthenticated.statusCode, 401);
      assert.equal(unauthenticated.json<{ error: string }>().error, "authentication_required");

      const forbidden = await call("GET", "/api/v1/admin/polls", undefined, "Bearer denied");
      assert.equal(forbidden.statusCode, 403);
      assert.equal(forbidden.json<{ error: string }>().error, "admin_permission_required");

      // ---- POTM eligibility stays closed until lineups exist ----
      const friendlyPotm = await call("POST", "/api/v1/admin/polls", {
        kind: "potm",
        title: "POTM amichevole",
        matchId: friendlyMatchId,
      });
      assert.equal(friendlyPotm.statusCode, 409, friendlyPotm.payload);
      assert.equal(friendlyPotm.json<{ error: string }>().error, "poll_match_not_official");

      const officialPotm = await call("POST", "/api/v1/admin/polls", {
        kind: "potm",
        title: "POTM ufficiale",
        matchId: officialMatchId,
      });
      assert.equal(officialPotm.statusCode, 201, officialPotm.payload);
      const potm = officialPotm.json<{ id: string; status: string; kind: string }>();
      assert.equal(potm.status, "draft");
      assert.equal(potm.kind, "potm");

      const potmCandidates = await call("PUT", `/api/v1/admin/polls/${potm.id}/candidates`, {
        playerIds: [playerA.id, playerB.id],
      });
      assert.equal(potmCandidates.statusCode, 409, potmCandidates.payload);
      assert.equal(potmCandidates.json<{ error: string }>().error, "poll_eligibility_unavailable");

      // ---- generic poll lifecycle ----
      const created = await call("POST", "/api/v1/admin/polls", {
        kind: "generic",
        title: "Gol più bello di ottobre",
        description: "Sondaggio del mese",
        voteMode: "named",
      });
      assert.equal(created.statusCode, 201, created.payload);
      const poll = created.json<{ id: string; status: string; voteMode: string; candidates: unknown[] }>();
      assert.equal(poll.status, "draft");
      assert.equal(poll.voteMode, "named");
      assert.deepEqual(poll.candidates, []);

      const countInvalid = await call("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, {
        playerIds: [playerA.id],
      });
      assert.equal(countInvalid.statusCode, 400, countInvalid.payload);
      assert.equal(countInvalid.json<{ error: string }>().error, "poll_candidates_count_invalid");

      const candidates = await call("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, {
        playerIds: [playerA.id, playerB.id],
      });
      assert.equal(candidates.statusCode, 200, candidates.payload);
      const candidateIds = candidates
        .json<{ candidates: Array<{ id: string; playerId: string }> }>()
        .candidates.map((entry) => entry.id);
      assert.equal(candidateIds.length, 2);

      // a draft poll is not reachable through the public API
      const draftList = await call("GET", "/api/v1/public/polls", undefined, null);
      assert.equal(draftList.statusCode, 200);
      assert.ok(
        !draftList.json<Array<{ id: string }>>().some((entry) => entry.id === poll.id),
        "draft polls must not be listed publicly",
      );
      const draftPublic = await call("GET", `/api/v1/public/polls/${poll.id}`, undefined, null);
      assert.equal(draftPublic.statusCode, 404, draftPublic.payload);
      assert.equal(draftPublic.json<{ error: string }>().error, "public_poll_not_found");

      const voteOnDraft = await call("POST", `/api/v1/public/polls/${poll.id}/votes`, {
        candidateId: candidateIds[0],
        voterName: "Tifoso",
      }, null);
      assert.equal(voteOnDraft.statusCode, 409, voteOnDraft.payload);
      assert.equal(voteOnDraft.json<{ error: string }>().error, "poll_not_open");

      const openInPast = await call("POST", `/api/v1/admin/polls/${poll.id}/open`, {
        closesAt: "2020-01-01T00:00:00.000Z",
      });
      assert.equal(openInPast.statusCode, 400, openInPast.payload);
      assert.equal(openInPast.json<{ error: string }>().error, "poll_closes_at_in_past");

      const opened = await call("POST", `/api/v1/admin/polls/${poll.id}/open`, {
        closesAt: "2030-01-01T00:00:00.000Z",
      });
      assert.equal(opened.statusCode, 200, opened.payload);
      const openedPoll = opened.json<{ status: string; candidatesFrozenAt: string | null }>();
      assert.equal(openedPoll.status, "open");
      assert.ok(openedPoll.candidatesFrozenAt);

      const replaceAfterOpen = await call("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, {
        playerIds: [playerA.id, playerB.id],
      });
      assert.equal(replaceAfterOpen.statusCode, 409, replaceAfterOpen.payload);
      assert.equal(replaceAfterOpen.json<{ error: string }>().error, "poll_candidates_frozen");

      // open polls expose candidates but never live tallies
      const openPublic = await call("GET", `/api/v1/public/polls/${poll.id}`, undefined, null);
      assert.equal(openPublic.statusCode, 200, openPublic.payload);
      const openView = openPublic.json<{
        status: string;
        candidates: Array<{ id: string }>;
        results: unknown[];
        winners: unknown[];
        totalVotes: number;
        createdBy?: string;
      }>();
      assert.equal(openView.status, "open");
      assert.equal(openView.candidates.length, 2);
      assert.deepEqual(openView.results, []);
      assert.deepEqual(openView.winners, []);
      assert.equal(openView.totalVotes, 0);
      assert.equal(openView.createdBy, undefined);

      // ---- voting ----
      const namedVoteMissing = await call(
        "POST",
        `/api/v1/public/polls/${poll.id}/votes`,
        { candidateId: candidateIds[0] },
        null,
      );
      assert.equal(namedVoteMissing.statusCode, 400, namedVoteMissing.payload);
      assert.equal(namedVoteMissing.json<{ error: string }>().error, "poll_voter_name_required");

      const notCandidate = await call(
        "POST",
        `/api/v1/public/polls/${poll.id}/votes`,
        { candidateId: randomUUID(), voterName: "Tifoso" },
        null,
      );
      assert.equal(notCandidate.statusCode, 404, notCandidate.payload);
      assert.equal(notCandidate.json<{ error: string }>().error, "poll_candidate_not_found");

      const firstVote = await call(
        "POST",
        `/api/v1/public/polls/${poll.id}/votes`,
        { candidateId: candidateIds[0], voterName: "Tifoso Uno" },
        null,
      );
      assert.equal(firstVote.statusCode, 200, firstVote.payload);
      assert.deepEqual(firstVote.json<{ status: string }>(), { status: "recorded" });
      const setCookie = firstVote.headers["set-cookie"];
      assert.ok(setCookie, "a voter cookie must be issued");
      const cookieHeader = String(setCookie);
      assert.match(cookieHeader, /^mp_voter=[0-9a-f-]{36};/);
      assert.match(cookieHeader, /HttpOnly/);
      assert.match(cookieHeader, /SameSite=Lax/);
      const voterCookie = cookieHeader.split(";")[0];

      const duplicateVote = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie: voterCookie },
        payload: { candidateId: candidateIds[1], voterName: "Tifoso Uno" },
      });
      assert.equal(duplicateVote.statusCode, 409, duplicateVote.payload);
      assert.equal(duplicateVote.json<{ error: string }>().error, "poll_already_voted");

      // the raw browser key must never be persisted
      const voteRows = (
        await scopedPool.query("SELECT voter_key_hash, voter_name FROM poll_votes WHERE poll_id = $1", [poll.id])
      ).rows;
      assert.equal(voteRows.length, 1);
      assert.match(voteRows[0].voter_key_hash, /^[0-9a-f]{64}$/);
      assert.notEqual(voteRows[0].voter_key_hash, voterCookie);
      assert.equal(voteRows[0].voter_name, "Tifoso Uno");

      const voteCount = (
        await scopedPool.query("SELECT count(*)::int AS count FROM poll_votes WHERE poll_id = $1", [poll.id])
      ).rows[0];
      assert.equal(voteCount.count, 1);

      // ---- concurrent voters: the unique voter key must hold under a race ----
      const racePoll = (
        await call("POST", "/api/v1/admin/polls", { kind: "generic", title: "Sondaggio concorrente" })
      ).json<{ id: string }>();
      const raceCandidates = (
        await call("PUT", `/api/v1/admin/polls/${racePoll.id}/candidates`, {
          playerIds: [playerA.id, playerB.id],
        })
      ).json<{ candidates: Array<{ id: string }> }>();
      const raceCandidatesOpen = await call("POST", `/api/v1/admin/polls/${racePoll.id}/open`, {});
      assert.equal(raceCandidatesOpen.statusCode, 200, raceCandidatesOpen.payload);

      const raceCandidateId = raceCandidates.candidates[0]?.id;
      assert.ok(raceCandidateId);
      const raceCookie = `mp_voter=${randomUUID()}`;
      const raceVote = () =>
        api.inject({
          method: "POST",
          url: `/api/v1/public/polls/${racePoll.id}/votes`,
          headers: { cookie: raceCookie },
          payload: { candidateId: raceCandidateId },
        });
      const raceResults = await Promise.all([raceVote(), raceVote(), raceVote()]);
      const raceStatuses = raceResults.map((entry) => entry.statusCode).sort();
      assert.deepEqual(raceStatuses, [200, 409, 409]);
      assert.ok(
        raceResults
          .filter((entry) => entry.statusCode === 409)
          .every((entry) => entry.json<{ error: string }>().error === "poll_already_voted"),
      );
      const raceStored = (
        await scopedPool.query("SELECT count(*)::int AS count FROM poll_votes WHERE poll_id = $1", [racePoll.id])
      ).rows[0];
      assert.equal(raceStored.count, 1, "exactly one ballot must be stored for a single browser key");
      await call("POST", `/api/v1/admin/polls/${racePoll.id}/cancel`, { reason: "test cleanup" });

      // ---- close and announce ----
      const closed = await call("POST", `/api/v1/admin/polls/${poll.id}/close`);
      assert.equal(closed.statusCode, 200, closed.payload);
      assert.equal(closed.json<{ status: string }>().status, "closed");

      const voteAfterClose = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        payload: { candidateId: candidateIds[0], voterName: "Tifoso Due" },
      });
      assert.equal(voteAfterClose.statusCode, 409, voteAfterClose.payload);
      assert.equal(voteAfterClose.json<{ error: string }>().error, "poll_not_open");

      const badWinner = await call("POST", `/api/v1/admin/polls/${poll.id}/announce`, {
        winnerCandidateIds: [outsider.id],
      });
      assert.equal(badWinner.statusCode, 400, badWinner.payload);
      assert.equal(badWinner.json<{ error: string }>().error, "poll_winner_not_candidate");

      const announced = await call("POST", `/api/v1/admin/polls/${poll.id}/announce`, {
        winnerCandidateIds: [candidateIds[0]],
      });
      assert.equal(announced.statusCode, 200, announced.payload);
      const announcedPoll = announced.json<{ status: string; winners: Array<{ candidateId: string }> }>();
      assert.equal(announcedPoll.status, "announced");
      assert.deepEqual(
        announcedPoll.winners.map((entry) => entry.candidateId),
        [candidateIds[0]],
      );

      const announcedPublic = await call("GET", `/api/v1/public/polls/${poll.id}`, undefined, null);
      assert.equal(announcedPublic.statusCode, 200, announcedPublic.payload);
      const announcedView = announcedPublic.json<{
        status: string;
        totalVotes: number;
        results: Array<{ candidateId: string; votes: number; share: number }>;
        winners: Array<{ id: string }>;
      }>();
      assert.equal(announcedView.status, "announced");
      assert.equal(announcedView.totalVotes, 1);
      assert.deepEqual(
        announcedView.results.map((entry) => [entry.candidateId, entry.votes, entry.share]),
        [
          [candidateIds[0], 1, 1],
          [candidateIds[1], 0, 0],
        ],
      );
      assert.deepEqual(
        announcedView.winners.map((entry) => entry.id),
        [candidateIds[0]],
      );

      // ---- audit trail for the whole lifecycle ----
      const audit = (
        await scopedPool.query(
          `SELECT operation, actor_subject, changes FROM audit_events
           WHERE entity_type = 'poll' AND entity_id = $1 ORDER BY recorded_at, id`,
          [poll.id],
        )
      ).rows;
      assert.deepEqual(
        audit.map((entry) => entry.operation),
        ["poll_create", "poll_candidates_replace", "poll_open", "poll_close", "poll_announce"],
      );
      assert.ok(audit.every((entry) => entry.actor_subject === "admin-user"));
      assert.deepEqual(audit[1].changes, {
        playerIds: { before: null, after: [playerA.id, playerB.id] },
      });
      assert.deepEqual(audit[3].changes, { from: { before: "open", after: "closed" } });

      // ---- cancel path ----
      const cancellable = await call("POST", "/api/v1/admin/polls", {
        kind: "generic",
        title: "Sondaggio annullato",
      });
      const cancellableId = cancellable.json<{ id: string }>().id;
      const cancelled = await call("POST", `/api/v1/admin/polls/${cancellableId}/cancel`, {
        reason: "duplicato",
      });
      assert.equal(cancelled.statusCode, 200, cancelled.payload);
      assert.equal(cancelled.json<{ status: string }>().status, "cancelled");
      const cancelledPublic = await call("GET", `/api/v1/public/polls/${cancellableId}`, undefined, null);
      assert.equal(cancelledPublic.statusCode, 404, cancelledPublic.payload);

      // ---- admin vote inspection ----
      const votes = await call("GET", `/api/v1/admin/polls/${poll.id}/votes`);
      assert.equal(votes.statusCode, 200, votes.payload);
      const voteList = votes.json<Array<{ voterName: string | null; candidateId: string }>>();
      assert.equal(voteList.length, 1);
      const recordedVote = voteList[0];
      assert.ok(recordedVote);
      assert.equal(recordedVote.voterName, "Tifoso Uno");
      assert.equal(recordedVote.candidateId, candidateIds[0]);

      const missingPoll = await call("GET", `/api/v1/admin/polls/${randomUUID()}`);
      assert.equal(missingPoll.statusCode, 404, missingPoll.payload);
      assert.equal(missingPoll.json<{ error: string }>().error, "poll_not_found");
    } finally {
      await app?.close();
      await scopedPool?.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  },
);

test(
  "PostgreSQL voting engine: an unpublished team_profile exposes and accepts nothing publicly",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const databaseUrl = new URL(testDatabaseUrl!);
    const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
    assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

    const adminPool = new Pool({ connectionString: testDatabaseUrl });
    const schema = `test_${randomUUID().replaceAll("-", "")}`;
    let scopedPool: Pool | undefined;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    try {
      await adminPool.query(`CREATE SCHEMA "${schema}"`);
      scopedPool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
      await applyMigrations(scopedPool);

      app = createApp({
        logger: false,
        pool: scopedPool,
        verifyAdminToken: async (authorizationHeader) => {
          if (authorizationHeader !== "Bearer admin") {
            throw new DomainError(401, "authentication_required");
          }
          return { subject: "admin-user" };
        },
      });
      const api = app;
      const admin = (method: Method, url: string, payload?: object) =>
        api.inject({
          method,
          url,
          headers: { authorization: "Bearer admin" },
          ...(payload === undefined ? {} : { payload }),
        });

      // Admin writes work on a draft team: publication only gates the public surface.
      const season = (
        await admin("POST", "/api/v1/admin/seasons", {
          label: `Draft ${randomUUID().slice(0, 8)}`,
          startsOn: "2026-08-01",
          endsOn: "2027-05-31",
        })
      ).json<{ id: string }>();
      const playerA = (await admin("POST", "/api/v1/admin/players", { displayName: "Bozza Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { displayName: "Bozza Due" })).json<{
        id: string;
      }>();

      const poll = (
        await admin("POST", "/api/v1/admin/polls", { kind: "generic", title: "Sondaggio su bozza" })
      ).json<{ id: string }>();
      const candidates = (
        await admin("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, {
          playerIds: [playerA.id, playerB.id],
        })
      ).json<{ candidates: Array<{ id: string }> }>();
      assert.equal((await admin("POST", `/api/v1/admin/polls/${poll.id}/open`, {})).statusCode, 200);

      const publicCall = (method: Method, url: string, payload?: object) =>
        api.inject({ method, url, ...(payload === undefined ? {} : { payload }) });

      // team_profile has no published_at yet
      const listOnDraft = await publicCall("GET", "/api/v1/public/polls");
      assert.equal(listOnDraft.statusCode, 404, listOnDraft.payload);
      assert.deepEqual(listOnDraft.json(), { error: "public_team_not_found" });

      const detailOnDraft = await publicCall("GET", `/api/v1/public/polls/${poll.id}`);
      assert.equal(detailOnDraft.statusCode, 404, detailOnDraft.payload);
      assert.deepEqual(detailOnDraft.json(), { error: "public_team_not_found" });

      const voteOnDraft = await publicCall("POST", `/api/v1/public/polls/${poll.id}/votes`, {
        candidateId: candidates.candidates[0]?.id,
      });
      assert.equal(voteOnDraft.statusCode, 404, voteOnDraft.payload);
      assert.deepEqual(voteOnDraft.json(), { error: "public_team_not_found" });
      assert.equal(voteOnDraft.headers["set-cookie"], undefined, "no voter identity for a refused vote");
      const storedVotes = (
        await scopedPool.query("SELECT count(*)::int AS count FROM poll_votes WHERE poll_id = $1", [poll.id])
      ).rows[0];
      assert.equal(storedVotes.count, 0);

      // Publishing the team opens the public gate for the same poll.
      const published = await admin("PUT", "/api/v1/admin/team", {
        name: "MyTeam Bozza",
        crestUrl: "https://example.com/crest.png",
        primaryColor: "#112233",
        secondaryColor: "#FFFFFF",
        currentSeasonId: season.id,
      });
      assert.equal(published.statusCode, 200, published.payload);
      const publish = await admin("POST", "/api/v1/admin/team/publish");
      assert.equal(publish.statusCode, 200, publish.payload);

      const listAfterPublish = await publicCall("GET", "/api/v1/public/polls");
      assert.equal(listAfterPublish.statusCode, 200, listAfterPublish.payload);
      assert.ok(
        listAfterPublish.json<Array<{ id: string }>>().some((entry) => entry.id === poll.id),
        "the poll must become visible once the team is published",
      );

      const voteAfterPublish = await publicCall("POST", `/api/v1/public/polls/${poll.id}/votes`, {
        candidateId: candidates.candidates[0]?.id,
      });
      assert.equal(voteAfterPublish.statusCode, 200, voteAfterPublish.payload);
      assert.ok(voteAfterPublish.headers["set-cookie"], "an accepted vote establishes the voter cookie");
    } finally {
      await app?.close();
      await scopedPool?.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  },
);

test(
  "PostgreSQL voting engine: an elapsed window is effectively closed and auto-closes on mutation",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const databaseUrl = new URL(testDatabaseUrl!);
    const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
    assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

    const adminPool = new Pool({ connectionString: testDatabaseUrl });
    const schema = `test_${randomUUID().replaceAll("-", "")}`;
    let scopedPool: Pool | undefined;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    try {
      await adminPool.query(`CREATE SCHEMA "${schema}"`);
      scopedPool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
      await applyMigrations(scopedPool);

      app = createApp({
        logger: false,
        pool: scopedPool,
        verifyAdminToken: async (authorizationHeader) => {
          if (authorizationHeader !== "Bearer admin") {
            throw new DomainError(401, "authentication_required");
          }
          return { subject: "admin-user" };
        },
      });
      const api = app;
      const admin = (method: Method, url: string, payload?: object) =>
        api.inject({
          method,
          url,
          headers: { authorization: "Bearer admin" },
          ...(payload === undefined ? {} : { payload }),
        });
      const publicCall = (method: Method, url: string, payload?: object) =>
        api.inject({ method, url, ...(payload === undefined ? {} : { payload }) });

      const season = (
        await admin("POST", "/api/v1/admin/seasons", {
          label: `Window ${randomUUID().slice(0, 8)}`,
          startsOn: "2026-08-01",
          endsOn: "2027-05-31",
        })
      ).json<{ id: string }>();
      const playerA = (await admin("POST", "/api/v1/admin/players", { displayName: "Finestra Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { displayName: "Finestra Due" })).json<{
        id: string;
      }>();
      await admin("PUT", "/api/v1/admin/team", {
        name: "MyTeam Finestra",
        crestUrl: "https://example.com/crest.png",
        primaryColor: "#112233",
        secondaryColor: "#FFFFFF",
        currentSeasonId: season.id,
      });
      await admin("POST", "/api/v1/admin/team/publish");

      const poll = (
        await admin("POST", "/api/v1/admin/polls", { kind: "generic", title: "Sondaggio a scadenza" })
      ).json<{ id: string }>();
      const candidates = (
        await admin("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, {
          playerIds: [playerA.id, playerB.id],
        })
      ).json<{ candidates: Array<{ id: string }> }>();
      const winnerId = candidates.candidates[0]?.id;
      assert.ok(winnerId);
      assert.equal((await admin("POST", `/api/v1/admin/polls/${poll.id}/open`, {})).statusCode, 200);

      const ballot = await publicCall("POST", `/api/v1/public/polls/${poll.id}/votes`, {
        candidateId: winnerId,
      });
      assert.equal(ballot.statusCode, 200, ballot.payload);

      // Simulate the clock passing: the window closes while nothing else runs.
      await scopedPool.query(
        `UPDATE polls
         SET opens_at = now() - interval '2 hours', closes_at = now() - interval '1 hour'
         WHERE id = $1`,
        [poll.id],
      );

      const expiredView = await publicCall("GET", `/api/v1/public/polls/${poll.id}`);
      assert.equal(expiredView.statusCode, 200, expiredView.payload);
      const expired = expiredView.json<{ status: string; results: unknown[]; totalVotes: number }>();
      assert.equal(expired.status, "closed", "an elapsed window must not be presented as open");
      assert.deepEqual(expired.results, []);
      assert.equal(expired.totalVotes, 0);

      const listed = await publicCall("GET", "/api/v1/public/polls");
      const listedPoll = listed
        .json<Array<{ id: string; status: string }>>()
        .find((entry) => entry.id === poll.id);
      assert.equal(listedPoll?.status, "closed");

      const lateVote = await publicCall("POST", `/api/v1/public/polls/${poll.id}/votes`, {
        candidateId: winnerId,
      });
      assert.equal(lateVote.statusCode, 409, lateVote.payload);
      assert.equal(lateVote.json<{ error: string }>().error, "poll_not_open");

      // A GET must not have mutated anything.
      const storedAfterRead = (
        await scopedPool.query("SELECT status, closed_at FROM polls WHERE id = $1", [poll.id])
      ).rows[0];
      assert.equal(storedAfterRead.status, "open");
      assert.equal(storedAfterRead.closed_at, null);
      const auditAfterRead = (
        await scopedPool.query(
          "SELECT count(*)::int AS count FROM audit_events WHERE entity_type = 'poll' AND operation = 'poll_auto_close'",
        )
      ).rows[0];
      assert.equal(auditAfterRead.count, 0);

      // The first mutation records the transition instead of assuming it.
      const announced = await admin("POST", `/api/v1/admin/polls/${poll.id}/announce`, {
        winnerCandidateIds: [winnerId],
      });
      assert.equal(announced.statusCode, 200, announced.payload);
      assert.equal(announced.json<{ status: string }>().status, "announced");

      const operations = (
        await scopedPool.query(
          `SELECT operation FROM audit_events
           WHERE entity_type = 'poll' AND entity_id = $1 ORDER BY recorded_at, id`,
          [poll.id],
        )
      ).rows.map((entry) => entry.operation);
      assert.deepEqual(operations, [
        "poll_create",
        "poll_candidates_replace",
        "poll_open",
        "poll_auto_close",
        "poll_announce",
      ]);
      const closedAt = (
        await scopedPool.query("SELECT closed_at FROM polls WHERE id = $1", [poll.id])
      ).rows[0].closed_at;
      assert.ok(closedAt instanceof Date, "auto-close must stamp closed_at");
    } finally {
      await app?.close();
      await scopedPool?.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  },
);

test(
  "PostgreSQL voting engine: announcement follows the approved tie and zero-vote policy",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const databaseUrl = new URL(testDatabaseUrl!);
    const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
    assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

    const adminPool = new Pool({ connectionString: testDatabaseUrl });
    const schema = `test_${randomUUID().replaceAll("-", "")}`;
    let scopedPool: Pool | undefined;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    try {
      await adminPool.query(`CREATE SCHEMA "${schema}"`);
      scopedPool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
      await applyMigrations(scopedPool);

      app = createApp({
        logger: false,
        pool: scopedPool,
        verifyAdminToken: async (authorizationHeader) => {
          if (authorizationHeader !== "Bearer admin") {
            throw new DomainError(401, "authentication_required");
          }
          return { subject: "admin-user" };
        },
      });
      const api = app;
      const admin = (method: Method, url: string, payload?: object) =>
        api.inject({
          method,
          url,
          headers: { authorization: "Bearer admin" },
          ...(payload === undefined ? {} : { payload }),
        });
      const vote = (pollId: string, candidateId: string, voterKey: string) =>
        api.inject({
          method: "POST",
          url: `/api/v1/public/polls/${pollId}/votes`,
          headers: { cookie: `mp_voter=${voterKey}` },
          payload: { candidateId },
        });
      const newVoter = () => randomUUID();

      const season = (
        await admin("POST", "/api/v1/admin/seasons", {
          label: `Announce ${randomUUID().slice(0, 8)}`,
          startsOn: "2026-08-01",
          endsOn: "2027-05-31",
        })
      ).json<{ id: string }>();
      const playerA = (await admin("POST", "/api/v1/admin/players", { displayName: "Annuncio Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { displayName: "Annuncio Due" })).json<{
        id: string;
      }>();
      const playerC = (await admin("POST", "/api/v1/admin/players", { displayName: "Annuncio Tre" })).json<{
        id: string;
      }>();
      await admin("PUT", "/api/v1/admin/team", {
        name: "MyTeam Annuncio",
        crestUrl: "https://example.com/crest.png",
        primaryColor: "#112233",
        secondaryColor: "#FFFFFF",
        currentSeasonId: season.id,
      });
      await admin("POST", "/api/v1/admin/team/publish");

      /** Creates an open poll with the given players and returns candidate ids in order. */
      const openPoll = async (title: string, players: string[]) => {
        const poll = (await admin("POST", "/api/v1/admin/polls", { kind: "generic", title })).json<{
          id: string;
        }>();
        const candidates = (
          await admin("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, { playerIds: players })
        ).json<{ candidates: Array<{ id: string; playerId: string }> }>();
        assert.equal((await admin("POST", `/api/v1/admin/polls/${poll.id}/open`, {})).statusCode, 200);
        const byPlayer = new Map(candidates.candidates.map((entry) => [entry.playerId, entry.id]));
        return { id: poll.id, candidateOf: (playerId: string) => byPlayer.get(playerId) as string };
      };

      // --- a poll without votes cannot be announced ---
      const empty = await openPoll("Senza voti", [playerA.id, playerB.id]);
      await admin("POST", `/api/v1/admin/polls/${empty.id}/close`);
      const emptyAnnounce = await admin("POST", `/api/v1/admin/polls/${empty.id}/announce`, {
        winnerCandidateIds: [empty.candidateOf(playerA.id)],
      });
      assert.equal(emptyAnnounce.statusCode, 409, emptyAnnounce.payload);
      assert.equal(emptyAnnounce.json<{ error: string }>().error, "poll_no_votes");
      const stillClosedless = (
        await scopedPool.query("SELECT status FROM polls WHERE id = $1", [empty.id])
      ).rows[0].status;
      assert.equal(stillClosedless, "closed", "the failed announce must not change status");
      const noWinnerRows = (
        await scopedPool.query("SELECT count(*)::int AS count FROM poll_winners WHERE poll_id = $1", [empty.id])
      ).rows[0].count;
      assert.equal(noWinnerRows, 0);

      // --- the winner must come from the leading tally ---
      const ranked = await openPoll("Con classifica", [playerA.id, playerB.id]);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerA.id), newVoter())).statusCode, 200);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerA.id), newVoter())).statusCode, 200);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerB.id), newVoter())).statusCode, 200);
      await admin("POST", `/api/v1/admin/polls/${ranked.id}/close`);

      const wrongWinner = await admin("POST", `/api/v1/admin/polls/${ranked.id}/announce`, {
        winnerCandidateIds: [ranked.candidateOf(playerB.id)],
      });
      assert.equal(wrongWinner.statusCode, 409, wrongWinner.payload);
      assert.equal(wrongWinner.json<{ error: string }>().error, "poll_winner_not_top");

      const correctWinner = await admin("POST", `/api/v1/admin/polls/${ranked.id}/announce`, {
        winnerCandidateIds: [ranked.candidateOf(playerA.id)],
      });
      assert.equal(correctWinner.statusCode, 200, correctWinner.payload);
      const winnerRows = (
        await scopedPool.query("SELECT candidate_id FROM poll_winners WHERE poll_id = $1", [ranked.id])
      ).rows;
      assert.deepEqual(winnerRows, [{ candidate_id: ranked.candidateOf(playerA.id) }]);

      // the decision is auditable together with the tally it was based on
      const announceAudit = (
        await scopedPool.query(
          `SELECT changes FROM audit_events
           WHERE entity_type = 'poll' AND entity_id = $1 AND operation = 'poll_announce'`,
          [ranked.id],
        )
      ).rows[0].changes;
      assert.deepEqual(announceAudit.tally.after, [
        { candidateId: ranked.candidateOf(playerA.id), votes: 2 },
        { candidateId: ranked.candidateOf(playerB.id), votes: 1 },
      ]);

      // --- partial subset of a three-way tie is not an approved outcome ---
      const triple = await openPoll("Tre a pari", [playerA.id, playerB.id, playerC.id]);
      for (const playerId of [playerA.id, playerB.id, playerC.id]) {
        assert.equal((await vote(triple.id, triple.candidateOf(playerId), newVoter())).statusCode, 200);
      }
      await admin("POST", `/api/v1/admin/polls/${triple.id}/close`);
      const partialTie = await admin("POST", `/api/v1/admin/polls/${triple.id}/announce`, {
        winnerCandidateIds: [triple.candidateOf(playerA.id), triple.candidateOf(playerB.id)],
      });
      assert.equal(partialTie.statusCode, 409, partialTie.payload);
      assert.equal(partialTie.json<{ error: string }>().error, "poll_winner_selection_invalid");

      const singleFromTie = await admin("POST", `/api/v1/admin/polls/${triple.id}/announce`, {
        winnerCandidateIds: [triple.candidateOf(playerC.id)],
      });
      assert.equal(singleFromTie.statusCode, 200, singleFromTie.payload);
      assert.deepEqual(
        singleFromTie.json<{ winners: Array<{ candidateId: string }> }>().winners.map((entry) => entry.candidateId),
        [triple.candidateOf(playerC.id)],
      );

      // --- a two-way tie can be confirmed as a shared victory ---
      const shared = await openPoll("Vittoria condivisa", [playerA.id, playerB.id]);
      assert.equal((await vote(shared.id, shared.candidateOf(playerA.id), newVoter())).statusCode, 200);
      assert.equal((await vote(shared.id, shared.candidateOf(playerB.id), newVoter())).statusCode, 200);
      await admin("POST", `/api/v1/admin/polls/${shared.id}/close`);
      const sharedAnnounce = await admin("POST", `/api/v1/admin/polls/${shared.id}/announce`, {
        winnerCandidateIds: [shared.candidateOf(playerA.id), shared.candidateOf(playerB.id)],
      });
      assert.equal(sharedAnnounce.statusCode, 200, sharedAnnounce.payload);
      const sharedRows = (
        await scopedPool.query(
          "SELECT count(*)::int AS count FROM poll_winners WHERE poll_id = $1",
          [shared.id],
        )
      ).rows[0].count;
      assert.equal(sharedRows, 2, "a shared victory stores one winner row per player");

      // the public projection exposes the shared winners and the untouched tally
      const publicView = await api.inject({ method: "GET", url: `/api/v1/public/polls/${shared.id}` });
      const payload = publicView.json<{
        winners: Array<{ candidateId: string }>;
        results: Array<{ candidateId: string; votes: number; share: number }>;
        totalVotes: number;
      }>();
      assert.equal(payload.totalVotes, 2);
      assert.equal(payload.winners.length, 2);
      assert.deepEqual(
        payload.results.map((entry) => [entry.candidateId, entry.votes, entry.share]),
        [
          [shared.candidateOf(playerA.id), 1, 0.5],
          [shared.candidateOf(playerB.id), 1, 0.5],
        ],
      );
    } finally {
      await app?.close();
      await scopedPool?.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  },
);

test(
  "PostgreSQL voting engine: an elapsed poll auto-closes durably even when the announcement is rejected",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const databaseUrl = new URL(testDatabaseUrl!);
    const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
    assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

    const adminPool = new Pool({ connectionString: testDatabaseUrl });
    const schema = `test_${randomUUID().replaceAll("-", "")}`;
    let scopedPool: Pool | undefined;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    try {
      await adminPool.query(`CREATE SCHEMA "${schema}"`);
      scopedPool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
      await applyMigrations(scopedPool);

      app = createApp({
        logger: false,
        pool: scopedPool,
        verifyAdminToken: async (authorizationHeader) => {
          if (authorizationHeader !== "Bearer admin") {
            throw new DomainError(401, "authentication_required");
          }
          return { subject: "admin-user" };
        },
      });
      const api = app;
      const admin = (method: Method, url: string, payload?: object) =>
        api.inject({
          method,
          url,
          headers: { authorization: "Bearer admin" },
          ...(payload === undefined ? {} : { payload }),
        });
      const vote = (pollId: string, candidateId: string) =>
        api.inject({
          method: "POST",
          url: `/api/v1/public/polls/${pollId}/votes`,
          headers: { cookie: `mp_voter=${randomUUID()}` },
          payload: { candidateId },
        });

      const season = (
        await admin("POST", "/api/v1/admin/seasons", {
          label: `Elapsed ${randomUUID().slice(0, 8)}`,
          startsOn: "2026-08-01",
          endsOn: "2027-05-31",
        })
      ).json<{ id: string }>();
      const playerA = (await admin("POST", "/api/v1/admin/players", { displayName: "Scaduto Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { displayName: "Scaduto Due" })).json<{
        id: string;
      }>();
      await admin("PUT", "/api/v1/admin/team", {
        name: "MyTeam Scaduto",
        crestUrl: "https://example.com/crest.png",
        primaryColor: "#112233",
        secondaryColor: "#FFFFFF",
        currentSeasonId: season.id,
      });
      await admin("POST", "/api/v1/admin/team/publish");

      const openPoll = async (title: string) => {
        const poll = (await admin("POST", "/api/v1/admin/polls", { kind: "generic", title })).json<{
          id: string;
        }>();
        const candidates = (
          await admin("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, {
            playerIds: [playerA.id, playerB.id],
          })
        ).json<{ candidates: Array<{ id: string; playerId: string }> }>();
        assert.equal((await admin("POST", `/api/v1/admin/polls/${poll.id}/open`, {})).statusCode, 200);
        const byPlayer = new Map(candidates.candidates.map((entry) => [entry.playerId, entry.id]));
        return { id: poll.id, candidateOf: (playerId: string) => byPlayer.get(playerId) as string };
      };
      const elapsed = (pollId: string) =>
        scopedPool!.query(
          `UPDATE polls
           SET opens_at = now() - interval '2 hours', closes_at = now() - interval '1 hour'
           WHERE id = $1`,
          [pollId],
        );
      const state = async (pollId: string) =>
        (
          await scopedPool!.query("SELECT status, closed_at FROM polls WHERE id = $1", [pollId])
        ).rows[0] as { status: string; closed_at: Date | null };
      const auditOps = async (pollId: string) =>
        (
          await scopedPool!.query(
            `SELECT operation FROM audit_events
             WHERE entity_type = 'poll' AND entity_id = $1 ORDER BY recorded_at, id`,
            [pollId],
          )
        ).rows.map((row) => row.operation as string);
      const winnerRows = async (pollId: string) =>
        (await scopedPool!.query("SELECT count(*)::int AS count FROM poll_winners WHERE poll_id = $1", [pollId]))
          .rows[0].count as number;

      // ---- a rejected announcement must not erase the auto-close ----
      const ranked = await openPoll("Scaduto con classifica");
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerA.id))).statusCode, 200);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerA.id))).statusCode, 200);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerB.id))).statusCode, 200);
      await elapsed(ranked.id);

      const rejected = await admin("POST", `/api/v1/admin/polls/${ranked.id}/announce`, {
        winnerCandidateIds: [ranked.candidateOf(playerB.id)],
      });
      assert.equal(rejected.statusCode, 409, rejected.payload);
      assert.equal(rejected.json<{ error: string }>().error, "poll_winner_not_top");

      const afterReject = await state(ranked.id);
      assert.equal(afterReject.status, "closed", "the auto-close must survive the rejected announcement");
      assert.ok(afterReject.closed_at instanceof Date, "closed_at must be persisted");
      assert.deepEqual(await auditOps(ranked.id), [
        "poll_create",
        "poll_candidates_replace",
        "poll_open",
        "poll_auto_close",
      ]);
      assert.equal(await winnerRows(ranked.id), 0, "a rejected announcement stores no winner");

      // the poll is closed but not announced: no premature results
      const afterRejectView = await api.inject({ method: "GET", url: `/api/v1/public/polls/${ranked.id}` });
      const rejectedProjection = afterRejectView.json<{
        status: string;
        results: unknown[];
        winners: unknown[];
        totalVotes: number;
      }>();
      assert.equal(rejectedProjection.status, "closed");
      assert.deepEqual(rejectedProjection.results, []);
      assert.deepEqual(rejectedProjection.winners, []);
      assert.equal(rejectedProjection.totalVotes, 0);

      // ---- retrying the same rejected request does not duplicate the audit ----
      const retried = await admin("POST", `/api/v1/admin/polls/${ranked.id}/announce`, {
        winnerCandidateIds: [ranked.candidateOf(playerB.id)],
      });
      assert.equal(retried.statusCode, 409, retried.payload);
      assert.equal(retried.json<{ error: string }>().error, "poll_winner_not_top");
      assert.equal(
        (await auditOps(ranked.id)).filter((operation) => operation === "poll_auto_close").length,
        1,
        "retries must not duplicate the auto-close audit",
      );

      // ---- a valid announcement still proceeds on the same poll ----
      const accepted = await admin("POST", `/api/v1/admin/polls/${ranked.id}/announce`, {
        winnerCandidateIds: [ranked.candidateOf(playerA.id)],
      });
      assert.equal(accepted.statusCode, 200, accepted.payload);
      const acceptedOps = await auditOps(ranked.id);
      assert.deepEqual(acceptedOps, [
        "poll_create",
        "poll_candidates_replace",
        "poll_open",
        "poll_auto_close",
        "poll_announce",
      ]);
      assert.equal(await winnerRows(ranked.id), 1);

      // ---- zero votes: still 409, still durably closed, still one audit ----
      const voteless = await openPoll("Scaduto senza voti");
      await elapsed(voteless.id);
      const noVotes = await admin("POST", `/api/v1/admin/polls/${voteless.id}/announce`, {
        winnerCandidateIds: [voteless.candidateOf(playerA.id)],
      });
      assert.equal(noVotes.statusCode, 409, noVotes.payload);
      assert.equal(noVotes.json<{ error: string }>().error, "poll_no_votes");
      assert.equal((await state(voteless.id)).status, "closed");
      assert.deepEqual(await auditOps(voteless.id), [
        "poll_create",
        "poll_candidates_replace",
        "poll_open",
        "poll_auto_close",
      ]);
      const noVotesRetry = await admin("POST", `/api/v1/admin/polls/${voteless.id}/announce`, {
        winnerCandidateIds: [voteless.candidateOf(playerA.id)],
      });
      assert.equal(noVotesRetry.statusCode, 409, noVotesRetry.payload);
      assert.equal(
        (await auditOps(voteless.id)).filter((operation) => operation === "poll_auto_close").length,
        1,
      );

      // ---- concurrent announcements race on the same elapsed poll ----
      const raced = await openPoll("Scaduto concorrente");
      assert.equal((await vote(raced.id, raced.candidateOf(playerA.id))).statusCode, 200);
      await elapsed(raced.id);
      const announce = () =>
        admin("POST", `/api/v1/admin/polls/${raced.id}/announce`, {
          winnerCandidateIds: [raced.candidateOf(playerA.id)],
        });
      const raceResults = await Promise.all([announce(), announce()]);
      assert.deepEqual(
        raceResults.map((entry) => entry.statusCode).sort(),
        [200, 409],
        raceResults.map((entry) => entry.payload).join(" | "),
      );
      const racedOps = await auditOps(raced.id);
      assert.equal(racedOps.filter((operation) => operation === "poll_auto_close").length, 1);
      assert.equal(racedOps.filter((operation) => operation === "poll_announce").length, 1);
      assert.equal(await winnerRows(raced.id), 1);
    } finally {
      await app?.close();
      await scopedPool?.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  },
);
