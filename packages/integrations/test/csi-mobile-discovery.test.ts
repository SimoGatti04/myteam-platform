import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CSI_MOBILE_COMMITTEE_BOOTSTRAP,
  buildMobileDiscoveryUrl,
  csiMobileCommitteeBootstrapView,
  findCsiMobileCommittee,
  mobileScopeEchoMismatch,
  parseMobileCommitteeList,
  parseMobileFilterLists,
  parseMobileParticipantRows,
  parseMobileScopeEcho,
} from "../src/csi/mobile/index.js";

const APP_VERSION = "4.0.5+67";

const option = (id: string, label: string) => ({ ID: id, Text: label });

/** Shape of the captured `filtri_list` cascade; synthetic labels only. */
function filtersBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    login_error: 0,
    list_sport: [
      option("CAL", "Calcio"),
      option("MAS", "Calcio a 5 Maschile"),
      option("FEM", "Calcio a 5 Femminile"),
    ],
    list_campionato: [
      option("203", "Dilettanti A5 Gruppo C"),
      option("204", "Dilettanti A5 Gruppo D"),
    ],
    list_girone: [option("F", "Girone F"), option("G", "Girone G")],
    filtri: { TACSICodiceComitato: "024", CODGRUPPO: "MAS" },
    testata_campionato: { NomeCampionato: "Dilettanti A5 Gruppo C" },
    ...overrides,
  };
}

/** Shape of the captured `classifica` body: 11 rows, one with code `0551`. */
function participantsBody(overrides: Record<string, unknown> = {}): unknown {
  const rows = Array.from({ length: 10 }, (_, index) => ({
    CODICE: `07${index.toString().padStart(2, "0")}`,
    NOME: `Squadra ${String.fromCharCode(65 + index)}`,
    SOCIETA: "Polisportiva Test",
    GIOCATE: "10",
    PUNTI: "12",
  }));
  rows.push({ CODICE: "0551", NOME: "MAPI GROUP", SOCIETA: "Associazione Test", GIOCATE: "10", PUNTI: "15" });
  return { login_error: 0, classifica_list: rows, ...overrides };
}

test("filtri_list URL carries the first committee level only, with json=1 and no personal keys", () => {
  const url = buildMobileDiscoveryUrl("filtri_list", { comitato: "024" }, { appVersion: APP_VERSION });
  assert.equal(url.origin + url.pathname, "https://ws.mycsi.it/risultati.php");
  const names = [...url.searchParams.keys()];
  assert.deepEqual(names, ["action", "AppVersion", "TACSICodiceComitato", "json"]);
  assert.equal(url.searchParams.get("action"), "filtri_list");
  assert.equal(url.searchParams.get("TACSICodiceComitato"), "024");
  assert.equal(url.searchParams.get("json"), "1");
  for (const forbidden of ["CodiceFiscale", "Token", "OnlyCount", "CODGRUPPO", "CODICE_CAMPIONATO", "GIRONE"]) {
    assert.equal(url.searchParams.has(forbidden), false, `must never send ${forbidden}`);
  }
});

test("filtri_list URL follows the captured 024 → MAS → 203 → F ordering", () => {
  const url = buildMobileDiscoveryUrl(
    "filtri_list",
    { comitato: "024", gruppo: "MAS", campionato: "203", girone: "F" },
    { appVersion: APP_VERSION },
  );
  assert.deepEqual(
    [...url.searchParams.entries()],
    [
      ["action", "filtri_list"],
      ["AppVersion", APP_VERSION],
      ["TACSICodiceComitato", "024"],
      ["CODGRUPPO", "MAS"],
      ["CODICE_CAMPIONATO", "203"],
      ["GIRONE", "F"],
      ["json", "1"],
    ],
  );
});

test("full-scope operations never send json=1 and keep the observed parameter set", () => {
  const scope = { comitato: "024", gruppo: "MAS", campionato: "203", girone: "F" } as const;
  const classifica = buildMobileDiscoveryUrl("classifica", scope, { appVersion: APP_VERSION });
  assert.equal(classifica.searchParams.has("json"), false);
  assert.equal(classifica.searchParams.has("OnlyCount"), false);
  const single = buildMobileDiscoveryUrl("incontro_singolo", scope, { appVersion: APP_VERSION, incontro: "INCONTRO-1" });
  assert.equal(single.searchParams.get("INCONTRO"), "INCONTRO-1");
  assert.equal(single.searchParams.has("json"), false);
});

