export interface LiveSessionOwnership {
  sessionId: string;
  matchId: string;
  ownerSubject: string;
  clientId: string;
  possessionProofHash: string;
}

export interface ActiveLiveSession extends LiveSessionOwnership {
  state: "active";
  startedAt: string;
  autoCloseAt?: string | null;
}

export interface TerminatedLiveSession extends LiveSessionOwnership {
  state: "terminated";
  startedAt: string;
  autoCloseAt?: string | null;
  endedAt: string;
  endedBy: string;
  termination: "owner" | "emergency" | "timeout";
  reason: string | null;
}

export type LiveSessionAcquisition =
  | { accepted: true; session: ActiveLiveSession }
  | { accepted: false; reason: "live_already_active" | "match_sportingly_concluded" };

export type LiveMutationOwnership =
  | { allowed: true }
  | { allowed: false; reason: "no_active_live" | "wrong_match" | "session_owner_mismatch" };

export type LiveSessionTermination =
  | { accepted: true; session: TerminatedLiveSession }
  | { accepted: false; reason: "no_active_live" | "session_owner_mismatch" | "emergency_reason_required" };

/** Pure policy for the single installation-wide LIVE control slot. Persistence must serialize acquisition. */
export function acquireGlobalLiveSession(
  active: ActiveLiveSession | null,
  requested: ActiveLiveSession,
  matchSportinglyConcluded: boolean,
): LiveSessionAcquisition {
  if (active) return { accepted: false, reason: "live_already_active" };
  if (matchSportinglyConcluded) return { accepted: false, reason: "match_sportingly_concluded" };
  return { accepted: true, session: requested };
}

/** Admin identity alone is insufficient: every ownership component must match the active session. */
export function authorizeLiveMutation(
  active: ActiveLiveSession | null,
  targetMatchId: string,
  proof: LiveSessionOwnership,
): LiveMutationOwnership {
  if (!active) return { allowed: false, reason: "no_active_live" };
  if (targetMatchId !== active.matchId) return { allowed: false, reason: "wrong_match" };
  if (
    proof.sessionId !== active.sessionId ||
    proof.matchId !== active.matchId ||
    proof.ownerSubject !== active.ownerSubject ||
    proof.clientId !== active.clientId ||
    proof.possessionProofHash !== active.possessionProofHash
  ) {
    return { allowed: false, reason: "session_owner_mismatch" };
  }
  return { allowed: true };
}

/** Ends only the ownership record; match/result/event data is deliberately outside this transition. */
export function terminateLiveSession(
  active: ActiveLiveSession | null,
  command:
    | { kind: "owner"; proof: LiveSessionOwnership; endedAt: string }
    | { kind: "emergency"; actorSubject: string; reason: string; authorizedAdmin: boolean; endedAt: string },
): LiveSessionTermination {
  if (!active) return { accepted: false, reason: "no_active_live" };

  let endedBy: string;
  let reason: string | null;
  if (command.kind === "owner") {
    const ownership = authorizeLiveMutation(active, active.matchId, command.proof);
    if (!ownership.allowed) return { accepted: false, reason: "session_owner_mismatch" };
    endedBy = active.ownerSubject;
    reason = null;
  } else {
    reason = command.reason.trim();
    if (!command.authorizedAdmin) return { accepted: false, reason: "session_owner_mismatch" };
    if (!reason) return { accepted: false, reason: "emergency_reason_required" };
    endedBy = command.actorSubject;
  }

  return {
    accepted: true,
    session: {
      ...active,
      state: "terminated",
      endedAt: command.endedAt,
      endedBy,
      termination: command.kind,
      reason,
    },
  };
}
