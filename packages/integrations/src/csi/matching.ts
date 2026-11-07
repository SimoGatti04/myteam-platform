import type { CsiTeamIdNamespace, CsiTeamIdentifier, CsiTeamRef } from "../types.js";
import { canonicalTeamSlug } from "./ids.js";
import { normalizeTeamName, tokenSimilarity } from "./normalize.js";

export interface LocalTeam {
  localId: string;
  name: string;
  aliases?: readonly string[];
}

export interface TeamCandidate {
  localId: string;
  score: number;
  reason: "csi-id" | "alias" | "exact" | "similar";
}

export type TeamMatchResult =
  | { status: "matched"; localId: string; reason: TeamCandidate["reason"] }
  | { status: "ambiguous"; candidates: TeamCandidate[] }
  | { status: "unmatched" };

/**
 * Administrator-confirmed binding between one CSI identifier and one local team.
 *
 * The namespace is part of the key: `S276` and `015|38` are different namespaces
 * and are never translated into each other by this module (see
 * `docs/spikes/csi-s3c-integration-preparation.md`).
 */
export interface TeamBinding {
  namespace: CsiTeamIdNamespace;
  value: string;
  localId: string;
}

export interface TeamMatcherOptions {
  /**
   * Confirmed bindings CSI team slug → local team id. Legacy shorthand for
   * `teamBindings` entries in the `team-slug` namespace.
   */
  csiIdMap?: Readonly<Record<string, string>>;
  /** Confirmed bindings, each scoped to its identifier namespace. */
  teamBindings?: readonly TeamBinding[];
}

/**
 * Stable, namespace-qualified key for a binding or an observed identifier.
 *
 * `team-slug` values are canonicalised (`S0276` → `S276`) because CSI prints the
 * same club in both padded and unpadded form; other namespaces are kept verbatim
 * and are never normalised into a slug.
 */
export function bindingKey(namespace: CsiTeamIdNamespace, value: string): string {
  return `${namespace}:${namespace === "team-slug" ? canonicalTeamSlug(value) : value.trim()}`;
}

/** Raw key: distinguishes `S276` from `S0276` so both are kept for audit. */
function rawIdentifierKey(namespace: CsiTeamIdNamespace, value: string): string {
  return `${namespace}\u0000${value.trim()}`;
}

/**
 * Every identifier a team carries, in a single list.
 *
 * `csiTeamId` is the legacy single-id field and belongs to the `team-slug`
 * namespace; when it is set but `identifiers` is absent the two agree by
 * construction. Identifiers are never synthesised across namespaces.
 */
export function teamIdentifiers(team: CsiTeamRef): CsiTeamIdentifier[] {
  const result: CsiTeamIdentifier[] = [];
  const seen = new Set<string>();
  const push = (identifier: CsiTeamIdentifier): void => {
    const key = rawIdentifierKey(identifier.namespace, identifier.value);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(identifier);
  };
  for (const identifier of team.identifiers ?? []) push(identifier);
  if (team.csiTeamId !== null) {
    push({
      namespace: "team-slug",
      value: team.csiTeamId,
      confidence: team.idSource ?? "observed",
      source: "team-link",
    });
  }
  return result;
}

export interface TeamMatcher {
  match(team: CsiTeamRef): TeamMatchResult;
}

const SIMILAR_THRESHOLD = 0.9;
const CANDIDATE_THRESHOLD = 0.6;

function sortCandidates(candidates: TeamCandidate[]): TeamCandidate[] {
  return candidates.sort((left, right) =>
    right.score - left.score || (left.localId < right.localId ? -1 : left.localId > right.localId ? 1 : 0),
  );
}

/**
 * Resolves a CSI team to a local identity.
 *
 * Auto-match only on a confirmed binding, an explicit alias, or an unambiguous
 * exact normalised name. Anything weaker returns `ambiguous` so the admin must
 * decide; the importer must never guess between homonymous clubs.
 */
