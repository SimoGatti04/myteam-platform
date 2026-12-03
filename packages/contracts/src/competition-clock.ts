import { Type, type Static } from "@sinclair/typebox";

export const CompetitionClockSettingsSchema = Type.Object({
  numberOfPeriods: Type.Integer({ minimum: 1 }),
  periodDurationSeconds: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

export type CompetitionClockSettings = Static<typeof CompetitionClockSettingsSchema>;
