export type MatchEventIdentityInput = {
  kind: "goal" | "yellow_card" | "red_card";
  side: "team" | "opponent";
  playerId?: string | null;
  assistPlayerId?: string | null;
};

export type MatchEventIdentityErrorCode =
  | "match_event_player_required"
  | "match_event_player_not_allowed"
  | "match_event_assist_requires_goal"
  | "match_event_assist_requires_team_goal"
  | "match_event_assist_must_differ";

export type MatchEventIdentityResult =
  | { valid: true; playerId: string | null; assistPlayerId: string | null }
  | { valid: false; code: MatchEventIdentityErrorCode };

/** Validates and normalizes the player identities attached to a match event. */
export function validateMatchEventIdentity(input: MatchEventIdentityInput): MatchEventIdentityResult {
  const playerId = input.playerId ?? null;
  const assistPlayerId = input.assistPlayerId ?? null;

  if (input.side === "team" && playerId === null) {
    return { valid: false, code: "match_event_player_required" };
  }
  if (input.side === "opponent" && playerId !== null) {
    return { valid: false, code: "match_event_player_not_allowed" };
  }
  if (assistPlayerId !== null) {
    if (input.kind !== "goal") return { valid: false, code: "match_event_assist_requires_goal" };
    if (input.side !== "team") return { valid: false, code: "match_event_assist_requires_team_goal" };
    if (playerId !== null && assistPlayerId === playerId) {
      return { valid: false, code: "match_event_assist_must_differ" };
    }
  }

  return { valid: true, playerId, assistPlayerId };
}
