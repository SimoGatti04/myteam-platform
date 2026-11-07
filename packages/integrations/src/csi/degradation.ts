import { diagnostic, type Diagnostic } from "../diagnostics.js";
import { IntegrationError, isIntegrationError } from "../errors.js";

/**
 * How the acquisition/parse of one configured source went.
 *
 * The point of the vocabulary is that *nothing silent* happens: an import either
 * proceeds on content the parser actually recognised, or it stops with a state
 * the admin can see. In particular a partially parsed page never leads to
 * "these matches were removed from the source".
 */
export type CsiAcquisitionOutcome =
  /** Page recognised and parsed. */
  | "ok"
  /** Some sections parsed, others are missing from the page. */
  | "partial"
  /** HTTP 200 but nothing recognisable: the markup probably changed. */
  | "html-drift"
  /** HTTP 403 without a Cloudflare challenge marker. */
  | "blocked-forbidden"
  /** Cloudflare-style interstitial / managed challenge. Never bypassed. */
  | "blocked-challenge"
  /** HTTP 429 or a client-side rate limit. */
  | "rate-limited"
  /** Network failure, timeout or 5xx. */
  | "unavailable";

export interface CsiSectionPresence {
  teams: "present" | "absent";
  matches: "present" | "absent";
  standings: "present" | "absent";
}

export interface CsiContentAssessment {
  outcome: CsiAcquisitionOutcome;
  sections: CsiSectionPresence;
  /** True when the content is good enough to build a preview from. */
  importable: boolean;
  diagnostics: Diagnostic[];
}

export interface ParsedContentFacts {
  teams: number;
  matches: number;
  standings: number;
}

/**
 * Assesses parsed content. Deliberately lenient about *missing sections* and
 * strict about *empty pages*: a group page with no standings yet is normal in
 * pre-season, while a group page with nothing at all means the markup moved.
 */
export function assessParsedContent(facts: ParsedContentFacts): CsiContentAssessment {
  const sections: CsiSectionPresence = {
    teams: facts.teams > 0 ? "present" : "absent",
    matches: facts.matches > 0 ? "present" : "absent",
    standings: facts.standings > 0 ? "present" : "absent",
  };
  const present = [sections.teams, sections.matches, sections.standings].filter((value) => value === "present").length;
  const diagnostics: Diagnostic[] = [];

  if (present === 0) {
    diagnostics.push(
      diagnostic(
        "content_unrecognised",
        "error",
        "No teams, matches or standings were recognised: the page structure may have changed",
      ),
    );
    return { outcome: "html-drift", sections, importable: false, diagnostics };
  }

  for (const [section, state] of Object.entries(sections) as Array<[keyof CsiSectionPresence, string]>) {
    if (state === "absent") {
      diagnostics.push(
        diagnostic(
          `section_${section}_absent`,
          "warning",
          `The ${section} section was not found on the page; existing ${section} data must be kept as-is`,
          { path: section },
        ),
      );
    }
  }

  if (facts.matches === 0) {
    // Without a calendar a "partial" import could look like every match was
    // removed, so the outcome is reported as partial and the plan must not
    // contain removals (removals are conflicts by construction).
    return { outcome: "partial", sections, importable: true, diagnostics };
  }

  return { outcome: present === 3 ? "ok" : "partial", sections, importable: true, diagnostics };
}

/** Markers of a Cloudflare-style interstitial. Detected, never solved. */
const CHALLENGE_MARKERS: readonly string[] = [
  "cf-mitigated",
  "cf-chl",
  "<title>just a moment",
  "cf-browser-verification",
  "checking your browser before accessing",
];

export function looksLikeChallenge(body: string, headers: Readonly<Record<string, string>> = {}): boolean {
  const mitigated = headers["cf-mitigated"] ?? headers["CF-Mitigated"];
  if (typeof mitigated === "string" && mitigated.toLowerCase().includes("challenge")) return true;
  const head = body.slice(0, 4096).toLowerCase();
  return CHALLENGE_MARKERS.some((marker) => head.includes(marker));
}

export interface HttpResponseFacts {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: string;
}

/**
 * Classifies a raw response. A `403` carrying a challenge marker is reported as
 * a challenge, not as a plain denial, because the two need different admin
 * messages — and neither is retried.
 */
export function classifyHttpResponse(response: HttpResponseFacts): CsiAcquisitionOutcome {
  if (response.status === 403) {
    return looksLikeChallenge(response.body ?? "", response.headers ?? {}) ? "blocked-challenge" : "blocked-forbidden";
  }
  if (response.status === 429) return "rate-limited";
  if (response.status >= 500) return "unavailable";
  if (response.status >= 400) return "blocked-forbidden";
  return "ok";
}

/** Maps an acquisition error to the same vocabulary, so callers have one enum. */
export function classifyAcquisitionError(error: unknown): CsiAcquisitionOutcome {
  if (!isIntegrationError(error)) return "unavailable";
  switch (error.code) {
    case "timeout":
    case "http_error":
      return "unavailable";
    case "rate_limited":
      return "rate-limited";
    case "blocked_host":
    case "blocked_address":
    case "unsupported_scheme":
      return "blocked-forbidden";
    case "response_too_large":
    case "unsupported_content_type":
      return "html-drift";
    default:
      return "unavailable";
  }
}

export function isBlockedOutcome(outcome: CsiAcquisitionOutcome): boolean {
  return outcome === "blocked-forbidden" || outcome === "blocked-challenge" || outcome === "rate-limited";
}

/**
 * Guard used before an import is even previewed. Throws instead of returning a
 * degraded plan, so no caller can accidentally apply an empty "nothing to do"
 * result on top of good data.
 */
export function assertImportable(assessment: CsiContentAssessment): void {
  if (assessment.importable) return;
  throw new IntegrationError("parse_failure", "Source content is not importable", {
    details: { outcome: assessment.outcome, diagnostics: assessment.diagnostics.map((entry) => entry.code) },
  });
}

/** Human-readable reason for the admin UI, without leaking page content. */
export function describeOutcome(outcome: CsiAcquisitionOutcome): string {
  switch (outcome) {
    case "ok":
      return "Source read successfully";
    case "partial":
      return "Some sections are missing from the source page; they will be left untouched";
    case "html-drift":
      return "The source page no longer matches the known structure; nothing will be imported";
    case "blocked-forbidden":
      return "The source refused the request (HTTP 403); nothing will be imported";
    case "blocked-challenge":
      return "The source answered with an anti-bot challenge; automatic acquisition is not permitted";
    case "rate-limited":
      return "The source is rate limiting requests; retry later with backoff";
    case "unavailable":
      return "The source is unreachable or failing; nothing will be imported";
  }
}
