import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });
const ClockCommandBase = {
  commandId: Uuid,
  matchId: Uuid,
  sessionId: Uuid,
  clientId: Type.String({ minLength: 1, maxLength: 200 }),
  expectedClockRevision: Type.Integer({ minimum: 0 }),
};

export const LiveSportClockCommandSchema = Type.Union([
  Type.Object({ ...ClockCommandBase, kind: Type.Literal("start"), periodIndex: Type.Integer({ minimum: 1 }) }),
  Type.Object({ ...ClockCommandBase, kind: Type.Literal("pause") }),
  Type.Object({ ...ClockCommandBase, kind: Type.Literal("resume") }),
  Type.Object({ ...ClockCommandBase, kind: Type.Literal("next_period") }),
  Type.Object({ ...ClockCommandBase, kind: Type.Literal("adjust"), periodIndex: Type.Integer({ minimum: 1 }), elapsedPeriodMs: Type.Integer({ minimum: 0 }), elapsedTotalMs: Type.Integer({ minimum: 0 }), reason: Type.String({ minLength: 1, maxLength: 500 }) }),
]);

export const LiveSportClockAckSchema = Type.Object({
  receiptId: Uuid,
  commandId: Uuid,
  sessionId: Uuid,
  matchId: Uuid,
  clientId: Type.String(),
  kind: Type.Union([Type.Literal("start"), Type.Literal("pause"), Type.Literal("resume"), Type.Literal("next_period"), Type.Literal("adjust")]),
  status: Type.Literal("applied"),
  periodIndex: Type.Integer({ minimum: 1 }),
  elapsedPeriodMs: Type.Integer({ minimum: 0 }),
  elapsedTotalMs: Type.Integer({ minimum: 0 }),
  running: Type.Boolean(),
  runningSinceUtc: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  revision: Type.Integer({ minimum: 1 }),
  appliedAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });

export const LiveSportClockSchema = Type.Object({
  sessionId: Uuid,
  commandId: Uuid,
  periodIndex: Type.Integer({ minimum: 1 }),
  elapsedPeriodMs: Type.Integer({ minimum: 0 }),
  elapsedTotalMs: Type.Integer({ minimum: 0 }),
  running: Type.Boolean(),
  runningSinceUtc: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  serverNowUtc: Type.String({ format: "date-time" }),
  revision: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

export const LiveStartingLineupCommandSchema = Type.Object({
  commandId: Uuid,
  matchId: Uuid,
  sessionId: Uuid,
  clientId: Type.String({ minLength: 1, maxLength: 200 }),
  expectedClockRevision: Type.Integer({ minimum: 1 }),
  subjectIds: Type.Array(Uuid, { minItems: 1, maxItems: 5, uniqueItems: true }),
}, { additionalProperties: false });

export const LiveStartingLineupAckSchema = Type.Object({
  receiptId: Uuid,
  commandId: Uuid,
  sessionId: Uuid,
  matchId: Uuid,
  clientId: Type.String(),
  kind: Type.Literal("match.starting_lineup"),
  status: Type.Literal("applied"),
  subjectIds: Type.Array(Uuid, { minItems: 1, maxItems: 5, uniqueItems: true }),
  elapsedTotalMs: Type.Integer({ minimum: 0 }),
  clockRevision: Type.Integer({ minimum: 1 }),
  appliedAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });

export type LiveSportClockCommand = Static<typeof LiveSportClockCommandSchema>;
export type LiveSportClockAck = Static<typeof LiveSportClockAckSchema>;
export type LiveSportClock = Static<typeof LiveSportClockSchema>;
export type LiveStartingLineupCommand = Static<typeof LiveStartingLineupCommandSchema>;
export type LiveStartingLineupAck = Static<typeof LiveStartingLineupAckSchema>;
