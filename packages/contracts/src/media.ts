import { Type, type Static } from "@sinclair/typebox";

const UuidSchema = Type.String({ format: "uuid" });
const DateTimeSchema = Type.String({ format: "date-time" });

/** Maximum decoded image size accepted by the small in-database media slice. */
export const MAX_MEDIA_PHOTO_BYTES = 3 * 1024 * 1024;
/** Upper bound for the JSON base64 representation, before request overhead. */
export const MAX_MEDIA_PHOTO_BASE64_LENGTH = Math.ceil(MAX_MEDIA_PHOTO_BYTES / 3) * 4;

export const MediaPhotoContentTypeSchema = Type.Union([
  Type.Literal("image/jpeg"),
  Type.Literal("image/png"),
  Type.Literal("image/webp"),
]);

export const MediaResourceTypeSchema = Type.Union([
  Type.Literal("player"),
  Type.Literal("poll_candidate"),
]);

export const MediaPhotoUploadRequestSchema = Type.Object(
  {
    contentType: MediaPhotoContentTypeSchema,
    contentBase64: Type.String({
      minLength: 4,
      maxLength: MAX_MEDIA_PHOTO_BASE64_LENGTH,
    }),
  },
  { additionalProperties: false },
);

export const MediaPhotoMetadataSchema = Type.Object(
  {
    resourceType: MediaResourceTypeSchema,
    resourceId: UuidSchema,
    contentType: MediaPhotoContentTypeSchema,
    byteSize: Type.Integer({ minimum: 1, maximum: MAX_MEDIA_PHOTO_BYTES }),
    sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    updatedAt: DateTimeSchema,
    publicPath: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type MediaPhotoContentType = Static<typeof MediaPhotoContentTypeSchema>;
export type MediaResourceType = Static<typeof MediaResourceTypeSchema>;
export type MediaPhotoUploadRequest = Static<typeof MediaPhotoUploadRequestSchema>;
export type MediaPhotoMetadata = Static<typeof MediaPhotoMetadataSchema>;
