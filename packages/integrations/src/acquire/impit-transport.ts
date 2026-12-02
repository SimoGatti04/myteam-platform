import { Impit } from "impit";

/** CSI-only transport. Impit keeps browser emulation isolated from other providers. */
export const csiImpit = new Impit({
  browser: "chrome",
  followRedirects: false,
  ignoreTlsErrors: false,
});

export interface CsiMobileRequestInit {
  method: "GET";
  headers: Record<string, string>;
  redirect: "manual";
  signal: AbortSignal;
}

export function createImpitTransport(client: Pick<Impit, "fetch">) {
  return async (url: string, init: CsiMobileRequestInit) => {
    if (init.method !== "GET") throw new TypeError("CSI source transport only permits GET requests");
    return client.fetch(url, {
      method: "GET",
      headers: init.headers,
      redirect: "manual",
      signal: init.signal,
    });
  };
}
