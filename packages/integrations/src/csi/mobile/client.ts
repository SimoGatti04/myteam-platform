/**
 * Minimal fail-closed HTTP client for the observed CSI mobile JSON surface.
 *
 * Deliberately separate from the web-html acquisition client: different MIME
 * type, different allowlist and no HTML parsing. Rules encoded here:
 * - HTTPS only, fixed host allowlist, no URL credentials, no cookies, no
 *   authorization headers, no personal-identifier parameters;
 * - one GET per call, manual redirects (any redirect is a failure), hard
 *   timeout, streamed byte cap, no retries and a per-instance attempt budget;
 * - the first restriction signal (401/403/429, Retry-After, block/challenge
 *   body, 5xx, unexpected content, transport error, non-zero `login_error`)
 *   stops the instance for good: later calls fail with `campaign_stopped`.
 */
import { lookup } from "node:dns/promises";
import { IntegrationError } from "../../errors.js";
import { csiImpit, createImpitTransport } from "../../acquire/impit-transport.js";
import { assertPublicAddresses } from "../../security/url-policy.js";
import {
  CSI_MOBILE_HOST,
  buildMobileDiscoveryUrl,
  buildMobileResultUrl,
  type MobileGroupScope,
  type MobileDiscoveryOperation,
  type MobileDiscoveryScope,
  type MobileRequestOptions,
  type MobileResultOperation,
} from "./params.js";

export interface MobileHttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type MobileFetchLike = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; redirect: "manual"; signal: AbortSignal },
) => Promise<MobileHttpResponse>;

export interface MobileClientLimits {
  timeoutMs: number;
  maxBytes: number;
}

export const DEFAULT_MOBILE_LIMITS: MobileClientLimits = { timeoutMs: 15_000, maxBytes: 1_048_576 };

export type MobileStopReason =
  | "http_status"
  | "retry_after"
  | "challenge_body"
  | "unexpected_content"
  | "unexpected_redirect"
  | "transport_error"
  | "application_error";

export interface MobileStop {
  reason: MobileStopReason;
  detail: string;
  at: string;
}

export interface MobileClientOptions {
  /** Injectable for tests; production uses the global fetch. */
  fetchImpl?: MobileFetchLike;
  limits?: Partial<MobileClientLimits>;
  /** Hard ceiling on HTTP attempts for this instance. Default 1: one call, one attempt. */
  maxRequests?: number;
  /** Optional DNS guard: every call resolves and validates before connecting. */
  resolveHost?: (hostname: string) => Promise<string[]>;
  clock?: () => Date;
}

export interface MobileResultDocument {
  sourceSurface: "mobile-api";
  operation: MobileResultOperation;
  /** Path only: the query carries provider identifiers and is never logged or exposed. */
  requestPath: string;
  status: 200;
  bytes: number;
  contentType: string;
  fetchedAt: string;
  json: unknown;
}

const ACCEPTED_CONTENT_TYPES = ["application/json", "text/json"];
const BLOCK_MARKERS = [
  "cf-error-details",
  "cf_chl_opt",
  "challenge-platform",
  "attention required",
  "checking your browser",
  "just a moment...",
  "enable javascript and cookies",
  "access denied",
  "verify you are human",
  "unusual traffic",
  "request blocked",
] as const;

function detectBlockMarker(body: string): string | null {
  const haystack = body.slice(0, 200_000).toLowerCase();
  for (const marker of BLOCK_MARKERS) {
    if (haystack.includes(marker)) return marker;
  }
  return null;
}

