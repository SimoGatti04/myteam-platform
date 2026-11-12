import type { PoolClient } from "pg";

/**
 * Advisory-lock identity shared by manual match creation and future trusted
 * importers. This serializes candidate creation only; it is not a uniqueness
 * constraint and deliberately permits repeated manual fixtures/meetings.
 */
export interface MatchIdentityCandidate {
  seasonId: string;
  competitionId: string | null;
  opponentId: string;
  scheduledAt: string | null;
}

export function matchIdentityLockKey(candidate: MatchIdentityCandidate): string {
  const scheduledAtUtc = candidate.scheduledAt === null
    ? null
    : new Date(candidate.scheduledAt).toISOString();
  return `match-candidate:${JSON.stringify([
    candidate.seasonId,
    candidate.competitionId,
    candidate.opponentId,
    scheduledAtUtc,
  ])}`;
}

export async function lockMatchIdentityCandidate(
  client: Pick<PoolClient, "query">,
  candidate: MatchIdentityCandidate,
): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    matchIdentityLockKey(candidate),
  ]);
}
