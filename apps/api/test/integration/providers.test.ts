import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createProviderRegistry, type ProviderAdapter } from "@myteam/integrations";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

const stubAdapter: ProviderAdapter = {
  id: "stub-mobile",
  capabilities: () => ({ discoveryKinds: ["committee"], categories: ["league"], attributes: ["score"] }),
  discover: async () => ({
    providerId: "stub-mobile",
    items: [{ ref: "group-1", displayName: "Girone 1", kind: "group", hasChildren: false }],
    stale: false,
    diagnostics: [],
  }),
  snapshot: async () => ({
    providerId: "stub-mobile",
    externalReferences: ["group-1"],
    acquiredAt: "2026-11-20T09:00:00.000Z",
    status: "available",
    diagnostics: [],
    validAcquisition: true,
    officiality: "confirmed",
    categories: ["league"],
    attributes: ["score"],
    normalizedData: {
      suggestedCompetitionName: "Campionato Stub",
      participants: [
        { ref: "team-a", displayName: "MIA" },
        { ref: "team-b", displayName: "Loro" },
        { ref: "team-c", displayName: "Terzi" },
      ],
      matches: [
        { ref: "m1", homeRef: "team-b", awayRef: "team-c", scheduledDate: "2026-11-25", scheduledTime: "18:30", venue: "Campo Test" },
        { ref: "m2", homeRef: "team-a", awayRef: "team-b" },
      ],
      officiality: { byMatch: { m1: "confirmed" } },
    },
  }),
};

