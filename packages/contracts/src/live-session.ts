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
  },
  { additionalProperties: false },
);

export const LiveSessionAcquiredSchema = Type.Object(
  {
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    startedAt: Type.String({ format: "date-time" }),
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
    endedAt: Type.String({ format: "date-time" }),
    endedBy: Type.String(),
    termination: Type.Union([Type.Literal("owner"), Type.Literal("emergency")]),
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
