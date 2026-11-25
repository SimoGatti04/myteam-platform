/**
 * A4.5 — deterministic global matching policy `matchingPolicyVersion=1`.
 *
 * Pure module: it owns the score table, the one-to-one global assignment and the
 * ambiguity detection. It never touches the database, so the policy can be
 * tested without Postgres and replayed deterministically.
 *
 * Policy (approved provider CSI matching policy A4.5):
 *   +100 verified external identity, +70 confirmed person, +25 unique normalised
 *   name, +15 side, +10 subtype, +10 period, +15 minute within 1, +8 within 2.
 *   Minimum score 65, alternative margin 20. `null` is not zero.
 */

export const MATCHING_POLICY_VERSION = 1;
export const MATCH_THRESHOLD = 65;
export const ALTERNATIVE_MARGIN = 20;

export type ProviderEventSide = "team" | "opponent";

/** One provider event fact already resolved against local identity links. */
export interface MatchableFact {
  readonly ref: string;
  readonly side: ProviderEventSide;
  readonly subtype: string | null;
  readonly period: number | null;
  readonly minute: number | null;
  /** Subjects reached through a *confirmed* external person link. */
  readonly confirmedSubjectIds: readonly string[];
  /** Subject reached through a unique normalised name, if any. */
  readonly nameSubjectId: string | null;
}

/** One local event candidate (LIVE or admin) in the same match/category/side. */
export interface MatchableCandidate {
  readonly id: string;
  readonly creditedSide: ProviderEventSide;
  readonly subtype: string | null;
  readonly period: number | null;
  readonly minute: number | null;
  readonly subjectIds: readonly string[];
  /** Verified provider reference previously linked to this local event. */
  readonly providerRef: string | null;
}

export interface MatchPair {
  readonly providerRef: string;
  readonly candidateId: string;
  readonly score: number;
}

export interface MatchOutcome {
  /** Certain one-to-one pairs, safe to apply. */
  readonly pairs: MatchPair[];
  /** Ambiguous connected component isolated into the conflict queue. */
  readonly ambiguousProviderRefs: string[];
  readonly ambiguousCandidateIds: string[];
  /** Provider facts with no acceptable local counterpart (candidate inserts). */
  readonly unmatchedProviderRefs: string[];
  /** Local events with no accepted provider counterpart (candidate removals). */
  readonly unmatchedCandidateIds: string[];
}

export function scorePair(fact: MatchableFact, candidate: MatchableCandidate): number {
  let score = 0;
  if (candidate.providerRef !== null && candidate.providerRef === fact.ref) score += 100;
  if (fact.confirmedSubjectIds.some((subjectId) => candidate.subjectIds.includes(subjectId))) score += 70;
  if (fact.nameSubjectId !== null && candidate.subjectIds.includes(fact.nameSubjectId)) score += 25;
  if (candidate.creditedSide === fact.side) score += 15;
  if (candidate.subtype === fact.subtype) score += 10;
  if (candidate.period !== null && fact.period !== null && candidate.period === fact.period) score += 10;
  if (candidate.minute !== null && fact.minute !== null) {
    const distance = Math.abs(candidate.minute - fact.minute);
    if (distance <= 1) score += 15;
    else if (distance <= 2) score += 8;
  }
  return score;
}