test("A4 provider bindings, atomic import, sync and conflicts stay offline and auditable", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `a4_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    const verifyAdminToken = async (authorization: string | undefined) => {
      if (authorization === "Bearer a4-admin") return { subject: "a4-admin" };
      throw new DomainError(401, "invalid_access_token");
    };
    const createProviderTestApp = () => createApp({
      logger: false, pool: pool!, verifyAdminToken, liveAcquireEnabled: true,
      providerRegistry: createProviderRegistry([stubAdapter]),
      providerOfflineProviderIds: ["stub-mobile"],
    });
    app = createProviderTestApp();
    await app.ready();
    const headers = { authorization: "Bearer a4-admin" };

    const providers = await app.inject({ method: "GET", url: "/api/v1/admin/integrations/providers", headers });
    assert.equal(providers.statusCode, 200, providers.payload);
    const providerList = providers.json<{ providers: Array<{ id: string; enabled: boolean }> }>();
    assert.deepEqual(providerList.providers.map((provider) => [provider.id, provider.enabled]), [["stub-mobile", true]]);

    const discover = await app.inject({
      method: "POST", url: "/api/v1/admin/integrations/providers/stub-mobile/discover", headers,
      payload: { requestId: randomUUID() },
    });
    assert.equal(discover.statusCode, 200, discover.payload);
    assert.equal(discover.json<{ page: { items: unknown[] } }>().page.items.length, 1);

    const snapshotResponse = await app.inject({
      method: "POST", url: "/api/v1/admin/integrations/providers/stub-mobile/snapshots", headers,
      payload: { scopeRef: "group-1", requestId: randomUUID() },
    });
    assert.equal(snapshotResponse.statusCode, 201, snapshotResponse.payload);
    const snapshot = snapshotResponse.json<{
      snapshotId: string;
      officiality: string;
      validAcquisition: boolean;
      requiresCompetitionMetadata: boolean;
      suggestedCompetitionName: string | null;
      participantsAvailable: boolean;
      participants: Array<{ ref: string; displayName: string; clubName?: string | null }>;
    }>();
    assert.equal(snapshot.officiality, "confirmed");
    assert.equal(snapshot.validAcquisition, true);
    assert.equal(snapshot.requiresCompetitionMetadata, true);
    assert.equal(snapshot.suggestedCompetitionName, "Campionato Stub");
    assert.equal(snapshot.participantsAvailable, true);
    assert.deepEqual(snapshot.participants, [
      { ref: "team-b", displayName: "Loro" },
      { ref: "team-a", displayName: "MIA" },
      { ref: "team-c", displayName: "Terzi" },
    ]);
    const digest = await pool.query<{ normalized_payload_digest: string }>(
      "SELECT normalized_payload_digest FROM provider_snapshots WHERE id=$1", [snapshot.snapshotId],
    );
    assert.match(digest.rows[0]!.normalized_payload_digest, /^[0-9a-f]{64}$/);

    const seasonResponse = await app.inject({
      method: "POST", url: "/api/v1/admin/seasons", headers,
      payload: { label: "2026/2027", startsOn: "2026-08-01", endsOn: "2027-07-31" },
    });
    assert.equal(seasonResponse.statusCode, 201, seasonResponse.payload);
    const season = seasonResponse.json<{ id: string }>();

    const beforeUnknownParticipant = await pool.query<{ count: string }>("SELECT count(*) AS count FROM competitions");
    const unknownParticipant = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "group-1" }, snapshotId: snapshot.snapshotId,
        seasonId: season.id, ourParticipantRef: "not-in-snapshot", confirmedSchedule: true, requestId: randomUUID(),
      },
    });
    assert.equal(unknownParticipant.statusCode, 422, unknownParticipant.payload);
    assert.equal(unknownParticipant.json<{ error: string }>().error, "provider_participant_unknown");
    const afterUnknownParticipant = await pool.query<{ count: string }>("SELECT count(*) AS count FROM competitions");
    assert.equal(afterUnknownParticipant.rows[0]!.count, beforeUnknownParticipant.rows[0]!.count,
      "a ref not present in the persisted snapshot cannot partially import a competition");

    const missingMetadata = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "group-1" }, snapshotId: snapshot.snapshotId,
        seasonId: season.id, ourParticipantRef: "team-a", confirmedSchedule: true, requestId: randomUUID(),
      },
    });
    assert.equal(missingMetadata.statusCode, 422, missingMetadata.payload);
    assert.equal(missingMetadata.json<{ error: string }>().error, "provider_competition_metadata_required");

    const forgedSourceRef = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "another-group" }, snapshotId: snapshot.snapshotId,
        seasonId: season.id, ourParticipantRef: "team-a", confirmedSchedule: true, requestId: randomUUID(),
        competitionMetadata: { name: "Campionato Stub", category: "league", isOfficial: false },
      },
    });
    assert.equal(forgedSourceRef.statusCode, 422, forgedSourceRef.payload);
    assert.equal(forgedSourceRef.json<{ error: string }>().error, "provider_snapshot_scope_mismatch");

    const importRequestId = randomUUID();
    const importBody = {
      providerId: "stub-mobile",
      sourceRef: { ref: "group-1" },
      snapshotId: snapshot.snapshotId,
      seasonId: season.id,
      ourParticipantRef: "team-a",
      confirmedSchedule: true,
      competitionMetadata: { name: "Campionato confermato", category: "other", isOfficial: false },
      requestId: importRequestId,
    };
    const imported = await app.inject({ method: "POST", url: "/api/v1/admin/competitions/import", headers, payload: importBody });
    assert.equal(imported.statusCode, 201, imported.payload);
    const first = imported.json<{ competitionId: string; bindingId: string; matchIds: string[]; participantIds: string[] }>();
    assert.equal(first.matchIds.length, 2);
    assert.equal(first.participantIds.length, 3);

    const replay = await app.inject({ method: "POST", url: "/api/v1/admin/competitions/import", headers, payload: importBody });
    assert.equal(replay.statusCode, 201, replay.payload);
    assert.deepEqual(replay.json(), first);

    const conflictingReplay = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: { ...importBody, competitionMetadata: { ...importBody.competitionMetadata, category: "friendly" } },
    });
    assert.equal(conflictingReplay.statusCode, 409, conflictingReplay.payload);
    assert.equal(conflictingReplay.json<{ error: string }>().error, "provider_request_conflict");

    const ours = await pool.query<{ our_participant_id: string; name: string; category: string; is_official: boolean }>(
      "SELECT our_participant_id, name, category, is_official FROM competitions WHERE id=$1", [first.competitionId],
    );
    assert.ok(ours.rows[0]!.our_participant_id);
    assert.deepEqual([ours.rows[0]!.name, ours.rows[0]!.category, ours.rows[0]!.is_official], [
      "Campionato confermato", "other", false,
    ]);
    const importAudit = await pool.query<{ changes: Record<string, unknown> }>(
      "SELECT changes FROM audit_events WHERE entity_type='competition' AND entity_id=$1 AND operation='provider_competition_imported'",
      [first.competitionId],
    );
    assert.deepEqual(importAudit.rows[0]!.changes.competitionMetadata, {
      name: "Campionato confermato", category: "other", isOfficial: false,
    });
    const importedMatches = await pool.query<{
      id: string; status: string; scheduled_date: string | null; scheduled_time: string | null; scheduled_at: Date | null;
      venue: string | null; home_ref: string | null; away_ref: string | null;
    }>(
      `SELECT m.id, m.status, m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.scheduled_at, m.venue,
              home.external_ref AS home_ref, away.external_ref AS away_ref
       FROM matches m
       LEFT JOIN provider_external_links home
         ON home.binding_id=$2 AND home.entity_kind='participant' AND home.internal_id=m.home_participant_id
       LEFT JOIN provider_external_links away
         ON away.binding_id=$2 AND away.entity_kind='participant' AND away.internal_id=m.away_participant_id
       WHERE m.competition_id=$1 ORDER BY m.created_at`,
      [first.competitionId, first.bindingId],
    );
    assert.equal(importedMatches.rows.length, 2);
    assert.deepEqual(importedMatches.rows.map(({ home_ref, away_ref }) => [home_ref, away_ref]), [
      ["team-b", "team-c"],
      ["team-a", "team-b"],
    ]);

    // Existing provider snapshots that already carry valid metadata keep the old import contract.
    const legacySnapshotId = randomUUID();
    await pool.query(
      `INSERT INTO provider_snapshots
        (id, provider_id, scope_ref, acquired_at, valid_acquisition, capabilities_version,
         normalized_payload_digest, normalized_data, status)
       VALUES ($1, 'stub-mobile', 'legacy-complete', clock_timestamp(), true, '1', 'legacy-digest',
         '{"competition":{"name":"Campionato precedente","category":"cup","isOfficial":true},"participants":[{"ref":"team-a","displayName":"MIA"},{"ref":"team-b","displayName":"Loro"}],"matches":[]}'::jsonb,
         'available')`,
      [legacySnapshotId],
    );
    const legacyImport = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "legacy-complete" }, snapshotId: legacySnapshotId,
        seasonId: season.id, ourParticipantRef: "team-a", confirmedSchedule: true, requestId: randomUUID(),
      },
    });
    assert.equal(legacyImport.statusCode, 201, legacyImport.payload);
    const legacyCompetitionId = legacyImport.json<{ competitionId: string }>().competitionId;
    const legacyCompetition = await pool.query<{ name: string; category: string; is_official: boolean }>(
      "SELECT name, category, is_official FROM competitions WHERE id=$1", [legacyCompetitionId],
    );
    assert.deepEqual(legacyCompetition.rows[0], {
      name: "Campionato precedente", category: "cup", is_official: true,
    });

    // Restart the API over the same database to prove the participant links are durable.
    await app.close();
    const restartedApp = createProviderTestApp();
    app = restartedApp;
    await restartedApp.ready();
    const adminMatchesResponse = await restartedApp.inject({
      method: "GET", url: `/api/v1/admin/matches?seasonId=${season.id}`, headers,
    });
    assert.equal(adminMatchesResponse.statusCode, 200, adminMatchesResponse.payload);
    const adminMatches = adminMatchesResponse.json<Array<{
      id: string; status: string; homeParticipant: { displayName: string } | null;
      awayParticipant: { displayName: string } | null; isOurTeam: boolean;
    }>>();
    const matchById = new Map(adminMatches.map((match) => [match.id, match]));
    const thirdPartyRow = importedMatches.rows.find((match) => match.home_ref === "team-b")!;
    const ourMatchRow = importedMatches.rows.find((match) => match.home_ref === "team-a")!;
    assert.deepEqual(
      [matchById.get(thirdPartyRow.id)?.homeParticipant?.displayName, matchById.get(thirdPartyRow.id)?.awayParticipant?.displayName,
        matchById.get(thirdPartyRow.id)?.isOurTeam],
      ["Loro", "Terzi", false],
    );
    assert.deepEqual(
      [matchById.get(ourMatchRow.id)?.homeParticipant?.displayName, matchById.get(ourMatchRow.id)?.awayParticipant?.displayName,
        matchById.get(ourMatchRow.id)?.isOurTeam],
      ["MIA", "Loro", true],
    );
    assert.equal(matchById.get(thirdPartyRow.id)?.status, "unknown");
    assert.equal(matchById.get(ourMatchRow.id)?.status, "unknown");

    const teamConfig = await restartedApp.inject({
      method: "PUT", url: "/api/v1/admin/team", headers,
      payload: { name: "MAPI", crestUrl: "https://example.test/crest.png", currentSeasonId: season.id },
    });
    assert.equal(teamConfig.statusCode, 200, teamConfig.payload);
    const publishTeam = await restartedApp.inject({ method: "POST", url: "/api/v1/admin/team/publish", headers });
    assert.equal(publishTeam.statusCode, 200, publishTeam.payload);
    for (const imported of importedMatches.rows) {
      const publishMatch = await restartedApp.inject({ method: "POST", url: `/api/v1/admin/matches/${imported.id}/publish`, headers });
      assert.equal(publishMatch.statusCode, 200, publishMatch.payload);
      const publicMatch = await restartedApp.inject({ url: `/api/v1/public/matches/${imported.id}` });
      assert.equal(publicMatch.statusCode, 200, publicMatch.payload);
      const dto = publicMatch.json<{
        status: string; homeParticipant: { displayName: string } | null;
        awayParticipant: { displayName: string } | null; isOurTeam: boolean;
      }>();
      assert.deepEqual([dto.homeParticipant?.displayName, dto.awayParticipant?.displayName],
        imported.home_ref === "team-b" ? ["Loro", "Terzi"] : ["MAPI", "Loro"]);
      assert.equal(dto.isOurTeam, imported.home_ref === "team-a");
      assert.equal(dto.status, "unknown");
    }

    const thirdPartyLive = await restartedApp.inject({
      method: "POST", url: "/api/v1/admin/live/acquire", headers,
      payload: { matchId: thirdPartyRow.id, clientId: "provider-third-party" },
    });
    assert.equal(thirdPartyLive.statusCode, 409, thirdPartyLive.payload);
    assert.deepEqual(thirdPartyLive.json(), { error: "third_party_match_not_live_eligible" });
    const thirdPartyLineup = await restartedApp.inject({
      method: "PUT", url: `/api/v1/admin/matches/${thirdPartyRow.id}/lineup`, headers,
      payload: { expectedRevision: 0, playerIds: [randomUUID()] },
    });
    assert.equal(thirdPartyLineup.statusCode, 409, thirdPartyLineup.payload);
    assert.deepEqual(thirdPartyLineup.json(), { error: "third_party_match_has_no_lineup" });
    const thirdPartyEvent = await restartedApp.inject({
      method: "POST", url: `/api/v1/admin/matches/${thirdPartyRow.id}/events`, headers,
      payload: { kind: "goal", side: "opponent", period: 1, minute: 5 },
    });
    assert.equal(thirdPartyEvent.statusCode, 409, thirdPartyEvent.payload);
    assert.deepEqual(thirdPartyEvent.json(), { error: "third_party_match_has_no_personal_events" });

    const matches = importedMatches;
    const scheduled = matches.rows.find((row) => row.scheduled_date === "2026-11-25")!;
    assert.equal(scheduled.status, "unknown");
    assert.equal(scheduled.scheduled_time, "18:30");
    assert.equal(scheduled.venue, "Campo Test");
    assert.ok(scheduled.scheduled_at);
    const dateOnly = matches.rows.find((row) => row.scheduled_date === null)!;
    assert.equal(dateOnly.status, "unknown");
    assert.equal(dateOnly.scheduled_at, null);

    const bindingResponse = await app.inject({
      method: "GET", url: `/api/v1/admin/competitions/${first.competitionId}/provider-binding`, headers,
    });
    assert.equal(bindingResponse.statusCode, 200, bindingResponse.payload);
    const binding = bindingResponse.json<{ binding: { bindingId: string; revision: number; cutoffAtUtc: string; boundAtUtc: string } }>();
    assert.equal(binding.binding.cutoffAtUtc, binding.binding.boundAtUtc);

    const secondBinding = await app.inject({
      method: "PUT", url: `/api/v1/admin/competitions/${first.competitionId}/provider-binding`, headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "group-1" }, ourExternalParticipantRef: "team-a",
        requestId: randomUUID(), expectedRevision: 0,
      },
    });
    assert.equal(secondBinding.statusCode, 409, secondBinding.payload);
    assert.equal(secondBinding.json<{ error: string }>().error, "provider_binding_already_active");

    const detachId = randomUUID();
    const wrongRevision = await app.inject({
      method: "POST", url: `/api/v1/admin/competitions/${first.competitionId}/provider-binding/detach`, headers,
      payload: { reason: "Cambio fonte", requestId: detachId, expectedRevision: 5 },
    });
    assert.equal(wrongRevision.statusCode, 409, wrongRevision.payload);

    const detached = await app.inject({
      method: "POST", url: `/api/v1/admin/competitions/${first.competitionId}/provider-binding/detach`, headers,
      payload: { reason: "Cambio fonte", requestId: detachId, expectedRevision: binding.binding.revision },
    });
    assert.equal(detached.statusCode, 200, detached.payload);
    const detachReplay = await app.inject({
      method: "POST", url: `/api/v1/admin/competitions/${first.competitionId}/provider-binding/detach`, headers,
      payload: { reason: "Cambio fonte", requestId: detachId, expectedRevision: 0 },
    });
    assert.equal(detachReplay.statusCode, 200, detachReplay.payload);
    assert.deepEqual(detachReplay.json(), detached.json());

    const history = await app.inject({
      method: "GET", url: `/api/v1/admin/competitions/${first.competitionId}/provider-binding?includeHistory=1`, headers,
    });
    const historyBody = history.json<{ binding: unknown; history: unknown[] }>();
    assert.equal(historyBody.binding, null);
    assert.equal(historyBody.history.length, 1);

    const syncWithoutBinding = await app.inject({
      method: "POST", url: `/api/v1/admin/competitions/${first.competitionId}/sync-now`, headers,
      payload: { requestId: randomUUID() },
    });
    assert.equal(syncWithoutBinding.statusCode, 404, syncWithoutBinding.payload);

    const rebind = await app.inject({
      method: "PUT", url: `/api/v1/admin/competitions/${first.competitionId}/provider-binding`, headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "group-1" }, ourExternalParticipantRef: "team-a",
        requestId: randomUUID(), expectedRevision: 0, timeZone: "Europe/Rome",
      },
    });
    assert.equal(rebind.statusCode, 200, rebind.payload);

    const archive = await app.inject({
      method: "POST", url: `/api/v1/admin/seasons/${season.id}/archive`, headers,
      payload: { expectedStatus: "active", reason: "Chiusura" },
    });
    assert.equal(archive.statusCode, 200, archive.payload);

    const syncId = randomUUID();
    const sync = await app.inject({
      method: "POST", url: `/api/v1/admin/competitions/${first.competitionId}/sync-now`, headers,
      payload: { requestId: syncId },
    });
    assert.equal(sync.statusCode, 202, sync.payload);
    const run = sync.json<{ runId: string; state: string }>();
    assert.equal(run.state, "pending");
    const runRead = await app.inject({ method: "GET", url: `/api/v1/admin/integrations/provider-sync-runs/${run.runId}`, headers });
    assert.equal(runRead.statusCode, 200, runRead.payload);
    assert.equal(runRead.json<{ run: { state: string } }>().run.state, "pending");
    const syncReplay = await app.inject({
      method: "POST", url: `/api/v1/admin/competitions/${first.competitionId}/sync-now`, headers,
      payload: { requestId: syncId },
    });
    assert.equal(syncReplay.json<{ runId: string }>().runId, run.runId);

    // Conflicts: pending rows are listed, CAS-protected and resolved with audit.
    const conflictId = randomUUID();
    await pool.query(
      `INSERT INTO provider_conflicts (id, binding_id, snapshot_id, category, reason_code, candidate_group)
       VALUES ($1, $2, $3, 'goal', 'ambiguous_match', '{"candidates":[1,2]}'::jsonb)`,
      [conflictId, first.bindingId, snapshot.snapshotId],
    );
    const conflicts = await app.inject({
      method: "GET", url: `/api/v1/admin/integrations/provider-conflicts?competitionId=${first.competitionId}`, headers,
    });
    assert.equal(conflicts.statusCode, 200, conflicts.payload);
    const conflictsBody = conflicts.json<{ conflicts: Array<{ id: string; state: string; revision: number }> }>();
    assert.equal(conflictsBody.conflicts.length, 1);
    assert.equal(conflictsBody.conflicts[0]!.state, "pending");

    const staleResolve = await app.inject({
      method: "POST", url: `/api/v1/admin/integrations/provider-conflicts/${conflictId}/resolve`, headers,
      payload: { expectedRevision: 9, resolution: { choice: 1 }, reason: "Scelta", requestId: randomUUID() },
    });
    assert.equal(staleResolve.statusCode, 409, staleResolve.payload);
    const resolved = await app.inject({
      method: "POST", url: `/api/v1/admin/integrations/provider-conflicts/${conflictId}/resolve`, headers,
      payload: { expectedRevision: 0, resolution: { choice: 1 }, reason: "Scelta", requestId: randomUUID() },
    });
    assert.equal(resolved.statusCode, 200, resolved.payload);
    assert.equal(resolved.json<{ conflict: { state: string; revision: number } }>().conflict.state, "resolved");
    const audit = await pool.query("SELECT 1 FROM audit_events WHERE entity_type='provider_conflict' AND entity_id=$1", [conflictId]);
    assert.equal(audit.rowCount, 1);

    // HOLD: a deployment without the offline stub must not acquire anything.
    const heldApp = createApp({
      logger: false, pool, verifyAdminToken,
      providerRegistry: createProviderRegistry([stubAdapter]),
      providerNetworkEnabled: false,
      providerOfflineProviderIds: [],
    });
    await heldApp.ready();
    const heldDiscover = await heldApp.inject({
      method: "POST", url: "/api/v1/admin/integrations/providers/stub-mobile/discover", headers,
      payload: { requestId: randomUUID() },
    });
    assert.equal(heldDiscover.statusCode, 503, heldDiscover.payload);
    assert.equal(heldDiscover.json<{ error: string }>().error, "provider_access_hold");
    // `sync-now` under HOLD is recorded as blocked, never as a fake success,
    // and an archived season does not prevent the manual run.
    const heldSync = await heldApp.inject({
      method: "POST", url: `/api/v1/admin/competitions/${first.competitionId}/sync-now`, headers,
      payload: { requestId: randomUUID() },
    });
    assert.equal(heldSync.statusCode, 202, heldSync.payload);
    assert.equal(heldSync.json<{ state: string }>().state, "blocked");
    const heldRun = heldSync.json<{ runId: string }>();
    const heldRunRead = await heldApp.inject({ method: "GET", url: `/api/v1/admin/integrations/provider-sync-runs/${heldRun.runId}`, headers });
    assert.equal(heldRunRead.json<{ run: { diagnosticsCode: string } }>().run.diagnosticsCode, "provider_access_hold");
    await heldApp.close();

    // Invalid payloads roll back the whole import instead of leaving a draft.
    const invalidSnapshotId = randomUUID();
    await pool.query(
      `INSERT INTO provider_snapshots
        (id, provider_id, scope_ref, acquired_at, valid_acquisition, capabilities_version,
         normalized_payload_digest, normalized_data, status)
       VALUES ($1, 'stub-mobile', 'broken', clock_timestamp(), true, '1', 'digest', '{"competition":{"name":"X","category":"league","isOfficial":true}}'::jsonb, 'available')`,
      [invalidSnapshotId],
    );
    const before = await pool.query<{ count: string }>("SELECT count(*) AS count FROM competitions");
    const invalidImport = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "broken" }, snapshotId: invalidSnapshotId,
        seasonId: season.id, ourParticipantRef: "team-a", confirmedSchedule: true, requestId: randomUUID(),
      },
    });
    assert.equal(invalidImport.statusCode, 422, invalidImport.payload);
    const after = await pool.query<{ count: string }>("SELECT count(*) AS count FROM competitions");
    assert.equal(after.rows[0]!.count, before.rows[0]!.count);

    // A persisted shape can be syntactically correct while the acquisition
    // itself is invalid (coverage/scope anomaly): it must never become a new
    // competition or binding.
    const invalidAcquisitionSnapshotId = randomUUID();
    await pool.query(
      `INSERT INTO provider_snapshots
        (id, provider_id, scope_ref, acquired_at, valid_acquisition, capabilities_version,
         normalized_payload_digest, normalized_data, status)
       VALUES ($1, 'stub-mobile', 'invalid-acquisition', clock_timestamp(), false, '1', 'digest',
         '{"competition":{"name":"X","category":"league","isOfficial":true},"participants":[{"ref":"team-a","displayName":"MIA"},{"ref":"team-b","displayName":"Loro"}],"matches":[]}'::jsonb,
         'available')`,
      [invalidAcquisitionSnapshotId],
    );
    const invalidAcquisitionImport = await app.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "stub-mobile", sourceRef: { ref: "invalid-acquisition" }, snapshotId: invalidAcquisitionSnapshotId,
        seasonId: season.id, ourParticipantRef: "team-a", confirmedSchedule: true, requestId: randomUUID(),
      },
    });
    assert.equal(invalidAcquisitionImport.statusCode, 409, invalidAcquisitionImport.payload);
    assert.equal(invalidAcquisitionImport.json<{ error: string }>().error, "provider_snapshot_invalid");
    const afterInvalidAcquisition = await pool.query<{ count: string }>("SELECT count(*) AS count FROM competitions");
    assert.equal(afterInvalidAcquisition.rows[0]!.count, before.rows[0]!.count,
      "an invalid acquisition cannot partially import a competition or binding");
  } finally {
    await app?.close().catch(() => undefined);
    await pool?.end().catch(() => undefined);
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
  }
});
