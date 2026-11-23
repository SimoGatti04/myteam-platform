import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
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
      assert.deepEqual(await applyMigrations(scopedPool), expectedMigrationNames());
      assert.deepEqual(await applyMigrations(scopedPool), []);

      app = createApp({
        logger: false,
        pool: scopedPool,
        trustProxy: true,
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
        await call("POST", "/api/v1/admin/players", { firstName: "Giocatore", lastName: "Uno" })
      ).json<{ id: string }>();
      const playerB = (
        await call("POST", "/api/v1/admin/players", { firstName: "Giocatore", lastName: "Due" })
      ).json<{ id: string }>();
      const outsider = (
        await call("POST", "/api/v1/admin/players", { firstName: "Fuori", lastName: "Rosa" })
      ).json<{ id: string }>();

      const opponent = (
        await call("POST", "/api/v1/admin/opponents", { name: "Avversaria Vote" })
      ).json<{ id: string }>();

      const competitionResponse = await call("POST", "/api/v1/admin/competitions", {
        seasonId: season.id,
        name: "Campionato Vote",
        category: "league",
        isOfficial: true,
        participants: [
          { ref: "myteam", displayName: "MyTeam Vote" },
          { ref: "opponent", displayName: "Avversaria Vote" },
        ],
        ourParticipantRef: "myteam",
      });
      assert.equal(competitionResponse.statusCode, 201, competitionResponse.payload);
      const officialCompetition = competitionResponse.json<{ id: string }>();

      await call("PUT", "/api/v1/admin/team", {
        name: "MyTeam Vote",
        crestUrl: "https://example.com/crest.png",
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

      const actualDate = await api.inject({
        method: "PUT", url: `/api/v1/admin/matches/${officialMatchId}/played-date`,
        headers: { authorization: "Bearer admin" },
        payload: { playedOn: "2026-10-07", reason: "Data effettiva" },
      });
      assert.equal(actualDate.statusCode, 200, actualDate.payload);
      await scopedPool.query("UPDATE matches SET status = 'completed' WHERE id = $1", [officialMatchId]);
      const recognition = await api.inject({
        method: "POST", url: "/admin/v1/recognitions",
        headers: { authorization: "Bearer admin" },
        payload: { kind: "monthly", periodStart: "2026-10-01", periodEnd: "2026-10-31", playerIds: [playerA.id], reason: "Assegnazione" },
      });
      assert.equal(recognition.statusCode, 200, recognition.payload);
      const recognitionId = recognition.json<{ recognition: { id: string } }>().recognition.id;
      const publishedRecognition = await api.inject({
        method: "POST", url: `/admin/v1/recognitions/${recognitionId}/publish`,
        headers: { authorization: "Bearer admin" }, payload: { reason: "Pubblicazione" },
      });
      assert.equal(publishedRecognition.statusCode, 200, publishedRecognition.payload);
      assert.ok(publishedRecognition.json<{ recognition: { matchIds: string[] } }>().recognition.matchIds.includes(officialMatchId));
      const correctedDate = await api.inject({
        method: "PUT", url: `/api/v1/admin/matches/${officialMatchId}/played-date`,
        headers: { authorization: "Bearer admin" },
        payload: { playedOn: "2026-11-07", reason: "Rettifica" },
      });
      assert.equal(correctedDate.statusCode, 200, correctedDate.payload);
      const storedRecognition = await api.inject({
        method: "GET", url: `/admin/v1/recognitions/${recognitionId}`,
        headers: { authorization: "Bearer admin" },
      });
      assert.ok(storedRecognition.json<{ recognition: { matchIds: string[] } }>().recognition.matchIds.includes(officialMatchId));

      const correctedRecognition = await api.inject({
        method: "PUT", url: `/admin/v1/recognitions/${recognitionId}`,
        headers: { authorization: "Bearer admin" },
        payload: {
          kind: "monthly",
          periodStart: "2026-10-01",
          periodEnd: "2026-10-31",
          playerIds: [playerB.id],
          reason: "Rettifica assegnazione",
        },
      });
      assert.equal(correctedRecognition.statusCode, 200, correctedRecognition.payload);
      const correctedRecognitionData = correctedRecognition.json<{
        recognition: { status: string; playerIds: string[]; matchIds: string[] };
      }>().recognition;
      assert.equal(correctedRecognitionData.status, "published");
      assert.deepEqual(correctedRecognitionData.playerIds, [playerB.id]);
      assert.ok(correctedRecognitionData.matchIds.includes(officialMatchId), "correction must preserve the published period snapshot");

      const publicRecognitionBeforeRevoke = await api.inject({ method: "GET", url: "/public/v1/recognitions" });
      assert.equal(publicRecognitionBeforeRevoke.statusCode, 200, publicRecognitionBeforeRevoke.payload);
      assert.ok(publicRecognitionBeforeRevoke.json<{ recognitions: Array<{ id: string }> }>()
        .recognitions.some(({ id }) => id === recognitionId));

      const revokedRecognition = await api.inject({
        method: "POST", url: `/admin/v1/recognitions/${recognitionId}/revoke`,
        headers: { authorization: "Bearer admin" },
        payload: { reason: "Revoca di verifica" },
      });
      assert.equal(revokedRecognition.statusCode, 200, revokedRecognition.payload);
      assert.equal(revokedRecognition.json<{ recognition: { status: string } }>().recognition.status, "revoked");

      const recognitionAudit = await api.inject({
        method: "GET", url: `/admin/v1/recognitions/${recognitionId}/audit`,
        headers: { authorization: "Bearer admin" },
      });
      assert.equal(recognitionAudit.statusCode, 200, recognitionAudit.payload);
      const recognitionAuditEvents = recognitionAudit.json<{
        events: Array<{
          operation: string;
          actor: string;
          reason: string;
          before: { playerIds: string[]; status: string } | null;
          after: { playerIds: string[]; status: string };
        }>;
      }>().events;
      assert.deepEqual(
        recognitionAuditEvents.map(({ operation }) => operation).sort(),
        ["created", "published", "corrected", "revoked"].sort(),
      );
      assert.ok(recognitionAuditEvents.every(({ actor }) => actor === "admin-user"));
      const correctionAuditEvent = recognitionAuditEvents.find(({ operation }) => operation === "corrected");
      const revocationAuditEvent = recognitionAuditEvents.find(({ operation }) => operation === "revoked");
      assert.ok(correctionAuditEvent);
      assert.equal(correctionAuditEvent.reason, "Rettifica assegnazione");
      assert.deepEqual(correctionAuditEvent.before?.playerIds, [playerA.id]);
      assert.deepEqual(correctionAuditEvent.after.playerIds, [playerB.id]);
      assert.ok(revocationAuditEvent);
      assert.equal(revocationAuditEvent.reason, "Revoca di verifica");
      assert.equal(revocationAuditEvent.before?.status, "published");
      assert.equal(revocationAuditEvent.after.status, "revoked");

      const publicRecognitionAfterRevoke = await api.inject({ method: "GET", url: "/public/v1/recognitions" });
      assert.equal(publicRecognitionAfterRevoke.statusCode, 200, publicRecognitionAfterRevoke.payload);
      assert.ok(!publicRecognitionAfterRevoke.json<{ recognitions: Array<{ id: string }> }>()
        .recognitions.some(({ id }) => id === recognitionId));
      const republishRevokedRecognition = await api.inject({
        method: "POST", url: `/admin/v1/recognitions/${recognitionId}/publish`,
        headers: { authorization: "Bearer admin" }, payload: { reason: "Tentativo dopo revoca" },
      });
      assert.equal(republishRevokedRecognition.statusCode, 409, republishRevokedRecognition.payload);
      assert.equal(republishRevokedRecognition.json<{ error: string }>().error, "recognition_revoked");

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
      assert.equal(friendlyPotm.statusCode, 201, friendlyPotm.payload);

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
      assert.equal(potmCandidates.statusCode, 200, potmCandidates.payload);

      // ---- generic poll lifecycle ----
      const named = await call("POST", "/api/v1/admin/polls", {
        kind: "generic",
        title: "Sondaggio nominativo",
        voteMode: "named",
      });
      assert.equal(named.statusCode, 400, named.payload);
      assert.equal(named.json<{ error: string }>().error, "poll_named_voting_not_supported");

      const created = await call("POST", "/api/v1/admin/polls", {
        kind: "generic",
        title: "Gol più bello di ottobre",
        description: "Sondaggio del mese",
      });
      assert.equal(created.statusCode, 201, created.payload);
      const poll = created.json<{ id: string; status: string; voteMode: string; candidates: unknown[] }>();
      assert.equal(poll.status, "draft");
      assert.equal(poll.voteMode, "anonymous");
      assert.deepEqual(poll.candidates, []);

      for (const playerIds of [[playerA.id], []]) {
        const draft = await call("PUT", `/api/v1/admin/polls/${poll.id}/candidates`, { playerIds });
        assert.equal(draft.statusCode, 200, draft.payload);
        assert.deepEqual(draft.json<{ candidates: Array<{ playerId: string }> }>()
          .candidates.map((candidate) => candidate.playerId), playerIds);

        const prematureOpen = await call("POST", `/api/v1/admin/polls/${poll.id}/open`, {});
        assert.equal(prematureOpen.statusCode, 409, prematureOpen.payload);
        assert.equal(prematureOpen.json<{ error: string }>().error, "poll_candidates_insufficient");
      }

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
      const detailCookie = String(openPublic.headers["set-cookie"]);
      assert.match(detailCookie, new RegExp(`^mp_voter_${poll.id}=`));
      assert.match(detailCookie, /HttpOnly/);
      assert.match(detailCookie, /SameSite=Lax/);
      assert.doesNotMatch(detailCookie, /(?:^|; )Secure(?:;|$)/, "plain HTTP must not mark the voter cookie Secure");
      const httpsPublic = await api.inject({
        method: "GET",
        url: `/api/v1/public/polls/${poll.id}`,
        headers: { "x-forwarded-proto": "https" },
      });
      assert.equal(httpsPublic.statusCode, 200, httpsPublic.payload);
      assert.match(String(httpsPublic.headers["set-cookie"]), /(?:^|; )Secure(?:;|$)/,
        "HTTPS behind a trusted proxy must mark the voter cookie Secure");
      const voterCookie = detailCookie.split(";")[0];
      assert.ok(voterCookie);
      const tamperedCookie = voterCookie.slice(0, -1) + (voterCookie.endsWith("a") ? "b" : "a");

      // ---- voting ----
      const cookieMissing = await call(
        "POST",
        `/api/v1/public/polls/${poll.id}/votes`,
        { candidateId: candidateIds[0] },
        null,
      );
      assert.equal(cookieMissing.statusCode, 400, cookieMissing.payload);
      assert.equal(cookieMissing.json<{ error: string }>().error, "poll_voter_cookie_required");

      const rejectedTamperedCookie = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie: tamperedCookie },
        payload: { candidateId: candidateIds[0] },
      });
      assert.equal(rejectedTamperedCookie.statusCode, 400, rejectedTamperedCookie.payload);
      assert.equal(rejectedTamperedCookie.json<{ error: string }>().error, "poll_voter_cookie_required");

      const notCandidate = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie: voterCookie },
        payload: { candidateId: randomUUID() },
      });
      assert.equal(notCandidate.statusCode, 404, notCandidate.payload);
      assert.equal(notCandidate.json<{ error: string }>().error, "poll_candidate_not_found");

      const invalidVote = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie: voterCookie },
        payload: { candidateId: candidateIds[0], voterName: "Tifoso", extra: true },
      });
      assert.equal(invalidVote.statusCode, 400, invalidVote.payload);
      assert.equal(invalidVote.json<{ error: string }>().error, "poll_vote_invalid");

      const acceptedVote = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie: voterCookie },
        payload: { candidateId: candidateIds[0] },
      });
      assert.equal(acceptedVote.statusCode, 200, acceptedVote.payload);
      assert.deepEqual(acceptedVote.json<{ status: string }>(), { status: "recorded" });
      assert.equal(acceptedVote.headers["set-cookie"], undefined, "votes do not issue voter cookies");

      const duplicateVote = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie: voterCookie },
        payload: { candidateId: candidateIds[1] },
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
      assert.equal(voteRows[0].voter_name, null);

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
      const raceDetail = await api.inject({ method: "GET", url: `/api/v1/public/polls/${racePoll.id}` });
      assert.equal(raceDetail.statusCode, 200, raceDetail.payload);
      const raceCookie = String(raceDetail.headers["set-cookie"]).split(";")[0];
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
        payload: { candidateId: candidateIds[0] },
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

      // ---- mixed player and free-text options ----
      const mixedPoll = (
        await call("POST", "/api/v1/admin/polls", {
          kind: "generic",
          title: "Sondaggio con opzione libera",
        })
      ).json<{ id: string }>();
      const mixedOptions = [
        { playerId: playerA.id },
        { text: "Nessuno dei precedenti" },
      ];
      const duplicateText = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/candidates`, {
        options: [mixedOptions[1], { text: "  nessuno DEI precedenti  " }],
      });
      assert.equal(duplicateText.statusCode, 400, duplicateText.payload);
      assert.equal(duplicateText.json<{ error: string }>().error, "poll_candidates_duplicated");

      const mixedSet = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/candidates`, {
        options: mixedOptions,
      });
      assert.equal(mixedSet.statusCode, 200, mixedSet.payload);
      const mixedCandidates = mixedSet.json<{
        candidates: Array<{ id: string; playerId: string | null; displayName: string }>;
      }>().candidates;
      assert.deepEqual(mixedCandidates.map(({ playerId, displayName }) => [playerId, displayName]), [
        [playerA.id, "Giocatore Uno"],
        [null, "Nessuno dei precedenti"],
      ]);

      const openingTime = new Date(Date.now() + 60_000).toISOString();
      const closingTime = new Date(Date.now() + 120_000).toISOString();
      const schedule = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/schedule`, {
        opensAt: openingTime, closesAt: closingTime,
      });
      assert.equal(schedule.statusCode, 200, schedule.payload);
      assert.equal(schedule.json<{ scheduledOpensAt: string }>().scheduledOpensAt, openingTime);
      assert.equal((await call("GET", `/api/v1/public/polls/${mixedPoll.id}`, undefined, null)).statusCode, 404);
      await scopedPool.query("UPDATE polls SET scheduled_opens_at = now() - interval '1 minute' WHERE id = $1", [mixedPoll.id]);
      const { PlatformService } = await import("../../src/platform/service.js");
      await new PlatformService(scopedPool).processScheduledPolls();
      const scheduledOpen = await call("GET", `/api/v1/admin/polls/${mixedPoll.id}`);
      assert.equal(scheduledOpen.json<{ status: string }>().status, "open");
      const postpone = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/close-schedule`, {
        closesAt: new Date(Date.now() + 300_000).toISOString(),
      });
      assert.equal(postpone.statusCode, 200, postpone.payload);

      const mixedOpen = await call("POST", `/api/v1/admin/polls/${mixedPoll.id}/open`, {});
      assert.equal(mixedOpen.statusCode, 409, mixedOpen.payload);
      const mixedPublic = await call("GET", `/api/v1/public/polls/${mixedPoll.id}`, undefined, null);
      assert.equal(mixedPublic.statusCode, 200, mixedPublic.payload);
      const mixedView = mixedPublic.json<{
        status: string;
        candidates: Array<{ id: string; playerId: string | null; displayName: string }>;
        results: unknown[];
        winners: unknown[];
        totalVotes: number;
      }>();
      assert.equal(mixedView.status, "open");
      assert.deepEqual(mixedView.candidates.map(({ playerId, displayName }) => [playerId, displayName]), [
        [playerA.id, "Giocatore Uno"],
        [null, "Nessuno dei precedenti"],
      ]);
      assert.deepEqual(mixedView.results, []);
      assert.deepEqual(mixedView.winners, []);
      assert.equal(mixedView.totalVotes, 0);
      const mixedCookie = String(mixedPublic.headers["set-cookie"]).split(";")[0];
      assert.match(String(mixedPublic.headers["set-cookie"]), new RegExp(`^mp_voter_${mixedPoll.id}=`));
      const textCandidateId = mixedCandidates[1]?.id;
      assert.ok(textCandidateId);
      const textVote = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${mixedPoll.id}/votes`,
        headers: { cookie: mixedCookie },
        payload: { candidateId: textCandidateId },
      });
      assert.equal(textVote.statusCode, 200, textVote.payload);

      const correction = await api.inject({
        method: "PATCH",
        url: `/api/v1/admin/polls/${mixedPoll.id}/candidates/${textCandidateId}`,
        headers: { authorization: "Bearer admin" },
        payload: { text: "Nessuno dei precedenti.", formalCorrection: true },
      });
      assert.equal(correction.statusCode, 200, correction.payload);
      const correctionAudit = await scopedPool.query(
        "SELECT changes FROM audit_events WHERE entity_id = $1 AND operation = 'poll_candidate_formal_correction'",
        [mixedPoll.id],
      );
      assert.equal(correctionAudit.rowCount, 1);
      assert.deepEqual(correctionAudit.rows[0].changes.text, {
        before: "Nessuno dei precedenti", after: "Nessuno dei precedenti.",
      });

      const mixedAggregate = await call("GET", `/api/v1/admin/polls/${mixedPoll.id}`);
      assert.equal(mixedAggregate.statusCode, 200, mixedAggregate.payload);
      const aggregate = mixedAggregate.json<{
        candidates: Array<{ id: string; playerId: string | null; displayName: string; voteCount: number; position: number }>;
        totalVotes: number;
      }>();
      assert.equal(aggregate.totalVotes, 1);
      assert.deepEqual(aggregate.candidates.map(({ id, voteCount, position }) => [id, voteCount, position]), [
        [mixedCandidates[0]?.id, 0, 2],
        [textCandidateId, 1, 1],
      ]);
      assert.equal(aggregate.candidates[1]?.playerId, null);
      assert.equal(aggregate.candidates[1]?.displayName, "Nessuno dei precedenti.");

      const mixedIdsBeforeRejectedEdit = mixedCandidates.map(({ id }) => id);
      const replaceMixedAfterOpen = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/candidates`, {
        options: [{ text: "Altro" }, { playerId: playerB.id }],
      });
      assert.equal(replaceMixedAfterOpen.statusCode, 409, replaceMixedAfterOpen.payload);
      assert.deepEqual(
        (await call("GET", `/api/v1/admin/polls/${mixedPoll.id}`))
          .json<{ candidates: Array<{ id: string }> }>().candidates.map(({ id }) => id),
        mixedIdsBeforeRejectedEdit,
      );
      assert.equal((await call("POST", `/api/v1/admin/polls/${mixedPoll.id}/close`)).statusCode, 200);
      const reopened = await call("POST", `/api/v1/admin/polls/${mixedPoll.id}/reopen`, {});
      assert.equal(reopened.statusCode, 200, reopened.payload);
      assert.equal(reopened.json<{ totalVotes: number }>().totalVotes, 1);
      const repeat = await api.inject({
        method: "POST", url: `/api/v1/public/polls/${mixedPoll.id}/votes`,
        headers: { cookie: mixedCookie }, payload: { candidateId: textCandidateId },
      });
      assert.equal(repeat.statusCode, 409, repeat.payload);
      assert.equal((await call("POST", `/api/v1/admin/polls/${mixedPoll.id}/close`)).statusCode, 200);
      const fullWithoutWinners = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/visibility`, { visibility: "full" });
      assert.equal(fullWithoutWinners.statusCode, 200, fullWithoutWinners.payload);
      const noReopen = await call("POST", `/api/v1/admin/polls/${mixedPoll.id}/reopen`, {});
      assert.equal(noReopen.statusCode, 409, noReopen.payload);
      const designated = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/winners`, {
        winnerCandidateIds: [textCandidateId], reason: "Designazione coerente con i voti",
      });
      assert.equal(designated.statusCode, 200, designated.payload);
      const winnersOnly = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/visibility`, { visibility: "winners" });
      assert.equal(winnersOnly.statusCode, 200, winnersOnly.payload);
      const winnersPublic = await call("GET", `/api/v1/public/polls/${mixedPoll.id}`, undefined, null);
      assert.deepEqual(winnersPublic.json<{ results: unknown[] }>().results, []);
      const hidden = await call("PUT", `/api/v1/admin/polls/${mixedPoll.id}/visibility`, { visibility: "hidden" });
      assert.equal(hidden.statusCode, 200, hidden.payload);
      const hiddenPublic = await call("GET", `/api/v1/public/polls/${mixedPoll.id}`, undefined, null);
      assert.deepEqual(hiddenPublic.json<{ winners: unknown[] }>().winners, []);
      assert.equal((await call("POST", `/api/v1/admin/polls/${mixedPoll.id}/cancel`, {})).statusCode, 409);
      const textWinner = await call("POST", `/api/v1/admin/polls/${mixedPoll.id}/announce`, {
        winnerCandidateIds: [textCandidateId],
      });
      assert.equal(textWinner.statusCode, 409, textWinner.payload);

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
        [
          "poll_create",
          "poll_candidates_replace",
          "poll_candidates_replace",
          "poll_candidates_replace",
          "poll_open",
          "poll_close",
          "poll_announce",
        ],
      );
      assert.ok(audit.every((entry) => entry.actor_subject === "admin-user"));
      assert.deepEqual(audit[1].changes, {
        options: { before: null, after: [{ playerId: playerA.id, label: null }] },
      });
      assert.deepEqual(audit[2].changes, {
        options: {
          before: [{ playerId: playerA.id, label: null }],
          after: [],
        },
      });
      assert.deepEqual(audit[3].changes, {
        options: {
          before: [],
          after: [
            { playerId: playerA.id, label: null },
            { playerId: playerB.id, label: null },
          ],
        },
      });
      assert.deepEqual(audit[5].changes, { from: { before: "open", after: "closed" } });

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

      // Even an authenticated administrator can only read vote aggregates.
      const ballots = await call("GET", `/api/v1/admin/polls/${poll.id}/votes`);
      assert.equal(ballots.statusCode, 404, ballots.payload);
      const adminPoll = await call("GET", `/api/v1/admin/polls/${poll.id}`);
      assert.equal(adminPoll.statusCode, 200, adminPoll.payload);
      assert.equal(adminPoll.json<{ totalVotes: number }>().totalVotes, 1);
      assert.doesNotMatch(adminPoll.payload, /voterName|Tifoso Uno|voterKeyHash/);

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
      const playerA = (await admin("POST", "/api/v1/admin/players", { firstName: "Bozza", lastName: "Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { firstName: "Bozza", lastName: "Due" })).json<{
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

      const publishedDetail = await publicCall("GET", `/api/v1/public/polls/${poll.id}`);
      assert.equal(publishedDetail.statusCode, 200, publishedDetail.payload);
      const publishedCookie = String(publishedDetail.headers["set-cookie"]).split(";")[0];
      const voteAfterPublish = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie: publishedCookie },
        payload: { candidateId: candidates.candidates[0]?.id },
      });
      assert.equal(voteAfterPublish.statusCode, 200, voteAfterPublish.payload);
      assert.equal(voteAfterPublish.headers["set-cookie"], undefined);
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
      const playerA = (await admin("POST", "/api/v1/admin/players", { firstName: "Finestra", lastName: "Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { firstName: "Finestra", lastName: "Due" })).json<{
        id: string;
      }>();
      await admin("PUT", "/api/v1/admin/team", {
        name: "MyTeam Finestra",
        crestUrl: "https://example.com/crest.png",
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

      const detail = await publicCall("GET", `/api/v1/public/polls/${poll.id}`);
      assert.equal(detail.statusCode, 200, detail.payload);
      const cookie = String(detail.headers["set-cookie"]).split(";")[0];
      const ballot = await api.inject({
        method: "POST",
        url: `/api/v1/public/polls/${poll.id}/votes`,
        headers: { cookie },
        payload: { candidateId: winnerId },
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
      const vote = async (pollId: string, candidateId: string) => {
        const detail = await api.inject({ method: "GET", url: `/api/v1/public/polls/${pollId}` });
        const cookie = String(detail.headers["set-cookie"]).split(";")[0];
        return api.inject({
          method: "POST",
          url: `/api/v1/public/polls/${pollId}/votes`,
          headers: { cookie },
          payload: { candidateId },
        });
      };

      const season = (
        await admin("POST", "/api/v1/admin/seasons", {
          label: `Announce ${randomUUID().slice(0, 8)}`,
          startsOn: "2026-08-01",
          endsOn: "2027-05-31",
        })
      ).json<{ id: string }>();
      const playerA = (await admin("POST", "/api/v1/admin/players", { firstName: "Annuncio", lastName: "Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { firstName: "Annuncio", lastName: "Due" })).json<{
        id: string;
      }>();
      const playerC = (await admin("POST", "/api/v1/admin/players", { firstName: "Annuncio", lastName: "Tre" })).json<{
        id: string;
      }>();
      await admin("PUT", "/api/v1/admin/team", {
        name: "MyTeam Annuncio",
        crestUrl: "https://example.com/crest.png",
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

      // --- a poll with no votes cannot designate a winner ---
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

      // Leaving a voteless poll closed keeps its counts private.
      const unpublishedEmpty = await api.inject({ method: "GET", url: `/api/v1/public/polls/${empty.id}` });
      assert.equal(unpublishedEmpty.statusCode, 200, unpublishedEmpty.payload);
      const unpublishedEmptyBody = unpublishedEmpty.json<{
        status: string; results: unknown[]; winners: unknown[]; totalVotes: number;
      }>();
      assert.equal(unpublishedEmptyBody.status, "closed");
      assert.deepEqual(unpublishedEmptyBody.results, []);
      assert.deepEqual(unpublishedEmptyBody.winners, []);
      assert.equal(unpublishedEmptyBody.totalVotes, 0);

      // The admin may instead publish the complete zero-count result, without
      // inventing a winner or treating all zero-vote options as tied winners.
      const publishedEmpty = await admin("PUT", `/api/v1/admin/polls/${empty.id}/visibility`, { visibility: "full" });
      assert.equal(publishedEmpty.statusCode, 200, publishedEmpty.payload);
      assert.equal(publishedEmpty.json<{ status: string; resultVisibility: string; totalVotes: number }>().status, "announced");
      assert.equal(publishedEmpty.json<{ resultVisibility: string }>().resultVisibility, "full");
      assert.equal(publishedEmpty.json<{ winners: unknown[] }>().winners.length, 0);
      assert.equal(publishedEmpty.json<{ totalVotes: number }>().totalVotes, 0);

      const publicEmptyResults = await api.inject({ method: "GET", url: `/api/v1/public/polls/${empty.id}` });
      assert.equal(publicEmptyResults.statusCode, 200, publicEmptyResults.payload);
      const zeroResults = publicEmptyResults.json<{
        results: Array<{ candidateId: string; votes: number; share: number; position: number | null }>;
        winners: unknown[];
        totalVotes: number;
      }>();
      assert.equal(zeroResults.totalVotes, 0);
      assert.deepEqual(zeroResults.winners, []);
      assert.deepEqual(zeroResults.results.map(({ votes, share, position }) => [votes, share, position]), [
        [0, 0, null], [0, 0, null],
      ]);

      // --- the winner must come from the leading tally ---
      const ranked = await openPoll("Con classifica", [playerA.id, playerB.id]);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerA.id))).statusCode, 200);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerA.id))).statusCode, 200);
      assert.equal((await vote(ranked.id, ranked.candidateOf(playerB.id))).statusCode, 200);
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
        { candidateId: ranked.candidateOf(playerA.id), playerId: playerA.id, votes: 2 },
        { candidateId: ranked.candidateOf(playerB.id), playerId: playerB.id, votes: 1 },
      ]);

      // --- partial subset of a three-way tie is not an approved outcome ---
      const triple = await openPoll("Tre a pari", [playerA.id, playerB.id, playerC.id]);
      for (const playerId of [playerA.id, playerB.id, playerC.id]) {
        assert.equal((await vote(triple.id, triple.candidateOf(playerId))).statusCode, 200);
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
      assert.equal((await vote(shared.id, shared.candidateOf(playerA.id))).statusCode, 200);
      assert.equal((await vote(shared.id, shared.candidateOf(playerB.id))).statusCode, 200);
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
      const vote = async (pollId: string, candidateId: string) => {
        const detail = await api.inject({ method: "GET", url: `/api/v1/public/polls/${pollId}` });
        const cookie = String(detail.headers["set-cookie"]).split(";")[0];
        return api.inject({
          method: "POST",
          url: `/api/v1/public/polls/${pollId}/votes`,
          headers: { cookie },
          payload: { candidateId },
        });
      };

      const season = (
        await admin("POST", "/api/v1/admin/seasons", {
          label: `Elapsed ${randomUUID().slice(0, 8)}`,
          startsOn: "2026-08-01",
          endsOn: "2027-05-31",
        })
      ).json<{ id: string }>();
      const playerA = (await admin("POST", "/api/v1/admin/players", { firstName: "Scaduto", lastName: "Uno" })).json<{
        id: string;
      }>();
      const playerB = (await admin("POST", "/api/v1/admin/players", { firstName: "Scaduto", lastName: "Due" })).json<{
        id: string;
      }>();
      await admin("PUT", "/api/v1/admin/team", {
        name: "MyTeam Scaduto",
        crestUrl: "https://example.com/crest.png",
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
