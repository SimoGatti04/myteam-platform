import { createHash } from "node:crypto";
import type { Pool, QueryResultRow } from "pg";
import sharp from "sharp";
import {
  MAX_MEDIA_PHOTO_BYTES,
  type MediaPhotoContentType,
  type MediaPhotoMetadata,
  type MediaPhotoUploadRequest,
} from "@myteam/contracts";
import type { AdminActor } from "./auth.js";
import { DomainError } from "./errors.js";
import { appendAudit, inTransaction, type AuditChanges } from "./service.js";

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_MEDIA_PHOTO_PIXELS = 16_000_000;
const MAX_MEDIA_PHOTO_SIDE = 4096;

export interface CurrentMediaPhoto {
  contentType: MediaPhotoContentType;
  bytes: Buffer;
  byteSize: number;
  sha256: string;
  updatedAt: Date;
}

export interface NormalizedMediaPhoto {
  contentType: MediaPhotoContentType;
  bytes: Buffer;
  byteSize: number;
  sha256: string;
}

/**
 * Small, explicit use-case seam for the two resources approved in this slice.
 * Implementations persist one current photo per resource and own public
 * visibility checks.
 */
export interface MediaPhotoService {
  replacePlayerPhoto(
    playerId: string,
    upload: MediaPhotoUploadRequest,
    actor: AdminActor,
  ): Promise<MediaPhotoMetadata>;
  deletePlayerPhoto(playerId: string, actor: AdminActor): Promise<void>;
  getPublicPlayerPhoto(playerId: string): Promise<CurrentMediaPhoto | null>;
  replacePollCandidatePhoto(
    pollId: string,
    candidateId: string,
    upload: MediaPhotoUploadRequest,
    actor: AdminActor,
  ): Promise<MediaPhotoMetadata>;
  deletePollCandidatePhoto(
    pollId: string,
    candidateId: string,
    actor: AdminActor,
  ): Promise<void>;
  getPublicPollCandidatePhoto(
    pollId: string,
    candidateId: string,
  ): Promise<CurrentMediaPhoto | null>;
}

interface MediaPhotoRow extends QueryResultRow {
  content_type: MediaPhotoContentType;
  bytes: Buffer;
  byte_size: number;
  sha256: string;
  updated_at: Date | string;
}

interface DeletedMediaPhotoRow extends QueryResultRow {
  content_type: MediaPhotoContentType;
  byte_size: number;
  sha256: string;
}

function isPng(bytes: Buffer): boolean {
  return (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.subarray(12, 16).toString("ascii") === "IHDR" &&
    bytes.readUInt32BE(16) > 0 &&
    bytes.readUInt32BE(20) > 0
  );
}

function isJpeg(bytes: Buffer): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  );
}

function isWebp(bytes: Buffer): boolean {
  return (
    bytes.length >= 16 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(bytes.subarray(12, 16).toString("ascii"))
  );
}

export function sniffMediaPhotoContentType(bytes: Buffer): MediaPhotoContentType | null {
  if (isPng(bytes)) return "image/png";
  if (isJpeg(bytes)) return "image/jpeg";
  if (isWebp(bytes)) return "image/webp";
  return null;
}

/**
 * Accepts only canonical base64 for compact raster images. SVG/XML/HTML,
 * executables and every other format fail closed because the detected bytes
 * must match one of the approved browser-safe raster signatures.
 */
