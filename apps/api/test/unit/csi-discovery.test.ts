import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Fastify from "fastify";
import type { Pool } from "pg";
import type { AcquiredDocument, DocumentClient } from "@myteam/integrations";
import { DomainError } from "../../src/platform/errors.js";
import { discoverCsiCommittees, discoverCsiContexts, discoverCsiGroups, discoverCsiTeams } from "../../src/platform/csi-discovery.js";
import { registerCsiIngestionRoutes } from "../../src/platform/csi-ingestion.js";

const indexHtml = await readFile(new URL("../../../../packages/integrations/fixtures/csi-live/season-index.html", import.meta.url), "utf8");
const groupHtml = await readFile(new URL("../../../../packages/integrations/fixtures/csi-live/group-page.html", import.meta.url), "utf8");
// Real CSI captures are private, gitignored QA inputs. Their absence must not
// prevent synthetic unit tests from running in a clean public checkout.
async function optionalPrivateCapture(relativePath: string): Promise<string | null> {
  try {
    return await readFile(new URL(relativePath, import.meta.url), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
const realFootballIndexHtml = await optionalPrivateCapture("../../../../packages/integrations/fixtures/csi-real-local/index-calcio-a5-26.html");
const realVolleyballIndexHtml = await optionalPrivateCapture("../../../../packages/integrations/fixtures/csi-real-local/index-pallavolo-25.html");
const realVolleyballGroupHtml = await optionalPrivateCapture("../../../../packages/integrations/fixtures/csi-real-local/group-pallavolo-25-g4.html");
const realRootDeniedHtml = await optionalPrivateCapture("../../../../packages/integrations/fixtures/csi-real-local/supplemental-committee-discovery-20261110/root.html");
const at = "2026-11-09T12:00:00.000Z";
function documentClient(body: string, onAcquire: (url: string) => void = () => {}, status = 200): DocumentClient {
  return {
    async acquire(url): Promise<AcquiredDocument> {
      onAcquire(url);
      return { url, status, body, bytes: Buffer.byteLength(body), fetchedAt: at, fromCache: false, etag: null };
    },
    stopReason() {
      return status < 200 || status >= 300
        ? { reason: "http_status", detail: `HTTP ${status}`, at }
        : null;
    },
    clearCache() {},
  };
}

test("root discovery reports the real public-index denial instead of inferring choices", { skip: realRootDeniedHtml === null ? "REAL_FIXTURE_UNAVAILABLE" : false }, async () => {
  const requested: string[] = [];
  const result = await discoverCsiContexts({}, documentClient(realRootDeniedHtml!, (url) => requested.push(url), 403));
  assert.deepEqual(requested, ["https://live.centrosportivoitaliano.it/"]);
  assert.deepEqual(result.contexts, []);
  assert.equal(result.diagnostics[0]?.code, "discovery_contexts_unavailable");
});

test("committee discovery expands the captured CSI menu without losing Bergamo, Lecco or Lodi", { skip: realFootballIndexHtml === null ? "REAL_FIXTURE_UNAVAILABLE" : false }, async () => {
  const requested: string[] = [];
  const publishedSeed = '<a href="/26/Calcio-a-5/Lombardia/Bergamo/C208/?j=opaque">Girone</a>';
  const client: DocumentClient = {
    async acquire(url): Promise<AcquiredDocument> {
      requested.push(url);
      const body = url === "https://live.centrosportivoitaliano.it/" ? publishedSeed : realFootballIndexHtml!;
      return { url, status: 200, body, bytes: Buffer.byteLength(body), fetchedAt: at, fromCache: false, etag: null };
    },
    stopReason() { return null; },
    clearCache() {},
  };
  const result = await discoverCsiCommittees({ seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", seedCommitteeSlug: "Bergamo" }, client);
  assert.deepEqual(requested, ["https://live.centrosportivoitaliano.it/", "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/"]);
  const values = result.committees.map((committee) => committee.value);
  assert.ok(values.includes("Bergamo"));
  assert.ok(values.includes("Lecco"));
  assert.ok(values.includes("Lodi"));
  assert.ok(values.length > 3);
  assert.deepEqual(result.diagnostics, []);
});

test("committee discovery will not probe a seed absent from the published context list", async () => {
  const requested: string[] = [];
  const root = '<a href="/26/Calcio-a-5/Lombardia/Lecco/C208/?j=opaque">Girone</a>';
  const result = await discoverCsiCommittees(
    { seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", seedCommitteeSlug: "Bergamo" },
    documentClient(root, (url) => requested.push(url)),
  );
  assert.deepEqual(requested, ["https://live.centrosportivoitaliano.it/"]);
  assert.deepEqual(result.committees, []);
  assert.equal(result.diagnostics[0]?.code, "discovery_committee_seed_unpublished");
});

test("committee navigation rejects foreign, wrong-season, wrong-region and unkeyed links", { skip: realFootballIndexHtml === null ? "REAL_FIXTURE_UNAVAILABLE" : false }, async () => {
  const html = `${realFootballIndexHtml ?? ""}<a class="nav-link" href="https://example.com/26/Lombardia/Fake/?j=x">Fake</a><a class="nav-link" href="/25/Lombardia/Old/?j=x">Old</a><a class="nav-link" href="/26/Emilia-Romagna/Wrong/?j=x">Wrong</a><a class="nav-link" href="/26/Lombardia/NoKey/">NoKey</a>`;
  const root = '<a href="/26/Calcio-a-5/Lombardia/Bergamo/C208/?j=opaque">Girone</a>';
  const client: DocumentClient = {
    async acquire(url): Promise<AcquiredDocument> {
      const body = url === "https://live.centrosportivoitaliano.it/" ? root : html;
      return { url, status: 200, body, bytes: Buffer.byteLength(body), fetchedAt: at, fromCache: false, etag: null };
    },
    stopReason() { return null; },
    clearCache() {},
  };
  const result = await discoverCsiCommittees({ seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", seedCommitteeSlug: "Bergamo" }, client);
  assert.ok(result.committees.every((committee) => !["Fake", "Old", "Wrong", "NoKey"].includes(committee.label)));
  assert.ok(result.committees.some((committee) => committee.value === "Bergamo"));
});

test("committee discovery route is authenticated and returns only provider navigation", { skip: realFootballIndexHtml === null ? "REAL_FIXTURE_UNAVAILABLE" : false }, async () => {
  const requested: string[] = [];
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    const domain = error instanceof DomainError ? error : undefined;
    return reply.code(domain?.statusCode ?? 500).send({ error: domain?.code ?? "internal_error" });
  });
  const root = '<a href="/26/Calcio-a-5/Lombardia/Bergamo/C208/?j=opaque">Girone</a>';
  const client: DocumentClient = {
    async acquire(url): Promise<AcquiredDocument> {
      requested.push(url);
      const body = url === "https://live.centrosportivoitaliano.it/" ? root : realFootballIndexHtml!;
      return { url, status: 200, body, bytes: Buffer.byteLength(body), fetchedAt: at, fromCache: false, etag: null };
    },
    stopReason() { return null; },
    clearCache() {},
  };
  registerCsiIngestionRoutes(app, {} as Pool, async (header) => {
    if (header !== "Bearer ok") throw new DomainError(401, "authentication_required");
    return { subject: "admin-test" };
  }, true, client, undefined, { htmlNetworkEnabled: true });
  const denied = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discover-committees", payload: { seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", seedCommitteeSlug: "Bergamo" } });
  assert.equal(denied.statusCode, 401);
  assert.equal(requested.length, 0);
  const accepted = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discover-committees", headers: { authorization: "Bearer ok" }, payload: { seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", seedCommitteeSlug: "Bergamo" } });
  assert.equal(accepted.statusCode, 200);
  const payload = accepted.json() as { committees: Array<{ value: string }>; diagnostics: unknown[] };
  assert.ok(payload.committees.some((item) => item.value === "Bergamo"));
  assert.ok(payload.committees.some((item) => item.value === "Lecco"));
  assert.ok(payload.committees.some((item) => item.value === "Lodi"));
  assert.equal(requested.length, 2);
  await app.close();
});

