import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });
const NullableNonNegativeInteger = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
const NullableString = Type.Union([Type.String(), Type.Null()]);
const Coverage = Type.Union([Type.Literal("complete"), Type.Literal("partial"), Type.Literal("unknown")]);
const MinutesPrecision = Type.Union([
  Type.Literal("known"), Type.Literal("partial"), Type.Literal("provisional"), Type.Literal("unknown"),
]);
const AppearanceStatus = Type.Union([
  Type.Literal("confirmed"), Type.Literal("excluded"), Type.Literal("unknown"), Type.Null(),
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

export const PublicPlayerStatisticsCoverageSchema = Type.Object({
  appearance: Coverage,
  minutes: Coverage,
  goals: Coverage,
  assists: Coverage,
  cards: Coverage,
}, { additionalProperties: false });

export const PublicPlayerStatisticsPlayerSchema = Type.Object({
  playerId: Uuid,
  displayName: NullableString,
  appearanceStatus: AppearanceStatus,
  recordedAppearances: NullableNonNegativeInteger,
  lineupAppearances: Type.Integer({ minimum: 0 }),
  minutesPlayedMs: NullableNonNegativeInteger,
  minutesPrecision: MinutesPrecision,
  goals: NullableNonNegativeInteger,
  assists: NullableNonNegativeInteger,
  yellowCards: NullableNonNegativeInteger,
  redCards: NullableNonNegativeInteger,
  coverage: PublicPlayerStatisticsCoverageSchema,
}, { additionalProperties: false });

export const PublicPlayerStatisticsExtraSchema = Type.Object({
  subjectId: Uuid,
  displayName: NullableString,
  appearanceStatus: Type.Union([Type.Literal("confirmed"), Type.Literal("excluded"), Type.Literal("unknown")]),
  minutesPlayedMs: NullableNonNegativeInteger,
  minutesPrecision: MinutesPrecision,
}, { additionalProperties: false });

export const PublicPlayerStatisticsResponseSchema = Type.Object({
  scope: PublicPlayerStatisticsScopeSchema,
  isIncomplete: Type.Boolean(),
  incompleteCategories: Type.Array(Type.Union([
    Type.Literal("lineup"), Type.Literal("participation"), Type.Literal("goals"), Type.Literal("cards"),
  ]), { uniqueItems: true }),
  players: Type.Array(PublicPlayerStatisticsPlayerSchema),
  matchExtras: Type.Array(PublicPlayerStatisticsExtraSchema),
}, { additionalProperties: false });

export type PublicPlayerStatisticsQuery = Static<typeof PublicPlayerStatisticsQuerySchema>;
export type PublicPlayerStatisticsResponse = Static<typeof PublicPlayerStatisticsResponseSchema>;
