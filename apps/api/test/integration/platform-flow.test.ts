import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { DomainError } from "../../src/platform/errors.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

type InjectResponse = Awaited<ReturnType<Awaited<ReturnType<typeof createApp>>["inject"]>>;

if (!testDatabaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required; run `pnpm db:up` and copy .env.example to .env");
}

test(
  "PostgreSQL migration and public platform flow",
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
        liveAcquireEnabled: true,
        verifyAdminToken: async (authorizationHeader) => {
          if (authorizationHeader !== "Bearer integration-admin") {
            throw new DomainError(401, "authentication_required");
          }
          return { subject: "integration-admin" };
        },
      });

      const publicTeamBefore = await app.inject({ method: "GET", url: "/api/v1/public/team" });
      assert.equal(publicTeamBefore.statusCode, 404);
      assert.deepEqual(publicTeamBefore.json(), { error: "public_team_not_found" });

      const unauthenticatedWrite = await app.inject({
        method: "PUT",
        url: "/api/v1/admin/team",
        payload: { name: "MAPI" },
      });
      assert.equal(unauthenticatedWrite.statusCode, 401);

      for (const url of [
        "/api/v1/admin/seasons",
        "/api/v1/admin/players",
        `/api/v1/admin/players/${randomUUID()}/references`,
        "/api/v1/admin/roster-memberships",
        "/api/v1/admin/opponents",
        "/api/v1/admin/competitions",
        `/api/v1/admin/competitions/${randomUUID()}/participants`,
        "/api/v1/admin/matches",
      ]) {
        const unauthorizedRead: InjectResponse = await app.inject({ method: "GET", url });
        assert.equal(unauthorizedRead.statusCode, 401, `${url} must require admin authorization`);
      }

      const headers = { authorization: "Bearer integration-admin" };
      const seasonResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/seasons",
        headers,
        payload: { label: "2026/2027", startsOn: "2026-08-01", endsOn: "2027-07-31" },
      });
      assert.equal(seasonResponse.statusCode, 201, seasonResponse.payload);
      const season = seasonResponse.json<{ id: string }>();
      const initialSeasons = await app.inject({ method: "GET", url: "/api/v1/admin/seasons", headers });
      assert.equal(initialSeasons.statusCode, 200, initialSeasons.payload);
      assert.deepEqual(initialSeasons.json<Array<{ id: string }>>().map(({ id }) => id), [season.id]);

      const historicalSeasonResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/seasons",
        headers,
        payload: { label: "2024/2025", startsOn: "2024-08-01", endsOn: "2025-07-31" },
      });
      assert.equal(historicalSeasonResponse.statusCode, 201, historicalSeasonResponse.payload);
      const historicalSeason = historicalSeasonResponse.json<{ id: string }>();

      const teamConfig = await app.inject({
        method: "PUT",
        url: "/api/v1/admin/team",
        headers,
        payload: {
          name: "MAPI GROUP",
          crestUrl: "https://example.test/crest.png",
          currentSeasonId: season.id,
        },
      });
      assert.equal(teamConfig.statusCode, 200, teamConfig.payload);

      const formerPlayerResponse = await app.inject({
        method: "POST", url: "/api/v1/admin/players", headers,
        payload: { firstName: "Former", lastName: "Player" },
      });
      assert.equal(formerPlayerResponse.statusCode, 201, formerPlayerResponse.payload);
      const formerPlayer = formerPlayerResponse.json<{ id: string }>();
      const historicalInit = await app.inject({
        method: "POST", url: `/api/v1/admin/seasons/${historicalSeason.id}/roster/initialize`, headers,
        payload: { mode: "empty" },
      });
      assert.equal(historicalInit.statusCode, 200, historicalInit.payload);
      const historicalMembership = await app.inject({
        method: "POST", url: "/api/v1/admin/roster-memberships", headers,
        payload: { playerId: formerPlayer.id, seasonId: historicalSeason.id, jerseyNumber: 7 },
      });
      assert.equal(historicalMembership.statusCode, 201, historicalMembership.payload);
      const historicalInitAgain = await app.inject({
        method: "POST", url: `/api/v1/admin/seasons/${historicalSeason.id}/roster/initialize`, headers,
        payload: { mode: "empty" },
      });
      assert.equal(historicalInitAgain.statusCode, 200, historicalInitAgain.payload);
      assert.equal(historicalInitAgain.json<{ initialized: boolean }>().initialized, false);

      const playerResponse = await app.inject({
        method: "POST", url: "/api/v1/admin/players", headers,
        payload: { firstName: "Ada", lastName: "Lovelace" },
      });
      assert.equal(playerResponse.statusCode, 201, playerResponse.payload);
      const player = playerResponse.json<{ id: string }>();
      const adminPlayers = await app.inject({ method: "GET", url: "/api/v1/admin/players", headers });
      assert.equal(adminPlayers.statusCode, 200, adminPlayers.payload);
      assert.deepEqual(
        adminPlayers.json<Array<{ id: string; firstName: string | null; lastName: string | null }>>()
          .find((listed) => listed.id === formerPlayer.id),
        { id: formerPlayer.id, displayName: "Former Player", firstName: "Former", lastName: "Player" },
      );

      const currentInit = await app.inject({
        method: "POST", url: `/api/v1/admin/seasons/${season.id}/roster/initialize`, headers,
        payload: { mode: "select_previous", sourceSeasonId: historicalSeason.id, playerIds: [formerPlayer.id] },
      });
      assert.equal(currentInit.statusCode, 200, currentInit.payload);
      assert.equal(currentInit.json<{ initialized: boolean }>().initialized, true);
      const copiedMembership = await app.inject({
        method: "GET", url: `/api/v1/admin/roster-memberships?seasonId=${season.id}`, headers,
      });
      assert.equal(copiedMembership.json<Array<{ playerId: string; jerseyNumber: number | null }>>()[0]?.jerseyNumber, 7);

      const membershipResponse = await app.inject({
        method: "POST", url: "/api/v1/admin/roster-memberships", headers,
        payload: { playerId: player.id, seasonId: season.id, jerseyNumber: 10 },
      });
      assert.equal(membershipResponse.statusCode, 201, membershipResponse.payload);
      const membership = membershipResponse.json<{ id: string; archivedAt: string | null }>();
      assert.equal(membership.archivedAt, null);

      const archived = await app.inject({
        method: "POST", url: `/api/v1/admin/roster-memberships/${membership.id}/end`, headers,
        payload: { activeUntil: "2027-07-30", reason: "Temporary archive" },
      });
      assert.equal(archived.statusCode, 200, archived.payload);
      assert.notEqual(archived.json<{ archivedAt: string | null }>().archivedAt, null);

      const restored = await app.inject({
        method: "POST", url: `/api/v1/admin/roster-memberships/${membership.id}/restore`, headers,
        payload: { jerseyNumber: 11, reason: "Back to active roster" },
      });
      assert.equal(restored.statusCode, 200, restored.payload);
      assert.equal(restored.json<{ archivedAt: string | null; activeUntil: string | null; jerseyNumber: number | null }>().archivedAt, null);
      assert.equal(restored.json<{ activeUntil: string | null }>().activeUntil, null);
      assert.equal(restored.json<{ jerseyNumber: number | null }>().jerseyNumber, 11);

      const autoSeasonResponse = await app.inject({
        method: "POST", url: "/api/v1/admin/seasons", headers,
        payload: { label: "2025/2026", startsOn: "2025-08-01", endsOn: "2026-07-31" },
      });
      assert.equal(autoSeasonResponse.statusCode, 201, autoSeasonResponse.payload);
      const autoSeason = autoSeasonResponse.json<{ id: string }>();
      const atomicPlayerResponse = await app.inject({
        method: "POST", url: "/api/v1/admin/players", headers,
        payload: { firstName: "Grace", lastName: "Hopper", seasonId: autoSeason.id, jerseyNumber: 4 },
      });
      assert.equal(atomicPlayerResponse.statusCode, 201, atomicPlayerResponse.payload);
      const atomicPlayer = atomicPlayerResponse.json<{ id: string }>();
      const autoMemberships = await app.inject({
        method: "GET", url: `/api/v1/admin/roster-memberships?seasonId=${autoSeason.id}`, headers,
      });
      assert.equal(autoMemberships.statusCode, 200, autoMemberships.payload);
      const autoMembership = autoMemberships.json<Array<{ playerId: string; jerseyNumber: number | null; archivedAt: string | null }>>()[0];
      assert.equal(autoMembership?.playerId, atomicPlayer.id);
      assert.equal(autoMembership?.jerseyNumber, 4);
      assert.equal(autoMembership?.archivedAt, null);

      const playersBeforeInvalidAtomic = await app.inject({ method: "GET", url: "/api/v1/admin/players", headers });
      const invalidAtomicPlayer = await app.inject({
        method: "POST", url: "/api/v1/admin/players", headers,
        payload: { firstName: "No", lastName: "Season", seasonId: randomUUID() },
      });
      assert.equal(invalidAtomicPlayer.statusCode, 404);
      const playersAfterInvalidAtomic = await app.inject({ method: "GET", url: "/api/v1/admin/players", headers });
      assert.equal(
        playersAfterInvalidAtomic.json<unknown[]>().length,
        playersBeforeInvalidAtomic.json<unknown[]>().length,
        "a failed atomic roster add must not leave an orphan player",
      );

      const correctedPlayer = await app.inject({
        method: "PATCH", url: `/api/v1/admin/players/${player.id}`, headers,
        payload: { firstName: "Ada", lastName: "Byron", reason: "Correct surname" },
      });
      assert.equal(correctedPlayer.statusCode, 200, correctedPlayer.payload);
      assert.equal(correctedPlayer.json<{ id: string }>().id, player.id);

      const currentSeasonMemberships = await app.inject({
        method: "GET", url: `/api/v1/admin/roster-memberships?seasonId=${season.id}`, headers,
      });
      assert.equal(currentSeasonMemberships.statusCode, 200, currentSeasonMemberships.payload);
      assert.equal(currentSeasonMemberships.json<unknown[]>().length, 2);
      const playerMemberships = await app.inject({
        method: "GET", url: `/api/v1/admin/roster-memberships?playerId=${player.id}`, headers,
      });
      assert.equal(playerMemberships.statusCode, 200, playerMemberships.payload);
      assert.equal(playerMemberships.json<unknown[]>().length, 1);
      const invalidMembershipFilter = await app.inject({
        method: "GET", url: "/api/v1/admin/roster-memberships?seasonId=invalid", headers,
      });
      assert.equal(invalidMembershipFilter.statusCode, 400);

      const opponentResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/opponents",
        headers,
        payload: { name: "Away Club" },
      });
      const opponent = opponentResponse.json<{ id: string }>();
      const listedOpponents = await app.inject({ method: "GET", url: "/api/v1/admin/opponents", headers });
      assert.equal(listedOpponents.statusCode, 200, listedOpponents.payload);
      assert.deepEqual(listedOpponents.json<Array<{ id: string }>>().map(({ id }) => id), [opponent.id]);
      const competitionResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/competitions",
        headers,
        payload: {
          seasonId: season.id,
          name: "League",
          category: "league",
          isOfficial: true,
          participants: [
            { ref: "managed", displayName: "MAPI GROUP" },
            { ref: "away", displayName: "Away Club" },
            { ref: "third", displayName: "Third Club" },
          ],
          ourParticipantRef: "managed",
        },
      });
      const competition = competitionResponse.json<{ id: string }>();
      const competitionParticipants = await app.inject({
        method: "GET",
        url: `/api/v1/admin/competitions/${competition.id}/participants`,
        headers,
      });
      assert.equal(competitionParticipants.statusCode, 200, competitionParticipants.payload);
      const participantRead = competitionParticipants.json<{
        ourParticipantId: string;
        participants: Array<{ id: string; displayName: string }>;
      }>();
      assert.deepEqual(
        participantRead.participants.map(({ displayName }) => displayName),
        ["Away Club", "MAPI GROUP", "Third Club"],
      );
      assert.equal(participantRead.participants.find(({ displayName }) => displayName === "MAPI GROUP")?.id, participantRead.ourParticipantId);
      const listedCompetitions = await app.inject({ method: "GET", url: "/api/v1/admin/competitions", headers });
      assert.equal(listedCompetitions.statusCode, 200, listedCompetitions.payload);
      assert.deepEqual(listedCompetitions.json<Array<{ id: string }>>().map(({ id }) => id), [competition.id]);

      const matchResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/matches",
        headers,
        payload: {
          seasonId: season.id,
          opponentId: opponent.id,
          competitionId: competition.id,
          isOfficial: true,
          scheduledAt: "2026-11-01T15:00:00.000Z",
        },
      });
      assert.equal(matchResponse.statusCode, 201, matchResponse.payload);
      const match = matchResponse.json<{ id: string }>();

      const beyondSeasonMatchResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/matches",
        headers,
        payload: {
          seasonId: season.id,
          opponentId: opponent.id,
          competitionId: competition.id,
          isOfficial: true,
          scheduledAt: "2027-08-01T15:00:00.000Z",
        },
      });
      assert.equal(beyondSeasonMatchResponse.statusCode, 201, beyondSeasonMatchResponse.payload);
      const beyondSeasonMatch = beyondSeasonMatchResponse.json<{ id: string }>();
      const draftMatchResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/matches",
        headers,
        payload: {
          seasonId: season.id,
          opponentId: opponent.id,
          competitionId: competition.id,
          isOfficial: true,
          status: "to_be_scheduled",
        },
      });
      assert.equal(draftMatchResponse.statusCode, 201, draftMatchResponse.payload);
      const draftMatch = draftMatchResponse.json<{ id: string }>();

      const adminMatchesBeforePublish = await app.inject({ method: "GET", url: "/api/v1/admin/matches", headers });
      assert.equal(adminMatchesBeforePublish.statusCode, 200, adminMatchesBeforePublish.payload);
      const listedAdminMatches = adminMatchesBeforePublish.json<Array<{ id: string; publishedAt: string | null; status: string }>>();
      assert.equal(listedAdminMatches.length, 3);
      assert.ok(listedAdminMatches.every(({ publishedAt }) => publishedAt !== null));
      assert.ok(listedAdminMatches.some(({ id }) => id === draftMatch.id && listedAdminMatches.find((item) => item.id === id)?.status === "to_be_scheduled"));
      const seasonMatches = await app.inject({
        method: "GET",
        url: `/api/v1/admin/matches?seasonId=${season.id}`,
        headers,
      });
      assert.equal(seasonMatches.statusCode, 200, seasonMatches.payload);
      assert.equal(seasonMatches.json<unknown[]>().length, 3);
      const invalidMatchFilter = await app.inject({
        method: "GET",
        url: "/api/v1/admin/matches?seasonId=invalid",
        headers,
      });
      assert.equal(invalidMatchFilter.statusCode, 400);

      const unavailablePublicDetail = await app.inject({
        method: "GET",
        url: `/api/v1/public/matches/${match.id}`,
      });
      assert.equal(unavailablePublicDetail.statusCode, 404);
      assert.deepEqual(unavailablePublicDetail.json(), { error: "public_team_not_found" });
      const publicMatchesBeforePublish = await app.inject({ method: "GET", url: "/api/v1/public/matches" });
      assert.equal(publicMatchesBeforePublish.statusCode, 404);

      const teamPublish = await app.inject({ method: "POST", url: "/api/v1/admin/team/publish", headers });
      assert.equal(teamPublish.statusCode, 200, teamPublish.payload);
      const firstPublishedAt = teamPublish.json<{ publishedAt: string }>().publishedAt;
      const repeatedTeamPublish = await app.inject({ method: "POST", url: "/api/v1/admin/team/publish", headers });
      assert.equal(repeatedTeamPublish.json<{ publishedAt: string }>().publishedAt, firstPublishedAt);

      const clearPublishedTeamName = await app.inject({
        method: "PUT",
        url: "/api/v1/admin/team",
        headers,
        payload: { name: null },
      });
      assert.equal(clearPublishedTeamName.statusCode, 400);
      assert.deepEqual(clearPublishedTeamName.json(), { error: "team_name_and_crest_required_when_published" });

      const publicMatchesAfterTeamPublish = await app.inject({ method: "GET", url: "/api/v1/public/matches" });
      assert.equal(publicMatchesAfterTeamPublish.statusCode, 200, publicMatchesAfterTeamPublish.payload);
      const publishedCalendar = publicMatchesAfterTeamPublish.json<{
        scheduled: Array<{ id: string }>;
        toBeScheduled: Array<{ id: string }>;
      }>();
      assert.deepEqual(
        publishedCalendar.scheduled.map(({ id }) => id).sort(),
        [match.id, beyondSeasonMatch.id].sort(),
      );
      assert.deepEqual(publishedCalendar.toBeScheduled.map(({ id }) => id), [draftMatch.id]);
      const publishedDetail = await app.inject({
        method: "GET",
        url: `/api/v1/public/matches/${match.id}`,
      });
      assert.equal(publishedDetail.statusCode, 200, publishedDetail.payload);

      const matchPublish = await app.inject({
        method: "POST",
        url: `/api/v1/admin/matches/${match.id}/publish`,
        headers,
      });
      assert.equal(matchPublish.statusCode, 200, matchPublish.payload);

      const reschedule = await app.inject({
        method: "PATCH",
        url: `/api/v1/admin/matches/${match.id}/schedule`,
        headers,
        payload: { scheduledAt: "2026-11-08T15:00:00.000Z", reason: "Calendar correction" },
      });
      assert.equal(reschedule.statusCode, 200, reschedule.payload);
      const noOpReschedule = await app.inject({
        method: "PATCH",
        url: `/api/v1/admin/matches/${match.id}/schedule`,
        headers,
        payload: { scheduledAt: "2026-11-08T15:00:00.000Z", status: "scheduled", reason: "No state change" },
      });
      assert.equal(noOpReschedule.statusCode, 200, noOpReschedule.payload);

      // Seed a completed record directly in PostgreSQL: result-entry workflows are not part of this slice.
      await scopedPool.query(
        `UPDATE matches SET status = 'completed', scheduled_at = $2 WHERE id = $1`,
        [draftMatch.id, "2026-12-01T15:00:00.000Z"],
      );
      const completedBeforeResult = await scopedPool.query<{ scheduled_at: Date | null; status: string }>(
        "SELECT scheduled_at, status FROM matches WHERE id = $1",
        [draftMatch.id],
      );
      const completedBefore = completedBeforeResult.rows[0];
      assert.ok(completedBefore, "completed fixture must exist in PostgreSQL");
      assert.equal(completedBefore.status, "completed");
      assert.equal(completedBefore.scheduled_at?.toISOString(), "2026-12-01T15:00:00.000Z");
      const completedHistoryBefore = await scopedPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM match_schedule_history WHERE match_id = $1",
        [draftMatch.id],
      );

      const mutateCompletedMatch = await app.inject({
        method: "PATCH",
        url: `/api/v1/admin/matches/${draftMatch.id}/schedule`,
        headers,
        payload: {
          scheduledAt: "2026-12-08T15:00:00.000Z",
          status: "postponed",
          reason: "Must not change a completed match",
        },
      });
      assert.equal(mutateCompletedMatch.statusCode, 400);
      assert.deepEqual(mutateCompletedMatch.json(), { error: "completed_match_schedule_is_immutable" });

      const completedAfterResult = await scopedPool.query<{ scheduled_at: Date | null; status: string }>(
        "SELECT scheduled_at, status FROM matches WHERE id = $1",
        [draftMatch.id],
      );
      const completedAfter = completedAfterResult.rows[0];
      assert.ok(completedAfter, "completed fixture must still exist in PostgreSQL");
      assert.equal(completedAfter.status, "completed");
      assert.equal(completedAfter.scheduled_at?.toISOString(), completedBefore.scheduled_at?.toISOString());
      const completedHistoryAfter = await scopedPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM match_schedule_history WHERE match_id = $1",
        [draftMatch.id],
      );
      assert.equal(completedHistoryAfter.rows[0]?.count, completedHistoryBefore.rows[0]?.count);

      const publicTeam = await app.inject({ method: "GET", url: "/api/v1/public/team" });
      assert.equal(publicTeam.statusCode, 200, publicTeam.payload);
      assert.equal(publicTeam.json<{ currentSeason: { id: string } }>().currentSeason.id, season.id);

      const archiveForPublic = await app.inject({
        method: "POST", url: `/api/v1/admin/roster-memberships/${membership.id}/end`, headers,
        payload: { reason: "Archive before public roster readback" },
      });
      assert.equal(archiveForPublic.statusCode, 200, archiveForPublic.payload);
      const publicRosterWithoutArchived = await app.inject({ method: "GET", url: "/api/v1/public/roster" });
      assert.equal(publicRosterWithoutArchived.statusCode, 200, publicRosterWithoutArchived.payload);
      assert.deepEqual(
        publicRosterWithoutArchived.json<{ players: Array<{ id: string }> }>().players.map(({ id }) => id),
        [formerPlayer.id],
      );
      const restoreForPublic = await app.inject({
        method: "POST", url: `/api/v1/admin/roster-memberships/${membership.id}/restore`, headers,
        payload: { reason: "Restore after public roster readback" },
      });
      assert.equal(restoreForPublic.statusCode, 200, restoreForPublic.payload);

      const publicRoster = await app.inject({ method: "GET", url: "/api/v1/public/roster" });
      assert.equal(publicRoster.statusCode, 200, publicRoster.payload);
      assert.deepEqual(
        publicRoster.json<{ players: Array<{ id: string }> }>().players.map(({ id }) => id).sort(),
        [formerPlayer.id, player.id].sort(),
      );

      const publicMatches = await app.inject({ method: "GET", url: "/api/v1/public/matches" });
      assert.equal(publicMatches.statusCode, 200, publicMatches.payload);
      assert.equal(publicMatches.json<{ scheduled: Array<{ id: string; scheduledAt: string }> }>().scheduled[0]?.id, match.id);
      assert.equal(
        publicMatches.json<{ scheduled: Array<{ scheduledAt: string }> }>().scheduled[0]?.scheduledAt,
        "2026-11-08T15:00:00.000Z",
      );
      const publicMatchDetail = await app.inject({
        method: "GET",
        url: `/api/v1/public/matches/${match.id}`,
      });
      assert.equal(publicMatchDetail.statusCode, 200, publicMatchDetail.payload);
      assert.deepEqual(publicMatchDetail.json(), {
        id: match.id,
        seasonId: season.id,
        seasonLabel: "2026/2027",
        opponentId: opponent.id,
        competitionId: competition.id,
        homeParticipant: null,
        awayParticipant: null,
        isOurTeam: true,
        ourSide: null,
        isLive: false,
        matchdayPhase: null,
        matchdayNumber: null,
        opponentName: "Away Club",
        competitionName: "League",
        isOfficial: true,
        scheduledAt: "2026-11-08T15:00:00.000Z",
        scheduledDate: "2026-11-08",
        scheduledTime: "16:00",
        venue: null,
        status: "scheduled",
      });
      for (const publicId of [beyondSeasonMatch.id, draftMatch.id]) {
        const publicDetail: InjectResponse = await app.inject({
          method: "GET",
          url: `/api/v1/public/matches/${publicId}`,
        });
        assert.equal(publicDetail.statusCode, 200, publicDetail.payload);
      }
      const allAdminMatches = await app.inject({ method: "GET", url: "/api/v1/admin/matches", headers });
      assert.equal(allAdminMatches.statusCode, 200, allAdminMatches.payload);
      assert.equal(allAdminMatches.json<unknown[]>().length, 3);

      const awayParticipant = participantRead.participants.find(({ displayName }) => displayName === "Away Club")!;
      const thirdParticipant = participantRead.participants.find(({ displayName }) => displayName === "Third Club")!;
      const thirdPartyMatchResponse = await app.inject({
        method: "POST",
        url: "/api/v1/admin/matches",
        headers,
        payload: {
          seasonId: season.id,
          competitionId: competition.id,
          homeParticipantId: awayParticipant.id,
          awayParticipantId: thirdParticipant.id,
          isOfficial: true,
          scheduledAt: "2026-11-22T15:00:00.000Z",
        },
      });
      assert.equal(thirdPartyMatchResponse.statusCode, 201, thirdPartyMatchResponse.payload);
      const thirdPartyMatch = thirdPartyMatchResponse.json<{
        id: string;
        opponentId: string | null;
        homeParticipant: { displayName: string };
        awayParticipant: { displayName: string };
        isOurTeam: boolean;
      }>();
      assert.equal(thirdPartyMatch.opponentId, null);
      assert.equal(thirdPartyMatch.homeParticipant.displayName, "Away Club");
      assert.equal(thirdPartyMatch.awayParticipant.displayName, "Third Club");
      assert.equal(thirdPartyMatch.isOurTeam, false);

      const thirdPartyLive = await app.inject({
        method: "POST",
        url: "/api/v1/admin/live/acquire",
        headers,
        payload: { matchId: thirdPartyMatch.id, clientId: "third-party-ios" },
      });
      assert.equal(thirdPartyLive.statusCode, 409, thirdPartyLive.payload);
      assert.deepEqual(thirdPartyLive.json(), { error: "third_party_match_not_live_eligible" });

      const thirdPartyLineup = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/matches/${thirdPartyMatch.id}/lineup`,
        headers,
        payload: { expectedRevision: 0, playerIds: [player.id] },
      });
      assert.equal(thirdPartyLineup.statusCode, 409, thirdPartyLineup.payload);
      assert.deepEqual(thirdPartyLineup.json(), { error: "third_party_match_has_no_lineup" });

      const thirdPartyEvent = await app.inject({
        method: "POST",
        url: `/api/v1/admin/matches/${thirdPartyMatch.id}/events`,
        headers,
        payload: { kind: "goal", side: "opponent", period: 1, minute: 5 },
      });
      assert.equal(thirdPartyEvent.statusCode, 409, thirdPartyEvent.payload);
      assert.deepEqual(thirdPartyEvent.json(), { error: "third_party_match_has_no_personal_events" });

      const thirdPartyResult = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/matches/${thirdPartyMatch.id}/result`,
        headers,
        payload: { homeScore: 2, awayScore: 1 },
      });
      assert.equal(thirdPartyResult.statusCode, 200, thirdPartyResult.payload);
      assert.deepEqual(
        (({ teamScore, opponentScore, homeScore, awayScore }) => ({ teamScore, opponentScore, homeScore, awayScore }))(
          thirdPartyResult.json<{ teamScore: number | null; opponentScore: number | null; homeScore: number | null; awayScore: number | null }>(),
        ),
        { teamScore: null, opponentScore: null, homeScore: 2, awayScore: 1 },
      );

      const thirdPartyPublish = await app.inject({
        method: "POST",
        url: `/api/v1/admin/matches/${thirdPartyMatch.id}/publish`,
        headers,
      });
      assert.equal(thirdPartyPublish.statusCode, 200, thirdPartyPublish.payload);
      const thirdPartyPublicMatch = await app.inject({ url: `/api/v1/public/matches/${thirdPartyMatch.id}` });
      assert.equal(thirdPartyPublicMatch.statusCode, 200, thirdPartyPublicMatch.payload);
      assert.equal(thirdPartyPublicMatch.json<{ isOurTeam: boolean }>().isOurTeam, false);
      const thirdPartyScoreboard = await app.inject({ url: `/api/v1/public/matches/${thirdPartyMatch.id}/scoreboard` });
      assert.equal(thirdPartyScoreboard.statusCode, 200, thirdPartyScoreboard.payload);
      assert.deepEqual(thirdPartyScoreboard.json<{ events: unknown[] }>().events, []);

      const history = await scopedPool.query<{ scheduled_at: Date | null; status: string; reason: string | null }>(
        `SELECT scheduled_at, status, reason FROM match_schedule_history WHERE match_id = $1 ORDER BY recorded_at, id`,
        [match.id],
      );
      assert.equal(history.rowCount, 2);
      assert.equal(history.rows[0]?.reason, null);
      assert.equal(history.rows[1]?.reason, "Calendar correction");

      const teamAudit = await scopedPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM audit_events WHERE entity_type = 'team' AND entity_id = '1'",
      );
      assert.ok(Number(teamAudit.rows[0]?.count) >= 1, "singleton team audit event is persisted");
    } finally {
      if (app) await app.close();
      if (scopedPool) await scopedPool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  },
);
