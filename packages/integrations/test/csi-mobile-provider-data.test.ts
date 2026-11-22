import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mobileFactsToProviderNormalizedData,
  parseMobileMatchdays,
  parseMobileParticipantRows,
} from "../src/csi/mobile/index.js";

const match = (code: string, home: string, away: string, overrides: Record<string, unknown> = {}) => ({
  INCONTRO: code,
  SQUADRA1: home,
  SQUADRA1_NOME: `Team ${home}`,
  SQUADRA2: away,
  SQUADRA2_NOME: `Team ${away}`,
  DATA_CALENDARIO: "04/10/2026",
  DATA_EFFETTIVA: "05/10/2026",
  ORA_EFFETTIVA: "20:30",
  Risultato_finale_squadra1: "3",
  Risultato_finale_squadra2: "1",
  _RisultatoUfficialeInserito: 1,
  ...overrides,
});

function parsed(matches: unknown[]) {
  const result = parseMobileMatchdays({ giornate_list: { jornadaOpaque: { incontri_list: matches } } });
  assert.ok(result.data);
  return result.data;
}

const participantsResult = parseMobileParticipantRows({
  classifica_list: [
    { CODICE: "10", NOME: "Our club", SOCIETA: "Club A" },
    { CODICE: "20", NOME: "Opponent", SOCIETA: "Club B" },
    { CODICE: "30", NOME: "Third home", SOCIETA: "Club C" },
    { CODICE: "40", NOME: "Third away", SOCIETA: "Club D" },
  ],
});
assert.ok(participantsResult.data);

const base = {
  scope: { comitato: "0001", campionato: "C001", gruppo: "G01", girone: "F" },
  competition: { name: "Serie test", category: "league" as const, isOfficial: true },
  participants: participantsResult.data.teams,
  coverage: { participants: "complete" as const, calendar: "complete" as const },
  observedAt: "2026-11-22T10:00:00.000Z",
};

test("normalizes the complete group including third-party matches without inventing schedule or rank", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([
      match("match-own", "10", "20"),
      match("match-third-party", "30", "40", { DATA_CALENDARIO: "11/10/2026", _RisultatoUfficialeInserito: 0 }),
    ]),
  });

  assert.equal(result.validAcquisition, false);
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_match_status_not_attested"));
  assert.equal(result.officiality, "unknown");
  assert.deepEqual(result.normalizedData.participants.map(({ ref }) => ref), ["10", "20", "30", "40"]);
  assert.deepEqual(result.normalizedData.matches, [
    { ref: "match-own", homeRef: "10", awayRef: "20", scheduledDate: "2026-10-04" },
    { ref: "match-third-party", homeRef: "30", awayRef: "40", scheduledDate: "2026-10-11" },
  ]);
  assert.equal("facts" in result.normalizedData, false);
  assert.equal(result.normalizedData.provenance.sourceSurface, "mobile-api");
  assert.equal(result.normalizedData.sourceReference, "csi-mobile-api:incontro_list:0001/C001/G01/F");
  assert.equal(result.stats.matches, 2);
});

test("does not mark calendar complete when coverage is unknown or a match references an uncatalogued participant", () => {
  const incompleteCoverage = mobileFactsToProviderNormalizedData({
    ...base,
    coverage: { participants: "complete", calendar: "unknown" },
    matchdays: parsed([match("m-1", "10", "20")]),
  });
  assert.equal(incompleteCoverage.validAcquisition, false);

  const foreignParticipant = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-2", "10", "999")]),
  });
  assert.equal(foreignParticipant.validAcquisition, false);
  assert.ok(foreignParticipant.diagnostics.some((item) => item.code === "mobile_match_identity_or_participant_invalid"));
});

test("date-only normalization ignores effective date/time and defers official-score side mapping", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-official", "10", "20")]),
  });
  assert.deepEqual(result.normalizedData.matches[0], {
    ref: "m-official", homeRef: "10", awayRef: "20", scheduledDate: "2026-10-04",
  });
  assert.equal(result.stats.officialResultsDeferred, 1);
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_official_score_deferred_orientation_contract"));
  assert.deepEqual(result.normalizedData.officiality.byMatch, { "m-official": "unknown" });
});

test("invalid calendar dates remain absent rather than becoming a guessed date", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-invalid-date", "10", "20", { DATA_CALENDARIO: "31/02/2026" })]),
  });
  assert.equal(result.validAcquisition, false);
  assert.deepEqual(result.normalizedData.matches[0], { ref: "m-invalid-date", homeRef: "10", awayRef: "20" });
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_calendar_date_unparsed"));
});
