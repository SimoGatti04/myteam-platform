import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ApiErrorSchema,
  MAX_MEDIA_PHOTO_BASE64_LENGTH,
  MediaPhotoMetadataSchema,
  MediaPhotoUploadRequestSchema,
  type MediaPhotoUploadRequest,
} from "@myteam/contracts";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import type { CurrentMediaPhoto, MediaPhotoService } from "./media-photos.js";

const errorResponses = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  404: ApiErrorSchema,
  409: ApiErrorSchema,
  413: ApiErrorSchema,
  415: ApiErrorSchema,
  500: ApiErrorSchema,
  503: ApiErrorSchema,
};

const uploadBodyKeys = new Set(["contentType", "contentBase64"]);
const actors = new WeakMap<FastifyRequest, AdminActor>();

const playerParamsSchema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
  additionalProperties: false,
} as const;

const candidateParamsSchema = {
  type: "object",
  required: ["pollId", "candidateId"],
  properties: {
    pollId: { type: "string", format: "uuid" },
    candidateId: { type: "string", format: "uuid" },
  },
  additionalProperties: false,
} as const;

function rejectUnknownBody(body: unknown, allowed: ReadonlySet<string>): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new DomainError(400, "request_validation_failed");
  }
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    throw new DomainError(400, "request_validation_failed");
  }
}

function sendPublicPhoto(
  reply: FastifyReply,
  ifNoneMatch: string | string[] | undefined,
  photo: CurrentMediaPhoto,
): unknown {
  const etag = `"${photo.sha256}"`;
  reply.header("ETag", etag);
  reply.header("Cache-Control", "no-cache");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Content-Disposition", "inline");
  if (ifNoneMatch === etag) return reply.code(304).send();
  return reply.type(photo.contentType).send(photo.bytes);
}

export function registerMediaPhotoRoutes(
  app: FastifyInstance,
  service: MediaPhotoService,
  verifyAdminToken?: AdminTokenVerifier,
): void {
  const requireAdmin = async (request: FastifyRequest): Promise<void> => {
    if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await verifyAdminToken(request.headers.authorization));
  };

  app.register(
    async (admin) => {
      admin.put<{ Params: { id: string }; Body: MediaPhotoUploadRequest }>(
        "/players/:id/photo",
        {
          bodyLimit: MAX_MEDIA_PHOTO_BASE64_LENGTH + 64 * 1024,
          preValidation: async (request) => rejectUnknownBody(request.body, uploadBodyKeys),
          preHandler: requireAdmin,
          schema: {
            params: playerParamsSchema,
            body: MediaPhotoUploadRequestSchema,
            response: { 200: MediaPhotoMetadataSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.replacePlayerPhoto(request.params.id, request.body, actors.get(request)!),
      );

      admin.delete<{ Params: { id: string } }>(
        "/players/:id/photo",
        {
          preHandler: requireAdmin,
          schema: { params: playerParamsSchema, response: errorResponses },
        },
        async (request, reply) => {
          await service.deletePlayerPhoto(request.params.id, actors.get(request)!);
          return reply.code(204).send();
        },
      );

      admin.put<{
        Params: { pollId: string; candidateId: string };
        Body: MediaPhotoUploadRequest;
      }>(
        "/polls/:pollId/candidates/:candidateId/photo",
        {
          bodyLimit: MAX_MEDIA_PHOTO_BASE64_LENGTH + 64 * 1024,
          preValidation: async (request) => rejectUnknownBody(request.body, uploadBodyKeys),
          preHandler: requireAdmin,
          schema: {
            params: candidateParamsSchema,
            body: MediaPhotoUploadRequestSchema,
            response: { 200: MediaPhotoMetadataSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.replacePollCandidatePhoto(
            request.params.pollId,
            request.params.candidateId,
            request.body,
            actors.get(request)!,
          ),
      );

      admin.delete<{ Params: { pollId: string; candidateId: string } }>(
        "/polls/:pollId/candidates/:candidateId/photo",
        {
          preHandler: requireAdmin,
          schema: { params: candidateParamsSchema, response: errorResponses },
        },
        async (request, reply) => {
          await service.deletePollCandidatePhoto(
            request.params.pollId,
            request.params.candidateId,
            actors.get(request)!,
          );
          return reply.code(204).send();
        },
      );
    },
    { prefix: "/api/v1/admin" },
  );

  app.get<{ Params: { id: string } }>(
    "/api/v1/public/players/:id/photo",
    { schema: { params: playerParamsSchema, response: { ...errorResponses } } },
    async (request, reply) => {
      const photo = await service.getPublicPlayerPhoto(request.params.id);
      if (!photo) throw new DomainError(404, "media_photo_not_found");
      return sendPublicPhoto(reply, request.headers["if-none-match"], photo);
    },
  );

  app.get<{ Params: { pollId: string; candidateId: string } }>(
    "/api/v1/public/polls/:pollId/candidates/:candidateId/photo",
    { schema: { params: candidateParamsSchema, response: { ...errorResponses } } },
    async (request, reply) => {
      const photo = await service.getPublicPollCandidatePhoto(
        request.params.pollId,
        request.params.candidateId,
      );
      if (!photo) throw new DomainError(404, "media_photo_not_found");
      return sendPublicPhoto(reply, request.headers["if-none-match"], photo);
    },
  );
}
