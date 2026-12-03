import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });
const StandingClassificationSchema = Type.Union([Type.Literal("official"), Type.Literal("provisional")]);
export const StandingRowInputSchema = Type.Object({
  isOurTeam: Type.Boolean(), opponentId: Type.Union([Uuid, Type.Null()]), rank: Type.Integer({ minimum: 1 }),
  points: Type.Integer({ minimum: 0 }), played: Type.Integer({ minimum: 0 }), wins: Type.Integer({ minimum: 0 }),
  draws: Type.Integer({ minimum: 0 }), losses: Type.Integer({ minimum: 0 }), goalsFor: Type.Integer({ minimum: 0 }),
  goalsAgainst: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export const StandingSnapshotInputSchema = Type.Object({
  expectedRevision: Type.Integer({ minimum: 0 }), sourceReference: Type.String({ minLength: 1, maxLength: 1000 }),
  observedAt: Type.String({ format: "date-time" }), classification: StandingClassificationSchema,
  rows: Type.Array(StandingRowInputSchema, { minItems: 2, maxItems: 100 }),
}, { additionalProperties: false });
export const StandingRowSchema = Type.Intersect([StandingRowInputSchema, Type.Object({ teamName: Type.String() })]);
export const StandingSnapshotSchema = Type.Object({
  seasonId: Uuid, competitionId: Uuid, revision: Type.Integer({ minimum: 1 }), sourceReference: Type.String(),
  observedAt: Type.String({ format: "date-time" }), classification: StandingClassificationSchema,
  publishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]), rows: Type.Array(StandingRowSchema),
});
/** Public projection of a published snapshot; excludes source provenance and revision management. */
export const PublicStandingRowSchema = Type.Object({
  isOurTeam: Type.Boolean(), opponentId: Type.Union([Uuid, Type.Null()]), rank: Type.Integer({ minimum: 1 }),
  points: Type.Integer({ minimum: 0 }), played: Type.Integer({ minimum: 0 }), wins: Type.Integer({ minimum: 0 }),
  draws: Type.Integer({ minimum: 0 }), losses: Type.Integer({ minimum: 0 }), goalsFor: Type.Integer({ minimum: 0 }),
  goalsAgainst: Type.Integer({ minimum: 0 }), teamName: Type.String(),
}, { additionalProperties: false });
export const PublicStandingSchema = Type.Object({
  seasonId: Uuid, competitionId: Uuid,
  classification: StandingClassificationSchema,
  publishedAt: Type.String({ format: "date-time" }),
  rows: Type.Array(PublicStandingRowSchema),
}, { additionalProperties: false });
export const StandingParamsSchema = Type.Object({ seasonId: Uuid, competitionId: Uuid }, { additionalProperties: false });
export const StandingPublishBodySchema = Type.Object({ revision: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
export type StandingSnapshotInput = Static<typeof StandingSnapshotInputSchema>;
export type PublicStanding = Static<typeof PublicStandingSchema>;
export type StandingSnapshot = Static<typeof StandingSnapshotSchema>;
