import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import type { MediaPhotoMetadata, MediaPhotoUploadRequest } from "@myteam/contracts";
import type { AdminActor } from "../../src/platform/auth.js";
import { registerHttpErrorHandlers } from "../../src/http/error-handlers.js";
import { DomainError } from "../../src/platform/errors.js";
import {
  validateMediaPhotoUpload,
  type CurrentMediaPhoto,
  type MediaPhotoService,
} from "../../src/platform/media-photos.js";
import { registerMediaPhotoRoutes } from "../../src/platform/media-photo-routes.js";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

class InMemoryMediaPhotoService implements MediaPhotoService {
  readonly playerPhotos = new Map<string, CurrentMediaPhoto>();
  readonly candidatePhotos = new Map<string, CurrentMediaPhoto>();
  readonly actors: string[] = [];

  private async photo(upload: MediaPhotoUploadRequest): Promise<CurrentMediaPhoto> {
    const normalized = await validateMediaPhotoUpload(upload);
    return {
      contentType: normalized.contentType,
      bytes: normalized.bytes,
      byteSize: normalized.byteSize,
      sha256: normalized.sha256,
      updatedAt: new Date("2026-11-19T12:00:00.000Z"),
    };
  }

  private metadata(
    resourceType: "player" | "poll_candidate",
    resourceId: string,
    photo: CurrentMediaPhoto,
    publicPath: string,
  ): MediaPhotoMetadata {
    return {
      resourceType,
      resourceId,
      contentType: photo.contentType,
      byteSize: photo.byteSize,
      sha256: photo.sha256,
      updatedAt: photo.updatedAt.toISOString(),
      publicPath,
    };
  }

  async replacePlayerPhoto(
    playerId: string,
    upload: MediaPhotoUploadRequest,
    actor: AdminActor,
  ): Promise<MediaPhotoMetadata> {
    this.actors.push(actor.subject);
    const photo = await this.photo(upload);
    this.playerPhotos.set(playerId, photo);
    return this.metadata("player", playerId, photo, `/api/v1/public/players/${playerId}/photo`);
  }

  async deletePlayerPhoto(playerId: string): Promise<void> {
    if (!this.playerPhotos.delete(playerId)) throw new DomainError(404, "media_photo_not_found");
  }

  async getPublicPlayerPhoto(playerId: string): Promise<CurrentMediaPhoto | null> {
    return this.playerPhotos.get(playerId) ?? null;
  }

  async replacePollCandidatePhoto(
    pollId: string,
    candidateId: string,
    upload: MediaPhotoUploadRequest,
    actor: AdminActor,
  ): Promise<MediaPhotoMetadata> {
    this.actors.push(actor.subject);
    const photo = await this.photo(upload);
    this.candidatePhotos.set(candidateId, photo);
    return this.metadata(
      "poll_candidate",
      candidateId,
      photo,
      `/api/v1/public/polls/${pollId}/candidates/${candidateId}/photo`,
    );
  }

  async deletePollCandidatePhoto(pollId: string, candidateId: string): Promise<void> {
    if (!this.candidatePhotos.delete(candidateId)) throw new DomainError(404, "media_photo_not_found");
  }

  async getPublicPollCandidatePhoto(
    _pollId: string,
    candidateId: string,
  ): Promise<CurrentMediaPhoto | null> {
    return this.candidatePhotos.get(candidateId) ?? null;
  }
}

async function buildApp(service: MediaPhotoService, verifyAdminToken: Parameters<typeof registerMediaPhotoRoutes>[2]) {
  const app = Fastify({ logger: false });
  registerHttpErrorHandlers(app);
  registerMediaPhotoRoutes(app, service, verifyAdminToken);
  await app.ready();
  return app;
}

const verifyAdminToken = async (authorization: string | undefined) => {
  if (authorization === "Bearer media-admin") return { subject: "verified-media-admin" };
  if (authorization === "Bearer forbidden") throw new DomainError(403, "admin_permission_required");
  throw new DomainError(401, "authentication_required");
};

