import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseMobileMatchDetail,
  parseMobileStandingRows,
  parseMobileTeamDetail,
} from "../src/csi/mobile/index.js";

const match = (overrides: Record<string, unknown> = {}) => ({
  INCONTRO: "match-code-1",
  SQUADRA1: "team-code-home",
  SQUADRA1_NOME: "Home",
  SQUADRA1_LOGO: "logo-home",
  SQUADRA2: "team-code-away",
  SQUADRA2_NOME: "Away",
  SQUADRA2_LOGO: "logo-away",
  DATA_CALENDARIO: "published-date-text",
  DATA_EFFETTIVA: "effective-date-text",
  ORA_EFFETTIVA: "kickoff-text",
  CG_NOME: "venue-name",
  CG_INDIRIZZO: "venue-address",
  CG_Latitudine: "latitude-text",
  CG_Longitudine: "longitude-text",
  ...overrides,
});

const standing = (overrides: Record<string, unknown> = {}) => ({
  CODICE: "mobile-team-1",
  GIOCATE: "12",
  GOLFATTI: "30",
  GOLSUBITI: "18",
  LOGO: "logo-text",
  NOME: "Team",
  PAREGG: "2",
  PERSE: "3",
  PUNTI: "23",
  SOCIETA: "Club",
  VINTE: "7",
  ...overrides,
});

test("E03 parses only observed match facts and preserves source-local identity/raw dates", () => {
  const result = parseMobileMatchDetail({ incontro: match() });
  assert.ok(result.data);
  assert.equal(result.data.sourceSurface, "mobile-api");
  assert.deepEqual(result.data.home.identity, {
    state: "present",
    value: { namespace: "mobile-team-code", value: "team-code-home" },
  });
  assert.deepEqual(result.data.calendarDateRaw, { state: "present", value: "published-date-text" });
  assert.equal("score" in result.data, false);
  assert.equal("status" in result.data, false);
});

test("E03 distinguishes absent, explicit null, and empty strings", () => {
  const result = parseMobileMatchDetail({
    incontro: match({ INCONTRO: null, SQUADRA1: undefined, SQUADRA2_NOME: null, CG_NOME: "" }),
  });
  assert.ok(result.data);
  assert.deepEqual(result.data.matchCode, { state: "null" });
  assert.deepEqual(result.data.home.identity, { state: "invalid" });
  assert.deepEqual(result.data.away.name, { state: "null" });
  assert.deepEqual(result.data.venueNameRaw, { state: "present", value: "" });
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_field_invalid"));
});

test("E03 missing optional fields stay missing without date or timezone inference", () => {
  const sparse: Record<string, unknown> = match();
  delete sparse.DATA_CALENDARIO;
  delete sparse.DATA_EFFETTIVA;
  delete sparse.ORA_EFFETTIVA;
  const result = parseMobileMatchDetail({ incontro: sparse });
  assert.ok(result.data);
  assert.deepEqual(result.data.calendarDateRaw, { state: "missing" });
  assert.deepEqual(result.data.kickoffTimeRaw, { state: "missing" });
});

test("E03 malformed wrapper fails closed", () => {
  for (const input of [null, [], {}, { incontro: [] }]) {
    const result = parseMobileMatchDetail(input);
    assert.equal(result.data, null);
    assert.equal(result.diagnostics[0]?.severity, "error");
  }
});

test("E03 ignores unknown fields and diagnostics never echo their values", () => {
  const secret = "synthetic-sensitive-value";
  const result = parseMobileMatchDetail({ incontro: match({ secret_field: secret, PUNTEGGIO: secret }) });
  assert.ok(result.data);
  assert.equal(JSON.stringify(result.diagnostics).includes(secret), false);
  assert.equal("PUNTEGGIO" in result.data, false);
});

test("E05 parses team summary, nested matches, and opaque table label/value", () => {
  const result = parseMobileTeamDetail({
    squadra: {
      NOME: "Team",
      LOGO: "logo-text",
      incontri_list: [match()],
      tabella_info: [{ label: "published-label", value: "published-value" }],
    },
  });
  assert.ok(result.data);
  assert.deepEqual(result.data.identity, { state: "missing" });
  assert.equal(result.data.matches.state, "present");
  if (result.data.matches.state === "present") {
    assert.equal(result.data.matches.value[0]?.matchCode.state, "present");
  }
  assert.deepEqual(result.data.tableInfo, {
    state: "present",
    value: [{ label: "published-label", value: "published-value" }],
  });
});

test("E05 preserves missing and null arrays distinctly", () => {
  const missing = parseMobileTeamDetail({ squadra: { NOME: "Team" } });
  const explicitNull = parseMobileTeamDetail({ squadra: { incontri_list: null, tabella_info: null } });
  assert.ok(missing.data && explicitNull.data);
  assert.deepEqual(missing.data.matches, { state: "missing" });
  assert.deepEqual(explicitNull.data.matches, { state: "null" });
  assert.deepEqual(explicitNull.data.tableInfo, { state: "null" });
});