test("national group discovery uses the published shortened path and preserves opaque group keys", { skip: realVolleyballIndexHtml === null || realVolleyballGroupHtml === null ? "REAL_FIXTURE_UNAVAILABLE" : false }, async () => {
  const requested: string[] = [];
  const groups = await discoverCsiGroups({ seasonSegment: "25", disciplineSlug: "Pallavolo", regionSlug: "Nazionale", committeeSlug: "Nazionale" }, documentClient(realVolleyballIndexHtml!, (url) => requested.push(url)));
  assert.equal(requested[0], "https://live.centrosportivoitaliano.it/25/Pallavolo/Nazionale/");
  assert.ok(groups.groups.some((group) => group.groupUrl.includes("/25/Pallavolo/Nazionale/") && group.groupUrl.includes("?j=")));
  const teamRequests: string[] = [];
  await discoverCsiTeams({ groupUrl: "https://live.centrosportivoitaliano.it/25/Pallavolo/Nazionale/C35813/?j=NEU9R0REJjRGPWtraw==" }, documentClient(realVolleyballGroupHtml!, (url) => teamRequests.push(url)));
  assert.equal(teamRequests[0], "https://live.centrosportivoitaliano.it/25/Pallavolo/Nazionale/C35813/?j=NEU9R0REJjRGPWtraw==");
});

