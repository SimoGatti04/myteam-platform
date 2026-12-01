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

function parsedMatchday(key: string, matchdayCode: string | null, matches: unknown[]) {
  const result = parseMobileMatchdays({
    giornate_list: {
      [key]: {
        ...(matchdayCode === null ? {} : { INCONTRO_AR: matchdayCode }),
        incontri_list: matches,
      },
    },
  });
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
  suggestedCompetitionName: "Serie test",
  participants: participantsResult.data.teams,
  coverage: { participants: "complete" as const, calendar: "complete" as const },
  observedAt: "2026-11-22T10:00:00.000Z",
};

test("normalizes the complete group with the effective schedule and candidate results", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([
      match("match-own", "10", "20"),
      match("match-third-party", "30", "40", { DATA_CALENDARIO: "11/10/2026", _RisultatoUfficialeInserito: 0 }),
    ]),
  });

  assert.equal(result.validAcquisition, true);
  assert.equal(result.diagnostics.some((item) => item.code === "mobile_match_status_not_attested"), false);
  assert.equal(result.officiality, "unknown");
  assert.equal(result.normalizedData.suggestedCompetitionName, "Serie test");
  assert.equal("competition" in result.normalizedData, false, "CSI labels never become final category or officiality metadata");
  assert.deepEqual(result.normalizedData.participants.map(({ ref }) => ref), ["10", "20", "30", "40"]);
  assert.deepEqual(result.normalizedData.matches, [
    {
      ref: "match-own", homeRef: "10", awayRef: "20", status: "completed",
      scheduledDate: "2026-10-05", scheduledTime: "20:30",
      providerResult: { homeScore: 3, awayScore: 1, officiality: "confirmed" },
    },
    {
      ref: "match-third-party", homeRef: "30", awayRef: "40", status: "completed",
      scheduledDate: "2026-10-05", scheduledTime: "20:30",
      providerResult: { homeScore: 3, awayScore: 1, officiality: "unconfirmed" },
    },
  ]);
  assert.deepEqual(result.normalizedData.facts?.[0], {
    matchRef: "match-own",
    status: "completed",
    scheduledDate: "2026-10-05",
    scheduledTime: "20:30",
    playedOn: "2026-10-05",
    officiality: "confirmed",
    score: { homeRef: "10", awayRef: "20", homeScore: 3, awayScore: 1 },
    manifest: { score: "complete", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
    events: { goal: [], yellow_card: [], red_card: [] },
  });
  assert.deepEqual(result.normalizedData.facts?.[1], {
    matchRef: "match-third-party",
    status: "completed",
    scheduledDate: "2026-10-05",
    scheduledTime: "20:30",
    playedOn: "2026-10-05",
    officiality: "unconfirmed",
    score: { homeRef: "30", awayRef: "40", homeScore: 3, awayScore: 1 },
    manifest: { score: "complete", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
    events: { goal: [], yellow_card: [], red_card: [] },
  });
  assert.deepEqual(result.normalizedData.officiality.byMatch, {
    "match-own": "confirmed", "match-third-party": "unconfirmed",
  });
  assert.equal(result.normalizedData.provenance.sourceSurface, "mobile-api");
  assert.equal(result.normalizedData.sourceReference, "csi-mobile-api:incontro_list:0001/C001/G01/F");
  assert.equal(result.stats.matches, 2);
});

test("keeps numeric CSI scores even when the officiality marker is missing", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-unknown-officiality", "10", "20", { _RisultatoUfficialeInserito: null })]),
  });

  assert.equal(result.validAcquisition, true);
  assert.equal(result.stats.officialResults, 0);
  assert.equal(result.normalizedData.facts?.[0]?.officiality, "unknown");
  assert.deepEqual(result.normalizedData.facts?.[0]?.score, {
    homeRef: "10", awayRef: "20", homeScore: 3, awayScore: 1,
  });
  assert.equal(result.normalizedData.facts?.[0]?.manifest.score, "complete");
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

