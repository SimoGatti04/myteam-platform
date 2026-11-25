import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });
const SourceStatus = Type.Union([Type.Literal("official"), Type.Literal("provisional"), Type.Literal("unmarked"), Type.Literal("unknown")]);
const MatchStatus = Type.Union([Type.Literal("scheduled"), Type.Literal("to_be_scheduled"), Type.Literal("postponed"), Type.Literal("cancelled"), Type.Literal("completed")]);
const StandingRow = Type.Object({ isOurTeam: Type.Boolean(), opponentExternalId: Type.Union([Type.String({ minLength: 1, maxLength: 160 }), Type.Null()]), rank: Type.Integer({ minimum: 1 }), points: Type.Integer({ minimum: 0 }), played: Type.Integer({ minimum: 0 }), wins: Type.Integer({ minimum: 0 }), draws: Type.Integer({ minimum: 0 }), losses: Type.Integer({ minimum: 0 }), goalsFor: Type.Integer({ minimum: 0 }), goalsAgainst: Type.Integer({ minimum: 0 }) }, { additionalProperties: false });

/**
 * Untrusted client-submitted claims for manual review only. These fields do not
 * authenticate CSI provenance; writes require a separately verified server-side adapter.
 */
export const CsiSnapshotSchema = Type.Object({
  schemaVersion: Type.Literal(1), sourceId: Type.Literal("csi"), parserVersion: Type.String({ minLength: 1, maxLength: 80 }), sourceReference: Type.String({ minLength: 1, maxLength: 1000 }), observedAt: Type.String({ format: "date-time" }),
  seasonId: Uuid, competitionId: Uuid,
  teams: Type.Array(Type.Object({ externalId: Type.String({ minLength: 1, maxLength: 160 }), name: Type.String({ minLength: 1, maxLength: 120 }), crestUrl: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 1000, format: "uri", pattern: "^https://(?:live\\.centrosportivoitaliano\\.it|static\\.centrosportivoitaliano\\.it|cdncsi\\.csi-net\\.it|tesseramento\\.csi-net\\.it)/[^\\s]*$" }), Type.Null()])) }, { additionalProperties: false }), { maxItems: 100 }),
  matches: Type.Array(Type.Object({ externalId: Type.String({ minLength: 1, maxLength: 160 }), opponentExternalId: Type.String({ minLength: 1, maxLength: 160 }), calendarStatus: SourceStatus, scheduledAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]), venue: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 240 }), Type.Null()])), status: MatchStatus, result: Type.Union([Type.Object({ teamScore: Type.Integer({ minimum: 0, maximum: 99 }), opponentScore: Type.Integer({ minimum: 0, maximum: 99 }), status: SourceStatus }, { additionalProperties: false }), Type.Null()]) }, { additionalProperties: false }), { maxItems: 200 }),
  standings: Type.Union([Type.Object({ status: SourceStatus, rows: Type.Array(StandingRow, { minItems: 2, maxItems: 100 }) }, { additionalProperties: false }), Type.Null()]),
}, { additionalProperties: false });
export const CsiPreviewRequestSchema = Type.Object({ snapshot: CsiSnapshotSchema }, { additionalProperties: false });
export const CsiApplyRequestSchema = Type.Object({ previewId: Uuid, digest: Type.String({ minLength: 64, maxLength: 64 }), idempotencyKey: Type.String({ minLength: 8, maxLength: 128 }), confirm: Type.Literal(true) }, { additionalProperties: false });
export type CsiSnapshot = Static<typeof CsiSnapshotSchema>;
export type CsiApplyRequest = Static<typeof CsiApplyRequestSchema>;
export const CsiOverrideRequestSchema = Type.Object({
  entityType: Type.Union([Type.Literal("match"), Type.Literal("competition_standing")]),
  entityId: Type.String({ minLength: 1, maxLength: 100 }),
  field: Type.Union([Type.Literal("schedule"), Type.Literal("result"), Type.Literal("snapshot")]),
  reason: Type.String({ minLength: 1, maxLength: 500 }),
}, { additionalProperties: false });
export type CsiOverrideRequest = Static<typeof CsiOverrideRequestSchema>;