test("context discovery rejects unsafe links and reports empty published choices", async () => {
  const result = await discoverCsiContexts({}, documentClient('<a href="https://example.com/26/Pallavolo/Nazionale/C1/?j=x">bad</a><a href="/26/Pallavolo/Nazionale/C1/?j=x&next=y">bad</a>'));
  assert.deepEqual(result.contexts, []);
  assert.equal(result.diagnostics[0]?.code, "discovery_contexts_unavailable");
});

test("context route is admin-authenticated, accepts only empty input and does not persist", { skip: realRootDeniedHtml === null ? "REAL_FIXTURE_UNAVAILABLE" : false }, async () => {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    const domain = error instanceof DomainError ? error : undefined;
    return reply.code(domain?.statusCode ?? 500).send({ error: domain?.code ?? "internal_error" });
  });
  registerCsiIngestionRoutes(app, {} as Pool, async (header) => {
    if (header !== "Bearer ok") throw new DomainError(401, "authentication_required");
    return { subject: "admin-test" };
  }, true, documentClient(realRootDeniedHtml!, () => {}, 403), undefined, { htmlNetworkEnabled: true });
  const denied = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discovery-contexts", payload: {} });
  assert.equal(denied.statusCode, 401);
  const accepted = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discovery-contexts", headers: { authorization: "Bearer ok" }, payload: {} });
  assert.equal(accepted.statusCode, 200);
  const payload = accepted.json() as { contexts: Array<{ season: { value: string }; discipline: { value: string }; region: { value: string } }>; diagnostics: Array<{ code: string }> };
  assert.deepEqual(payload.contexts, []);
  assert.equal(payload.diagnostics[0]?.code, "discovery_contexts_unavailable");
  const extra = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discovery-contexts", headers: { authorization: "Bearer ok" }, payload: { url: "https://example.com" } });
  assert.equal(extra.statusCode, 200);
  assert.deepEqual(extra.json().contexts, payload.contexts);
  await app.close();
});

