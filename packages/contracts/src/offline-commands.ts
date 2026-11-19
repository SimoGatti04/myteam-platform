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
