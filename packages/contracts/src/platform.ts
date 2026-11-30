import { Type, type Static } from "@sinclair/typebox";
import { LiveSportClockSchema } from "./live-sport-clock.js";

const UuidSchema = Type.String({ format: "uuid" });
const DateSchema = Type.String({ format: "date" });
const DateTimeSchema = Type.String({ format: "date-time" });
const TimeSchema = Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" });
const NullableString = Type.Union([Type.String(), Type.Null()]);

export const MatchStatusSchema = Type.Union([
  Type.Literal("scheduled"),
  Type.Literal("to_be_scheduled"),
  Type.Literal("postponed"),
  Type.Literal("cancelled"),
  Type.Literal("completed"),
]);

/** Read-side status. `unknown` means the provider did not attest a status. */
export const MatchStatusResponseSchema = Type.Union([
  Type.Literal("scheduled"),
  Type.Literal("to_be_scheduled"),
  Type.Literal("postponed"),
  Type.Literal("cancelled"),
  Type.Literal("completed"),
  Type.Literal("unknown"),
]);

export const CompetitionCategorySchema = Type.Union([
  Type.Literal("league"),
  Type.Literal("cup"),
  Type.Literal("tournament"),
  Type.Literal("friendly"),
  Type.Literal("other"),
]);

export const SeasonCreateRequestSchema = Type.Object(
  {
    label: Type.String({ minLength: 1, maxLength: 80 }),
    startsOn: DateSchema,
    endsOn: DateSchema,
  },
  { additionalProperties: false },
);

