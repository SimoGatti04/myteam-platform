import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

/**
 * Small media vertical against a disposable PostgreSQL 16 schema: admin
 * mutation, one current row, public bytes, replacement, deletion and visibility
 * gating. It never targets a shared/non-test database.
 */
test("admin photo upload, replacement and deletion persist exactly one current image", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "media integration requires PostgreSQL 16");

    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const playerId = randomUUID();
    const pollId = randomUUID();
    const candidateId = randomUUID();
    await pool.query(
      `INSERT INTO seasons (id, label, starts_on, ends_on)
       VALUES ($1, 'Media season', '2026-07-01', '2027-06-30')`,
      [seasonId],
    );
    await pool.query(
      `INSERT INTO team_profile (id, name, current_season_id, published_at)
       VALUES (1, 'Media team', $1, now())
       ON CONFLICT (id) DO UPDATE
         SET name = EXCLUDED.name,
             current_season_id = EXCLUDED.current_season_id,
             published_at = EXCLUDED.published_at`,
      [seasonId],
    );
    await pool.query(`INSERT INTO players (id, display_name) VALUES ($1, 'Media player')`, [playerId]);
    await pool.query(
      `INSERT INTO season_roster_memberships
         (id, player_id, season_id, jersey_number, active_from)
       VALUES ($1, $2, $3, 9, '2026-07-01')`,
      [randomUUID(), playerId, seasonId],
    );
    await pool.query(
      `INSERT INTO polls (id, kind, title, status, created_by)
       VALUES ($1, 'generic', 'Media poll', 'open', 'integration-admin')`,
      [pollId],
    );
    await pool.query(
      `INSERT INTO poll_candidates (id, poll_id, player_id, sort_order)
       VALUES ($1, $2, $3, 0)`,
      [candidateId, pollId, playerId],
    );

    app = createApp({
      logger: false,
      pool,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer media-admin") return { subject: "verified-media-admin" };
        throw new DomainError(401, "authentication_required");
      },
    });
    await app.ready();
    const headers = { authorization: "Bearer media-admin" };

    const unauthorized = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/players/${playerId}/photo`,
      payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
    });
    assert.equal(unauthorized.statusCode, 401);

    const unsafe = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/players/${playerId}/photo`,
      headers,
      payload: {
        contentType: "image/png",
        contentBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64"),
      },
    });
    assert.equal(unsafe.statusCode, 415, unsafe.body);
    assert.deepEqual(unsafe.json(), { error: "media_photo_type_not_supported" });

    const upload = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/players/${playerId}/photo`,
      headers,
      payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
    });
    assert.equal(upload.statusCode, 200, upload.body);
    const firstMetadata = upload.json<{ sha256: string; publicPath: string; byteSize: number }>();
    assert.equal(firstMetadata.publicPath, `/api/v1/public/players/${playerId}/photo`);
    assert.equal(upload.body.includes(PNG_BASE64), false);

    const firstBytes = Buffer.from(PNG_BASE64, "base64");
    const stored = await pool.query<{ content_type: string; byte_size: number; sha256: string; bytes: Buffer }>(
      `SELECT content_type, byte_size, sha256, bytes
       FROM current_media_photos
       WHERE resource_type = 'player' AND resource_id = $1`,
      [playerId],
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0]!.content_type, "image/png");
    assert.equal(stored.rows[0]!.byte_size, firstBytes.length);
    assert.deepEqual(stored.rows[0]!.bytes, firstBytes);
    assert.equal(stored.rows[0]!.sha256.trim(), firstMetadata.sha256);

    const truncatedBytes = firstBytes.subarray(0, 30);
    const rejectedReplacement = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/players/${playerId}/photo`,
      headers,
      payload: { contentType: "image/png", contentBase64: truncatedBytes.toString("base64") },
    });
    assert.equal(rejectedReplacement.statusCode, 415, rejectedReplacement.body);
    const afterRejectedReplacement = await pool.query<{ sha256: string; bytes: Buffer }>(
      `SELECT sha256, bytes
       FROM current_media_photos
       WHERE resource_type = 'player' AND resource_id = $1`,
      [playerId],
    );
    assert.equal(afterRejectedReplacement.rows[0]!.sha256.trim(), firstMetadata.sha256);
    assert.deepEqual(afterRejectedReplacement.rows[0]!.bytes, firstBytes);

    const publicPhoto = await app.inject({ method: "GET", url: firstMetadata.publicPath });
    assert.equal(publicPhoto.statusCode, 200, publicPhoto.body);
    assert.equal(publicPhoto.headers["content-type"], "image/png");
    assert.equal(publicPhoto.headers["x-content-type-options"], "nosniff");
    assert.equal(publicPhoto.headers.etag, `"${firstMetadata.sha256}"`);
    assert.deepEqual(publicPhoto.rawPayload, firstBytes);

    const notModified = await app.inject({
      method: "GET",
      url: firstMetadata.publicPath,
      headers: { "if-none-match": `"${firstMetadata.sha256}"` },
    });
    assert.equal(notModified.statusCode, 304);
    assert.equal(notModified.rawPayload.length, 0);

    const replacementBytes = Buffer.concat([firstBytes, Buffer.from([0])]);
    const replacement = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/players/${playerId}/photo`,
      headers,
      payload: { contentType: "image/png", contentBase64: replacementBytes.toString("base64") },
    });
    assert.equal(replacement.statusCode, 200, replacement.body);
    const replacementMetadata = replacement.json<{ sha256: string }>();
    assert.notEqual(replacementMetadata.sha256, firstMetadata.sha256);

    const replacementCount = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM current_media_photos
       WHERE resource_type = 'player' AND resource_id = $1`,
      [playerId],
    );
    assert.equal(replacementCount.rows[0]!.count, "1");
    const afterReplace = await pool.query<{ byte_size: number; bytes: Buffer }>(
      `SELECT byte_size, bytes
       FROM current_media_photos
       WHERE resource_type = 'player' AND resource_id = $1`,
      [playerId],
    );
    assert.equal(afterReplace.rows[0]!.byte_size, replacementBytes.length);
    assert.deepEqual(afterReplace.rows[0]!.bytes, replacementBytes);

    const publicAfterReplace = await app.inject({ method: "GET", url: firstMetadata.publicPath });
    assert.equal(publicAfterReplace.statusCode, 200);
    assert.deepEqual(publicAfterReplace.rawPayload, replacementBytes);
    assert.notDeepEqual(publicAfterReplace.rawPayload, firstBytes);

    const candidateUrl = `/api/v1/admin/polls/${pollId}/candidates/${candidateId}/photo`;
    const candidateUpload = await app.inject({
      method: "PUT",
      url: candidateUrl,
      headers,
      payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
    });
    assert.equal(candidateUpload.statusCode, 200, candidateUpload.body);
    const candidateMetadata = candidateUpload.json<{ publicPath: string }>();
    assert.equal(
      candidateMetadata.publicPath,
      `/api/v1/public/polls/${pollId}/candidates/${candidateId}/photo`,
    );

    const candidatePublic = await app.inject({ method: "GET", url: candidateMetadata.publicPath });
    assert.equal(candidatePublic.statusCode, 200, candidatePublic.body);
    assert.deepEqual(candidatePublic.rawPayload, firstBytes);

    await app.close();
    app = createApp({
      logger: false,
      pool,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer media-admin") return { subject: "verified-media-admin" };
        throw new DomainError(401, "authentication_required");
      },
    });
    await app.ready();
    const playerAfterRestart = await app.inject({ method: "GET", url: firstMetadata.publicPath });
    assert.equal(playerAfterRestart.statusCode, 200, playerAfterRestart.body);
    assert.deepEqual(playerAfterRestart.rawPayload, replacementBytes);
    const candidateAfterRestart = await app.inject({ method: "GET", url: candidateMetadata.publicPath });
    assert.equal(candidateAfterRestart.statusCode, 200, candidateAfterRestart.body);
    assert.deepEqual(candidateAfterRestart.rawPayload, firstBytes);

    const hideCaption = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/visibility",
      headers,
      payload: { scopeType: "team", scopeId: "1", category: "media", fieldName: "caption", mode: "hidden" },
    });
    assert.equal(hideCaption.statusCode, 200, hideCaption.body);
    assert.equal((await app.inject({ method: "GET", url: firstMetadata.publicPath })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: candidateMetadata.publicPath })).statusCode, 200);

    const clearCaption = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/visibility",
      headers,
      payload: { scopeType: "team", scopeId: "1", category: "media", fieldName: "caption" },
    });
    assert.equal(clearCaption.statusCode, 200, clearCaption.body);

    const hideTeamAsset = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/visibility",
      headers,
      payload: { scopeType: "team", scopeId: "1", category: "media", fieldName: "asset", mode: "hidden" },
    });
    assert.equal(hideTeamAsset.statusCode, 200, hideTeamAsset.body);
    assert.equal((await app.inject({ method: "GET", url: firstMetadata.publicPath })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: candidateMetadata.publicPath })).statusCode, 404);

    const clearTeamAsset = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/visibility",
      headers,
      payload: { scopeType: "team", scopeId: "1", category: "media", fieldName: "asset" },
    });
    assert.equal(clearTeamAsset.statusCode, 200, clearTeamAsset.body);

    const hideSeasonAsset = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/visibility",
      headers,
      payload: { scopeType: "season", scopeId: seasonId, category: "media", fieldName: "asset", mode: "hidden" },
    });
    assert.equal(hideSeasonAsset.statusCode, 200, hideSeasonAsset.body);
    assert.equal((await app.inject({ method: "GET", url: firstMetadata.publicPath })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: candidateMetadata.publicPath })).statusCode, 200);

    const clearSeasonAsset = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/visibility",
      headers,
      payload: { scopeType: "season", scopeId: seasonId, category: "media", fieldName: "asset" },
    });
    assert.equal(clearSeasonAsset.statusCode, 200, clearSeasonAsset.body);
    assert.equal((await app.inject({ method: "GET", url: firstMetadata.publicPath })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: candidateMetadata.publicPath })).statusCode, 200);

    await pool.query(`UPDATE polls SET status = 'draft' WHERE id = $1`, [pollId]);
    const hiddenDraftPoll = await app.inject({ method: "GET", url: candidateMetadata.publicPath });
    assert.equal(hiddenDraftPoll.statusCode, 404);
    await pool.query(`UPDATE polls SET status = 'open' WHERE id = $1`, [pollId]);

    await pool.query(`UPDATE team_profile SET published_at = null WHERE id = 1`);
    const hiddenPlayer = await app.inject({ method: "GET", url: firstMetadata.publicPath });
    assert.equal(hiddenPlayer.statusCode, 404);
    const hiddenCandidate = await app.inject({ method: "GET", url: candidateMetadata.publicPath });
    assert.equal(hiddenCandidate.statusCode, 404);
    await pool.query(`UPDATE team_profile SET published_at = now() WHERE id = 1`);

    const deletePlayer = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/players/${playerId}/photo`,
      headers,
    });
    assert.equal(deletePlayer.statusCode, 204, deletePlayer.body);
    const afterDelete = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM current_media_photos
       WHERE resource_type = 'player' AND resource_id = $1`,
      [playerId],
    );
    assert.equal(afterDelete.rows[0]!.count, "0");
    const gone = await app.inject({ method: "GET", url: firstMetadata.publicPath });
    assert.equal(gone.statusCode, 404);
    assert.deepEqual(gone.json(), { error: "media_photo_not_found" });

    const audits = await pool.query<{ operation: string; changes: unknown }>(
      `SELECT operation, changes
       FROM audit_events
       WHERE entity_type = 'player' AND entity_id = $1
       ORDER BY recorded_at, id`,
      [playerId],
    );
    assert.deepEqual(
      audits.rows.map((row) => row.operation),
      ["photo_replace", "photo_replace", "photo_delete"],
    );
    assert.equal(JSON.stringify(audits.rows).includes(PNG_BASE64), false);
    assert.equal(JSON.stringify(audits.rows).includes("bytes"), false);

    const candidateDelete = await app.inject({
      method: "DELETE",
      url: candidateUrl,
      headers,
    });
    assert.equal(candidateDelete.statusCode, 204);

    const missingPlayer = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/players/${randomUUID()}/photo`,
      headers,
      payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
    });
    assert.equal(missingPlayer.statusCode, 404);
    assert.deepEqual(missingPlayer.json(), { error: "player_not_found" });

    const wrongPoll = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/polls/${randomUUID()}/candidates/${candidateId}/photo`,
      headers,
      payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
    });
    assert.equal(wrongPoll.statusCode, 404);
    assert.deepEqual(wrongPoll.json(), { error: "poll_candidate_not_found" });

    assert.deepEqual(await applyMigrations(pool), []);
  } finally {
    if (app) await app.close();
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
