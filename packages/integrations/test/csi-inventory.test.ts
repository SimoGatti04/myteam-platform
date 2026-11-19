import assert from "node:assert/strict";
import { test } from "node:test";

import { parseTerritoryInventory } from "../src/csi/inventory.js";

const HOST = "live.centrosportivoitaliano.it";
const BASE = `https://${HOST}/26/Calcio-a-5/`;

const page = `<html><body>
  <nav class="nav-comitati">
    <a href="/26/Lombardia/Bergamo/?j=AAA">Bergamo</a>
    <a href="/26/Lombardia/Milano/?j=BBB">Milano</a>
    <a href="/26/Emilia-Romagna/Modena/?j=CCC">Modena</a>
    <a href="/26/Emilia-Romagna/Modena/?j=CCC">Modena</a>
    <a href="/26/Emilia-Romagna/Modena/?j=ZZZ">3 - 2 Modena - Correggio</a>
  </nav>
  <ul>
    <li><a href="/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=DDD">Girone A</a></li>
    <li><a href="/26/Toscana">Toscana</a></li>
    <li><a href="/25/Lombardia/Bergamo/?j=EEE">Stagione precedente</a></li>
    <li><a href="https://example.org/26/Lombardia/Bergamo/">Altro host</a></li>
    <li><a href="http://live.centrosportivoitaliano.it/26/Lombardia/Bergamo/">Non HTTPS</a></li>
  </ul>
</body></html>`;

test("territory inventory reads only published committee links", () => {
  const result = parseTerritoryInventory(page, { baseUrl: BASE, host: HOST, season: "26", discipline: "Calcio-a-5" });

  // The duplicate anchor collapses; the group link, the region root, the other
  // season, the other host and the plain-HTTP link are all not committees.
  assert.deepEqual(
    result.committees.map((item) => [item.region, item.committee, item.label]),
    [
      ["Lombardia", "Bergamo", "Bergamo"],
      ["Lombardia", "Milano", "Milano"],
      ["Emilia-Romagna", "Modena", "Modena"],
    ],
  );
  assert.deepEqual(result.regions, ["Lombardia", "Emilia-Romagna"]);
  // The opaque token travels with the link and is never decoded.
  assert.equal(result.committees[0]?.href, `https://${HOST}/26/Lombardia/Bergamo/?j=AAA`);
  assert.ok(result.diagnostics.some((entry) => entry.code === "inventory_foreign_links_ignored"));
});

test("territory inventory reports an empty page instead of inventing committees", () => {
  const result = parseTerritoryInventory("<html><body><p>nessun comitato</p></body></html>", {
    baseUrl: BASE,
    host: HOST,
    season: "26",
    discipline: "Calcio-a-5",
  });

  assert.deepEqual(result.committees, []);
  assert.deepEqual(result.regions, []);
  assert.ok(result.diagnostics.some((entry) => entry.code === "inventory_no_committees"));
});

test("territory inventory keeps percent-encoded slugs exactly as published", () => {
  const encoded = `<a href="/26/Abruzzo/L%27Aquila/?j=FFF">L'Aquila</a>
    <a href="/26/Trentino-Alto-Adige-S%C3%BCdtirol/Trento/?j=GGG">Trento</a>`;
  const result = parseTerritoryInventory(encoded, { baseUrl: BASE, host: HOST, season: "26", discipline: "Calcio-a-5" });

  assert.deepEqual(
    result.committees.map((item) => [item.region, item.committee]),
    [
      ["Abruzzo", "L%27Aquila"],
      ["Trentino-Alto-Adige-S%C3%BCdtirol", "Trento"],
    ],
  );
});