export const SeasonRenameRequestSchema = Type.Object(
  {
    label: Type.String({ minLength: 1, maxLength: 80 }),
    expectedLabel: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);

export const SeasonStatusSchema = Type.Union([
  Type.Literal("active"),
  Type.Literal("archived"),
]);

export const SeasonSchema = Type.Object(
  {
    id: UuidSchema,
    label: Type.String(),
    startsOn: DateSchema,
    endsOn: DateSchema,
    status: SeasonStatusSchema,
    archivedAt: Type.Union([DateTimeSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const AdminSeasonsSchema = Type.Array(SeasonSchema);

export const SeasonArchiveRequestSchema = Type.Object(
  {
    expectedStatus: Type.Literal("active"),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

export const SeasonReopenRequestSchema = Type.Object(
  {
    expectedStatus: Type.Literal("archived"),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

export const TeamConfigurationRequestSchema = Type.Object(
  {
    name: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    crestUrl: Type.Optional(Type.Union([Type.String({ maxLength: 2048 }), Type.Null()])),
    socialProfileUrl: Type.Optional(Type.Union([Type.String({ maxLength: 2048 }), Type.Null()])),
    currentSeasonId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
  },
  { additionalProperties: false, minProperties: 1 },
);

export const AdminTeamSchema = Type.Object(
  {
    id: Type.Literal(1),
    name: NullableString,
    crestUrl: NullableString,
    socialProfileUrl: NullableString,
    currentSeasonId: Type.Union([UuidSchema, Type.Null()]),
    publishedAt: Type.Union([DateTimeSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const PublicTeamSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    crestUrl: Type.String({ minLength: 1 }),
    socialProfileUrl: NullableString,
    currentSeason: Type.Union([Type.Pick(SeasonSchema, ["id", "label", "startsOn", "endsOn"]), Type.Null()]),
  },
  { additionalProperties: false },
);

export const PlayerCreateRequestSchema = Type.Object(
  {
    firstName: Type.String({ minLength: 1, maxLength: 120 }),
    lastName: Type.String({ minLength: 1, maxLength: 120 }),
    seasonId: Type.Optional(UuidSchema),
    jerseyNumber: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()])),
  },
  {
    additionalProperties: false,
    if: { required: ["jerseyNumber"] },
    then: { required: ["seasonId"] },
  },
);

export const PlayerCorrectionRequestSchema = Type.Object(
  {
    firstName: Type.String({ minLength: 1, maxLength: 120 }),
    lastName: Type.String({ minLength: 1, maxLength: 120 }),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

export const PlayerSchema = Type.Object(
  {
    id: UuidSchema,
    displayName: Type.String(),
    firstName: Type.Union([Type.String(), Type.Null()]),
    lastName: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export const AdminPlayersSchema = Type.Array(PlayerSchema);
export const PlayerDeleteResponseSchema = Type.Object(
  { deleted: Type.Literal(true) },
  { additionalProperties: false },
);

export const AdminPlayerReferenceKindSchema = Type.Union([
  Type.Literal("matches"),
  Type.Literal("roster"),
  Type.Literal("polls"),
  Type.Literal("recognitions"),
  Type.Literal("photo"),
]);

export const AdminPlayerReferenceItemSchema = Type.Object(
  {
    label: Type.String(),
    detail: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export const AdminPlayerReferenceGroupSchema = Type.Object(
  {
    kind: AdminPlayerReferenceKindSchema,
    label: Type.String(),
    count: Type.Integer({ minimum: 0 }),
    items: Type.Array(AdminPlayerReferenceItemSchema),
    truncated: Type.Boolean(),
    blocksDeletion: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const AdminPlayerReferencesSchema = Type.Object(
  {
    playerId: UuidSchema,
    displayName: Type.String(),
    canDelete: Type.Boolean(),
    references: Type.Array(AdminPlayerReferenceGroupSchema),
  },
  { additionalProperties: false },
);

export const RosterMembershipCreateRequestSchema = Type.Object(
  {
    playerId: UuidSchema,
    seasonId: UuidSchema,
    jerseyNumber: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()])),
  },
  { additionalProperties: false },
);

export const SeasonRosterInitializeRequestSchema = Type.Object(
  {
    mode: Type.Union([Type.Literal("empty"), Type.Literal("select_previous")]),
    sourceSeasonId: Type.Optional(UuidSchema),
    playerIds: Type.Optional(Type.Array(UuidSchema, { minItems: 1, uniqueItems: true })),
  },
  {
    additionalProperties: false,
    if: { properties: { mode: { const: "select_previous" } }, required: ["mode"] },
    then: { required: ["sourceSeasonId", "playerIds"] },
    else: { not: { anyOf: [{ required: ["sourceSeasonId"] }, { required: ["playerIds"] }] } },
  },
);

export const SeasonRosterInitializeResultSchema = Type.Object(
  {
    seasonId: UuidSchema,
    mode: Type.Union([Type.Literal("empty"), Type.Literal("select_previous")]),
    sourceSeasonId: Type.Union([UuidSchema, Type.Null()]),
    playerIds: Type.Array(UuidSchema),
    initialized: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const RosterMembershipCorrectionRequestSchema = Type.Object(
  { reason: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);

export const PublicRosterQuerySchema = Type.Object(
  { seasonId: Type.Optional(UuidSchema) },
  { additionalProperties: false },
);

export const RosterMembershipSchema = Type.Object(
  {
    id: UuidSchema,
    playerId: UuidSchema,
    seasonId: UuidSchema,
    jerseyNumber: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    activeFrom: DateSchema,
    activeUntil: Type.Union([DateSchema, Type.Null()]),
    archivedAt: Type.Union([DateTimeSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const AdminRosterMembershipsSchema = Type.Array(RosterMembershipSchema);

export const AdminRosterMembershipsQuerySchema = Type.Object(
  {
    seasonId: Type.Optional(UuidSchema),
    playerId: Type.Optional(UuidSchema),
  },
  { additionalProperties: false },
);

export const RosterMembershipEndRequestSchema = Type.Object(
  { activeUntil: Type.Optional(DateSchema), reason: Type.Optional(Type.String({ maxLength: 500 })) },
  { additionalProperties: false },
);

export const RosterMembershipRestoreRequestSchema = Type.Object(
  {
    jerseyNumber: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()])),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

export const RosterMembershipJerseyUpdateRequestSchema = Type.Object(
  {
    jerseyNumber: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

export const PublicRosterSchema = Type.Object(
  {
    season: Type.Union([Type.Pick(SeasonSchema, ["id", "label"]), Type.Null()]),
    players: Type.Array(
      Type.Object(
        {
          id: UuidSchema,
          displayName: Type.String(),
          firstName: Type.Union([Type.String(), Type.Null()]),
          lastName: Type.Union([Type.String(), Type.Null()]),
          jerseyNumber: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const OpponentCreateRequestSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    crestUrl: Type.Optional(Type.Union([Type.String({ maxLength: 2048 }), Type.Null()])),
  },
  { additionalProperties: false },
);

export const OpponentCorrectionRequestSchema = OpponentCreateRequestSchema;

export const OpponentSchema = Type.Object(
  { id: UuidSchema, name: Type.String(), crestUrl: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);

export const OpponentDeleteResponseSchema = Type.Object(
  { deleted: Type.Literal(true) },
  { additionalProperties: false },
);

export const AdminOpponentsSchema = Type.Array(OpponentSchema);

export const CompetitionCreateRequestSchema = Type.Object(
  {
    seasonId: UuidSchema,
    name: Type.String({ minLength: 1, maxLength: 120 }),
    category: CompetitionCategorySchema,
    isOfficial: Type.Boolean(),
    numberOfPeriods: Type.Optional(Type.Integer({ minimum: 1 })),
    periodDurationSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
    participants: Type.Array(
      Type.Object(
        {
          ref: Type.String({ minLength: 1, maxLength: 120 }),
          displayName: Type.String({ minLength: 1, maxLength: 120 }),
        },
        { additionalProperties: false },
      ),
      { minItems: 2 },
    ),
    ourParticipantRef: Type.String({ minLength: 1, maxLength: 120 }),
  },
  { additionalProperties: false },
);

export const CompetitionParticipantSchema = Type.Object(
  {
    id: UuidSchema,
    competitionId: UuidSchema,
    displayName: Type.String(),
    providerKey: Type.Union([Type.String(), Type.Null()]),
    externalRef: Type.Union([Type.String(), Type.Null()]),
    logoRef: Type.Union([Type.String(), Type.Null()]),
    sourceKind: Type.Union([
      Type.Literal("admin_entry"),
      Type.Literal("external_official"),
      Type.Literal("external_unofficial"),
    ]),
  },
  { additionalProperties: false },
);

export const AdminCompetitionParticipantsSchema = Type.Object(
  {
    competitionId: UuidSchema,
    ourParticipantId: Type.Union([UuidSchema, Type.Null()]),
    participants: Type.Array(CompetitionParticipantSchema),
  },
  { additionalProperties: false },
);

export const CompetitionSchema = Type.Object(
  {
    id: UuidSchema,
    seasonId: Type.Union([UuidSchema, Type.Null()]),
    name: Type.String(),
    category: CompetitionCategorySchema,
    isOfficial: Type.Boolean(),
    numberOfPeriods: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    periodDurationSeconds: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    matchCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const AdminCompetitionsSchema = Type.Array(CompetitionSchema);

const MatchCreateLegacyRequestSchema = Type.Object(
  {
    seasonId: UuidSchema,
    opponentId: UuidSchema,
    competitionId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    isOfficial: Type.Boolean(),
    scheduledAt: Type.Optional(Type.Union([DateTimeSchema, Type.Null()])),
    scheduledDate: Type.Optional(Type.Union([DateSchema, Type.Null()])),
    scheduledTime: Type.Optional(Type.Union([TimeSchema, Type.Null()])),
    status: Type.Optional(MatchStatusSchema),
  },
  { additionalProperties: false },
);

const MatchCreateParticipantsRequestSchema = Type.Object(
  {
    seasonId: UuidSchema,
    competitionId: UuidSchema,
    homeParticipantId: UuidSchema,
    awayParticipantId: UuidSchema,
    isOfficial: Type.Boolean(),
    scheduledAt: Type.Optional(Type.Union([DateTimeSchema, Type.Null()])),
    scheduledDate: Type.Optional(Type.Union([DateSchema, Type.Null()])),
    scheduledTime: Type.Optional(Type.Union([TimeSchema, Type.Null()])),
    status: Type.Optional(MatchStatusSchema),
  },
  { additionalProperties: false },
);

/** Legacy writes stay available during client migration; new W10 writes use participant IDs. */
export const MatchCreateRequestSchema = Type.Union([
  MatchCreateLegacyRequestSchema,
  MatchCreateParticipantsRequestSchema,
]);

export const MatchSchedulePatchRequestSchema = Type.Object(
  {
    scheduledAt: Type.Optional(Type.Union([DateTimeSchema, Type.Null()])),
    status: Type.Optional(MatchStatusSchema),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false, minProperties: 1 },
);

/** W9 calendar correction: date, time and venue are independent. */
export const MatchRescheduleRequestSchema = Type.Object(
  {
    scheduledDate: Type.Optional(Type.Union([DateSchema, Type.Null()])),
    scheduledTime: Type.Optional(Type.Union([TimeSchema, Type.Null()])),
    venue: Type.Optional(Type.Union([Type.String({ maxLength: 240 }), Type.Null()])),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    expectedRevision: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const MatchSchema = Type.Object(
  {
    id: UuidSchema,
    seasonId: UuidSchema,
    opponentId: Type.Union([UuidSchema, Type.Null()]),
    competitionId: Type.Union([UuidSchema, Type.Null()]),
    homeParticipant: Type.Union([CompetitionParticipantSchema, Type.Null()]),
    awayParticipant: Type.Union([CompetitionParticipantSchema, Type.Null()]),
    isOurTeam: Type.Boolean(),
    isOfficial: Type.Boolean(),
    scheduledAt: Type.Union([DateTimeSchema, Type.Null()]),
    scheduledDate: Type.Union([DateSchema, Type.Null()]),
    scheduledTime: Type.Union([TimeSchema, Type.Null()]),
    venue: Type.Union([Type.String(), Type.Null()]),
    scheduleRevision: Type.Integer({ minimum: 0 }),
    status: MatchStatusResponseSchema,
    publishedAt: Type.Union([DateTimeSchema, Type.Null()]),
    archivedAt: Type.Optional(Type.Union([DateTimeSchema, Type.Null()])),
    isProviderMatch: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const AdminMatchesSchema = Type.Array(MatchSchema);

export const AdminMatchesQuerySchema = Type.Object(
  { seasonId: Type.Optional(UuidSchema), includeArchived: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
);

export const MatchDeleteResponseSchema = Type.Object(
  { id: UuidSchema, deleted: Type.Literal(true) },
  { additionalProperties: false },
);

export const PublicMatchSchema = Type.Object(
  {
    id: UuidSchema,
    seasonId: UuidSchema,
    seasonLabel: Type.Optional(NullableString),
    opponentId: Type.Union([UuidSchema, Type.Null()]),
    competitionId: Type.Union([UuidSchema, Type.Null()]),
    homeParticipant: Type.Union([CompetitionParticipantSchema, Type.Null()]),
    awayParticipant: Type.Union([CompetitionParticipantSchema, Type.Null()]),
    isOurTeam: Type.Boolean(),
    ourSide: Type.Optional(Type.Union([Type.Literal("home"), Type.Literal("away"), Type.Null()])),
    isLive: Type.Optional(Type.Boolean()),
    matchdayPhase: Type.Optional(Type.Union([Type.Literal("andata"), Type.Literal("ritorno"), Type.Null()])),
    matchdayNumber: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 999 }), Type.Null()])),
    opponentName: Type.Union([Type.String(), Type.Null()]),
    crestUrl: Type.Optional(NullableString),
    competitionName: NullableString,
    isOfficial: Type.Boolean(),
    scheduledAt: Type.Union([DateTimeSchema, Type.Null()]),
    scheduledDate: Type.Union([DateSchema, Type.Null()]),
    scheduledTime: Type.Union([TimeSchema, Type.Null()]),
    venue: Type.Union([Type.String(), Type.Null()]),
    status: MatchStatusResponseSchema,
  },
  { additionalProperties: false },
);

export const PublicMatchesSchema = Type.Object(
  {
    scheduled: Type.Array(PublicMatchSchema),
    toBeScheduled: Type.Array(PublicMatchSchema),
  },
  { additionalProperties: false },
);

export const MatchEventKindSchema = Type.Union([
  Type.Literal("goal"),
  Type.Literal("yellow_card"),
  Type.Literal("red_card"),
  Type.Literal("substitution"),
]);

/**
 * Which team the event belongs to. The current match model does not persist
 * home/away venue, so this slice deliberately uses team/opponent rather than
 * inferring a home/away side.
 */
export const MatchEventSideSchema = Type.Union([
  Type.Literal("team"),
  Type.Literal("opponent"),
]);

export const MatchEventSubtypeSchema = Type.Union([
  Type.Literal("regular"),
  Type.Literal("penalty"),
  Type.Literal("own_goal"),
]);

export const MatchPeriodSchema = Type.Union([Type.Literal(1), Type.Literal(2)]);

/**
 * Minute as recorded inside the given period, not a normalized match clock.
 * `null` is a valid unknown value; the API must never infer it from wall time.
 */
export const MatchMinuteSchema = Type.Integer({ minimum: 0, maximum: 999 });

export const MatchResultUpsertRequestSchema = Type.Object(
  {
    teamScore: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
    opponentScore: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
    homeScore: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
    awayScore: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false, minProperties: 2 },
);

export const MatchResultSourceKindSchema = Type.Union([
  Type.Literal("admin_entry"),
  Type.Literal("live_goal"),
  Type.Literal("live_score_command"),
  Type.Literal("external_official"),
  Type.Literal("external_unofficial"),
]);

export const MatchResultSchema = Type.Object(
  {
    matchId: UuidSchema,
    teamScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    opponentScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    homeScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    awayScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    revision: Type.Integer({ minimum: 1 }),
    sourceKind: MatchResultSourceKindSchema,
    recordedAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  { additionalProperties: false },
);

/**
 * Unified event write contract.
 *
 * Legacy clients may send `side`/`period`/`playerId`; canonical clients send
 * `creditedSide`/`periodIndex`/subject IDs. The service normalizes both and
 * rejects payloads that carry two incompatible identities. `periodIndex` and
 * `minute` are nullable because an official live record may not know them.
 */
export const MatchEventCreateRequestSchema = Type.Object(
  {
    kind: MatchEventKindSchema,
    side: Type.Optional(MatchEventSideSchema),
    creditedSide: Type.Optional(MatchEventSideSchema),
    subtype: Type.Optional(Type.Union([MatchEventSubtypeSchema, Type.Null()])),
    period: Type.Optional(Type.Union([Type.Null(), Type.Integer({ minimum: 1 })])),
    periodIndex: Type.Optional(Type.Union([Type.Null(), Type.Integer({ minimum: 1 })])),
    minute: Type.Optional(Type.Union([Type.Null(), MatchMinuteSchema])),
    playerId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    assistPlayerId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    subjectId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    scorerSubjectId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    assistSubjectId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    outSubjectId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    inSubjectId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    clientEventId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false },
);

const MatchEventPersonSchema = Type.Object(
  { id: UuidSchema, displayName: Type.String() },
  { additionalProperties: false },
);

export const MatchEventSubjectSchema = Type.Object(
  {
    subjectId: UuidSchema,
    playerId: Type.Union([UuidSchema, Type.Null()]),
    displayName: Type.String(),
  },
  { additionalProperties: false },
);

export const MatchEventSchema = Type.Object(
  {
    id: UuidSchema,
    matchId: UuidSchema,
    kind: MatchEventKindSchema,
    side: MatchEventSideSchema,
    creditedSide: MatchEventSideSchema,
    subtype: Type.Union([MatchEventSubtypeSchema, Type.Null()]),
    /** Legacy alias retained for existing consumers; always equals periodIndex. */
    period: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    periodIndex: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    minute: Type.Union([MatchMinuteSchema, Type.Null()]),
    player: Type.Union([MatchEventPersonSchema, Type.Null()]),
    assist: Type.Union([MatchEventPersonSchema, Type.Null()]),
    subject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
    scorerSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
    assistSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
    outSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
    inSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const AdminMatchEventsSchema = Type.Array(MatchEventSchema);

export const MatchEventCorrectionRequestSchema = Type.Object(
  {
    subjectId: Type.Optional(UuidSchema),
    period: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    minute: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 120 }), Type.Null()])),
    assistSubjectId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

/** @deprecated Use MatchEventCorrectionRequestSchema. Kept for route/client compatibility. */
export const MatchEventAttributionRequestSchema = MatchEventCorrectionRequestSchema;

const PublicLiveSportClockSchema = Type.Object({
  sessionId: UuidSchema,
  commandId: UuidSchema,
  periodIndex: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  elapsedPeriodMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  elapsedTotalMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  running: Type.Boolean(),
  runningSinceUtc: Type.Union([DateTimeSchema, Type.Null()]),
  serverNowUtc: DateTimeSchema,
  revision: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

export const PublicMatchScoreboardSchema = Type.Object(
  {
    matchId: UuidSchema,
    status: Type.Union([Type.Literal("live"), Type.Literal("completed")]),
    teamScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    opponentScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    homeScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    awayScore: Type.Union([Type.Integer({ minimum: 0, maximum: 99 }), Type.Null()]),
    clock: Type.Union([PublicLiveSportClockSchema, Type.Null()]),
    events: Type.Array(MatchEventSchema),
    incompleteCategories: Type.Array(Type.Union([
      Type.Literal("result"), Type.Literal("clock"), Type.Literal("lineup"),
      Type.Literal("participation"), Type.Literal("goals"), Type.Literal("cards"),
      Type.Literal("substitutions"), Type.Literal("standings"),
      Type.Literal("recognitions"), Type.Literal("media"),
    ])),
  },
  { additionalProperties: false },
);

export const VisibilityScopeTypeSchema = Type.Union([
  Type.Literal("team"), Type.Literal("season"), Type.Literal("competition"), Type.Literal("match"),
]);
export const VisibilityCategorySchema = Type.Union([
  Type.Literal("result"), Type.Literal("clock"), Type.Literal("lineup"),
  Type.Literal("participation"), Type.Literal("goals"), Type.Literal("cards"),
  Type.Literal("substitutions"), Type.Literal("standings"),
  Type.Literal("recognitions"), Type.Literal("media"),
]);
export const VisibilityModeSchema = Type.Union([Type.Literal("hidden"), Type.Literal("missing")]);
export const VisibilityOverrideSchema = Type.Object({
  id: UuidSchema, scopeType: VisibilityScopeTypeSchema, scopeId: Type.String(),
  category: VisibilityCategorySchema, subjectId: Type.Union([Type.String(), Type.Null()]),
  fieldName: Type.Union([Type.String(), Type.Null()]), mode: VisibilityModeSchema,
  reason: Type.Union([Type.String(), Type.Null()]), actor: Type.String(), updatedAt: DateTimeSchema,
}, { additionalProperties: false });
export const VisibilityOverrideInputSchema = Type.Object({
  scopeType: VisibilityScopeTypeSchema, scopeId: Type.String({ minLength: 1, maxLength: 80 }),
  category: VisibilityCategorySchema,
  subjectId: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 80 }), Type.Null()])),
  fieldName: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 32 }), Type.Null()])),
  mode: VisibilityModeSchema,
  reason: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
}, { additionalProperties: false });
export const VisibilityScopeQuerySchema = Type.Object({
  scopeType: VisibilityScopeTypeSchema, scopeId: Type.String({ minLength: 1, maxLength: 80 }),
}, { additionalProperties: false });
export const VisibilityOverridesSchema = Type.Array(VisibilityOverrideSchema);
export const VisibilityOverrideResultSchema = Type.Object({ override: VisibilityOverrideSchema }, { additionalProperties: false });
export const VisibilityOverrideClearSchema = Type.Object({
  scopeType: VisibilityScopeTypeSchema, scopeId: Type.String({ minLength: 1, maxLength: 80 }),
  category: VisibilityCategorySchema,
  subjectId: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 80 }), Type.Null()])),
  fieldName: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 32 }), Type.Null()])),
}, { additionalProperties: false });

export const ApiErrorSchema = Type.Object(
  { error: Type.String() },
  { additionalProperties: false },
);

export type SeasonStatus = Static<typeof SeasonStatusSchema>;
export type SeasonCreateRequest = Static<typeof SeasonCreateRequestSchema>;
export type SeasonRenameRequest = Static<typeof SeasonRenameRequestSchema>;
export type SeasonArchiveRequest = Static<typeof SeasonArchiveRequestSchema>;
export type SeasonReopenRequest = Static<typeof SeasonReopenRequestSchema>;
export type SeasonDto = Static<typeof SeasonSchema>;
export type AdminSeasonsDto = Static<typeof AdminSeasonsSchema>;
export type TeamConfigurationRequest = Static<typeof TeamConfigurationRequestSchema>;
export type AdminTeamDto = Static<typeof AdminTeamSchema>;
export type PublicTeamDto = Static<typeof PublicTeamSchema>;
export type PlayerCreateRequest = Static<typeof PlayerCreateRequestSchema>;
export type PlayerCorrectionRequest = Static<typeof PlayerCorrectionRequestSchema>;
export type PlayerDto = Static<typeof PlayerSchema>;
export type PlayerDeleteResponse = Static<typeof PlayerDeleteResponseSchema>;
export type AdminPlayerReferenceKind = Static<typeof AdminPlayerReferenceKindSchema>;
export type AdminPlayerReferenceItem = Static<typeof AdminPlayerReferenceItemSchema>;
export type AdminPlayerReferenceGroup = Static<typeof AdminPlayerReferenceGroupSchema>;
export type AdminPlayerReferencesDto = Static<typeof AdminPlayerReferencesSchema>;
export type AdminPlayersDto = Static<typeof AdminPlayersSchema>;
export type RosterMembershipCreateRequest = Static<typeof RosterMembershipCreateRequestSchema>;
export type SeasonRosterInitializeRequest =
  | { mode: "empty" }
  | { mode: "select_previous"; sourceSeasonId: string; playerIds: string[] };
export type SeasonRosterInitializeResult = Static<typeof SeasonRosterInitializeResultSchema>;
export type RosterMembershipCorrectionRequest = Static<typeof RosterMembershipCorrectionRequestSchema>;
export type RosterMembershipDto = Static<typeof RosterMembershipSchema>;
export type AdminRosterMembershipsDto = Static<typeof AdminRosterMembershipsSchema>;
export type AdminRosterMembershipsQuery = Static<typeof AdminRosterMembershipsQuerySchema>;
export type RosterMembershipEndRequest = Static<typeof RosterMembershipEndRequestSchema>;
export type RosterMembershipRestoreRequest = Static<typeof RosterMembershipRestoreRequestSchema>;
export type RosterMembershipJerseyUpdateRequest = Static<typeof RosterMembershipJerseyUpdateRequestSchema>;
export type PublicRosterDto = Static<typeof PublicRosterSchema>;
export type PublicRosterQuery = Static<typeof PublicRosterQuerySchema>;
export type OpponentCreateRequest = Static<typeof OpponentCreateRequestSchema>;
export type OpponentCorrectionRequest = Static<typeof OpponentCorrectionRequestSchema>;
export type OpponentDto = Static<typeof OpponentSchema>;
export type OpponentDeleteResponse = Static<typeof OpponentDeleteResponseSchema>;
export type AdminOpponentsDto = Static<typeof AdminOpponentsSchema>;
export type CompetitionCreateRequest = Static<typeof CompetitionCreateRequestSchema>;
export type CompetitionParticipantDto = Static<typeof CompetitionParticipantSchema>;
export type AdminCompetitionParticipantsDto = Static<typeof AdminCompetitionParticipantsSchema>;
export type CompetitionDto = Static<typeof CompetitionSchema>;
export type AdminCompetitionsDto = Static<typeof AdminCompetitionsSchema>;
export type MatchCreateRequest = Static<typeof MatchCreateRequestSchema>;
export type MatchSchedulePatchRequest = Static<typeof MatchSchedulePatchRequestSchema>;
export type MatchRescheduleRequest = Static<typeof MatchRescheduleRequestSchema>;
export type MatchDto = Static<typeof MatchSchema>;
export type AdminMatchesDto = Static<typeof AdminMatchesSchema>;
export type AdminMatchesQuery = Static<typeof AdminMatchesQuerySchema>;
export type PublicMatchDto = Static<typeof PublicMatchSchema>;
export type PublicMatchesDto = Static<typeof PublicMatchesSchema>;
export type MatchStatus = Static<typeof MatchStatusSchema>;
export type MatchStatusResponse = Static<typeof MatchStatusResponseSchema>;
export type MatchEventKind = Static<typeof MatchEventKindSchema>;
export type MatchEventSide = Static<typeof MatchEventSideSchema>;
export type MatchEventSubtype = Static<typeof MatchEventSubtypeSchema>;
export type MatchEventSubject = Static<typeof MatchEventSubjectSchema>;
export type MatchResultUpsertRequest = Static<typeof MatchResultUpsertRequestSchema>;
export type MatchResultSourceKind = Static<typeof MatchResultSourceKindSchema>;
export type MatchResultDto = Static<typeof MatchResultSchema>;
export type MatchEventCreateRequest = Static<typeof MatchEventCreateRequestSchema>;
export type MatchEventDto = Static<typeof MatchEventSchema>;
export type MatchEventCorrectionRequest = Static<typeof MatchEventCorrectionRequestSchema>;
/** @deprecated Use MatchEventCorrectionRequest. */
export type MatchEventAttributionRequest = MatchEventCorrectionRequest;
export type AdminMatchEventsDto = Static<typeof AdminMatchEventsSchema>;
export type PublicMatchScoreboardDto = Static<typeof PublicMatchScoreboardSchema>;
export type VisibilityOverrideDto = Static<typeof VisibilityOverrideSchema>;
export type VisibilityOverrideInput = Static<typeof VisibilityOverrideInputSchema>;
export type VisibilityOverrideClear = Static<typeof VisibilityOverrideClearSchema>;
export type VisibilityScopeQuery = Static<typeof VisibilityScopeQuerySchema>;
export type VisibilityScopeType = Static<typeof VisibilityScopeTypeSchema>;
export type VisibilityCategory = Static<typeof VisibilityCategorySchema>;
export type VisibilityMode = Static<typeof VisibilityModeSchema>;

// ---------------------------------------------------------------------------
// Voting engine (polls). Generic polls and period-based recognitions share one
// engine. `potm` remains in the read DTO contract for existing records; new
// single-match recognition polls are no longer accepted.
// ---------------------------------------------------------------------------

export const PollKindSchema = Type.Union([
  Type.Literal("potm"),
  Type.Literal("player_of_month"),
  Type.Literal("generic"),
]);

export const PollStatusSchema = Type.Union([
  Type.Literal("draft"),
  Type.Literal("open"),
  Type.Literal("closed"),
  Type.Literal("announced"),
  Type.Literal("cancelled"),
]);

export const PollVoteModeSchema = Type.Union([
  Type.Literal("anonymous"),
  Type.Literal("named"),
]);

export const PollCreateRequestSchema = Type.Object(
  {
    kind: PollKindSchema,
    title: Type.String({ minLength: 1, maxLength: 140 }),
    description: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
    voteMode: Type.Optional(PollVoteModeSchema),
    matchId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    periodStart: Type.Optional(Type.Union([DateSchema, Type.Null()])),
    periodEnd: Type.Optional(Type.Union([DateSchema, Type.Null()])),
    coverImageUrl: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  },
  { additionalProperties: false },
);

const PollOptionInputSchema = Type.Union([
  Type.Object({ playerId: UuidSchema }),
  Type.Object({ text: Type.String({ minLength: 1 }) }),
]);

export const PollCandidatesReplaceRequestSchema = Type.Union([
  Type.Object({ playerIds: Type.Array(UuidSchema, { maxItems: 60 }) }),
  Type.Object({ options: Type.Array(PollOptionInputSchema, { maxItems: 60 }) }),
]);

export const PollOptionCorrectionRequestSchema = Type.Object(
  { text: Type.String({ minLength: 1 }), formalCorrection: Type.Literal(true) },
  { additionalProperties: false },
);

export const PollScheduleRequestSchema = Type.Object({
  opensAt: Type.Union([DateTimeSchema, Type.Null()]),
  closesAt: Type.Union([DateTimeSchema, Type.Null()]),
}, { additionalProperties: false });

export const PollOpenRequestSchema = Type.Object(
  { closesAt: Type.Optional(Type.Union([DateTimeSchema, Type.Null()])) },
  { additionalProperties: false },
);

export const PollAnnounceRequestSchema = Type.Object(
  { winnerCandidateIds: Type.Array(UuidSchema, { minItems: 1, maxItems: 60 }) },
  { additionalProperties: false },
);

export const PollCancelRequestSchema = Type.Object(
  { reason: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])) },
  { additionalProperties: false },
);

export const PollVoteRequestSchema = Type.Object(
  { candidateId: UuidSchema },
  { additionalProperties: false },
);

const PollNullableString = Type.Union([Type.String(), Type.Null()]);
const PollNullableDate = Type.Union([DateSchema, Type.Null()]);
const PollNullableDateTime = Type.Union([DateTimeSchema, Type.Null()]);

export const PollSchema = Type.Object(
  {
    id: UuidSchema,
    kind: PollKindSchema,
    title: Type.String(),
    description: PollNullableString,
    status: PollStatusSchema,
    voteMode: PollVoteModeSchema,
    matchId: Type.Union([UuidSchema, Type.Null()]),
    periodStart: PollNullableDate,
    periodEnd: PollNullableDate,
    opensAt: PollNullableDateTime,
    scheduledOpensAt: PollNullableDateTime,
    closesAt: PollNullableDateTime,
    candidatesFrozenAt: PollNullableDateTime,
    closedAt: PollNullableDateTime,
    announcedAt: PollNullableDateTime,
    resultVisibility: Type.Union([Type.Literal("hidden"), Type.Literal("full"), Type.Literal("winners")]),
    recognitionMatchIds: Type.Union([Type.Array(UuidSchema), Type.Null()]),
    recognitionScopeStatus: Type.Union([Type.Literal("captured"), Type.Literal("incomplete_dates"), Type.Null()]),
    coverImageUrl: PollNullableString,
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  { additionalProperties: false },
);

export const AdminPollsSchema = Type.Array(PollSchema);

export const AdminPollCandidateSchema = Type.Object(
  {
    id: UuidSchema,
    playerId: Type.Union([UuidSchema, Type.Null()]),
    displayName: Type.String(),
    sortOrder: Type.Integer({ minimum: 0 }),
    voteCount: Type.Integer({ minimum: 0 }),
    position: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  },
  { additionalProperties: false },
);

const AdminPollWinnerSchema = Type.Object(
  {
    candidateId: UuidSchema,
    playerId: Type.Union([UuidSchema, Type.Null()]),
    displayName: Type.String(),
    voteCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const AdminPollSchema = Type.Composite(
  [
    PollSchema,
    Type.Object({
      candidates: Type.Array(AdminPollCandidateSchema),
      winners: Type.Array(AdminPollWinnerSchema),
      totalVotes: Type.Integer({ minimum: 0 }),
    }),
  ],
  { additionalProperties: false },
);

export const PublicPollSummarySchema = Type.Object(
  {
    id: UuidSchema,
    kind: PollKindSchema,
    title: Type.String(),
    description: PollNullableString,
    status: Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("announced")]),
    voteMode: PollVoteModeSchema,
    matchId: Type.Union([UuidSchema, Type.Null()]),
    periodStart: PollNullableDate,
    periodEnd: PollNullableDate,
    opensAt: PollNullableDateTime,
    closesAt: PollNullableDateTime,
    coverImageUrl: PollNullableString,
  },
  { additionalProperties: false },
);

export const PublicPollsSchema = Type.Array(PublicPollSummarySchema);

export const PublicPollCandidateSchema = Type.Object(
  {
    id: UuidSchema,
    playerId: Type.Union([UuidSchema, Type.Null()]),
    displayName: Type.String(),
  },
  { additionalProperties: false },
);

const PublicPollResultSchema = Type.Object(
  {
    candidateId: UuidSchema,
    playerId: Type.Union([UuidSchema, Type.Null()]),
    displayName: Type.String(),
    votes: Type.Integer({ minimum: 0 }),
    share: Type.Number({ minimum: 0, maximum: 1 }),
    position: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const PublicPollSchema = Type.Composite(
  [
    PublicPollSummarySchema,
    Type.Object({
      candidates: Type.Array(PublicPollCandidateSchema),
      // Empty until the poll is manually announced: no live counts leak.
      winners: Type.Array(PublicPollCandidateSchema),
      results: Type.Array(PublicPollResultSchema),
      totalVotes: Type.Integer({ minimum: 0 }),
    }),
  ],
  { additionalProperties: false },
);

export const PollVoteResponseSchema = Type.Object(
  { status: Type.Literal("recorded") },
  { additionalProperties: false },
);

export type PollKind = Static<typeof PollKindSchema>;
export type PollStatus = Static<typeof PollStatusSchema>;
export type PollVoteMode = Static<typeof PollVoteModeSchema>;
export type PollCreateRequest = Static<typeof PollCreateRequestSchema>;
export type PollOptionInput = Static<typeof PollOptionInputSchema>;
export type PollCandidatesReplaceRequest = Static<typeof PollCandidatesReplaceRequestSchema>;
export type PollOptionCorrectionRequest = Static<typeof PollOptionCorrectionRequestSchema>;
export type PollScheduleRequest = Static<typeof PollScheduleRequestSchema>;
export type PollOpenRequest = Static<typeof PollOpenRequestSchema>;
export type PollAnnounceRequest = Static<typeof PollAnnounceRequestSchema>;
export type PollCancelRequest = Static<typeof PollCancelRequestSchema>;
export type PollVoteRequest = Static<typeof PollVoteRequestSchema>;
export type PollDto = Static<typeof PollSchema>;
export type AdminPollsDto = Static<typeof AdminPollsSchema>;
export type AdminPollCandidateDto = Static<typeof AdminPollCandidateSchema>;
export type AdminPollDto = Static<typeof AdminPollSchema>;
export type PublicPollSummaryDto = Static<typeof PublicPollSummarySchema>;
export type PublicPollsDto = Static<typeof PublicPollsSchema>;
export type PublicPollCandidateDto = Static<typeof PublicPollCandidateSchema>;
export type PublicPollDto = Static<typeof PublicPollSchema>;
export type PollVoteResponse = Static<typeof PollVoteResponseSchema>;

// ---------------------------------------------------------------------------
// A2.4/D5 match participation: durable intervals plus explicit admin facts.
// `minutesPlayedMs` counts only reliable closed intervals; an open interval is
// exposed as a projection and never as a final duration.
// ---------------------------------------------------------------------------

export const MatchParticipationStatusSchema = Type.Union([
  Type.Literal("confirmed"), Type.Literal("excluded"), Type.Literal("unknown"),
]);
export const MatchParticipationPrecisionSchema = Type.Union([
  Type.Literal("known"), Type.Literal("partial"), Type.Literal("provisional"), Type.Literal("unknown"),
]);
export const MatchParticipationAdminFactSchema = Type.Object(
  {
    status: MatchParticipationStatusSchema,
    minutesOverrideMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    reason: Type.String(),
    revision: Type.Integer({ minimum: 1 }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { additionalProperties: false },
);
export const MatchParticipationEntrySchema = Type.Object(
  {
    subjectId: UuidSchema,
    playerId: Type.Union([UuidSchema, Type.Null()]),
    displayName: Type.String(),
    extra: Type.Union([
      Type.Object({ firstName: Type.String(), lastName: Type.String() }, { additionalProperties: false }),
      Type.Null(),
    ]),
    present: Type.Boolean(),
    starter: Type.Boolean(),
    status: MatchParticipationStatusSchema,
    minutesPlayedMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    liveProjectedMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    minutesPrecision: MatchParticipationPrecisionSchema,
    onPitch: Type.Boolean(),
    adminFact: Type.Union([MatchParticipationAdminFactSchema, Type.Null()]),
  },
  { additionalProperties: false },
);
export const MatchParticipationSchema = Type.Object(
  {
    matchId: UuidSchema,
    started: Type.Boolean(),
    clockRevision: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    elapsedTotalMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    entries: Type.Array(MatchParticipationEntrySchema),
  },
  { additionalProperties: false },
);
export const MatchParticipationFactUpsertRequestSchema = Type.Object(
  {
    status: MatchParticipationStatusSchema,
    minutesOverrideMs: Type.Optional(Type.Union([Type.Null(), Type.Integer({ minimum: 0 })])),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false },
);
export const MatchParticipationFactClearRequestSchema = Type.Object(
  { reason: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);

export type MatchParticipationStatus = Static<typeof MatchParticipationStatusSchema>;
export type MatchParticipationPrecision = Static<typeof MatchParticipationPrecisionSchema>;
export type MatchParticipationEntryDto = Static<typeof MatchParticipationEntrySchema>;
export type MatchParticipationDto = Static<typeof MatchParticipationSchema>;
export type MatchParticipationFactUpsertRequest = Static<typeof MatchParticipationFactUpsertRequestSchema>;
export type MatchParticipationFactClearRequest = Static<typeof MatchParticipationFactClearRequestSchema>;