/** Minimum-cost assignment (Hungarian), rows <= columns. Returns row -> column. */
function hungarian(cost: readonly (readonly number[])[]): number[] {
  const rows = cost.length;
  if (rows === 0) return [];
  const cols = cost[0]!.length;
  if (cols < rows) throw new Error("hungarian_requires_rows_le_columns");
  const inf = Number.MAX_SAFE_INTEGER / 4;
  const u = new Array<number>(rows + 1).fill(0);
  const v = new Array<number>(cols + 1).fill(0);
  const p = new Array<number>(cols + 1).fill(0);
  const way = new Array<number>(cols + 1).fill(0);
  for (let i = 1; i <= rows; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(cols + 1).fill(inf);
    const used = new Array<boolean>(cols + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = inf;
      let j1 = 0;
      for (let j = 1; j <= cols; j += 1) {
        if (used[j]) continue;
        const cur = cost[i0 - 1]![j - 1]! - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= cols; j += 1) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }
  const assignment = new Array<number>(rows).fill(-1);
  for (let j = 1; j <= cols; j += 1) {
    if (p[j] !== 0) assignment[p[j]! - 1] = j - 1;
  }
  return assignment;
}

class DisjointSet {
  private readonly parent = new Map<string, string>();

  find(key: string): string {
    const current = this.parent.get(key);
    if (current === undefined) {
      this.parent.set(key, key);
      return key;
    }
    if (current === key) return key;
    const root = this.find(current);
    this.parent.set(key, root);
    return root;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.parent.set(rootB, rootA);
  }
}

/**
 * Global one-to-one assignment inside a single match/category/side group.
 * Candidates below the threshold are unmatched; a pair whose best alternative
 * is within the margin is isolated as an ambiguous connected component.
 */
export function matchGroup(
  facts: readonly MatchableFact[],
  candidates: readonly MatchableCandidate[],
): MatchOutcome {
  if (facts.length === 0) {
    return {
      pairs: [],
      ambiguousProviderRefs: [],
      ambiguousCandidateIds: [],
      unmatchedProviderRefs: [],
      unmatchedCandidateIds: candidates.map((candidate) => candidate.id).sort(),
    };
  }
  if (candidates.length === 0) {
    return {
      pairs: [],
      ambiguousProviderRefs: [],
      ambiguousCandidateIds: [],
      unmatchedProviderRefs: facts.map((fact) => fact.ref).sort(),
      unmatchedCandidateIds: [],
    };
  }

  const scores = facts.map((fact) => candidates.map((candidate) => scorePair(fact, candidate)));
  const maxScore = Math.max(1000, ...scores.flat());
  const columns = candidates.length + facts.length;
  const cost = facts.map((_, rowIndex) => {
    const row = new Array<number>(columns).fill(maxScore);
    for (let column = 0; column < candidates.length; column += 1) {
      row[column] = maxScore - scores[rowIndex]![column]!;
    }
    return row;
  });
  const assignment = hungarian(cost);

  const accepted: MatchPair[] = [];
  const competing: Array<{ row: number; column: number }> = [];
  for (let row = 0; row < facts.length; row += 1) {
    const column = assignment[row]!;
    if (column < 0 || column >= candidates.length) continue;
    const score = scores[row]![column]!;
    if (score < MATCH_THRESHOLD) continue;
    accepted.push({ providerRef: facts[row]!.ref, candidateId: candidates[column]!.id, score });
    // Best alternative candidate for this fact, independently of the current
    // assignment. A change within the margin keeps the component ambiguous.
    let bestAlternative = -1;
    let bestScore = -1;
    for (let other = 0; other < candidates.length; other += 1) {
      if (other === column) continue;
      const value = scores[row]![other]!;
      if (value > bestScore) {
        bestScore = value;
        bestAlternative = other;
      }
    }
    if (bestAlternative >= 0 && bestScore >= score - ALTERNATIVE_MARGIN) {
      competing.push({ row, column: bestAlternative });
    }
  }

  const ds = new DisjointSet();
  const ambiguousRoots = new Set<string>();
  const involved = new Set<string>();
  for (const pair of accepted) {
    ds.union(`p:${pair.providerRef}`, `c:${pair.candidateId}`);
    involved.add(`p:${pair.providerRef}`);
    involved.add(`c:${pair.candidateId}`);
  }
  for (const edge of competing) {
    const providerNode = `p:${facts[edge.row]!.ref}`;
    const candidateNode = `c:${candidates[edge.column]!.id}`;
    ds.union(providerNode, candidateNode);
    involved.add(providerNode);
    involved.add(candidateNode);
    ambiguousRoots.add(ds.find(providerNode));
  }
  // Roots are stable only after every union: recompute the ambiguous roots.
  const ambiguous = new Set<string>();
  if (ambiguousRoots.size > 0) {
    for (const edge of competing) {
      ambiguousRoots.add(ds.find(`p:${facts[edge.row]!.ref}`));
    }
    for (const node of involved) {
      if (ambiguousRoots.has(ds.find(node))) ambiguous.add(node);
    }
  }

  const appliedPairs: MatchPair[] = [];
  const ambiguousProviderRefs = new Set<string>();
  const ambiguousCandidateIds = new Set<string>();
  for (const pair of accepted) {
    if (ambiguous.has(`p:${pair.providerRef}`) || ambiguous.has(`c:${pair.candidateId}`)) {
      ambiguousProviderRefs.add(pair.providerRef);
      ambiguousCandidateIds.add(pair.candidateId);
    } else {
      appliedPairs.push(pair);
    }
  }
  for (const edge of competing) {
    ambiguousProviderRefs.add(facts[edge.row]!.ref);
    ambiguousCandidateIds.add(candidates[edge.column]!.id);
  }

  const matchedProviders = new Set(accepted.map((pair) => pair.providerRef));
  const matchedCandidates = new Set(accepted.map((pair) => pair.candidateId));
  const unmatchedProviderRefs = facts
    .map((fact) => fact.ref)
    .filter((ref) => !matchedProviders.has(ref) && !ambiguousProviderRefs.has(ref))
    .sort();
  const unmatchedCandidateIds = candidates
    .map((candidate) => candidate.id)
    .filter((id) => !matchedCandidates.has(id) && !ambiguousCandidateIds.has(id))
    .sort();

  appliedPairs.sort((a, b) => (a.providerRef < b.providerRef ? -1 : a.providerRef > b.providerRef ? 1 : 0));
  return {
    pairs: appliedPairs,
    ambiguousProviderRefs: [...ambiguousProviderRefs].sort(),
    ambiguousCandidateIds: [...ambiguousCandidateIds].sort(),
    unmatchedProviderRefs,
    unmatchedCandidateIds,
  };
}
