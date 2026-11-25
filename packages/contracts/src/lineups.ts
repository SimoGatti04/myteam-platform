import { Type, type Static } from "@sinclair/typebox";

const UuidSchema = Type.String({ format: "uuid" });
const DateSchema = Type.String({ format: "date" });
const DateTimeSchema = Type.String({ format: "date-time" });

/**
 * Origin of a lineup revision. The value is assigned by the trusted server
 * path, never accepted from a public client.
 */
export const LineupSourceKindSchema = Type.Union([
  Type.Literal("admin_entry"),
  Type.Literal("admin_correction"),
  Type.Literal("external_official"),
  Type.Literal("external_unofficial"),
  Type.Literal("ios"),
]);

export const LineupPlayerSchema = Type.Object(
  {
    id: UuidSchema,
    displayName: Type.String(),
  },
  { additionalProperties: false },
);

export const LineupAvailablePlayerSchema = Type.Object(
  {
    playerId: UuidSchema,
    displayName: Type.String(),
    jerseyNumber: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const MatchLineupEntrySchema = Type.Object(
  {
    subjectId: UuidSchema,
    playerId: Type.Union([UuidSchema, Type.Null()]),
    displayName: Type.String(),
    extra: Type.Union([
      Type.Object(
        { firstName: Type.String(), lastName: Type.String() },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    present: Type.Boolean(),
    starter: Type.Boolean(),
    jerseyNumber: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    suggestedJerseyNumber: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    needsNumberResolution: Type.Boolean(),
  },
  { additionalProperties: false },
);

/**
 * Admin-only representation of a persisted lineup revision. It is not part of
 * any public projection: lineups are selection data, not playing-time data and
 * not public content.
 */
export const MatchLineupSchema = Type.Object(
  {
    matchId: UuidSchema,
    revision: Type.Integer({ minimum: 1 }),
    sourceKind: LineupSourceKindSchema,
    recordedBy: Type.String(),
    reason: Type.Union([Type.String(), Type.Null()]),
    createdAt: DateTimeSchema,
    players: Type.Array(LineupPlayerSchema),
    entries: Type.Array(MatchLineupEntrySchema),
    availablePlayers: Type.Array(LineupAvailablePlayerSchema),
  },
  { additionalProperties: false },
);

export const MatchLineupInitializeResultSchema = Type.Object(
  { ...MatchLineupSchema.properties, initialized: Type.Boolean() },
  { additionalProperties: false },
);

export const LineupMatchParamsSchema = Type.Object(
  { matchId: UuidSchema },
  { additionalProperties: false },
);

export const LineupPeriodQuerySchema = Type.Object(
  { periodStart: DateSchema, periodEnd: DateSchema },
  { additionalProperties: false },
);

export const MatchLineupReplaceRequestSchema = Type.Object(
  {
    expectedRevision: Type.Integer({ minimum: 0 }),
    playerIds: Type.Array(UuidSchema, { minItems: 1 }),
    reason: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  },
  { additionalProperties: false },
);

export const MatchLineupPatchRequestSchema = Type.Object(
  {
    expectedRevision: Type.Integer({ minimum: 1 }),
    changes: Type.Array(
      Type.Object(
        {
          subjectId: UuidSchema,
          present: Type.Optional(Type.Boolean()),
          starter: Type.Optional(Type.Boolean()),
          jerseyNumber: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()])),
        },
        { additionalProperties: false, minProperties: 2 },
      ),
    ),
    addPlayers: Type.Optional(
      Type.Array(
        Type.Object(
          {
            playerId: UuidSchema,
            present: Type.Optional(Type.Boolean()),
            starter: Type.Optional(Type.Boolean()),
            jerseyNumber: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()])),
          },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    ),
    addExtras: Type.Optional(
      Type.Array(
        Type.Object(
          {
            firstName: Type.String({ minLength: 1, maxLength: 120 }),
            lastName: Type.String({ minLength: 1, maxLength: 120 }),
            jerseyNumber: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()])),
          },
          { additionalProperties: false },
        ),
      ),
    ),
    reason: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  },
  { additionalProperties: false, minProperties: 2 },
);

/**
 * Admin-only eligibility projection. `eligiblePlayers` comes exclusively from
 * persisted lineups. `missingLineupMatchIds` makes incomplete source coverage
 * visible to admins so they can complete it before selecting candidates; it
 * must never be exposed through public DTOs.
 */
export const LineupEligibilitySchema = Type.Object(
  {
    eligiblePlayers: Type.Array(LineupPlayerSchema),
    consideredMatchIds: Type.Array(UuidSchema),
    matchesWithLineup: Type.Array(UuidSchema),
    missingLineupMatchIds: Type.Array(UuidSchema),
    complete: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type LineupSourceKind = Static<typeof LineupSourceKindSchema>;
export type LineupMatchParams = Static<typeof LineupMatchParamsSchema>;
export type LineupPeriodQuery = Static<typeof LineupPeriodQuerySchema>;
export type LineupPlayerDto = Static<typeof LineupPlayerSchema>;
export type MatchLineupEntryDto = Static<typeof MatchLineupEntrySchema>;
export type LineupAvailablePlayerDto = Static<typeof LineupAvailablePlayerSchema>;
export type MatchLineupDto = Static<typeof MatchLineupSchema>;
export type MatchLineupInitializeResultDto = Static<typeof MatchLineupInitializeResultSchema>;
export type MatchLineupReplaceRequest = Static<typeof MatchLineupReplaceRequestSchema>;
export type MatchLineupPatchRequest = Static<typeof MatchLineupPatchRequestSchema>;
export type LineupEligibilityDto = Static<typeof LineupEligibilitySchema>;