export async function validateMediaPhotoUpload(input: MediaPhotoUploadRequest): Promise<NormalizedMediaPhoto> {
  if (
    input.contentBase64.length === 0 ||
    input.contentBase64.length % 4 !== 0 ||
    !BASE64_PATTERN.test(input.contentBase64)
  ) {
    throw new DomainError(400, "media_photo_invalid_base64");
  }

  const bytes = Buffer.from(input.contentBase64, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== input.contentBase64) {
    throw new DomainError(400, "media_photo_invalid_base64");
  }
  if (bytes.length > MAX_MEDIA_PHOTO_BYTES) {
    throw new DomainError(413, "media_photo_too_large");
  }

  const detectedType = sniffMediaPhotoContentType(bytes);
  if (detectedType === null) {
    throw new DomainError(415, "media_photo_type_not_supported");
  }
  if (detectedType !== input.contentType) {
    throw new DomainError(415, "media_photo_content_type_mismatch");
  }

  try {
    const image = await sharp(bytes, {
      failOn: "warning",
      limitInputPixels: MAX_MEDIA_PHOTO_PIXELS,
      sequentialRead: true,
    }).metadata();
    if (
      image.format !== detectedType.slice("image/".length) ||
      image.width === undefined ||
      image.height === undefined ||
      image.width > MAX_MEDIA_PHOTO_SIDE ||
      image.height > MAX_MEDIA_PHOTO_SIDE ||
      image.width * image.height > MAX_MEDIA_PHOTO_PIXELS
    ) {
      throw new Error("unsupported image dimensions or format");
    }

    // Force a complete decode before accepting bytes, not just a header sniff.
    await sharp(bytes, {
      failOn: "warning",
      limitInputPixels: MAX_MEDIA_PHOTO_PIXELS,
      sequentialRead: true,
    }).raw().toBuffer();
  } catch {
    throw new DomainError(415, "media_photo_type_not_supported");
  }

  return {
    contentType: detectedType,
    bytes,
    byteSize: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function toIsoDateTime(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function playerPublicPath(playerId: string): string {
  return `/api/v1/public/players/${playerId}/photo`;
}

function pollCandidatePublicPath(pollId: string, candidateId: string): string {
  return `/api/v1/public/polls/${pollId}/candidates/${candidateId}/photo`;
}

function metadata(
  resourceType: "player" | "poll_candidate",
  resourceId: string,
  row: MediaPhotoRow,
  publicPath: string,
): MediaPhotoMetadata {
  return {
    resourceType,
    resourceId,
    contentType: row.content_type,
    byteSize: row.byte_size,
    sha256: row.sha256.trim(),
    updatedAt: toIsoDateTime(row.updated_at),
    publicPath,
  };
}

function currentPhoto(row: MediaPhotoRow): CurrentMediaPhoto {
  return {
    contentType: row.content_type,
    bytes: row.bytes,
    byteSize: row.byte_size,
    sha256: row.sha256.trim(),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
  };
}

function replaceChanges(
  before: Pick<MediaPhotoRow, "content_type" | "byte_size" | "sha256"> | undefined,
  after: NormalizedMediaPhoto,
): AuditChanges {
  return {
    contentType: { before: before?.content_type ?? null, after: after.contentType },
    byteSize: { before: before?.byte_size ?? null, after: after.byteSize },
    sha256: { before: before?.sha256.trim() ?? null, after: after.sha256 },
  };
}

function deleteChanges(
  before: Pick<DeletedMediaPhotoRow, "content_type" | "byte_size" | "sha256">,
): AuditChanges {
  return {
    contentType: { before: before.content_type, after: null },
    byteSize: { before: before.byte_size, after: null },
    sha256: { before: before.sha256.trim(), after: null },
  };
}

export class PostgresMediaPhotoService implements MediaPhotoService {
  constructor(private readonly pool: Pool) {}

  async replacePlayerPhoto(
    playerId: string,
    upload: MediaPhotoUploadRequest,
    actor: AdminActor,
  ): Promise<MediaPhotoMetadata> {
    const photo = await validateMediaPhotoUpload(upload);
    return inTransaction(this.pool, async (client) => {
      const player = await client.query("SELECT 1 FROM players WHERE id = $1 FOR KEY SHARE", [playerId]);
      if (player.rowCount === 0) throw new DomainError(404, "player_not_found");

      const previous = (
        await client.query<MediaPhotoRow>(
          `SELECT content_type, bytes, byte_size, sha256, updated_at
           FROM current_media_photos
           WHERE resource_type = 'player' AND resource_id = $1
           FOR UPDATE`,
          [playerId],
        )
      ).rows[0];

      const row = (
        await client.query<MediaPhotoRow>(
          `INSERT INTO current_media_photos
             (resource_type, resource_id, content_type, bytes, byte_size, sha256, updated_by)
           VALUES ('player', $1, $2, $3, $4, $5, $6)
           ON CONFLICT (resource_type, resource_id) DO UPDATE
             SET content_type = EXCLUDED.content_type,
                 bytes = EXCLUDED.bytes,
                 byte_size = EXCLUDED.byte_size,
                 sha256 = EXCLUDED.sha256,
                 updated_at = now(),
                 updated_by = EXCLUDED.updated_by
           RETURNING content_type, bytes, byte_size, sha256, updated_at`,
          [playerId, photo.contentType, photo.bytes, photo.byteSize, photo.sha256, actor.subject],
        )
      ).rows[0]!;

      await appendAudit(
        client,
        actor,
        "player",
        playerId,
        "photo_replace",
        replaceChanges(previous, photo),
      );
      return metadata("player", playerId, row, playerPublicPath(playerId));
    });
  }

  async deletePlayerPhoto(playerId: string, actor: AdminActor): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      const deleted = (
        await client.query<DeletedMediaPhotoRow>(
          `DELETE FROM current_media_photos
           WHERE resource_type = 'player' AND resource_id = $1
           RETURNING content_type, byte_size, sha256`,
          [playerId],
        )
      ).rows[0];
      if (!deleted) throw new DomainError(404, "media_photo_not_found");

      await appendAudit(client, actor, "player", playerId, "photo_delete", deleteChanges(deleted));
    });
  }

  async getPublicPlayerPhoto(playerId: string): Promise<CurrentMediaPhoto | null> {
    const row = (
      await this.pool.query<MediaPhotoRow>(
        `SELECT m.content_type, m.bytes, m.byte_size, m.sha256, m.updated_at
         FROM current_media_photos m
         JOIN team_profile t
           ON t.id = 1
          AND t.published_at IS NOT NULL
          AND t.current_season_id IS NOT NULL
         JOIN players p ON p.id = m.resource_id
         WHERE m.resource_type = 'player'
           AND m.resource_id = $1
           AND EXISTS (
             SELECT 1
             FROM season_roster_memberships rm
             WHERE rm.player_id = p.id
               AND rm.season_id = t.current_season_id
               AND rm.archived_at IS NULL
               AND rm.active_from <= CURRENT_DATE
               AND (rm.active_until IS NULL OR rm.active_until >= CURRENT_DATE)
           )
           AND NOT EXISTS (
             SELECT 1
             FROM visibility_overrides v
             WHERE v.category = 'media'
               AND v.mode = 'hidden'
               AND v.subject_id IS NULL
               AND (v.field_name IS NULL OR v.field_name = 'asset')
               AND (
                 (v.scope_type = 'team' AND v.scope_id = '1')
                 OR (v.scope_type = 'season' AND v.scope_id = t.current_season_id::text)
               )
           )
         LIMIT 1`,
        [playerId],
      )
    ).rows[0];
    return row ? currentPhoto(row) : null;
  }

  async replacePollCandidatePhoto(
    pollId: string,
    candidateId: string,
    upload: MediaPhotoUploadRequest,
    actor: AdminActor,
  ): Promise<MediaPhotoMetadata> {
    const photo = await validateMediaPhotoUpload(upload);
    return inTransaction(this.pool, async (client) => {
      const candidate = await client.query(
        `SELECT 1
         FROM poll_candidates
         WHERE poll_id = $1 AND id = $2
         FOR KEY SHARE`,
        [pollId, candidateId],
      );
      if (candidate.rowCount === 0) throw new DomainError(404, "poll_candidate_not_found");

      const previous = (
        await client.query<MediaPhotoRow>(
          `SELECT content_type, bytes, byte_size, sha256, updated_at
           FROM current_media_photos
           WHERE resource_type = 'poll_candidate' AND resource_id = $1
           FOR UPDATE`,
          [candidateId],
        )
      ).rows[0];

      const row = (
        await client.query<MediaPhotoRow>(
          `INSERT INTO current_media_photos
             (resource_type, resource_id, content_type, bytes, byte_size, sha256, updated_by)
           VALUES ('poll_candidate', $1, $2, $3, $4, $5, $6)
           ON CONFLICT (resource_type, resource_id) DO UPDATE
             SET content_type = EXCLUDED.content_type,
                 bytes = EXCLUDED.bytes,
                 byte_size = EXCLUDED.byte_size,
                 sha256 = EXCLUDED.sha256,
                 updated_at = now(),
                 updated_by = EXCLUDED.updated_by
           RETURNING content_type, bytes, byte_size, sha256, updated_at`,
          [candidateId, photo.contentType, photo.bytes, photo.byteSize, photo.sha256, actor.subject],
        )
      ).rows[0]!;

      await appendAudit(
        client,
        actor,
        "poll_candidate",
        candidateId,
        "photo_replace",
        replaceChanges(previous, photo),
      );
      return metadata(
        "poll_candidate",
        candidateId,
        row,
        pollCandidatePublicPath(pollId, candidateId),
      );
    });
  }

  async deletePollCandidatePhoto(
    pollId: string,
    candidateId: string,
    actor: AdminActor,
  ): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      const deleted = (
        await client.query<DeletedMediaPhotoRow>(
          `DELETE FROM current_media_photos m
           USING poll_candidates c
           WHERE m.resource_type = 'poll_candidate'
             AND m.resource_id = $1
             AND c.id = m.resource_id
             AND c.poll_id = $2
           RETURNING m.content_type, m.byte_size, m.sha256`,
          [candidateId, pollId],
        )
      ).rows[0];
      if (!deleted) throw new DomainError(404, "media_photo_not_found");

      await appendAudit(
        client,
        actor,
        "poll_candidate",
        candidateId,
        "photo_delete",
        deleteChanges(deleted),
      );
    });
  }

  async getPublicPollCandidatePhoto(
    pollId: string,
    candidateId: string,
  ): Promise<CurrentMediaPhoto | null> {
    const row = (
      await this.pool.query<MediaPhotoRow>(
        `SELECT m.content_type, m.bytes, m.byte_size, m.sha256, m.updated_at
         FROM current_media_photos m
         JOIN poll_candidates c
           ON c.id = m.resource_id
          AND c.poll_id = $1
         JOIN polls p ON p.id = c.poll_id
         JOIN team_profile t ON t.id = 1 AND t.published_at IS NOT NULL
         WHERE m.resource_type = 'poll_candidate'
           AND m.resource_id = $2
           AND p.status IN ('open', 'closed', 'announced')
           AND NOT EXISTS (
             SELECT 1
             FROM visibility_overrides v
             WHERE v.category = 'media'
               AND v.mode = 'hidden'
               AND v.subject_id IS NULL
               AND (v.field_name IS NULL OR v.field_name = 'asset')
               AND v.scope_type = 'team'
               AND v.scope_id = '1'
           )
         LIMIT 1`,
        [pollId, candidateId],
      )
    ).rows[0];
    return row ? currentPhoto(row) : null;
  }
}