test("E05 malformed wrapper fails closed", () => {
  for (const input of [null, [], {}, { squadra: null }]) {
    assert.equal(parseMobileTeamDetail(input).data, null);
  }
});

test("E05 wrong nested types or malformed entries fail closed", () => {
  const wrongArray = parseMobileTeamDetail({ squadra: { incontri_list: {}, tabella_info: [] } });
  assert.equal(wrongArray.data, null);
  assert.ok(wrongArray.diagnostics.some((item) => item.code === "mobile_array_invalid"));
  const badItems = parseMobileTeamDetail({ squadra: { incontri_list: [null], tabella_info: [{ label: 1, value: "x" }] } });
  assert.equal(badItems.data, null);
  assert.ok(badItems.diagnostics.some((item) => item.code === "mobile_row_invalid"));
  assert.ok(badItems.diagnostics.some((item) => item.code === "mobile_table_info_invalid"));
});

test("E05 duplicate opaque match codes retain the first row and skip the duplicate", () => {
  const result = parseMobileTeamDetail({ squadra: { incontri_list: [match(), match()], tabella_info: [] } });
  assert.ok(result.data);
  assert.equal(result.data.matches.state, "present");
  if (result.data.matches.state === "present") assert.equal(result.data.matches.value.length, 1);
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_duplicate_match_code"));
});

test("E05 oversized nested list fails closed rather than silently truncating", () => {
  const result = parseMobileTeamDetail({ squadra: { incontri_list: Array(1_001).fill(match()), tabella_info: [] } });
  assert.equal(result.data, null);
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_array_limit_exceeded"));
});

test("E06 parses all observed string statistics as validated integers and does not invent rank", () => {
  const result = parseMobileStandingRows({ classifica_list: [standing()] });
  assert.ok(result.data);
  const row = result.data[0];
  assert.ok(row);
  assert.equal(row.sourceSurface, "mobile-api");
  assert.deepEqual(row.identity, {
    state: "present",
    value: { namespace: "mobile-team-code", value: "mobile-team-1" },
  });
  assert.deepEqual(row.played, { state: "present", value: 12 });
  assert.deepEqual(row.goalsFor, { state: "present", value: 30 });
  assert.equal("rank" in row, false);
});

test("E06 accepts digit-only strings with leading zeroes", () => {
  const result = parseMobileStandingRows({ classifica_list: [standing({ PUNTI: "007" })] });
  assert.deepEqual(result.data?.[0]?.points, { state: "present", value: 7 });
});

test("E06 rejects negative, decimal, exponent, whitespace, empty, and unsafe integer strings", () => {
  for (const invalid of ["-1", "1.5", "1e2", " 2", "", "9007199254740992"]) {
    const result = parseMobileStandingRows({ classifica_list: [standing({ PUNTI: invalid })] });
    assert.ok(result.data?.[0]);
    assert.deepEqual(result.data[0].points, { state: "invalid" });
    assert.ok(result.diagnostics.some((item) => item.code === "mobile_integer_invalid"));
  }
});

test("E06 missing/null statistics remain unavailable and never become zero", () => {
  const row: Record<string, unknown> = standing({ GIOCATE: null });
  delete row.PUNTI;
  const result = parseMobileStandingRows({ classifica_list: [row] });
  assert.ok(result.data?.[0]);
  assert.deepEqual(result.data[0].played, { state: "null" });
  assert.deepEqual(result.data[0].points, { state: "missing" });
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_stat_missing"));
});

test("E06 duplicate team codes invalidate the result instead of resembling no standings", () => {
  const result = parseMobileStandingRows({ classifica_list: [standing(), standing()] });
  assert.equal(result.data, null);
  assert.ok(result.diagnostics.some((item) => item.code === "mobile_duplicate_team_code"));
});

test("E06 malformed/null root, row, and oversized row list fail closed", () => {
  assert.equal(parseMobileStandingRows({ classifica_list: {} }).data, null);
  assert.equal(parseMobileStandingRows({ classifica_list: null }).data, null);
  const malformedRow = parseMobileStandingRows({ classifica_list: [standing(), null] });
  assert.equal(malformedRow.data, null);
  assert.ok(malformedRow.diagnostics.some((item) => item.code === "mobile_row_invalid"));
  const oversized = parseMobileStandingRows({ classifica_list: Array(1_001).fill(standing()) });
  assert.equal(oversized.data, null);
  assert.ok(oversized.diagnostics.some((item) => item.code === "mobile_array_limit_exceeded"));
});

test("all mobile parsers are deterministic for the same decoded object", () => {
  const input = { classifica_list: [standing()] };
  assert.deepEqual(parseMobileStandingRows(input), parseMobileStandingRows(input));
});