test("group discovery performs one guarded acquisition and returns only scoped fixture links", async () => {
  const requested: string[] = [];
  const result = await discoverCsiGroups({ seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", committeeSlug: "Bergamo" }, documentClient(indexHtml, (url) => requested.push(url)));
  assert.equal(requested.length, 1);
  assert.equal(requested[0], "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/");
  assert.ok(result.groups.length > 0);
  assert.ok(result.groups.every((group) => group.seasonSegment === "26" && group.competitionSegment.startsWith("C") && group.groupUrl.includes("?j=") && group.groupKey.startsWith("sha256:")));
  assert.ok(result.seasons.some((season) => season.segment === "26"));
  assert.ok(!JSON.stringify(result.diagnostics).includes("RklY"));
});

test("group discovery rejects unsafe segments before requesting the source", async () => {
  let calls = 0;
  await assert.rejects(discoverCsiGroups({ seasonSegment: "26", disciplineSlug: "..", regionSlug: "Lombardia", committeeSlug: "Bergamo" }, documentClient(indexHtml, () => calls++)), { code: "invalid_discipline_slug" });
  assert.equal(calls, 0);
});

test("team discovery makes one acquisition and returns only uniquely identified source teams", async () => {
  const requested: string[] = [];
  const groupUrl = "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=RklYVFVSRUdST1VQ";
  const result = await discoverCsiTeams({ groupUrl }, documentClient(groupHtml, (url) => requested.push(url)));
  assert.equal(requested.length, 1);
  assert.equal(result.groupKey.startsWith("sha256:"), true);
  assert.ok(Number.isInteger(result.expectedStandingsRows) && result.expectedStandingsRows >= 0);
  assert.ok(result.teams.every((team) => team.name && team.identity.value && ["observed", "derived"].includes(team.identity.confidence)));
  assert.ok(!JSON.stringify(result).includes("token"));
});

test("team discovery rejects foreign host and malformed group path without acquisition", async () => {
  let calls = 0;
  await assert.rejects(discoverCsiTeams({ groupUrl: "https://example.com/26/a/b/c/C203/?j=opaque" }, documentClient(groupHtml, () => calls++)), { code: "invalid_group_url" });
  await assert.rejects(discoverCsiTeams({ groupUrl: "https://live.centrosportivoitaliano.it/25/Pallavolo/Nazionale/C35813/?j=opaque&next=other" }, documentClient(groupHtml, () => calls++)), { code: "invalid_group_key" });
  assert.equal(calls, 0);
});

test("discovery route remains admin-authenticated and feature-flagged", async () => {
  let calls = 0;
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    const domain = error instanceof DomainError ? error : undefined;
    return reply.code(domain?.statusCode ?? 500).send({ error: domain?.code ?? "internal_error" });
  });
  registerCsiIngestionRoutes(app, {} as Pool, async (header) => {
    if (header !== "Bearer ok") throw new DomainError(401, "authentication_required");
    return { subject: "admin-test" };
  }, true, documentClient(indexHtml, () => calls++), undefined, { htmlNetworkEnabled: true });
  const unauthorized = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discover-groups", payload: { seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", committeeSlug: "Bergamo" } });
  assert.equal(unauthorized.statusCode, 401);
  assert.equal(calls, 0);
  const authorized = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discover-groups", headers: { authorization: "Bearer ok" }, payload: { seasonSegment: "26", disciplineSlug: "Calcio-a-5", regionSlug: "Lombardia", committeeSlug: "Bergamo" } });
  assert.equal(authorized.statusCode, 200);
  assert.equal(calls, 1);
  await app.close();

  const disabled = Fastify();
  disabled.setErrorHandler((error, _request, reply) => {
    const domain = error instanceof DomainError ? error : undefined;
    return reply.code(domain?.statusCode ?? 500).send({ error: domain?.code ?? "internal_error" });
  });
  registerCsiIngestionRoutes(disabled, {} as Pool, async () => ({ subject: "admin-test" }), false, documentClient(indexHtml, () => calls++));
  const blocked = await disabled.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discover-teams", headers: { authorization: "Bearer ok" }, payload: { groupUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=opaque" } });
  assert.equal(blocked.statusCode, 503);
  assert.equal(calls, 1);
  await disabled.close();
});

test("team discovery rejects padded and unpadded slugs that collide canonically", async () => {
  const duplicateSlugHtml = groupHtml.replaceAll("/S102/", "/S0101/");
  const result = await discoverCsiTeams(
    { groupUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=opaque" },
    documentClient(duplicateSlugHtml),
  );
  assert.ok(result.diagnostics.some((item) => item.code === "team_identity_collision"));
  assert.ok(!result.teams.some((team) => team.identity.namespace === "team-slug" && team.identity.value === "S101"));
});

test("team discovery rejects a page with no usable standings rows", async () => {
  const emptyStandings = groupHtml.replace(/<tr class=''><td class='sticky-col pos-col position'>[\s\S]*?<\/tbody>/, "<tbody></tbody>");
  let calls = 0;
  await assert.rejects(
    discoverCsiTeams(
      { groupUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=opaque" },
      documentClient(emptyStandings, () => calls++),
    ),
    (error: unknown) => error instanceof DomainError && error.statusCode === 422 && error.code === "csi_standings_row_count_invalid",
  );
  assert.equal(calls, 1);
});

test("team discovery rejects unrecognisable group markup", async () => {
  await assert.rejects(
    discoverCsiTeams(
      { groupUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=opaque" },
      documentClient("<html><body><p>unrecognised page</p></body></html>"),
    ),
    (error: unknown) => error instanceof DomainError && error.statusCode === 422 && error.code === "csi_group_page_unrecognised",
  );
});

test("web-html network stays on HOLD unless explicitly authorised", async () => {
  let calls = 0;
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    const domain = error instanceof DomainError ? error : undefined;
    return reply.code(domain?.statusCode ?? 500).send({ error: domain?.code ?? "internal_error" });
  });
  registerCsiIngestionRoutes(app, {} as Pool, async () => ({ subject: "admin-test" }), true, documentClient(indexHtml, () => calls++));
  const discovery = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discovery-contexts", headers: { authorization: "Bearer ok" }, payload: {} });
  assert.equal(discovery.statusCode, 503);
  assert.equal(discovery.json<{ error: string }>().error, "csi_html_network_disabled");
  const teams = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/discover-teams", headers: { authorization: "Bearer ok" }, payload: { groupUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=opaque" } });
  assert.equal(teams.statusCode, 503);
  assert.equal(calls, 0, "no HTML acquisition happens while the network stays on HOLD");
  await app.close();
});
