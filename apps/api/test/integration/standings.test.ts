import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";
import { getPublishedStandings, publishStandings, saveStandings } from "../../src/platform/standings.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

test("persistent standing revisions are additive, hidden until publish, and stale writes conflict", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));
  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  try {
    const applied = await applyMigrations(pool);
    assert.deepEqual(applied, expectedMigrationNames());
    const seasonId = randomUUID(), competitionId = randomUUID(), opponentId = randomUUID();
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES ($1,'2026-27','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO team_profile(id,name) VALUES (1,'MyTeam')");
    await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES ($1,'League','league',true)", [competitionId]);
    await pool.query("INSERT INTO opponents(id,name) VALUES ($1,'Rivals')", [opponentId]);
    const actor = { subject: "admin:test" };
    const input = { expectedRevision: 0, sourceReference: "manual provenance (not a URL; internal admin note: QA override)", observedAt: "2026-10-31T12:00:00Z", classification: "official" as const,
      rows: [
        { isOurTeam: true, opponentId: null, rank: 1, points: 3, played: 1, wins: 1, draws: 0, losses: 0, goalsFor: 2, goalsAgainst: 0 },
        { isOurTeam: false, opponentId, rank: 2, points: 0, played: 1, wins: 0, draws: 0, losses: 1, goalsFor: 0, goalsAgainst: 2 },
      ] };
    await assert.rejects(() => saveStandings(pool, actor, seasonId, competitionId, { ...input, rows: [{ ...input.rows[0]!, played: 5 }] }),
      (error) => error instanceof DomainError && error.code === "standing_results_inconsistent");
    const draft = await saveStandings(pool, actor, seasonId, competitionId, input);
    assert.equal(draft?.revision, 1);
    assert.equal(await getPublishedStandings(pool, seasonId, competitionId), null);
    const published = await publishStandings(pool, actor, seasonId, competitionId, 1);
    assert.equal(published?.publishedAt === null, false);
    const app = createApp({ pool, logger: false, verifyAdminToken: async (authorization) => {
      if (authorization !== "Bearer qa-admin") throw new DomainError(401, "authentication_required");
      return actor;
    } });
    try {
      const unpublished = await app.inject({ method: "GET", url: `/public/v1/seasons/${seasonId}/competitions/${competitionId}/standings` });
      assert.equal(unpublished.statusCode, 404);
      await pool.query("UPDATE team_profile SET published_at=now() WHERE id=1");
      const publicSnapshot = await getPublishedStandings(pool, seasonId, competitionId);
    assert.equal(publicSnapshot?.classification, "official");
    assert.equal(publicSnapshot?.rows.length, 2);
    assert.equal(publicSnapshot?.publishedAt !== null, true);
    assert.equal("sourceReference" in (publicSnapshot ?? {}), false);
    assert.equal("observedAt" in (publicSnapshot ?? {}), false);
      const publicResponse = await app.inject({ method: "GET", url: `/public/v1/seasons/${seasonId}/competitions/${competitionId}/standings` });
      assert.equal(publicResponse.statusCode, 200);
      const publicBody = publicResponse.json<{ standing: Record<string, unknown> }>().standing;
      assert.deepEqual(Object.keys(publicBody).sort(), ["classification", "competitionId", "publishedAt", "rows", "seasonId"]);
      assert.equal(JSON.stringify(publicBody).includes(input.sourceReference), false);
      const adminResponse = await app.inject({ method: "GET", url: `/admin/v1/seasons/${seasonId}/competitions/${competitionId}/standings`, headers: { authorization: "Bearer qa-admin" } });
      assert.equal(adminResponse.statusCode, 200);
      const adminStanding = adminResponse.json<{ standing: { sourceReference: string; observedAt: string } }>().standing;
      assert.equal(adminStanding.sourceReference, input.sourceReference);
      assert.equal(new Date(adminStanding.observedAt).toISOString(), new Date(input.observedAt).toISOString());
    } finally { await app.close(); }

    const revision2 = await saveStandings(pool, actor, seasonId, competitionId, { ...input, expectedRevision: 1, rows: input.rows.map((r) => ({ ...r, points: r.points + 1 })) });
    assert.equal(revision2?.revision, 2);
    assert.equal((await getPublishedStandings(pool, seasonId, competitionId))?.rows[0]?.points, 3, "draft revision must not alter public snapshot");
    await assert.rejects(() => saveStandings(pool, actor, seasonId, competitionId, input),
      (error) => error instanceof DomainError && error.code === "standing_revision_conflict");
    await assert.rejects(() => publishStandings(pool, actor, seasonId, competitionId, 1),
      (error) => error instanceof DomainError && error.code === "standing_revision_not_publishable");
    await publishStandings(pool, actor, seasonId, competitionId, 2);
    assert.equal((await getPublishedStandings(pool, seasonId, competitionId))?.rows[0]?.points, 4);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE entity_type='competition_standing'")).rows[0]?.n, 4);
  } finally {
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