test("maps an attested official result to a home/away candidate using the effective date", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-official", "10", "20")]),
  });
  assert.deepEqual(result.normalizedData.matches[0], {
    ref: "m-official", homeRef: "10", awayRef: "20", status: "completed",
    scheduledDate: "2026-10-05", scheduledTime: "20:30",
    providerResult: { homeScore: 3, awayScore: 1, officiality: "confirmed" },
  });
  assert.equal(result.stats.officialResults, 1);
  assert.deepEqual(result.normalizedData.facts, [{
    matchRef: "m-official",
    status: "completed",
    scheduledDate: "2026-10-05",
    scheduledTime: "20:30",
    playedOn: "2026-10-05",
    officiality: "confirmed",
    score: { homeRef: "10", awayRef: "20", homeScore: 3, awayScore: 1 },
    manifest: { score: "complete", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
    events: { goal: [], yellow_card: [], red_card: [] },
  }]);
  assert.deepEqual(result.normalizedData.officiality.byMatch, { "m-official": "confirmed" });
});

test("uses the effective kickoff date and time instead of the matchday calendar date", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-rescheduled", "10", "20", {
      DATA_CALENDARIO: "04/10/2026",
      DATA_EFFETTIVA: "28/09/2026",
      ORA_EFFETTIVA: "21:00",
    })]),
  });

  assert.equal(result.validAcquisition, true);
  assert.equal(result.normalizedData.matches[0]?.scheduledDate, "2026-09-28");
  assert.equal(result.normalizedData.matches[0]?.scheduledTime, "21:00");
  assert.equal(result.normalizedData.facts?.[0]?.scheduledDate, "2026-09-28");
  assert.equal(result.normalizedData.facts?.[0]?.scheduledTime, "21:00");
  assert.equal(result.normalizedData.facts?.[0]?.playedOn, "2026-09-28");
});

test("the round calendar date remains a date-only fallback when no effective date exists", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-calendar", "10", "20", {
      DATA_EFFETTIVA: null,
      ORA_EFFETTIVA: null,
      _RisultatoUfficialeInserito: 0,
    })]),
  });
  assert.equal(result.validAcquisition, true);
  assert.deepEqual(result.normalizedData.matches[0], {
    ref: "m-calendar", homeRef: "10", awayRef: "20", status: "completed", scheduledDate: "2026-10-04",
    providerResult: { homeScore: 3, awayScore: 1, officiality: "unconfirmed" },
  });
  assert.equal(result.normalizedData.facts?.[0]?.playedOn, null);
  assert.equal("scheduledTime" in (result.normalizedData.facts?.[0] ?? {}), false);
});

test("an unparseable effective date fails closed instead of falling back to the round calendar", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-official", "10", "20", { DATA_EFFETTIVA: "31/02/2026" })]),
  });
  assert.equal(result.validAcquisition, false);
  assert.equal(result.stats.officialResults, 1);
  assert.deepEqual(result.normalizedData.matches[0], {
    ref: "m-official", homeRef: "10", awayRef: "20", status: "completed",
    providerResult: { homeScore: 3, awayScore: 1, officiality: "confirmed" },
  });
  assert.equal(result.normalizedData.facts?.[0]?.playedOn, null);
  assert.equal("scheduledDate" in (result.normalizedData.facts?.[0] ?? {}), false);
  assert.equal("scheduledTime" in (result.normalizedData.facts?.[0] ?? {}), false);
  assert.equal(result.diagnostics.filter((item) => item.code === "mobile_effective_date_unparsed").length, 1);
  assert.equal(result.diagnostics.find((item) => item.code === "mobile_effective_date_unparsed")?.severity, "error");
});

