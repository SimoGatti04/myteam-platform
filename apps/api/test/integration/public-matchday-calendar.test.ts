import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createProviderRegistry, type ProviderAdapter } from "@myteam/integrations";
import type { PublicMatchDto } from "@myteam/contracts";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { applyProviderSnapshot } from "../../src/platform/providers/provider-apply.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("public calendar imports, corrects and reads an attested matchday pair", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `public_matchday_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);

    let normalizedData: Record<string, unknown> = {};
    const adapter: ProviderAdapter = {
      id: "stub-mobile",
      capabilities: () => ({ discoveryKinds: ["committee"], categories: ["league"], attributes: ["calendar"] }),
      discover: async () => ({ providerId: "stub-mobile", items: [], stale: false, diagnostics: [] }),
      snapshot: async () => ({
        providerId: "stub-mobile",
        externalReferences: ["group-1"],
        acquiredAt: new Date().toISOString(),
        status: "available",
        diagnostics: [],
        validAcquisition: true,
        officiality: "confirmed",
        categories: ["league"],
        attributes: ["calendar"],
        normalizedData,
      }),
    };
    const registry = createProviderRegistry([adapter]);
    app = createApp({
      logger: false,
      pool,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer matchday-admin") return { subject: "matchday-admin" };
        throw new Error("invalid_access_token");
      },
      providerRegistry: registry,
      providerOfflineProviderIds: ["stub-mobile"],
    });
    await app.ready();
    const headers = { authorization: "Bearer matchday-admin" };

    const season = await app.inject({
      method: "POST",
      url: "/api/v1/admin/seasons",
      headers,
      payload: { label: "2026/2027", startsOn: "2026-08-01", endsOn: "2027-07-31" },
    });
    assert.equal(season.statusCode, 201, season.payload);
    const seasonId = season.json<{ id: string }>().id;

    const fixture = {
      competition: { name: "Calendario Pubblico", category: "league", isOfficial: true },
      participants: [
        { ref: "team-a", displayName: "MAPI" },
        { ref: "team-b", displayName: "Avversaria" },
      ],
      matches: [
        {
          ref: "first-leg", homeRef: "team-a", awayRef: "team-b",
          matchdayPhase: "andata", matchdayNumber: 1,
          scheduledDate: "2026-10-04", scheduledTime: "18:00", status: "scheduled",
        },
        {
          ref: "return-leg", homeRef: "team-b", awayRef: "team-a",
          matchdayPhase: "ritorno", matchdayNumber: 1,
          scheduledDate: "2026-10-11", scheduledTime: "20:30", status: "scheduled",
        },
        {
          ref: "undated", homeRef: "team-a", awayRef: "team-b",
          scheduledDate: "2026-10-18", scheduledTime: "15:00", status: "scheduled",
        },
      ],
      officiality: { byMatch: { "first-leg": "confirmed", "return-leg": "confirmed", undated: "confirmed" } },
    };
    normalizedData = fixture;
    const createSnapshot = async (): Promise<string> => {
      const response = await app!.inject({
        method: "POST",
        url: "/api/v1/admin/integrations/providers/stub-mobile/snapshots",
        headers,
        payload: { scopeRef: "group-1", requestId: randomUUID() },
      });
      assert.equal(response.statusCode, 201, response.payload);
      return response.json<{ snapshotId: string }>().snapshotId;
    };

    const imported = await app.inject({
      method: "POST",
      url: "/api/v1/admin/competitions/import",
      headers,
      payload: {
        providerId: "stub-mobile",
        sourceRef: { ref: "group-1" },
        snapshotId: await createSnapshot(),
        seasonId,
        ourParticipantRef: "team-a",
        confirmedSchedule: true,
        requestId: randomUUID(),
      },
    });
    assert.equal(imported.statusCode, 201, imported.payload);
    const importedBody = imported.json<{ competitionId: string; bindingId: string; matchIds: string[] }>();
    const [firstLegId, returnLegId, undatedId] = importedBody.matchIds as [string, string, string];

    const importedRows = await pool.query<{
      id: string; matchday_phase: string | null; matchday_number: number | null;
    }>("SELECT id, matchday_phase, matchday_number FROM matches ORDER BY id");
    const importedById = new Map(importedRows.rows.map((row) => [row.id, row]));
    assert.deepEqual(importedById.get(firstLegId), {
      id: firstLegId, matchday_phase: "andata", matchday_number: 1,
    });
    assert.deepEqual(importedById.get(returnLegId), {
      id: returnLegId, matchday_phase: "ritorno", matchday_number: 1,
    });
    assert.deepEqual(importedById.get(undatedId), {
      id: undatedId, matchday_phase: null, matchday_number: null,
    });

    normalizedData = {
      ...fixture,
      facts: [
        { matchRef: "first-leg", matchdayPhase: "ritorno", matchdayNumber: 2 },
        { matchRef: "undated", matchdayPhase: "andata", matchdayNumber: 2 },
      ],
    };
    const correctionSnapshot = await createSnapshot();
    const corrected = await applyProviderSnapshot(pool, {
      bindingId: importedBody.bindingId,
      competitionId: importedBody.competitionId,
      snapshotId: correctionSnapshot,
      providerId: "stub-mobile",
      actorSubject: "matchday-admin",
    });
    assert.deepEqual(corrected, { appliedMatches: 2, conflicts: 0, skipped: 0 });

    await pool.query("UPDATE matches SET matchday_phase='andata', matchday_number=3 WHERE id=$1", [firstLegId]);
    await pool.query(
      `INSERT INTO csi_field_authority
        (entity_type, entity_id, field_name, source_kind, source_reference, observed_at, is_admin_override)
       VALUES ('match',$1,'matchday','admin_correction','manual-matchday-correction',now(),true)
       ON CONFLICT (entity_type,entity_id,field_name) DO UPDATE
         SET source_kind='admin_correction', source_reference=EXCLUDED.source_reference,
             observed_at=EXCLUDED.observed_at, is_admin_override=true, snapshot_id=NULL, updated_at=now()`,
      [firstLegId],
    );
    normalizedData = {
      ...fixture,
      facts: [
        { matchRef: "first-leg", matchdayPhase: "ritorno", matchdayNumber: 9 },
        { matchRef: "undated", matchdayPhase: "andata", matchdayNumber: 4 },
      ],
    };
    const protectedSnapshot = await createSnapshot();
    const protectedOutcome = await applyProviderSnapshot(pool, {
      bindingId: importedBody.bindingId,
      competitionId: importedBody.competitionId,
      snapshotId: protectedSnapshot,
      providerId: "stub-mobile",
      actorSubject: "matchday-admin",
    });
    assert.equal(protectedOutcome.appliedMatches, 1);
    assert.equal(protectedOutcome.conflicts, 1);
    const conflict = await pool.query<{ reason_code: string }>(
      "SELECT reason_code FROM provider_conflicts WHERE category='matchday' AND match_id=$1",
      [firstLegId],
    );
    assert.deepEqual(conflict.rows.map((row) => row.reason_code), ["admin_override_protected"]);

    await pool.query(
      "INSERT INTO team_profile (id,name,current_season_id,published_at) VALUES (1,'MAPI',$1,now())",
      [seasonId],
    );
    const publicResponse = await app.inject({ method: "GET", url: "/api/v1/public/matches" });
    assert.equal(publicResponse.statusCode, 200, publicResponse.payload);
    const publicMatches = publicResponse.json<{ scheduled: PublicMatchDto[]; toBeScheduled: PublicMatchDto[] }>();
    const publicById = new Map([...publicMatches.scheduled, ...publicMatches.toBeScheduled].map((match) => [match.id, match]));
    assert.equal(publicById.get(firstLegId)?.matchdayPhase, "andata");
    assert.equal(publicById.get(firstLegId)?.matchdayNumber, 3);
    assert.equal(publicById.get(returnLegId)?.matchdayPhase, "ritorno");
    assert.equal(publicById.get(returnLegId)?.matchdayNumber, 1);
    assert.equal(publicById.get(undatedId)?.matchdayPhase, "andata");
    assert.equal(publicById.get(undatedId)?.matchdayNumber, 4);

    await assert.rejects(
      pool.query("UPDATE matches SET matchday_number=NULL WHERE id=$1", [undatedId]),
      (error: unknown) => (error as { code?: string }).code === "23514",
    );
    await assert.rejects(
      pool.query("UPDATE matches SET matchday_phase='girone' WHERE id=$1", [undatedId]),
      (error: unknown) => (error as { code?: string }).code === "23514",
    );
    await assert.rejects(
      pool.query("UPDATE matches SET matchday_number=0 WHERE id=$1", [undatedId]),
      (error: unknown) => (error as { code?: string }).code === "23514",
    );

    const competitionsBefore = await pool.query<{ count: string }>("SELECT count(*)::text FROM competitions");
    normalizedData = {
      ...fixture,
      competition: { name: "Import non valido", category: "league", isOfficial: true },
      matches: [{ ref: "invalid", homeRef: "team-a", awayRef: "team-b", matchdayPhase: "andata" }],
    };
    const invalidSnapshot = await createSnapshot();
    const invalidImport = await app.inject({
      method: "POST",
      url: "/api/v1/admin/competitions/import",
      headers,
      payload: {
        providerId: "stub-mobile",
        sourceRef: { ref: "group-1" },
        snapshotId: invalidSnapshot,
        seasonId,
        ourParticipantRef: "team-a",
        confirmedSchedule: true,
        requestId: randomUUID(),
      },
    });
    assert.equal(invalidImport.statusCode, 422, invalidImport.payload);
    const competitionsAfter = await pool.query<{ count: string }>("SELECT count(*)::text FROM competitions");
    assert.equal(competitionsAfter.rows[0]!.count, competitionsBefore.rows[0]!.count);
  } finally {
    if (app) await app.close();
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
