import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });

/**
 * D4/W9 LIVE ownership contracts.
 *
 * The possession proof is a server-generated secret returned only once, in the
 * acquisition response. Status, termination and error payloads never contain it.
 */
export const LiveSessionAcquireRequestSchema = Type.Object(
  {
    matchId: Uuid,
    clientId: Type.String({ minLength: 1, maxLength: 200 }),
  },
  { additionalProperties: false },
);

export const LiveSessionCloseRequestSchema = Type.Object(
  {
    matchId: Uuid,
    sessionId: Uuid,
    clientId: Type.String({ minLength: 1, maxLength: 200 }),
    possessionProof: Type.String({ minLength: 16, maxLength: 200 }),
  },
  { additionalProperties: false },
);

export const LiveSessionResumeRequestSchema = Type.Object(
  {
    matchId: Uuid,
    sessionId: Uuid,
    clientId: Type.String({ minLength: 1, maxLength: 200 }),
    possessionProof: Type.String({ minLength: 16, maxLength: 200 }),
  },
  { additionalProperties: false },
);

export const LiveSessionEmergencyTerminateRequestSchema = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    matchId: Type.Optional(Uuid),
    sessionId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

/** Admin status projection: deliberately excludes the possession proof. */
export const LiveSessionSchema = Type.Object(
  {
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    startedAt: Type.String({ format: "date-time" }),
    autoCloseAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const LiveSessionAcquiredSchema = Type.Object(
  {
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    startedAt: Type.String({ format: "date-time" }),
    autoCloseAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
    possessionProof: Type.String(),
  },
  { additionalProperties: false },
);

export const TerminatedLiveSessionSchema = Type.Object(
  {
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    startedAt: Type.String({ format: "date-time" }),
    autoCloseAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
    endedAt: Type.String({ format: "date-time" }),
    endedBy: Type.String(),
    termination: Type.Union([Type.Literal("owner"), Type.Literal("emergency"), Type.Literal("timeout")]),
    reason: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export type LiveSessionAcquireRequest = Static<typeof LiveSessionAcquireRequestSchema>;
export type LiveSessionCloseRequest = Static<typeof LiveSessionCloseRequestSchema>;
export type LiveSessionResumeRequest = Static<typeof LiveSessionResumeRequestSchema>;
export type LiveSessionEmergencyTerminateRequest = Static<typeof LiveSessionEmergencyTerminateRequestSchema>;
export type LiveSession = Static<typeof LiveSessionSchema>;
export type LiveSessionAcquired = Static<typeof LiveSessionAcquiredSchema>;

export const LiveTimeoutPolicySchema = Type.Object({
  maxSessionDurationSeconds: Type.Union([Type.Integer({ minimum: 60, maximum: 86400 }), Type.Null()]),
  revision: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

export const LiveTimeoutPolicyUpdateSchema = Type.Object({
  maxSessionDurationSeconds: Type.Union([Type.Integer({ minimum: 60, maximum: 86400 }), Type.Null()]),
  expectedRevision: Type.Integer({ minimum: 1 }),
  reason: Type.String({ minLength: 1, maxLength: 500 }),
}, { additionalProperties: false });

export type LiveTimeoutPolicy = Static<typeof LiveTimeoutPolicySchema>;
export type LiveTimeoutPolicyUpdate = Static<typeof LiveTimeoutPolicyUpdateSchema>;

/**
 * A2.5 same-match new session. `requestId` is the client's durable idempotency
 * key: a retried request never opens a second LIVE and never reissues a proof.
 */
export const LiveSessionNewSameMatchRequestSchema = Type.Object(
  {
    matchId: Uuid,
    clientId: Type.String({ minLength: 1, maxLength: 200 }),
    expectedEndedSessionId: Uuid,
    requestId: Uuid,
    reason: Type.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false },
);

/**
 * A2.5 consented transfer request. The source client freezes new enqueues and
 * attests a fully applied journal up to `expectedQueueHighWatermark`.
 */
export const LiveSessionTransferRequestSchema = Type.Object(
  {
    matchId: Uuid,
    sessionId: Uuid,
    clientId: Type.String({ minLength: 1, maxLength: 200 }),
    possessionProof: Type.String({ minLength: 16, maxLength: 200 }),
    targetClientId: Type.String({ minLength: 1, maxLength: 200 }),
    expectedQueueHighWatermark: Type.Integer({ minimum: 0 }),
    attestedPendingCount: Type.Literal(0),
    attestedInFlightCount: Type.Literal(0),
    /** Required when device-scoped transfer invitations are enabled. */
    invitationId: Type.Optional(Uuid),
    /** Durable idempotency key for recovery after a lost request response. */
    requestId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

export const LiveSessionTransferAcceptRequestSchema = Type.Object(
  {
    transferId: Uuid,
    matchId: Uuid,
    sessionId: Uuid,
    targetClientId: Type.String({ minLength: 1, maxLength: 200 }),
    /** A3 device binding; required when transfer invitations are enabled. */
    recipientDeviceProof: Type.Optional(Type.String({ minLength: 32, maxLength: 200 })),
    /** A1 proof created and persisted by the recipient before this request. */
    newPossessionProof: Type.Optional(Type.String({ minLength: 32, maxLength: 200 })),
  },
  { additionalProperties: false },
);

export const LiveSessionTransferCancelRequestSchema = Type.Object(
  {
    transferId: Uuid,
    matchId: Uuid,
    sessionId: Uuid,
    clientId: Type.String({ minLength: 1, maxLength: 200 }),
    possessionProof: Type.String({ minLength: 16, maxLength: 200 }),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false },
);

export const LiveSessionTransferCancelledSchema = Type.Object(
  {
    transferId: Uuid,
    status: Type.Literal("cancelled"),
    cancelledAt: Type.String({ format: "date-time" }),
  },
  { additionalProperties: false },
);

export const LiveSessionTransferSchema = Type.Object(
  {
    transferId: Uuid,
    sessionId: Uuid,
    matchId: Uuid,
    fromClientId: Type.String(),
    targetClientId: Type.String(),
    expectedQueueHighWatermark: Type.Integer({ minimum: 0 }),
    status: Type.Union([Type.Literal("pending"), Type.Literal("accepted"), Type.Literal("cancelled")]),
    requestedAt: Type.String({ format: "date-time" }),
  },
  { additionalProperties: false },
);

export const LiveSessionTransferInboxRequestSchema = Type.Object({
  targetClientId: Type.String({ minLength: 1, maxLength: 200 }),
  deviceProof: Type.String({ minLength: 32, maxLength: 200 }),
}, { additionalProperties: false });

export const LiveSessionTransferInboxResponseSchema = Type.Object({
  transfer: Type.Union([Type.Null(), Type.Object({
    transferId: Uuid,
    sessionId: Uuid,
    matchId: Uuid,
    status: Type.Union([Type.Literal("pending"), Type.Literal("accepted"), Type.Literal("cancelled")]),
  }, { additionalProperties: false })]),
}, { additionalProperties: false });

export const LiveSessionTransferStatusRequestSchema = Type.Object({
  sessionId: Uuid,
  matchId: Uuid,
  clientId: Type.String({ minLength: 1, maxLength: 200 }),
  requestId: Uuid,
  possessionProof: Type.String({ minLength: 16, maxLength: 200 }),
}, { additionalProperties: false });

export const LiveSessionTransferStatusResponseSchema = Type.Object({
  transferId: Uuid,
  sessionId: Uuid,
  matchId: Uuid,
  status: Type.Union([Type.Literal("pending"), Type.Literal("accepted"), Type.Literal("cancelled")]),
}, { additionalProperties: false });

export const LiveSessionTransferAcceptedSchema = Type.Object({
  status: Type.Literal("accepted"),
  transferId: Uuid,
  session: LiveSessionSchema,
}, { additionalProperties: false });

export type LiveSessionNewSameMatchRequest = Static<typeof LiveSessionNewSameMatchRequestSchema>;
export type LiveSessionTransferRequest = Static<typeof LiveSessionTransferRequestSchema>;
export type LiveSessionTransferAcceptRequest = Static<typeof LiveSessionTransferAcceptRequestSchema>;
export type LiveSessionTransferCancelRequest = Static<typeof LiveSessionTransferCancelRequestSchema>;
export type LiveSessionTransfer = Static<typeof LiveSessionTransferSchema>;
export type LiveSessionTransferInboxRequest = Static<typeof LiveSessionTransferInboxRequestSchema>;
export type LiveSessionTransferStatusRequest = Static<typeof LiveSessionTransferStatusRequestSchema>;

export const LiveTransferInvitationCreateRequestSchema = Type.Object({
  targetClientId: Type.String({ minLength: 1, maxLength: 200 }),
  deviceProof: Type.String({ minLength: 32, maxLength: 200 }),
  requestId: Uuid,
}, { additionalProperties: false });

export const LiveTransferInvitationCreateResponseSchema = Type.Object({
  invitationId: Uuid,
  displayCode: Type.String({ pattern: "^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$" }),
  expiresAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });

export const LiveTransferInvitationRevokeRequestSchema = Type.Object({
  targetClientId: Type.String({ minLength: 1, maxLength: 200 }),
  deviceProof: Type.String({ minLength: 32, maxLength: 200 }),
  requestId: Uuid,
}, { additionalProperties: false });

export const LiveTransferInvitationRevokeResponseSchema = Type.Object({
  invitationId: Uuid,
  status: Type.Literal("revoked"),
  revokedAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });

export type LiveTransferInvitationCreateRequest = Static<typeof LiveTransferInvitationCreateRequestSchema>;
export type LiveTransferInvitationRevokeRequest = Static<typeof LiveTransferInvitationRevokeRequestSchema>;

export const LiveTransferInvitationResolveRequestSchema = Type.Object({
  displayCode: Type.String({ minLength: 10, maxLength: 11 }),
  matchId: Uuid,
  sessionId: Uuid,
  clientId: Type.String({ minLength: 1, maxLength: 200 }),
  possessionProof: Type.String({ minLength: 16, maxLength: 200 }),
}, { additionalProperties: false });

export const LiveTransferInvitationResolveResponseSchema = Type.Object({
  invitationId: Uuid,
  targetClientId: Type.String({ minLength: 1, maxLength: 200 }),
}, { additionalProperties: false });

export type LiveTransferInvitationResolveRequest = Static<typeof LiveTransferInvitationResolveRequestSchema>;
