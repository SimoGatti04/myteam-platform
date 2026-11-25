import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });
const Tiebreak = Type.Union([
  Type.Literal("goal_difference"), Type.Literal("goals_for"),
  Type.Literal("wins"), Type.Literal("head_to_head"),
]);

export const CompetitionStandingsRulesSchema = Type.Object({
  pointsWin: Type.Integer(),
  pointsDraw: Type.Integer(),
  pointsLoss: Type.Integer(),
  tiebreakPriority: Type.Array(Tiebreak),
  updatedBy: Type.String(),
  updatedAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });

export const CompetitionStandingsRulesInputSchema = Type.Object({
  pointsWin: Type.Integer(),
  pointsDraw: Type.Integer(),
  pointsLoss: Type.Integer(),
  tiebreakPriority: Type.Array(Tiebreak),
}, { additionalProperties: false });

export const CompetitionPointAdjustmentInputSchema = Type.Object({
  participantId: Uuid,
  pointsDelta: Type.Integer(),
  reason: Type.String({ minLength: 1, maxLength: 500 }),
}, { additionalProperties: false });

export const CompetitionPointAdjustmentSchema = Type.Object({
  id: Uuid,
  competitionId: Uuid,
  participantId: Uuid,
  pointsDelta: Type.Integer(),
  reason: Type.String(),
  actor: Type.String(),
  createdAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });

export const DerivedCompetitionStandingRowSchema = Type.Object({
  participantId: Uuid,
  teamName: Type.String(),
  logoRef: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  isOurTeam: Type.Boolean(),
  played: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  wins: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  draws: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  losses: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  goalsFor: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  goalsAgainst: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  goalDifference: Type.Union([Type.Integer(), Type.Null()]),
  basePoints: Type.Union([Type.Integer(), Type.Null()]),
  pointsAdjustment: Type.Union([Type.Integer(), Type.Null()]),
  points: Type.Union([Type.Integer(), Type.Null()]),
  rank: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
}, { additionalProperties: false });

export const DerivedCompetitionStandingSchema = Type.Object({
  competitionId: Uuid,
  asOf: Type.String({ format: "date-time" }),
  basis: Type.Union([Type.Literal("current_core_results"), Type.Literal("published_core_results"), Type.Literal("public_visible_subset")]),
  rankingAvailable: Type.Boolean(),
  hasMissingResults: Type.Boolean(),
  isIncomplete: Type.Boolean(),
  incompleteCategories: Type.Array(Type.String()),
  rows: Type.Array(DerivedCompetitionStandingRowSchema),
}, { additionalProperties: false });

export type CompetitionStandingsRulesInput = Static<typeof CompetitionStandingsRulesInputSchema>;
export type CompetitionStandingsRulesDto = Static<typeof CompetitionStandingsRulesSchema>;
export type CompetitionPointAdjustmentInput = Static<typeof CompetitionPointAdjustmentInputSchema>;
export type CompetitionPointAdjustmentDto = Static<typeof CompetitionPointAdjustmentSchema>;
export type DerivedCompetitionStanding = Static<typeof DerivedCompetitionStandingSchema>;