test("a later cascade level without its parent is rejected instead of being sent", () => {
  assert.throws(() => buildMobileDiscoveryUrl("filtri_list", { comitato: "024", girone: "F" }, { appVersion: APP_VERSION }), /championship before the group/);
  assert.throws(() => buildMobileDiscoveryUrl("filtri_list", { comitato: "024", campionato: "203" }, { appVersion: APP_VERSION }), /sport before the championship/);
  assert.throws(() => buildMobileDiscoveryUrl("filtri_list", { comitato: "" }, { appVersion: APP_VERSION }), /TACSICodiceComitato/);
});

test("filtri_list parses the captured cascade shape into labeled options", () => {
  const result = parseMobileFilterLists(filtersBody());
  assert.ok(result.data);
  assert.deepEqual(result.data.sports, [
    { id: "CAL", label: "Calcio" },
    { id: "MAS", label: "Calcio a 5 Maschile" },
    { id: "FEM", label: "Calcio a 5 Femminile" },
  ]);
  assert.equal(result.data.competitions[0]!.id, "203");
  assert.equal(result.data.groups[0]!.id, "F");
  assert.equal(result.data.filters.TACSICodiceComitato, "024");
  assert.equal(result.data.competitionHeader?.NomeCampionato, "Dilettanti A5 Gruppo C");
  assert.deepEqual(result.diagnostics.filter((item) => item.severity === "error"), []);
});

test("filtri_list fails closed on login_error, malformed lists and non-object payloads", () => {
  for (const body of [
    filtersBody({ login_error: 1 }),
    filtersBody({ list_sport: "not-a-list" }),
    filtersBody({ list_girone: [{ ID: "", Text: "" }] }),
    null,
    [],
  ]) {
    const result = parseMobileFilterLists(body);
    assert.equal(result.data, null);
    assert.ok(result.diagnostics.some((item) => item.severity === "error"));
  }
});

test("filtri_list drops duplicate published ids with a warning, never inventing rows", () => {
  const result = parseMobileFilterLists(filtersBody({ list_girone: [option("F", "Girone F"), option("F", "Girone F bis")] }));
  assert.ok(result.data);
  assert.deepEqual(result.data.groups, [{ id: "F", label: "Girone F" }]);
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_option_duplicate_id"));
});

test("participants parse 11 classification rows incl. 0551 with no fabricated rank", () => {
  const result = parseMobileParticipantRows(participantsBody());
  assert.ok(result.data);
  assert.equal(result.data.teams.length, 11);
  assert.equal(result.data.observedCount, 11);
  const mapi = result.data.teams.find((team) => team.code === "0551");
  assert.deepEqual(mapi, { code: "0551", name: "MAPI GROUP", club: "Associazione Test" });
  for (const team of result.data.teams) assert.equal("rank" in team, false);
});

test("a partial participant list keeps valid rows and skips malformed rows", () => {
  const partial = parseMobileParticipantRows({
    login_error: 0,
    classifica_list: [{ CODICE: "0551", NOME: "MAPI GROUP" }, { CODICE: "0701" }, { NOME: "Senza codice" }],
  });
  assert.ok(partial.data);
  assert.deepEqual(partial.data.teams.map((team) => team.code), ["0551"]);
  assert.equal(partial.data.observedCount, 1);
  assert.equal(partial.diagnostics.filter((item) => item.code === "mobile_standing_row_invalid").length, 2);
  assert.ok(partial.diagnostics.filter((item) => item.code === "mobile_standing_row_invalid").every((item) => item.severity === "warning"));

  const duplicated = parseMobileParticipantRows({
    login_error: 0,
    classifica_list: [{ CODICE: "0551", NOME: "MAPI GROUP" }, { CODICE: "0551", NOME: "MAPI GROUP bis" }],
  });
  assert.ok(duplicated.data);
  assert.deepEqual(duplicated.data.teams.map((team) => team.code), ["0551"]);
  assert.ok(duplicated.diagnostics.some((item) => item.code === "mobile_standing_duplicate_code" && item.severity === "warning"));

  const empty = parseMobileParticipantRows({ login_error: 0, classifica_list: [] });
  assert.equal(empty.data, null);
  assert.ok(empty.diagnostics.some((item) => item.code === "mobile_participants_empty"));

  assert.equal(parseMobileParticipantRows({ login_error: 2, classifica_list: [] }).data, null);
  assert.equal(parseMobileParticipantRows({}).data, null);
  assert.equal(parseMobileParticipantRows(participantsBody()).data?.teams.length, 11);
});