test("invalid calendar dates stay absent when no usable effective date can replace them", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([match("m-invalid-date", "10", "20", {
      DATA_CALENDARIO: "31/02/2026",
      DATA_EFFETTIVA: null,
    })]),
  });
  assert.equal(result.validAcquisition, false);
  assert.deepEqual(result.normalizedData.matches[0], {
    ref: "m-invalid-date", homeRef: "10", awayRef: "20", status: "completed",
    providerResult: { homeScore: 3, awayScore: 1, officiality: "confirmed" },
  });
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_calendar_date_unparsed"));
});

test("records first and return legs only when the key and INCONTRO_AR agree", () => {
  const firstLeg = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsedMatchday("01A", "A", [match("first-leg", "10", "20")]),
  });
  assert.equal(firstLeg.normalizedData.matches[0]?.matchdayPhase, "andata");
  assert.equal(firstLeg.normalizedData.matches[0]?.matchdayNumber, 1);
  assert.equal(firstLeg.normalizedData.facts?.[0]?.matchdayPhase, "andata");
  assert.equal(firstLeg.normalizedData.facts?.[0]?.matchdayNumber, 1);
  assert.equal(firstLeg.diagnostics.some((item) => item.code === "mobile_matchday_not_attested"), false);

  const returnLeg = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsedMatchday("01R", "R", [match("return-leg", "20", "10")]),
  });
  assert.equal(returnLeg.normalizedData.matches[0]?.matchdayPhase, "ritorno");
  assert.equal(returnLeg.normalizedData.matches[0]?.matchdayNumber, 1);
  assert.equal(returnLeg.normalizedData.facts?.[0]?.matchdayPhase, "ritorno");
  assert.equal(returnLeg.normalizedData.facts?.[0]?.matchdayNumber, 1);
});

test("opaque, incomplete and contradictory matchday keys never create an inferred round", () => {
  for (const [key, code] of [["giornata-uno", "A"], ["01A", "R"], ["01A", null]] as const) {
    const result = mobileFactsToProviderNormalizedData({
      ...base,
      matchdays: parsedMatchday(key, code, [match(`m-${key}-${String(code)}`, "10", "20")]),
    });
    assert.equal(result.validAcquisition, true);
    assert.equal("matchdayPhase" in (result.normalizedData.matches[0] ?? {}), false);
    assert.equal("matchdayNumber" in (result.normalizedData.matches[0] ?? {}), false);
    assert.equal("matchdayPhase" in (result.normalizedData.facts?.[0] ?? {}), false);
    assert.equal("matchdayNumber" in (result.normalizedData.facts?.[0] ?? {}), false);
  }
});

test("uses the E02 match crest when the E06 classification row has no logo", () => {
  const mobileCrest = "https://tesseramento.csi-net.it/logo/02400323_202610070859.jpg";
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    matchdays: parsed([
      match("m-with-crest", "10", "20", { SQUADRA1_LOGO: mobileCrest }),
    ]),
  });

  assert.equal(
    result.normalizedData.participants.find((participant) => participant.ref === "10")?.logoRef,
    mobileCrest,
  );
  assert.equal(
    result.normalizedData.participants.find((participant) => participant.ref === "20")?.logoRef,
    undefined,
  );
});

test("drops the CSI generic crest placeholder and keeps the real classification logo", () => {
  const result = mobileFactsToProviderNormalizedData({
    ...base,
    participants: [
      { code: "10", name: "Our club", club: null, logoUrl: "https://webstatic.mycsi.it/images/icon_app/sport_team_icon.png" },
      { code: "20", name: "Opponent", club: null, logoUrl: "https://tesseramento.csi-net.it/logo/02400323_202610070859.jpg" },
    ],
    matchdays: parsed([match("m-placeholder", "10", "20")]),
  });

  assert.equal(result.normalizedData.participants.find((participant) => participant.ref === "10")?.logoRef, undefined);
  assert.equal(
    result.normalizedData.participants.find((participant) => participant.ref === "20")?.logoRef,
    "https://tesseramento.csi-net.it/logo/02400323_202610070859.jpg",
  );
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_team_logo_rejected"));
});
