import { IntegrationError } from "../errors.js";
import {
  assertPublicAddresses,
  assertSameHost,
  validateSourceUrl,
  type SourceUrlPolicy,
} from "../security/url-policy.js";
import { createSingleFlight, systemClock, TokenBucket, type Clock, type SingleFlight } from "../security/rate-limit.js";

export interface HttpResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  url?: string;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; redirect: "manual"; signal: AbortSignal },
) => Promise<HttpResponseLike>;

export interface AcquisitionLimits {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  requestsPerMinute: number;
  cacheTtlMs: number;
}

export interface AcquiredDocument {
  url: string;
  status: number;
  body: string;
  /** Response size in bytes; recorded so an acquisition can be audited after the fact. */
  bytes: number;
  fetchedAt: string;
  fromCache: boolean;
  etag: string | null;
}

/**
 * Why a campaign stopped. Every value is a *source* signal: none of them is a
 * parser opinion, and none of them may be retried inside the same campaign.
 */
export type CampaignStopReason =
  | "http_status"
  | "retry_after"
  | "challenge_body"
  | "unexpected_content"
  | "empty_body"
  | "transport_error";

export interface CampaignStop {
  reason: CampaignStopReason;
  /** Short, non-sensitive description (status code, marker name, error class). */
  detail: string;
  at: string;
}

export interface DocumentClientOptions {
  policy: SourceUrlPolicy;
  limits: AcquisitionLimits;
  /** Injectable for tests; production uses the global fetch. */
  fetchImpl?: FetchLike;
  clock?: Clock;
  /** DNS guard; when provided every hop is validated before the request. */
  resolveHost?: (hostname: string) => Promise<string[]>;
  singleFlight?: SingleFlight;
  /** Test seam to assert that no unexpected traffic was issued. */
  onRequest?: (url: string) => void;
  /** Called once, when the campaign is halted. Never called twice. */
  onStop?: (stop: CampaignStop) => void;
}

export interface AcquireOptions {
  signal?: AbortSignal;
  forceRefresh?: boolean;
}

interface CacheEntry {
  body: string;
  etag: string | null;
  storedAt: number;
  fetchedAt: string;
}

const ACCEPTED_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "text/plain"];
/**
 * Markers of a block/challenge page. Conservative on purpose: a false positive
 * only costs a stopped campaign (visible, recoverable), while a false negative
 * means parsing a challenge page as if it were competition data.
 */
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

/** Returns the marker found in the body, or null. Diagnostics only; no HTML leaves here. */
function detectBlockMarker(body: string): string | null {
  const haystack = body.slice(0, 200_000).toLowerCase();
  for (const marker of BLOCK_MARKERS) {
    if (haystack.includes(marker)) return marker;
  }
  return null;
}

function headerValue(response: HttpResponseLike, name: string): string | null {
  return response.headers.get(name);
}

