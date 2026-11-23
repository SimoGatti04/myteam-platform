import { Type, type Static } from "@sinclair/typebox";
import {
  MatchEventKindSchema,
  MatchEventSideSchema,
  MatchEventSubtypeSchema,
  MatchMinuteSchema,
} from "./platform.js";

const Uuid = Type.String({ format: "uuid" });
const DateTime = Type.String({ format: "date-time" });
const Score = Type.Integer({ minimum: 0, maximum: 99 });

/**
 * D4/W9 active-owner command contract.
 *
 * `commandId` is the client's stable UUID and doubles as the persisted
 * `match_events.client_event_id`: the ACK is correlated with that exact row.
 * Scores and timer are separate commands. A goal event now updates the
 * authoritative score atomically with the event insert.
 */
export const LiveMatchEventCommandPayloadSchema = Type.Object(
  {
    kind: MatchEventKindSchema,
    side: Type.Optional(MatchEventSideSchema),
    creditedSide: Type.Optional(MatchEventSideSchema),
    subtype: Type.Optional(Type.Union([MatchEventSubtypeSchema, Type.Null()])),
    period: Type.Optional(Type.Union([Type.Null(), Type.Integer({ minimum: 1 })])),
    periodIndex: Type.Optional(Type.Union([Type.Null(), Type.Integer({ minimum: 1 })])),
    minute: Type.Optional(Type.Union([Type.Null(), MatchMinuteSchema])),
    playerId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    assistPlayerId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    subjectId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    scorerSubjectId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    assistSubjectId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    outSubjectId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    inSubjectId: Type.Optional(Type.Union([Uuid, Type.Null()])),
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

/** Score projection captured by the delta ledger at the moment of apply. */
export const LiveMatchEventScoreSchema = Type.Object(
  {
    teamScore: Type.Union([Score, Type.Null()]),
    opponentScore: Type.Union([Score, Type.Null()]),
    homeScore: Type.Union([Score, Type.Null()]),
    awayScore: Type.Union([Score, Type.Null()]),
    revision: Type.Integer({ minimum: 1 }),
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
    /** Present only when the command changed the authoritative score. */
    score: Type.Optional(Type.Union([LiveMatchEventScoreSchema, Type.Null()])),
  },
  { additionalProperties: false },
);

export type LiveMatchEventCommand = Static<typeof LiveMatchEventCommandSchema>;
export type LiveMatchEventScore = Static<typeof LiveMatchEventScoreSchema>;
export type LiveCommandAck = Static<typeof LiveCommandAckSchema>;

/**
 * A2.4/D5: an on-field substitution is one atomic command that closes the
 * outgoing subject's open participation interval and opens the incoming one at
 * the same persisted total-ms instant, records the match event and its audit.
 * The clock is read, never advanced, by this command.
 */
export const LiveMatchSubstitutionCommandSchema = Type.Object(
  {
    commandId: Uuid,
    matchId: Uuid,
    outSubjectId: Uuid,
    inSubjectId: Uuid,
  },
  { additionalProperties: false },
);

export const LiveMatchSubstitutionAckSchema = Type.Object(
  {
    receiptId: Uuid,
    commandId: Uuid,
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    kind: Type.Literal("match.substitution"),
    status: Type.Literal("applied"),
    eventId: Uuid,
    outSubjectId: Uuid,
    inSubjectId: Uuid,
    periodIndex: Type.Integer({ minimum: 1 }),
    elapsedTotalMs: Type.Integer({ minimum: 0 }),
    clockRevision: Type.Integer({ minimum: 1 }),
    appliedAt: DateTime,
  },
  { additionalProperties: false },
);

export type LiveMatchSubstitutionCommand = Static<typeof LiveMatchSubstitutionCommandSchema>;
export type LiveMatchSubstitutionAck = Static<typeof LiveMatchSubstitutionAckSchema>;
