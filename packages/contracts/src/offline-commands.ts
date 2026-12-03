import { Type, type Static } from "@sinclair/typebox";

const Uuid = Type.String({ format: "uuid" });

/** Client command kinds stay opaque slugs; the Core never interprets them here. */
export const OFFLINE_COMMAND_KIND_PATTERN = "^[A-Za-z0-9._-]{1,80}$";
/** Byte budget for the opaque payload, enforced on the canonical JSON encoding. */
export const OFFLINE_COMMAND_MAX_PAYLOAD_BYTES = 8192;

/**
 * D4/W9 reconciliation custody: an offline command that can no longer be applied
 * automatically is stored for administrator reconciliation. The possession proof
 * is the same session-scoped possession credential used by LIVE owner writes; it is hashed
 * server-side and never returned.
 */
export const OfflineCommandEnqueueRequestSchema = Type.Object(
  {
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String({ minLength: 1, maxLength: 200 }),
    possessionProof: Type.String({ minLength: 16, maxLength: 200 }),
    commandId: Uuid,
    kind: Type.String({ minLength: 1, maxLength: 80, pattern: OFFLINE_COMMAND_KIND_PATTERN }),
    payload: Type.Unknown(),
    /** Client enqueue time: untrusted metadata, never a server timestamp. */
    enqueuedAt: Type.Optional(Type.String({ format: "date-time" })),
  },
  { additionalProperties: false },
);

/** Receipt proves durable custody only; it never claims a sporting effect. */
export const OfflineCommandReceiptSchema = Type.Object(
  {
    receiptId: Uuid,
    commandId: Uuid,
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    kind: Type.String(),
    status: Type.Literal("acceptedForReconciliation"),
    receivedAt: Type.String({ format: "date-time" }),
  },
  { additionalProperties: false },
);

export type OfflineCommandEnqueueRequest = Static<typeof OfflineCommandEnqueueRequestSchema>;
export type OfflineCommandReceipt = Static<typeof OfflineCommandReceiptSchema>;


/** Read-only administrative projection of one durable reconciliation receipt. */
export const OfflineCommandInboxItemSchema = Type.Object(
  {
    receiptId: Uuid,
    commandId: Uuid,
    sessionId: Uuid,
    matchId: Uuid,
    clientId: Type.String(),
    kind: Type.String(),
    enqueuedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
    receivedAt: Type.String({ format: "date-time" }),
    status: Type.Literal("acceptedForReconciliation"),
    /** Present after an administrator records the terminal decision. */
    resolution: Type.Optional(Type.Union([Type.Literal("applied"), Type.Literal("archived")])),
    resolvedAt: Type.Optional(Type.Union([Type.String({ format: "date-time" }), Type.Null()])),
    appliedEventId: Type.Optional(Type.Union([Uuid, Type.Null()])),
  },
  { additionalProperties: false },
);

export const OfflineCommandInboxQuerySchema = Type.Object(
  {
    matchId: Type.Optional(Uuid),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })),
  },
  { additionalProperties: false },
);

export const OfflineCommandInboxPageSchema = Type.Object(
  {
    items: Type.Array(OfflineCommandInboxItemSchema),
    nextOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const OfflineCommandReceiptParamsSchema = Type.Object(
  { receiptId: Uuid },
  { additionalProperties: false },
);

export const OfflineCommandInboxDetailSchema = Type.Object(
  { ...OfflineCommandInboxItemSchema.properties, payload: Type.Unknown() },
  { additionalProperties: false },
);

export type OfflineCommandInboxQuery = Static<typeof OfflineCommandInboxQuerySchema>;
export type OfflineCommandInboxItem = Static<typeof OfflineCommandInboxItemSchema>;
export type OfflineCommandInboxPage = Static<typeof OfflineCommandInboxPageSchema>;
export type OfflineCommandInboxDetail = Static<typeof OfflineCommandInboxDetailSchema>;
export type OfflineCommandReceiptParams = Static<typeof OfflineCommandReceiptParamsSchema>;

/**
 * A2.5 administrative resolution: `applied` materializes a supported command in
 * the domain (one event, idempotent by its original command ID), `archived`
 * closes the receipt without a sporting effect. Both require a motivation.
 */
export const OfflineCommandResolutionRequestSchema = Type.Object(
  {
    resolution: Type.Union([Type.Literal("applied"), Type.Literal("archived")]),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false },
);

export const OfflineCommandResolutionSchema = Type.Object(
  {
    receiptId: Uuid,
    resolution: Type.Union([Type.Literal("applied"), Type.Literal("archived")]),
    resolvedAt: Type.String({ format: "date-time" }),
    appliedEventId: Type.Union([Uuid, Type.Null()]),
  },
  { additionalProperties: false },
);

export type OfflineCommandResolutionRequest = Static<typeof OfflineCommandResolutionRequestSchema>;
export type OfflineCommandResolution = Static<typeof OfflineCommandResolutionSchema>;
