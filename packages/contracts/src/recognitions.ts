import { Type, type Static } from "@sinclair/typebox";
const Uuid = Type.String({ format: "uuid" });
export const RecognitionCreateSchema = Type.Object({
  kind: Type.String({ minLength: 1, maxLength: 80 }), matchId: Type.Optional(Uuid),
  periodStart: Type.Optional(Type.String({ format: "date" })), periodEnd: Type.Optional(Type.String({ format: "date" })),
  playerIds: Type.Array(Uuid, { maxItems: 50 }), reason: Type.String({ minLength: 1, maxLength: 500 }),
}, { additionalProperties: false });
export const RecognitionCorrectionSchema = RecognitionCreateSchema;
export const RecognitionActionSchema = Type.Object({ reason: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false });
export const RecognitionParamsSchema = Type.Object({ recognitionId: Uuid }, { additionalProperties: false });
/**
 * A3: non-blocking eligibility suggestions for a manual recognition.
 * Exactly one scope is allowed: either a single match or an inclusive period.
 */
export const RecognitionEligibilityQuerySchema = Type.Object({
  matchId: Type.Optional(Uuid),
  periodStart: Type.Optional(Type.String({ format: "date" })),
  periodEnd: Type.Optional(Type.String({ format: "date" })),
}, { additionalProperties: false });
export const RecognitionEligibilitySchema = Type.Object({
  players: Type.Array(Type.Object({ id: Uuid, displayName: Type.String() }, { additionalProperties: false })),
}, { additionalProperties: false });
export const RecognitionSchema = Type.Object({
  id: Uuid, kind: Type.String(), referenceKind: Type.Union([Type.Literal("match"), Type.Literal("period")]),
  matchId: Type.Union([Uuid, Type.Null()]), periodStart: Type.Union([Type.String({ format: "date" }), Type.Null()]),
  periodEnd: Type.Union([Type.String({ format: "date" }), Type.Null()]), matchIds: Type.Array(Uuid),
  playerIds: Type.Array(Uuid), status: Type.Union([Type.Literal("private"), Type.Literal("published"), Type.Literal("revoked")]),
  sourceKind: Type.Literal("admin_entry"), createdBy: Type.String(), createdAt: Type.String({ format: "date-time" }),
  updatedAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });
export const PublicRecognitionSchema = Type.Object({ id: Uuid, kind: Type.String(), referenceKind: Type.Union([Type.Literal("match"), Type.Literal("period")]),
  matchId: Type.Union([Uuid,Type.Null()]), periodStart: Type.Union([Type.String({format:"date"}),Type.Null()]),
  periodEnd: Type.Union([Type.String({format:"date"}),Type.Null()]), playerIds: Type.Array(Uuid), publishedAt: Type.String({format:"date-time"}),
}, {additionalProperties:false});
export type RecognitionCreateRequest = Static<typeof RecognitionCreateSchema>;
export type RecognitionCorrectionRequest = Static<typeof RecognitionCorrectionSchema>;
export type RecognitionEligibilityQuery = Static<typeof RecognitionEligibilityQuerySchema>;
export type RecognitionEligibilityDto = Static<typeof RecognitionEligibilitySchema>;
