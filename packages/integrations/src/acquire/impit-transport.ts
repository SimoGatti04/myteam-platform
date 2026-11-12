import { lookup } from "node:dns/promises";
import { Impit } from "impit";
import { createDocumentClient, type DocumentClient, type DocumentClientOptions, type FetchLike, type HttpResponseLike } from "./client.js";
import { CSI_SOURCE_POLICY } from "../security/url-policy.js";

/** CSI-only transport. Impit keeps browser emulation isolated from other providers. */
export const csiImpit = new Impit({
  browser: "chrome",
  followRedirects: false,
  ignoreTlsErrors: false,
});

export function createImpitTransport(client: Pick<Impit, "fetch">): FetchLike {
  return async (url, init) => {
    if (init.method !== "GET") throw new TypeError("CSI source transport only permits GET requests");
    const response = await client.fetch(url, {
      method: "GET",
      headers: init.headers,
      redirect: "manual",
      signal: init.signal,
    });
    return response as unknown as HttpResponseLike;
  };
}

export const csiImpitFetch = createImpitTransport(csiImpit);

export type CsiDocumentClientOptions = Omit<DocumentClientOptions, "policy" | "fetchImpl"> & {
  /** Tests and explicitly injected callers may replace the CSI transport. */
  fetchImpl?: FetchLike;
};

/** Production CSI acquisition: strict source policy, Impit by default, public-DNS validation on every redirect hop. */
export function createCsiDocumentClient(options: CsiDocumentClientOptions): DocumentClient {
  return createDocumentClient({
    ...options,
    policy: CSI_SOURCE_POLICY,
    fetchImpl: options.fetchImpl ?? csiImpitFetch,
    resolveHost: options.resolveHost ?? (async (hostname) =>
      (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address)),
  });
}
