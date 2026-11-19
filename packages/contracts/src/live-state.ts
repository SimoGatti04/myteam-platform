import { Type, type Static } from "@sinclair/typebox";
import { MatchResultSchema, MatchSchema, MatchEventKindSchema, MatchEventSideSchema, MatchPeriodSchema, MatchMinuteSchema } from "./platform.js";

const Uuid = Type.String({ format: "uuid" });
const DateTime = Type.String({ format: "date-time" });

export const LiveMatchStateSessionSchema = Type.Object({
  sessionId: Uuid,
  matchId: Uuid,
  clientId: Type.String(),
  state: Type.Union([Type.Literal("active"), Type.Literal("terminated")]),
  startedAt: DateTime,
  endedAt: Type.Union([DateTime, Type.Null()]),
}, { additionalProperties: false });

export const LiveMatchStateEventSchema = Type.Object({
  receiptId: Uuid,
  commandId: Type.Union([Uuid, Type.Null()]),
  matchId: Uuid,
  kind: MatchEventKindSchema,
  side: MatchEventSideSchema,
  period: MatchPeriodSchema,
  minute: MatchMinuteSchema,
  player: Type.Union([Type.Object({ id: Uuid, displayName: Type.String() }), Type.Null()]),
  assist: Type.Union([Type.Object({ id: Uuid, displayName: Type.String() }), Type.Null()]),
  createdAt: DateTime,
}, { additionalProperties: false });

/**
 * Consistent administrative recovery snapshot. `recordedResult` is only the
 * currently persisted match_results row; it is never inferred from events.
 * `clock` is null until a server-authoritative clock segment is persisted.
 */
export const LiveMatchStateSchema = Type.Object({
  session: Type.Union([LiveMatchStateSessionSchema, Type.Null()]),
  match: Type.Union([MatchSchema, Type.Null()]),
  recordedResult: Type.Union([MatchResultSchema, Type.Null()]),
  events: Type.Array(LiveMatchStateEventSchema),
  clock: Type.Null(),
}, { additionalProperties: false });

export type LiveMatchStateSession = Static<typeof LiveMatchStateSessionSchema>;
export type LiveMatchStateEvent = Static<typeof LiveMatchStateEventSchema>;
export type LiveMatchState = Static<typeof LiveMatchStateSchema>;
