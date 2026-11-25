import { Type, type Static } from "@sinclair/typebox";
import { CompetitionCategorySchema, MatchStatusResponseSchema } from "./platform.js";

const UuidSchema = Type.String({ format: "uuid" });
const DateTimeSchema = Type.String({ format: "date-time" });
const NullableDateTime = Type.Union([DateTimeSchema, Type.Null()]);
const OpaqueJson = Type.Record(Type.String(), Type.Unknown());

export const ProviderCapabilitiesSchema = Type.Object(
  {
    discoveryKinds: Type.Array(Type.String()),
    categories: Type.Array(Type.String()),
    attributes: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

export const ProviderInfoSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    capabilities: ProviderCapabilitiesSchema,
    enabled: Type.Boolean(),
    holdReason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const ProviderDiagnosticSchema = Type.Object(
  {
    code: Type.String({ minLength: 1 }),
    severity: Type.Union([Type.Literal("info"), Type.Literal("warning"), Type.Literal("error")]),
  },
  { additionalProperties: false },
);

export const ProviderDiscoveryRequestSchema = Type.Object(
  {
    parentRef: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    requestId: UuidSchema,
  },
  { additionalProperties: false },
);

export const ProviderDiscoveryItemSchema = Type.Object(
  {
    ref: Type.String({ minLength: 1 }),
    displayName: Type.String({ minLength: 1 }),
    kind: Type.String({ minLength: 1 }),
    hasChildren: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const ProviderDiscoveryPageSchema = Type.Object(
  {
    providerId: Type.String({ minLength: 1 }),
    items: Type.Array(ProviderDiscoveryItemSchema),
    nextCursor: Type.Optional(Type.String()),
    sourceTimestamp: Type.Optional(Type.String({ format: "date-time" })),
    stale: Type.Boolean(),
    diagnostics: Type.Array(ProviderDiagnosticSchema),
  },
  { additionalProperties: false },
);

export const ProviderSnapshotRequestSchema = Type.Object(
  {
    scopeRef: Type.String({ minLength: 1, maxLength: 1000 }),
    requestId: UuidSchema,
  },
  { additionalProperties: false },
);

export const ProviderSnapshotOfficialitySchema = Type.Union([
  Type.Literal("confirmed"),
  Type.Literal("unconfirmed"),
  Type.Literal("unknown"),
]);

export const ProviderSnapshotMatchPreviewSchema = Type.Object(
  {
    homeName: Type.String({ minLength: 1 }),
    awayName: Type.String({ minLength: 1 }),
    scheduledDate: Type.Union([Type.String({ format: "date" }), Type.Null()]),
    scheduledTime: Type.Union([Type.String({ pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" }), Type.Null()]),
    venue: Type.Union([Type.String(), Type.Null()]),
    status: Type.Union([
      Type.Literal("scheduled"), Type.Literal("to_be_scheduled"), Type.Literal("postponed"),
      Type.Literal("cancelled"), Type.Literal("completed"), Type.Literal("unknown"),
    ]),
    reportedResult: Type.Union([
      Type.Object({
        homeScore: Type.Integer({ minimum: 0, maximum: 99 }),
        awayScore: Type.Integer({ minimum: 0, maximum: 99 }),
        officiality: ProviderSnapshotOfficialitySchema,
      }, { additionalProperties: false }),
      Type.Null(),
    ]),
  },
  { additionalProperties: false },
);

export const ProviderSnapshotSummarySchema = Type.Object(
  {
    snapshotId: UuidSchema,
    validAcquisition: Type.Boolean(),
    requiresCompetitionMetadata: Type.Boolean(),
    suggestedCompetitionName: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
    participantsAvailable: Type.Boolean(),
    participants: Type.Array(Type.Object(
      {
        ref: Type.String({ minLength: 1 }),
        displayName: Type.String({ minLength: 1 }),
        clubName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        logoRef: Type.Optional(Type.Union([Type.String({ format: "uri" }), Type.Null()])),
      },
      { additionalProperties: false },
    )),
    matchPreview: Type.Array(ProviderSnapshotMatchPreviewSchema),
    officiality: ProviderSnapshotOfficialitySchema,
    status: Type.Union([Type.Literal("available"), Type.Literal("stale"), Type.Literal("unavailable")]),
    acquiredAt: Type.Optional(DateTimeSchema),
    expiresAt: NullableDateTime,
    diagnostics: Type.Array(ProviderDiagnosticSchema),
  },
  { additionalProperties: false },
);

export const CompetitionImportMetadataSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    category: CompetitionCategorySchema,
    isOfficial: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const CompetitionImportRequestSchema = Type.Object(
  {
    providerId: Type.String({ minLength: 1 }),
    sourceRef: OpaqueJson,
    snapshotId: UuidSchema,
    seasonId: UuidSchema,
    ourParticipantRef: Type.String({ minLength: 1, maxLength: 200 }),
    confirmedSchedule: Type.Literal(true),
    opponentMappings: Type.Optional(Type.Array(Type.Object(
      {
        participantRef: Type.String({ minLength: 1, maxLength: 200 }),
        opponentId: Type.Union([UuidSchema, Type.Null()]),
      },
      { additionalProperties: false },
    ))),
    competitionMetadata: Type.Optional(CompetitionImportMetadataSchema),
    timeZone: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()])),
    requestId: UuidSchema,
  },
  { additionalProperties: false },
);

export const CompetitionImportResponseSchema = Type.Object(
  {
    competitionId: UuidSchema,
    bindingId: UuidSchema,
    matchIds: Type.Array(UuidSchema),
    participantIds: Type.Array(UuidSchema),
  },
  { additionalProperties: false },
);

export const ProviderBindingSchema = Type.Object(
  {
    bindingId: UuidSchema,
    competitionId: UuidSchema,
    providerId: Type.String(),
    sourceRef: OpaqueJson,
    ourExternalParticipantRef: Type.String(),
    boundAtUtc: DateTimeSchema,
    cutoffAtUtc: DateTimeSchema,
    unboundAtUtc: NullableDateTime,
    timeZone: Type.Union([Type.String(), Type.Null()]),
    revision: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const ProviderBindingPutRequestSchema = Type.Object(
  {
    providerId: Type.String({ minLength: 1 }),
    sourceRef: OpaqueJson,
    ourExternalParticipantRef: Type.String({ minLength: 1, maxLength: 200 }),
    requestId: UuidSchema,
    expectedRevision: Type.Integer({ minimum: 0 }),
    timeZone: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()])),
  },
  { additionalProperties: false },
);

export const ProviderBindingDetachRequestSchema = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    requestId: UuidSchema,
    expectedRevision: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const ProviderSyncNowRequestSchema = Type.Object(
  { requestId: UuidSchema },
  { additionalProperties: false },
);

export const ProviderSyncRunSchema = Type.Object(
  {
    runId: UuidSchema,
    bindingId: UuidSchema,
    trigger: Type.Union([Type.Literal("scheduled"), Type.Literal("admin")]),
    state: Type.Union([
      Type.Literal("pending"),
      Type.Literal("running"),
      Type.Literal("completed"),
      Type.Literal("blocked"),
      Type.Literal("failed"),
    ]),
    diagnosticsCode: Type.Union([Type.String(), Type.Null()]),
    startedAt: NullableDateTime,
    completedAt: NullableDateTime,
    appliedCount: Type.Integer({ minimum: 0 }),
    conflictCount: Type.Integer({ minimum: 0 }),
    createdAt: DateTimeSchema,
  },
  { additionalProperties: false },
);

export const ProviderConflictSchema = Type.Object(
  {
    id: UuidSchema,
    bindingId: UuidSchema,
    snapshotId: UuidSchema,
    matchId: Type.Union([UuidSchema, Type.Null()]),
    category: Type.String(),
    reasonCode: Type.String(),
    candidateGroup: Type.Unknown(),
    state: Type.Union([Type.Literal("pending"), Type.Literal("resolved"), Type.Literal("stale")]),
    revision: Type.Integer({ minimum: 0 }),
    resolution: Type.Union([Type.Unknown(), Type.Null()]),
    actorSubject: Type.Union([Type.String(), Type.Null()]),
    resolvedAt: NullableDateTime,
    createdAt: DateTimeSchema,
  },
  { additionalProperties: false },
);

export const ProviderConflictResolveRequestSchema = Type.Object(
  {
    expectedRevision: Type.Integer({ minimum: 0 }),
    resolution: Type.Unknown(),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    requestId: UuidSchema,
  },
  { additionalProperties: false },
);

/** Safe, curated provider facts for the protected Admin match detail. */
export const ProviderMatchDetailsSchema = Type.Union([
  Type.Object({
    providerId: Type.String({ minLength: 1 }),
    acquiredAt: DateTimeSchema,
    homeName: Type.Union([Type.String(), Type.Null()]),
    awayName: Type.Union([Type.String(), Type.Null()]),
    scheduledDate: Type.Union([Type.String({ format: "date" }), Type.Null()]),
    scheduledTime: Type.Union([Type.String({ pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" }), Type.Null()]),
    venue: Type.Union([Type.String(), Type.Null()]),
    status: MatchStatusResponseSchema,
    scheduleRevision: Type.Integer({ minimum: 0 }),
    reportedResult: Type.Union([
      Type.Object({
        homeScore: Type.Integer({ minimum: 0, maximum: 99 }),
        awayScore: Type.Integer({ minimum: 0, maximum: 99 }),
        officiality: ProviderSnapshotOfficialitySchema,
      }, { additionalProperties: false }),
      Type.Null(),
    ]),
  }, { additionalProperties: false }),
  Type.Null(),
]);

export type ProviderCapabilitiesDto = Static<typeof ProviderCapabilitiesSchema>;
export type ProviderInfoDto = Static<typeof ProviderInfoSchema>;
export type ProviderDiscoveryPageDto = Static<typeof ProviderDiscoveryPageSchema>;
export type ProviderSnapshotSummaryDto = Static<typeof ProviderSnapshotSummarySchema>;
export type CompetitionImportRequest = Static<typeof CompetitionImportRequestSchema>;
export type CompetitionImportResponse = Static<typeof CompetitionImportResponseSchema>;
export type ProviderBindingDto = Static<typeof ProviderBindingSchema>;
export type ProviderBindingPutRequest = Static<typeof ProviderBindingPutRequestSchema>;
export type ProviderBindingDetachRequest = Static<typeof ProviderBindingDetachRequestSchema>;
export type ProviderSyncNowRequest = Static<typeof ProviderSyncNowRequestSchema>;
export type ProviderSyncRunDto = Static<typeof ProviderSyncRunSchema>;
export type ProviderConflictDto = Static<typeof ProviderConflictSchema>;
export type ProviderConflictResolveRequest = Static<typeof ProviderConflictResolveRequestSchema>;
export type ProviderMatchDetailsDto = Static<typeof ProviderMatchDetailsSchema>;