function declaredLength(response: MobileHttpResponse): number | null {
  const raw = response.headers.get("content-length");
  if (raw === null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function readCapped(response: MobileHttpResponse, maxBytes: number): Promise<Uint8Array> {
  const declared = declaredLength(response);
  if (declared !== null && declared > maxBytes) {
    throw new IntegrationError("response_too_large", "Declared response size exceeds the limit", {
      details: { maxBytes },
    });
  }
  const stream = response.body;
  if (stream === null || stream === undefined) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new IntegrationError("response_too_large", "Response exceeds the limit", { details: { maxBytes } });
    }
    return buffer;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new IntegrationError("response_too_large", "Streamed response exceeds the limit", {
        details: { maxBytes },
      });
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Production default transport: the project-wide CSI Impit instance (owner
 * decision 2026-11-10), never the ambient global `fetch`. Tests and embedded
 * callers inject `fetchImpl` explicitly.
 */
const defaultFetch: MobileFetchLike = createImpitTransport(csiImpit) as unknown as MobileFetchLike;

export class MobileCsiClient {
  readonly #fetch: MobileFetchLike;
  readonly #limits: MobileClientLimits;
  readonly #maxRequests: number;
  readonly #resolveHost: ((hostname: string) => Promise<string[]>) | undefined;
  readonly #clock: () => Date;
  #used = 0;
  #stop: MobileStop | null = null;

  constructor(options: MobileClientOptions = {}) {
    this.#fetch = options.fetchImpl ?? defaultFetch;
    this.#limits = { ...DEFAULT_MOBILE_LIMITS, ...options.limits };
    this.#maxRequests = options.maxRequests ?? 1;
    this.#resolveHost = options.resolveHost;
    this.#clock = options.clock ?? (() => new Date());
    if (!Number.isSafeInteger(this.#maxRequests) || this.#maxRequests < 1) {
      throw new IntegrationError("configuration_invalid", "CSI mobile maxRequests must be a positive integer");
    }
  }

  /** Present after the first restriction signal; never cleared. */
  stopReason(): MobileStop | null {
    return this.#stop;
  }

  #trip(reason: MobileStopReason, detail: string): void {
    if (this.#stop === null) {
      this.#stop = { reason, detail, at: this.#clock().toISOString() };
    }
  }

  #validate(url: URL): void {
    if (url.protocol !== "https:") {
      throw new IntegrationError("unsupported_scheme", "CSI mobile transport requires HTTPS");
    }
    if (url.hostname !== CSI_MOBILE_HOST) {
      throw new IntegrationError("blocked_host", "CSI mobile transport host is not allowlisted");
    }
    if (url.port !== "") {
      throw new IntegrationError("blocked_host", "CSI mobile transport must use the default port");
    }
    if (url.username.length > 0 || url.password.length > 0) {
      throw new IntegrationError("invalid_url", "CSI mobile transport rejects URL credentials");
    }
  }

  async #readJson(response: MobileHttpResponse, maxBytes: number): Promise<{ json: unknown; bytes: number }> {
    const bytes = await readCapped(response, maxBytes);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch (error) {
      throw new IntegrationError("parse_failure", "CSI mobile response is not valid UTF-8", { cause: error });
    }
    const marker = detectBlockMarker(text);
    if (marker !== null) {
      throw new IntegrationError("http_error", "CSI mobile source returned a block or challenge page", {
        details: { marker },
      });
    }
    try {
      return { json: JSON.parse(text) as unknown, bytes: bytes.byteLength };
    } catch (error) {
      throw new IntegrationError("parse_failure", "CSI mobile response is not valid JSON", { cause: error });
    }
  }

  /**
   * Perform exactly one anonymous read-only GET. Any previous restriction signal
   * or an exhausted budget fails before a request is put on the wire.
   */
  async get(
    operation: MobileResultOperation,
    scope: MobileGroupScope,
    options: MobileRequestOptions,
  ): Promise<MobileResultDocument> {
    return this.#execute(buildMobileResultUrl(operation, scope, options), operation);
  }

  /**
   * One partial-scope discovery GET (`filtri_list` cascade, participants,
   * calendar, single match). It shares the exact same budget, stop and
   * validation path as {@link get}: only the URL builder differs.
   */
  async getDiscovery(
    operation: MobileDiscoveryOperation,
    scope: MobileDiscoveryScope,
    options: MobileRequestOptions,
  ): Promise<MobileResultDocument> {
    return this.#execute(buildMobileDiscoveryUrl(operation, scope, options), operation);
  }

  async #execute(
    url: URL,
    operation: MobileResultOperation | MobileDiscoveryOperation,
  ): Promise<MobileResultDocument> {
    if (this.#stop !== null) {
      throw new IntegrationError("campaign_stopped", "CSI mobile campaign is stopped", {
        details: { reason: this.#stop.reason },
      });
    }
    if (this.#used >= this.#maxRequests) {
      throw new IntegrationError("campaign_stopped", "CSI mobile request budget is exhausted", {
        details: { maxRequests: this.#maxRequests },
      });
    }
    this.#validate(url);

    if (this.#resolveHost !== undefined) {
      let addresses: string[];
      try {
        addresses = await this.#resolveHost(url.hostname);
      } catch {
        this.#trip("transport_error", "dns_resolution_failed");
        throw new IntegrationError("blocked_address", "CSI mobile host could not be resolved");
      }
      assertPublicAddresses(url.hostname, addresses);
    }

    this.#used += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#limits.timeoutMs);
    let response: MobileHttpResponse;
    try {
      response = await this.#fetch(url.toString(), {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      this.#trip("transport_error", error instanceof Error && error.name === "AbortError" ? "timeout" : "fetch_failed");
      throw new IntegrationError(
        error instanceof Error && error.name === "AbortError" ? "timeout" : "http_error",
        "CSI mobile transport failed",
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400) {
      this.#trip("unexpected_redirect", `http_${response.status}`);
      throw new IntegrationError("too_many_redirects", "CSI mobile transport refuses redirects", {
        details: { status: response.status, hasLocation: location !== null },
      });
    }
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter !== null) {
      this.#trip("retry_after", `retry_after_on_${response.status}`);
      throw new IntegrationError("rate_limited", "CSI mobile source asked to slow down", {
        details: { status: response.status },
      });
    }
    if (response.status === 429) {
      this.#trip("retry_after", "http_429");
      throw new IntegrationError("rate_limited", "CSI mobile source rate limited the request", {
        details: { status: response.status },
      });
    }
    if (response.status === 401 || response.status === 403) {
      this.#trip("http_status", `http_${response.status}`);
      throw new IntegrationError("http_error", "CSI mobile source refused access", {
        details: { status: response.status },
      });
    }
    if (response.status >= 500) {
      this.#trip("transport_error", `http_${response.status}`);
      throw new IntegrationError("http_error", "CSI mobile source returned a server error", {
        details: { status: response.status },
      });
    }
    if (response.status !== 200) {
      this.#trip("http_status", `http_${response.status}`);
      throw new IntegrationError("http_error", "CSI mobile source returned an unexpected status", {
        details: { status: response.status },
      });
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!ACCEPTED_CONTENT_TYPES.some((type) => contentType.includes(type))) {
      this.#trip("unexpected_content", "non_json_content_type");
      throw new IntegrationError("unsupported_content_type", "CSI mobile source did not return JSON");
    }

    let parsed: { json: unknown; bytes: number };
    try {
      parsed = await this.#readJson(response, this.#limits.maxBytes);
    } catch (error) {
      const code = error instanceof IntegrationError ? error.code : "parse_failure";
      if (code === "response_too_large") {
        this.#trip("unexpected_content", "response_too_large");
      } else if (code === "http_error") {
        this.#trip("challenge_body", "challenge_marker");
      } else {
        this.#trip("unexpected_content", "invalid_json");
      }
      throw error;
    }

    const loginError = (parsed.json as { login_error?: unknown } | null)?.login_error;
    if (typeof loginError === "number" && loginError !== 0) {
      // A non-zero application login_error means the anonymous call was refused
      // at application level: stop, never retry or add credentials.
      this.#trip("application_error", "login_error_nonzero");
      throw new IntegrationError("http_error", "CSI mobile source reported an application login error");
    }

    return {
      sourceSurface: "mobile-api",
      operation,
      requestPath: url.pathname,
      status: 200,
      bytes: parsed.bytes,
      contentType,
      fetchedAt: this.#clock().toISOString(),
      json: parsed.json,
    };
  }
}

/**
 * Production factory: Impit transport plus public-DNS validation on every call.
 * Unit tests construct `new MobileCsiClient({ fetchImpl })` instead and stay
 * fully offline.
 */
export function createMobileCsiClient(options: MobileClientOptions = {}): MobileCsiClient {
  return new MobileCsiClient({
    resolveHost: async (hostname) => (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address),
    ...options,
    fetchImpl: options.fetchImpl ?? defaultFetch,
  });
}
