import {
  acquireGlobalLiveSession,
  authorizeLiveMutation,
  terminateLiveSession,
  type ActiveLiveSession,
  type LiveSessionOwnership,
  type TerminatedLiveSession,
} from "../domain/live-session-ownership.js";

/**
 * Persistence contract for the global LIVE ownership slot.
 * `acquireIfEmpty` must be atomic across the installation; `terminateIfCurrent`
 * must compare-and-set the active session ID and persist termination/audit in
 * one transaction. Both return false only for a concurrent state change.
 */
export interface LiveSessionOwnershipPort {
  readActive(): Promise<ActiveLiveSession | null>;
  acquireIfEmpty(session: ActiveLiveSession): Promise<boolean>;
  terminateIfCurrent(sessionId: string, session: TerminatedLiveSession): Promise<boolean>;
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

    // The read above provides the domain reason; this CAS closes the race where
    // another API worker acquires the global slot between read and write.
    const acquired = await this.ownership.acquireIfEmpty(decision.session);
    return acquired
      ? { accepted: true, value: decision.session }
      : { accepted: false, reason: "live_already_active" };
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
      | { kind: "emergency"; actorSubject: string; reason: string; authorizedAdmin: boolean; endedAt: string },
  ): Promise<LiveSessionApplicationResult<TerminatedLiveSession>> {
    const active = await this.ownership.readActive();
    const decision = terminateLiveSession(active, command);
    if (!decision.accepted) return decision;

    const terminated = await this.ownership.terminateIfCurrent(active!.sessionId, decision.session);
    return terminated
      ? { accepted: true, value: decision.session }
      : { accepted: false, reason: "live_session_changed" };
  }
}
