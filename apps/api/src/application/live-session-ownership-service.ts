import {
  acquireGlobalLiveSession,
  authorizeLiveMutation,
  terminateLiveSession,
  type ActiveLiveSession,
  type LiveSessionOwnership,
  type TerminatedLiveSession,
} from "../domain/live-session-ownership.js";

export type AcquireLiveSessionPortResult =
  | { acquired: true; session: ActiveLiveSession }
  | { acquired: false; reason: "live_already_active" | "match_sportingly_concluded" | "match_not_found" | "third_party_match_not_live_eligible" };

export type TerminateLiveSessionPortResult =
  | { terminated: true; session: TerminatedLiveSession }
  | { terminated: false };

/**
 * Persistence contract for the global LIVE ownership slot.
 * `acquireIfEmpty` must atomically validate the match and global slot;
 * `terminateIfCurrent` must compare-and-set the session and persist termination
 * plus audit in one transaction. False termination means concurrent change.
 */
export interface LiveSessionOwnershipPort {
  readActive(): Promise<ActiveLiveSession | null>;
  acquireIfEmpty(session: ActiveLiveSession): Promise<AcquireLiveSessionPortResult>;
  terminateIfCurrent(sessionId: string, session: TerminatedLiveSession): Promise<TerminateLiveSessionPortResult>;
}

export type LiveSessionApplicationResult<T> =
  | { accepted: true; value: T }
  | { accepted: false; reason: string };

/** Application orchestration; adapters supply the atomic persistence boundary. */
export class LiveSessionOwnershipService {
  constructor(private readonly ownership: LiveSessionOwnershipPort) {}

  async acquire(
    requested: ActiveLiveSession,
    matchSportinglyConcluded: boolean,
  ): Promise<LiveSessionApplicationResult<ActiveLiveSession>> {
    const active = await this.ownership.readActive();
    const decision = acquireGlobalLiveSession(active, requested, matchSportinglyConcluded);
    if (!decision.accepted) return decision;

    // The read provides the domain rejection; the adapter repeats the checks
    // atomically against PostgreSQL to close cross-process acquisition races.
    const result = await this.ownership.acquireIfEmpty(decision.session);
    return result.acquired
      ? { accepted: true, value: result.session }
      : { accepted: false, reason: result.reason };
  }

  async authorizeMutation(
    targetMatchId: string,
    proof: LiveSessionOwnership,
  ): Promise<ReturnType<typeof authorizeLiveMutation>> {
    return authorizeLiveMutation(await this.ownership.readActive(), targetMatchId, proof);
  }

  async terminate(
    command:
      | { kind: "owner"; proof: LiveSessionOwnership; endedAt: string }
      | { kind: "emergency"; actorSubject: string; reason: string; authorizedAdmin: boolean; endedAt: string; target?: { matchId: string; sessionId: string } },
  ): Promise<LiveSessionApplicationResult<TerminatedLiveSession>> {
    const active = await this.ownership.readActive();
    if (command.kind === "emergency" && command.target &&
        (active?.matchId !== command.target.matchId || active.sessionId !== command.target.sessionId)) {
      return { accepted: false, reason: "live_session_changed" };
    }
    const decision = terminateLiveSession(active, command);
    if (!decision.accepted) return decision;

    const result = await this.ownership.terminateIfCurrent(active!.sessionId, decision.session);
    return result.terminated
      ? { accepted: true, value: result.session }
      : { accepted: false, reason: "live_session_changed" };
  }
}
