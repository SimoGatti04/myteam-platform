import { Type, type Static } from "@sinclair/typebox";
import {
  MatchResultSchema, MatchSchema, MatchEventKindSchema, MatchEventSideSchema,
  MatchEventSubtypeSchema, MatchEventSubjectSchema, MatchMinuteSchema, MatchPeriodSchema,
} from "./platform.js";
import { LiveSportClockSchema } from "./live-sport-clock.js";

const Uuid = Type.String({ format: "uuid" });
const DateTime = Type.String({ format: "date-time" });

export const LiveMatchStateSessionSchema = Type.Object({
  sessionId: Uuid,
  matchId: Uuid,
  clientId: Type.String(),
  state: Type.Union([Type.Literal("active"), Type.Literal("terminated")]),
  startedAt: DateTime,
  autoCloseAt: Type.Union([DateTime, Type.Null()]),
  endedAt: Type.Union([DateTime, Type.Null()]),
}, { additionalProperties: false });

export const LiveMatchStateEventSchema = Type.Object({
  receiptId: Uuid,
  commandId: Type.Union([Uuid, Type.Null()]),
  matchId: Uuid,
  kind: MatchEventKindSchema,
  side: MatchEventSideSchema,
  creditedSide: MatchEventSideSchema,
  subtype: Type.Union([MatchEventSubtypeSchema, Type.Null()]),
  period: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  periodIndex: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  minute: Type.Union([MatchMinuteSchema, Type.Null()]),
  elapsedPeriodMs: Type.Optional(Type.Integer({ minimum: 0 })),
  player: Type.Union([Type.Object({ id: Uuid, displayName: Type.String() }), Type.Null()]),
  assist: Type.Union([Type.Object({ id: Uuid, displayName: Type.String() }), Type.Null()]),
  subject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
  scorerSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
  assistSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
  outSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
  inSubject: Type.Union([MatchEventSubjectSchema, Type.Null()]),
  createdAt: DateTime,
}, { additionalProperties: false });

export const LiveMatchPeriodTransitionSchema = Type.Object({
  commandId: Uuid,
  periodIndex: Type.Integer({ minimum: 2 }),
  previousPeriodElapsedMs: Type.Integer({ minimum: 0 }),
  elapsedTotalMs: Type.Integer({ minimum: 0 }),
  appliedAt: DateTime,
  canUndo: Type.Boolean(),
  undone: Type.Boolean(),
}, { additionalProperties: false });

const Score = Type.Integer({ minimum: 0, maximum: 99 });

/**
 * Explicit LIVE score command: an administrative score set performed by the
 * owning LIVE session. It writes the match score datum without concluding the
 * match; `commandId` is the durable idempotency key.
 */
export const LiveMatchScoreCommandSchema = Type.Object({
  commandId: Uuid,
  matchId: Uuid,
  teamScore: Score,
  opponentScore: Score,
}, { additionalProperties: false });

export const LiveMatchClockCommandSchema = Type.Object({
  commandId: Uuid,
  matchId: Uuid,
  /** Compare-and-set head prevents stale offline checkpoints overwriting newer state. */
  expectedPreviousCommandId: Type.Union([Uuid, Type.Null()]),
  period: MatchPeriodSchema,
  elapsedSeconds: Type.Integer({ minimum: 0, maximum: 86400 }),
  /** This increment persists paused checkpoints only; a running clock is not yet supported. */
  running: Type.Literal(false),
}, { additionalProperties: false });

export const LiveMatchClockAckSchema = Type.Object({
  receiptId: Uuid,
  commandId: Uuid,
  sessionId: Uuid,
  matchId: Uuid,
  clientId: Type.String(),
  kind: Type.Literal("match.clock"),
  status: Type.Literal("applied"),
  recordedAt: DateTime,
  period: MatchPeriodSchema,
  elapsedSeconds: Type.Integer({ minimum: 0, maximum: 86400 }),
  running: Type.Literal(false),
}, { additionalProperties: false });

export const LiveMatchClockSchema = Type.Object({
  sessionId: Uuid,
  commandId: Uuid,
  period: MatchPeriodSchema,
  elapsedSeconds: Type.Integer({ minimum: 0, maximum: 86400 }),
  running: Type.Literal(false),
  recordedAt: DateTime,
}, { additionalProperties: false });

export const LiveMatchScoreAckSchema = Type.Object({
  receiptId: Uuid,
  commandId: Uuid,
  sessionId: Uuid,
  matchId: Uuid,
  clientId: Type.String(),
  kind: Type.Literal("match.score"),
  status: Type.Literal("applied"),
  receivedAt: DateTime,
  teamScore: Score,
  opponentScore: Score,
}, { additionalProperties: false });

/**
 * Current persisted score of the snapshot match, with provenance and finality.
 * It is the same `match_results` row exposed as `recordedResult`, never a second
 * score store and never derived from the event timeline.
 */
export const LiveMatchScoreSchema = Type.Object({
  teamScore: Score,
  opponentScore: Score,
  updatedAt: DateTime,
  isFinal: Type.Boolean(),
  provenance: Type.Union([
    Type.Literal("live_command"),
    Type.Literal("admin_entry"),
    Type.Literal("external_official"),
    Type.Literal("external_unofficial"),
  ]),
  commandId: Type.Union([Uuid, Type.Null()]),
}, { additionalProperties: false });

/**
 * Consistent administrative recovery snapshot. `recordedResult` is only the
 * currently persisted match_results row; it is never inferred from events.
 * `score` projects the same row with provenance/finality. `clock` is null until
 * a server-authoritative clock segment is persisted.
 */
export const LiveMatchStateSchema = Type.Object({
  session: Type.Union([LiveMatchStateSessionSchema, Type.Null()]),
  match: Type.Union([MatchSchema, Type.Null()]),
  recordedResult: Type.Union([MatchResultSchema, Type.Null()]),
  score: Type.Union([LiveMatchScoreSchema, Type.Null()]),
  clock: Type.Union([LiveMatchClockSchema, LiveSportClockSchema, Type.Null()]),
  events: Type.Array(LiveMatchStateEventSchema),
  periodTransitions: Type.Array(LiveMatchPeriodTransitionSchema),
}, { additionalProperties: false });

export type LiveMatchStateSession = Static<typeof LiveMatchStateSessionSchema>;
export type LiveMatchStateEvent = Static<typeof LiveMatchStateEventSchema>;
export type LiveMatchPeriodTransition = Static<typeof LiveMatchPeriodTransitionSchema>;
export type LiveMatchState = Static<typeof LiveMatchStateSchema>;
export type LiveMatchScore = Static<typeof LiveMatchScoreSchema>;
export type LiveMatchClock = Static<typeof LiveMatchClockSchema>;
export type LiveMatchClockCommand = Static<typeof LiveMatchClockCommandSchema>;
export type LiveMatchClockAck = Static<typeof LiveMatchClockAckSchema>;
export type LiveMatchScoreCommand = Static<typeof LiveMatchScoreCommandSchema>;
export type LiveMatchScoreAck = Static<typeof LiveMatchScoreAckSchema>;
