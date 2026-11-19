import { Type, type Static } from "@sinclair/typebox";
import {
  MatchEventKindSchema,
  MatchEventSideSchema,
  MatchMinuteSchema,
  MatchPeriodSchema,
} from "./platform.js";

const Uuid = Type.String({ format: "uuid" });
const DateTime = Type.String({ format: "date-time" });

/**
 * D4/W9 active-owner command contract.
 *
 * `commandId` is the client's stable UUID and doubles as the persisted
 * `match_events.client_event_id`: the ACK is correlated with that exact row.
 * Scope is intentionally one existing generic sport write (a match event);
 * scores, timer and lineups are not part of this slice.
 */
export const LiveMatchEventCommandPayloadSchema = Type.Object(
  {
    kind: MatchEventKindSchema,
    side: MatchEventSideSchema,
    period: MatchPeriodSchema,
    minute: MatchMinuteSchema,
    playerId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    assistPlayerId: Type.Optional(Type.Union([Uuid, Type.Null()])),
  },
  { additionalProperties: false },
);

export const LiveMatchEventCommandSchema = Type.Object(
  {
    commandId: Uuid,
    matchId: Uuid,
    kind: Type.Literal("match.event"),
    payload: LiveMatchEventCommandPayloadSchema,
  },
  { additionalProperties: false },
);

/** `applied` is returned only after the match event transaction committed. */
export const LiveCommandAckSchema = Type.Object(
  {
    receiptId: Uuid,
    commandId: Uuid,
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    kind: Type.Literal("match.event"),
    status: Type.Literal("applied"),
    receivedAt: DateTime,
  },
  { additionalProperties: false },
);

export type LiveMatchEventCommand = Static<typeof LiveMatchEventCommandSchema>;
export type LiveCommandAck = Static<typeof LiveCommandAckSchema>;
