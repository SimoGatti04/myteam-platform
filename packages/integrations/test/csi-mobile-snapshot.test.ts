/** Offline: parsed mobile matchdays -> provider snapshot shape. No network. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mobileMatchdaysToSnapshot,
  mobileScopeKey,
  mobileSourceReference,
  parseMobileMatchdays,
  parseMobileSourceReference,
  publishedDateTimeToIso,
} from "../src/csi/mobile/index.js";

const rawMatch = (overrides: Record<string, unknown> = {}) => ({
  INCONTRO: "m-1",
  SQUADRA1: "10",
  SQUADRA1_NOME: "Our Team",
  SQUADRA2: "20",
  SQUADRA2_NOME: "Opponent",
  DATA_CALENDARIO: "04/10/2026",
  DATA_EFFETTIVA: "05/10/2026",
  ORA_EFFETTIVA: "20:30",
  Risultato_finale_squadra1: "3",
  Risultato_finale_squadra2: "1",
  _RisultatoUfficialeInserito: 1,
  ...overrides,
});

const parse = (matches: Array<Record<string, unknown>>) => {
  const result = parseMobileMatchdays({ giornate_list: { "1": { incontri_list: matches } } });
  assert.ok(result.data);
  return result.data;
};

const base = {
  scope: { gruppo: "g", campionato: "c", girone: "f", comitato: "com" },
  ourTeamCode: "10",
  seasonId: "11111111-1111-4111-8111-111111111111",
  competitionId: "22222222-2222-4222-8222-222222222222",
  observedAt: "2026-11-19T10:00:00.000Z",
  timeZone: "Europe/Rome",
};

test("maps only our matches, names opponents, never emits standings or officiality of the calendar", () => {
  const matchdays = parse([
    rawMatch(),
    rawMatch({ INCONTRO: "m-2", SQUADRA1: "30", SQUADRA1_NOME: "Other", SQUADRA2: "40", SQUADRA2_NOME: "Far" }),
  ]);
  const result = mobileMatchdaysToSnapshot({ ...base, matchdays });
  assert.ok(result.snapshot);
  assert.equal(result.snapshot.standings, null);
  assert.deepEqual(result.snapshot.teams, [{ externalId: "mobile:20", name: "Opponent", crestUrl: null }]);
  assert.equal(result.snapshot.matches.length, 1);
  const match = result.snapshot.matches[0]!;
  assert.equal(match.calendarStatus, "unmarked");
  assert.equal(match.externalId, "m-1");
  assert.equal(match.scheduledAt, "2026-10-05T18:30:00.000Z");
  assert.equal(match.status, "completed");
  assert.deepEqual(match.result, { teamScore: 3, opponentScore: 1, status: "official" });
  assert.equal(result.stats.matches, 2);
  assert.equal(result.stats.ourMatches, 1);
});

test("publishes the opponent crest exposed by the matchday", () => {
  const crest = "https://tesseramento.csi-net.it/logo/02400323_202610070859.jpg";
  const result = mobileMatchdaysToSnapshot({ ...base, matchdays: parse([rawMatch({ SQUADRA2_LOGO: crest })]) });
  assert.ok(result.snapshot);
  assert.deepEqual(result.snapshot.teams, [{ externalId: "mobile:20", name: "Opponent", crestUrl: crest }]);
});

test("does not publish the CSI generic crest placeholder", () => {
  const result = mobileMatchdaysToSnapshot({
    ...base,
    matchdays: parse([rawMatch({ SQUADRA2_LOGO: "https://webstatic.mycsi.it/images/icon_app/sport_team_icon.png" })]),
  });
  assert.ok(result.snapshot);
  assert.deepEqual(result.snapshot.teams, [{ externalId: "mobile:20", name: "Opponent", crestUrl: null }]);
});

test("flips score orientation for away matches", () => {
  const matchdays = parse([rawMatch({ SQUADRA1: "20", SQUADRA1_NOME: "Opponent", SQUADRA2: "10", SQUADRA2_NOME: "Our Team" })]);
  const result = mobileMatchdaysToSnapshot({ ...base, matchdays });
  assert.ok(result.snapshot);
  assert.deepEqual(result.snapshot.matches[0]!.result, { teamScore: 1, opponentScore: 3, status: "official" });
});

test("a non-official score marker never produces a result", () => {
  const parsed = parseMobileMatchdays({ giornate_list: { "1": { incontri_list: [rawMatch({ _RisultatoUfficialeInserito: 0 })] } } });
  assert.ok(parsed.data);
  assert.ok(parsed.diagnostics.some((item) => item.code === "mobile_result_not_official_ignored"));
  const result = mobileMatchdaysToSnapshot({ ...base, matchdays: parsed.data });
  assert.ok(result.snapshot);
  assert.equal(result.snapshot.matches[0]!.result, null);
  assert.equal(result.snapshot.matches[0]!.status, "scheduled");
});

test("unparseable date keeps the match unscheduled instead of guessing", () => {
  const matchdays = parse([rawMatch({ DATA_EFFETTIVA: "", DATA_CALENDARIO: "31/02/2026", Risultato_finale_squadra1: "", Risultato_finale_squadra2: "", _RisultatoUfficialeInserito: 0 })]);
  const result = mobileMatchdaysToSnapshot({ ...base, matchdays });
  assert.ok(result.snapshot);
  assert.equal(result.snapshot.matches[0]!.scheduledAt, null);
  assert.equal(result.snapshot.matches[0]!.status, "to_be_scheduled");
});

test("missing our team or duplicated codes fail closed", () => {
  const foreign = mobileMatchdaysToSnapshot({ ...base, matchdays: parse([rawMatch({ SQUADRA1: "30", SQUADRA2: "40" })]) });
  assert.equal(foreign.snapshot, null);
  const duplicated = [...parse([rawMatch()]), ...parse([rawMatch()])];
  const result = mobileMatchdaysToSnapshot({ ...base, matchdays: duplicated });
  assert.equal(result.snapshot, null);
});

test("DST-aware wall-clock conversion", () => {
  assert.equal(publishedDateTimeToIso("15/07/2026", "20:30", "Europe/Rome"), "2026-07-15T18:30:00.000Z");
  assert.equal(publishedDateTimeToIso("15/01/2026", "20:30", "Europe/Rome"), "2026-01-15T19:30:00.000Z");
  assert.equal(publishedDateTimeToIso("15/01/2026", "25:00", "Europe/Rome"), null);
});

test("source reference is the single, round-trippable identity of a mobile scope", () => {
  const scope = { comitato: "0001", campionato: "C0001", gruppo: "G0001", girone: "F" };
  assert.equal(mobileScopeKey(scope), "0001/C0001/G0001/F");
  assert.equal(mobileSourceReference(scope), "csi-mobile-api:incontro_list:0001/C0001/G0001/F");
  assert.deepEqual(parseMobileSourceReference(mobileSourceReference(scope)), scope);
  // Two committees can publish the same group/girone codes: the reference keeps them apart.
  assert.notEqual(mobileSourceReference(scope), mobileSourceReference({ ...scope, comitato: "0002" }));
  assert.equal(parseMobileSourceReference("https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/"), null);
  assert.equal(parseMobileSourceReference("csi-mobile-api:incontro_list:0001/C0001/G0001"), null);
  assert.equal(parseMobileSourceReference("csi-mobile-api:incontro_list:0001/C0001/G0001/F/extra"), null);
  assert.throws(() => mobileSourceReference({ ...scope, gruppo: "G 1" }));
});