test("a missing cascade list is an error, an explicitly empty one is valid", () => {
  const missing = parseMobileFilterLists(filtersBody({ list_campionato: undefined }));
  assert.equal(missing.data, null);
  assert.ok(missing.diagnostics.some((item) => item.code === "mobile_list_missing" && item.severity === "error"));

  const early = parseMobileFilterLists(filtersBody({ list_campionato: [], list_girone: [] }));
  assert.ok(early.data);
  assert.deepEqual(early.data.competitions, []);
  assert.deepEqual(early.data.groups, []);
});

test("the scope echo must name every selected level and tolerates null for the rest", () => {
  const full = { comitato: "024", gruppo: "MAS", campionato: "203", girone: "F" } as const;
  const echo = parseMobileScopeEcho({
    login_error: 0,
    filtri: { TACSICodiceComitato: "024", CODGRUPPO: "MAS", CODICE_CAMPIONATO: "203", GIRONE: "F", idUMComitato: 27 },
  });
  assert.ok(echo.data);
  assert.equal(echo.data.idUMComitato, undefined, "numeric provider metadata is not a scope value");
  assert.equal(mobileScopeEchoMismatch(echo.data, full), null);
  assert.equal(mobileScopeEchoMismatch(echo.data, { ...full, girone: "G" }), "GIRONE");

  const firstLevel = parseMobileScopeEcho({
    login_error: 0,
    filtri: { TACSICodiceComitato: "024", CODGRUPPO: null, CODICE_CAMPIONATO: "", GIRONE: null },
  });
  assert.ok(firstLevel.data);
  assert.equal(mobileScopeEchoMismatch(firstLevel.data, { comitato: "024" }), null);
  assert.equal(mobileScopeEchoMismatch(firstLevel.data, { comitato: "024", gruppo: "MAS" }), "CODGRUPPO");

  assert.equal(parseMobileScopeEcho({ login_error: 0 }).data, null);
  assert.equal(parseMobileScopeEcho({ login_error: 1, filtri: { TACSICodiceComitato: "024" } }).data, null);
});

test("committee bootstrap is a staleable 64-entry mobile-only cache with no personal data", () => {
  assert.equal(CSI_MOBILE_COMMITTEE_BOOTSTRAP.length, 64);
  assert.deepEqual(findCsiMobileCommittee("024"), { internalId: 27, code: "024", label: "BERGAMO", type: "tacsi" });
  assert.equal(findCsiMobileCommittee("999"), null);
  const fresh = csiMobileCommitteeBootstrapView(Date.parse("2026-11-18T17:07:09Z"));
  assert.deepEqual(fresh, { asOf: "2026-11-18T17:07:09Z", ageDays: 0, stale: false });
  const stale = csiMobileCommitteeBootstrapView(Date.parse("2027-06-01T00:00:00Z"));
  assert.equal(stale.stale, true);
  for (const entry of CSI_MOBILE_COMMITTEE_BOOTSTRAP) {
    assert.deepEqual(Object.keys(entry).sort(), ["code", "internalId", "label", "type"]);
  }
});

test("the committee list parser accepts the captured umcomitato_list shape and dedupes codes", () => {
  const row = { ID: 27, TACSICodiceComitato: "024", Text: "BERGAMO", Type: "tacsi" };
  const ok = parseMobileCommitteeList({ login_error: 0, umcomitato_list: [row, { ...row, Text: "BERGAMO bis" }] });
  assert.ok(ok.data);
  assert.deepEqual(ok.data, [{ internalId: 27, code: "024", label: "BERGAMO", type: "tacsi" }]);
  assert.ok(ok.diagnostics.some((item) => item.code === "mobile_committee_duplicate_code"));
  assert.equal(parseMobileCommitteeList({ umcomitato_list: [{ ID: 0, TACSICodiceComitato: "024", Text: "X", Type: "tacsi" }] }).data, null);
});
