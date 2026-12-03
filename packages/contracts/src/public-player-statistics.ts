import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });
const NullableNonNegativeInteger = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
const NullableString = Type.Union([Type.String(), Type.Null()]);
const AppearanceStatus = Type.Union([
  Type.Literal("confirmed"), Type.Literal("excluded"), Type.Null(),
]);

const publicPlayerStatisticsQueryBase = {
  includeFriendlies: Type.Optional(Type.Boolean()),
};

export const PublicPlayerStatisticsQuerySchema = Type.Union([
  Type.Object({ ...publicPlayerStatisticsQueryBase, matchId: Uuid }, { additionalProperties: false }),
  Type.Object({ ...publicPlayerStatisticsQueryBase, competitionId: Uuid }, { additionalProperties: false }),
  Type.Object({ ...publicPlayerStatisticsQueryBase, seasonId: Uuid }, { additionalProperties: false }),
]);

export const PublicPlayerStatisticsScopeSchema = Type.Object({
  kind: Type.Union([Type.Literal("match"), Type.Literal("competition"), Type.Literal("season")]),
  id: Uuid,
  matchState: Type.Union([Type.Literal("live"), Type.Literal("completed"), Type.Null()]),
  publishedOnly: Type.Literal(true),
  officialOnly: Type.Boolean(),
  includeFriendlies: Type.Boolean(),
}, { additionalProperties: false });

export const PublicPlayerStatisticsPlayerSchema = Type.Object({
  playerId: Uuid,
  displayName: NullableString,
  appearanceStatus: AppearanceStatus,
  recordedAppearances: NullableNonNegativeInteger,
  lineupAppearances: Type.Integer({ minimum: 0 }),
  minutesPlayedMs: NullableNonNegativeInteger,
  goals: NullableNonNegativeInteger,
  assists: NullableNonNegativeInteger,
  yellowCards: NullableNonNegativeInteger,
  redCards: NullableNonNegativeInteger,
}, { additionalProperties: false });

export const PublicPlayerStatisticsExtraSchema = Type.Object({
  subjectId: Uuid,
  displayName: NullableString,
  appearanceStatus: Type.Union([Type.Literal("confirmed"), Type.Literal("excluded"), Type.Null()]),
  minutesPlayedMs: NullableNonNegativeInteger,
}, { additionalProperties: false });

export const PublicPlayerStatisticsResponseSchema = Type.Object({
  scope: PublicPlayerStatisticsScopeSchema,
  players: Type.Array(PublicPlayerStatisticsPlayerSchema),
  matchExtras: Type.Array(PublicPlayerStatisticsExtraSchema),
}, { additionalProperties: false });

export type PublicPlayerStatisticsQuery = Static<typeof PublicPlayerStatisticsQuerySchema>;
export type PublicPlayerStatisticsResponse = Static<typeof PublicPlayerStatisticsResponseSchema>;