test("media routes require configured D2 auth for writes", async (t) => {
  const playerId = randomUUID();
  const noVerifier = await buildApp(new InMemoryMediaPhotoService(), undefined);
  t.after(() => noVerifier.close());
  const unavailable = await noVerifier.inject({
    method: "PUT",
    url: `/api/v1/admin/players/${playerId}/photo`,
    payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
  });
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { error: "admin_auth_not_configured" });

  const app = await buildApp(new InMemoryMediaPhotoService(), verifyAdminToken);
  t.after(() => app.close());
  const missing = await app.inject({
    method: "PUT",
    url: `/api/v1/admin/players/${playerId}/photo`,
    payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
  });
  assert.equal(missing.statusCode, 401);

  const forbidden = await app.inject({
    method: "PUT",
    url: `/api/v1/admin/players/${playerId}/photo`,
    headers: { authorization: "Bearer forbidden" },
    payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
  });
  assert.equal(forbidden.statusCode, 403);
  assert.deepEqual(forbidden.json(), { error: "admin_permission_required" });
});

test("admin upload, replace and delete are reflected by public raw-image GET", async (t) => {
  const service = new InMemoryMediaPhotoService();
  const app = await buildApp(service, verifyAdminToken);
  t.after(() => app.close());
  const playerId = randomUUID();
  const headers = { authorization: "Bearer media-admin" };

  const upload = await app.inject({
    method: "PUT",
    url: `/api/v1/admin/players/${playerId}/photo`,
    headers,
    payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
  });
  assert.equal(upload.statusCode, 200, upload.body);
  const metadata = upload.json<MediaPhotoMetadata>();
  assert.equal(metadata.resourceType, "player");
  assert.equal(metadata.resourceId, playerId);
  assert.equal(metadata.publicPath, `/api/v1/public/players/${playerId}/photo`);
  assert.equal(upload.body.includes(PNG_BASE64), false);
  assert.deepEqual(service.actors, ["verified-media-admin"]);

  const first = await app.inject({ method: "GET", url: metadata.publicPath });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.headers["content-type"], "image/png");
  assert.equal(first.headers["x-content-type-options"], "nosniff");
  assert.equal(first.headers.etag, `"${metadata.sha256}"`);
  assert.deepEqual(first.rawPayload, Buffer.from(PNG_BASE64, "base64"));

  const notModified = await app.inject({
    method: "GET",
    url: metadata.publicPath,
    headers: { "if-none-match": `"${metadata.sha256}"` },
  });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.rawPayload.length, 0);

  const replacementBytes = Buffer.concat([Buffer.from(PNG_BASE64, "base64"), Buffer.from([0])]);
  const replace = await app.inject({
    method: "PUT",
    url: `/api/v1/admin/players/${playerId}/photo`,
    headers,
    payload: { contentType: "image/png", contentBase64: replacementBytes.toString("base64") },
  });
  assert.equal(replace.statusCode, 200, replace.body);
  const replacedMetadata = replace.json<MediaPhotoMetadata>();
  assert.notEqual(replacedMetadata.sha256, metadata.sha256);

  const second = await app.inject({ method: "GET", url: metadata.publicPath });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.rawPayload, replacementBytes);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/api/v1/admin/players/${playerId}/photo`,
    headers,
  });
  assert.equal(deleted.statusCode, 204);
  assert.equal(deleted.rawPayload.length, 0);

  const gone = await app.inject({ method: "GET", url: metadata.publicPath });
  assert.equal(gone.statusCode, 404);
  assert.deepEqual(gone.json(), { error: "media_photo_not_found" });
});

test("poll candidate photo uses the same bounded lifecycle and rejects unknown fields", async (t) => {
  const service = new InMemoryMediaPhotoService();
  const app = await buildApp(service, verifyAdminToken);
  t.after(() => app.close());
  const pollId = randomUUID();
  const candidateId = randomUUID();
  const headers = { authorization: "Bearer media-admin" };
  const url = `/api/v1/admin/polls/${pollId}/candidates/${candidateId}/photo`;

  const unknownField = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: { contentType: "image/png", contentBase64: PNG_BASE64, actorSubject: "forged-admin" },
  });
  assert.equal(unknownField.statusCode, 400);
  assert.deepEqual(unknownField.json(), { error: "request_validation_failed" });

  const upload = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: { contentType: "image/png", contentBase64: PNG_BASE64 },
  });
  assert.equal(upload.statusCode, 200, upload.body);
  const metadata = upload.json<MediaPhotoMetadata>();
  assert.equal(metadata.publicPath, `/api/v1/public/polls/${pollId}/candidates/${candidateId}/photo`);

  const publicPhoto = await app.inject({ method: "GET", url: metadata.publicPath });
  assert.equal(publicPhoto.statusCode, 200);
  assert.deepEqual(publicPhoto.rawPayload, Buffer.from(PNG_BASE64, "base64"));
});