function contentLength(response: HttpResponseLike): number | null {
  const raw = headerValue(response, "content-length");
  if (raw === null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readBody(response: HttpResponseLike, maxBytes: number): Promise<string> {
  const declared = contentLength(response);
  if (declared !== null && declared > maxBytes) {
    throw new IntegrationError("response_too_large", "Declared response size exceeds the limit", {
      details: { declaredBytes: declared, maxBytes },
    });
  }

  let bytes: Uint8Array;
  if (response.body === undefined || response.body === null) {
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new IntegrationError("response_too_large", "Streamed response exceeds the limit", {
          details: { maxBytes },
        });
      }
      chunks.push(value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }

  if (bytes.byteLength > maxBytes) {
    throw new IntegrationError("response_too_large", "Response exceeds the limit", { details: { maxBytes } });
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export interface DocumentClient {
  acquire(url: string, options?: AcquireOptions): Promise<AcquiredDocument>;
  /**
   * Non-null once the campaign is halted. While it is set, every acquisition is
   * refused before the network: a restriction signal is terminal for the run,
   * not something to work around.
   */
  stopReason(): CampaignStop | null;
  clearCache(): void;
}

export function createDocumentClient(options: DocumentClientOptions): DocumentClient {
  const { policy, limits } = options;
  const clock = options.clock ?? systemClock;
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as Promise<HttpResponseLike>);
  const singleFlight = options.singleFlight ?? createSingleFlight();
  const bucket = new TokenBucket(Math.max(1, Math.ceil(limits.requestsPerMinute / 10)), limits.requestsPerMinute, clock);
  const cache = new Map<string, CacheEntry>();

  /**
   * Circuit breaker for the whole campaign. The first source signal stops
   * everything: no retry, no next page, no "just try once more".
   */
  let stop: CampaignStop | null = null;
  function trip(reason: CampaignStopReason, detail: string): CampaignStop {
    if (stop === null) {
      stop = { reason, detail, at: new Date(clock.now()).toISOString() };
      options.onStop?.(stop);
    }
    return stop;
  }

  async function requestOnce(url: URL, accept: string, signal: AbortSignal): Promise<HttpResponseLike> {
    await bucket.take();
    if (options.resolveHost !== undefined) {
      let addresses: string[];
      try {
        addresses = await options.resolveHost(url.hostname);
      } catch (error) {
        // Name resolution failing is a transport anomaly, not a policy refusal.
        trip("transport_error", "DNS resolution failed");
        throw error;
      }
      // Our own refusal (private/loopback address) is a guard, not a source
      // signal: it must not stop a campaign that is otherwise healthy.
      assertPublicAddresses(url.hostname, addresses);
    }
    // Charged only when a request is really about to leave: a URL rejected by
    // the policy, or a name that did not resolve, is not an HTTP attempt.
    options.onRequest?.(url.toString());
    try {
      return await fetchImpl(url.toString(), {
        method: "GET",
        headers: { accept, "accept-language": "it-IT,it;q=0.9" },
        redirect: "manual",
        signal,
      });
    } catch (error) {
      trip("transport_error", error instanceof Error ? error.name : "fetch failed");
      throw error;
    }
  }

  async function acquireUrl(startUrl: URL, accept: string, signal: AbortSignal): Promise<HttpResponseLike> {
    let current = startUrl;
    for (let hop = 0; hop <= limits.maxRedirects; hop += 1) {
      const response = await requestOnce(current, accept, signal);
      if (response.status >= 300 && response.status < 400) {
        const location = headerValue(response, "location");
        if (location === null) {
          throw new IntegrationError("http_error", `Redirect without location (${response.status})`, {
            details: { status: response.status },
          });
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch (error) {
          throw new IntegrationError("invalid_url", "Redirect location cannot be parsed", { cause: error });
        }
        validateSourceUrl(next.toString(), policy);
        if (policy.sameHostRedirectsOnly === true) assertSameHost(startUrl, next);
        current = next;
        continue;
      }
      return response;
    }
    trip("http_status", `unexpected redirect chain (maxRedirects=${limits.maxRedirects})`);
    throw new IntegrationError("too_many_redirects", "Redirect limit exceeded", {
      details: { maxRedirects: limits.maxRedirects },
    });
  }

  async function perform(url: URL, forceRefresh: boolean): Promise<AcquiredDocument> {
    const cacheKey = url.toString();
    if (!forceRefresh) {
      const cached = cache.get(cacheKey);
      if (cached !== undefined && clock.now() - cached.storedAt < limits.cacheTtlMs) {
        return {
          url: cacheKey,
          status: 200,
          body: cached.body,
          fetchedAt: cached.fetchedAt,
          bytes: Buffer.byteLength(cached.body, "utf8"),
          fromCache: true,
          etag: cached.etag,
        };
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, limits.timeoutMs);

    try {
      const accept = ACCEPTED_CONTENT_TYPES.join(", ");
      // One attempt per hop. A source that is rate-limiting, blocking or
      // misbehaving is not "flaky": repeating the request is exactly what turns
      // a temporary restriction into an incident.
      const response = await acquireUrl(url, accept, controller.signal);

      if (timedOut) {
        trip("transport_error", `no answer within ${limits.timeoutMs} ms`);
        throw new IntegrationError("timeout", "Source did not answer within the timeout", {
          details: { timeoutMs: limits.timeoutMs },
        });
      }

      // A Retry-After is an explicit "slow down" whatever the status carries it.
      // It is honoured by stopping, never by waiting and asking again.
      const retryAfter = headerValue(response, "retry-after");
      if (retryAfter !== null) {
        trip("retry_after", `Retry-After on HTTP ${response.status}`);
        throw new IntegrationError("rate_limited", `Source asked to slow down (Retry-After on ${response.status})`, {
          details: { status: response.status },
        });
      }
      if (response.status === 429) {
        trip("http_status", "HTTP 429");
        throw new IntegrationError("rate_limited", "Source responded 429", {
          details: { status: response.status },
        });
      }
      if (response.status < 200 || response.status >= 300) {
        trip("http_status", `HTTP ${response.status}`);
        throw new IntegrationError("http_error", `Source responded ${response.status}`, {
          details: { status: response.status },
        });
      }

      const contentType = headerValue(response, "content-type");
      const mime = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!ACCEPTED_CONTENT_TYPES.includes(mime)) {
        trip("unexpected_content", `content-type ${mime.length > 0 ? mime : "(none)"}`);
        throw new IntegrationError("unsupported_content_type", "Source returned an unsupported content type", {
          details: { contentType: contentType ?? "" },
        });
      }

      const body = await readBody(response, limits.maxBytes);

      // A block page can arrive with HTTP 200. Reading it as data would publish
      // "empty competition" instead of "access refused", so it stops the run.
      const marker = detectBlockMarker(body);
      if (marker !== null) {
        trip("challenge_body", `block/challenge page (marker "${marker}")`);
        throw new IntegrationError("http_error", "Source returned a block or challenge page", {
          details: { status: response.status, marker },
        });
      }
      if (body.trim().length === 0) {
        trip("empty_body", `empty body on HTTP ${response.status}`);
        throw new IntegrationError("http_error", "Source returned an empty document", {
          details: { status: response.status },
        });
      }
      const bytes = Buffer.byteLength(body, "utf8");
      const etag = headerValue(response, "etag");
      const fetchedAt = new Date(clock.now()).toISOString();
      cache.set(cacheKey, { body, etag, storedAt: clock.now(), fetchedAt });
      return { url: cacheKey, status: response.status, body, bytes, fetchedAt, fromCache: false, etag };
    } catch (error) {
      if (timedOut) {
        trip("transport_error", `no answer within ${limits.timeoutMs} ms`);
        throw new IntegrationError("timeout", "Source did not answer within the timeout", {
          details: { timeoutMs: limits.timeoutMs },
        });
      }
      if (error instanceof IntegrationError) throw error;
      trip("transport_error", controller.signal.aborted ? "acquisition aborted" : "network acquisition failed");
      throw new IntegrationError(
        controller.signal.aborted ? "timeout" : "http_error",
        controller.signal.aborted ? "Acquisition aborted" : "Network acquisition failed",
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async acquire(rawUrl: string, acquireOptions: AcquireOptions = {}): Promise<AcquiredDocument> {
      // Fail closed before anything else: once a campaign is stopped, no URL —
      // not even a different, valid one — is fetched again in this process.
      if (stop !== null) {
        throw new IntegrationError("campaign_stopped", `Campaign halted (${stop.reason}): no further acquisition`, {
          details: { reason: stop.reason, at: stop.at },
        });
      }
      const url = validateSourceUrl(rawUrl, policy);
      const forceRefresh = acquireOptions.forceRefresh ?? false;
      const key = url.toString();

      if (acquireOptions.signal !== undefined) {
        const external = acquireOptions.signal;
        if (external.aborted) {
          throw new IntegrationError("timeout", "Acquisition aborted by caller", { retryable: false });
        }
        return singleFlight.run(key, () => perform(url, forceRefresh));
      }
      return singleFlight.run(key, () => perform(url, forceRefresh));
    },
    stopReason(): CampaignStop | null {
      return stop;
    },
    clearCache(): void {
      cache.clear();
    },
  };
}