export function createTeamMatcher(localTeams: readonly LocalTeam[], options: TeamMatcherOptions = {}): TeamMatcher {
  const byNormalizedName = new Map<string, LocalTeam[]>();
  const byAlias = new Map<string, LocalTeam[]>();
  const byId = new Map(localTeams.map((team) => [team.localId, team] as const));

  for (const team of localTeams) {
    const name = normalizeTeamName(team.name);
    const existing = byNormalizedName.get(name) ?? [];
    existing.push(team);
    byNormalizedName.set(name, existing);

    for (const alias of team.aliases ?? []) {
      const key = normalizeTeamName(alias);
      const list = byAlias.get(key) ?? [];
      list.push(team);
      byAlias.set(key, list);
    }
  }

  const bindings = new Map<string, string[]>();
  const addBinding = (namespace: CsiTeamIdNamespace, value: string, localId: string): void => {
    if (!byId.has(localId)) return;
    const key = bindingKey(namespace, value);
    const existing = bindings.get(key) ?? [];
    if (!existing.includes(localId)) existing.push(localId);
    bindings.set(key, existing);
  };
  for (const [value, localId] of Object.entries(options.csiIdMap ?? {})) {
    addBinding("team-slug", value, localId);
  }
  for (const binding of options.teamBindings ?? []) {
    addBinding(binding.namespace, binding.value, binding.localId);
  }

  return {
    match(team: CsiTeamRef): TeamMatchResult {
      // Confirmed bindings win, but only within the namespace they were made in.
      // Two identifiers of the same team that point at different local teams are
      // a conflict, not a preference: the admin has to resolve it.
      const bound = new Map<string, string>();
      let conflicted = false;
      for (const identifier of teamIdentifiers(team)) {
        const hits = bindings.get(bindingKey(identifier.namespace, identifier.value)) ?? [];
        if (hits.length > 1) conflicted = true;
        for (const localId of hits) {
          const previous = bound.get(localId);
          if (previous !== undefined && previous !== identifier.namespace) conflicted = true;
          bound.set(localId, identifier.namespace);
        }
      }
      if (bound.size === 1 && !conflicted) {
        const localId = [...bound.keys()][0];
        if (localId !== undefined) return { status: "matched", localId, reason: "csi-id" };
      }
      if (bound.size > 1 || conflicted) {
        return {
          status: "ambiguous",
          candidates: sortCandidates(
            [...bound.keys()].map((localId) => ({ localId, score: 1, reason: "csi-id" as const })),
          ),
        };
      }

      const name = normalizeTeamName(team.name);

      const aliasHits = byAlias.get(name) ?? [];
      if (aliasHits.length === 1) {
        const hit = aliasHits[0];
        if (hit !== undefined) return { status: "matched", localId: hit.localId, reason: "alias" };
      }
      if (aliasHits.length > 1) {
        return {
          status: "ambiguous",
          candidates: sortCandidates(
            aliasHits.map((hit) => ({ localId: hit.localId, score: 1, reason: "alias" as const })),
          ),
        };
      }

      const exactHits = byNormalizedName.get(name) ?? [];
      if (exactHits.length === 1) {
        const hit = exactHits[0];
        if (hit !== undefined) return { status: "matched", localId: hit.localId, reason: "exact" };
      }
      if (exactHits.length > 1) {
        return {
          status: "ambiguous",
          candidates: sortCandidates(
            exactHits.map((hit) => ({ localId: hit.localId, score: 1, reason: "exact" as const })),
          ),
        };
      }

      const scored: TeamCandidate[] = [];
      for (const local of localTeams) {
        const score = tokenSimilarity(team.name, local.name);
        if (score >= CANDIDATE_THRESHOLD) {
          scored.push({ localId: local.localId, score: Number(score.toFixed(3)), reason: score >= SIMILAR_THRESHOLD ? "similar" : "exact" });
        }
      }
      const sorted = sortCandidates(scored);
      const best = sorted[0];
      const second = sorted[1];

      if (best !== undefined && best.score >= SIMILAR_THRESHOLD && (second === undefined || second.score < SIMILAR_THRESHOLD)) {
        return { status: "matched", localId: best.localId, reason: "similar" };
      }
      if (sorted.length > 0) return { status: "ambiguous", candidates: sorted.slice(0, 5) };
      return { status: "unmatched" };
    },
  };
}
