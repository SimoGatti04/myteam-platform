import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCsiSourceSelection,
  csiGroupKey,
  selectionFingerprint,
  stripGroupToken,
  validateCsiSourceSelection,
  type CsiSelectionDraft,
} from "../src/csi/selection.js";
import { hasErrors } from "../src/diagnostics.js";
import { CSI_SOURCE_POLICY } from "../src/security/url-policy.js";
import type { CsiSourceSelection } from "../src/types.js";

const TOKEN = "RklYVFVSRUdST1VQ";
const GROUP_URL = `https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=${TOKEN}`;

function draft(overrides: Partial<CsiSelectionDraft> = {}): CsiSelectionDraft {
  return {
    seasonLabel: "2026/27",
    seasonSegment: "26",
    regionSlug: "Lombardia",
    committeeSlug: "Bergamo",
    disciplineSlug: "Calcio-a-5",
    competitionSegment: "C203",
    groupUrl: GROUP_URL,
    ...overrides,
  };
}

test("a selection canonicalises its URL and stays stable across calls", () => {
  const first = createCsiSourceSelection(draft(), CSI_SOURCE_POLICY);
  const second = createCsiSourceSelection(draft({ groupUrl: `${GROUP_URL}&` }), CSI_SOURCE_POLICY);
  assert.equal(first.diagnostics.length, 0);
  assert.equal(first.selection.schemaVersion, 1);
  assert.equal(first.selection.groupUrl, GROUP_URL);
  assert.equal(first.selection.groupKey, second.selection.groupKey);
  assert.equal(first.selection.timeZone, "Europe/Rome");
});

test("the opaque token is never part of the stored key, URL or fingerprint", () => {
  const { selection } = createCsiSourceSelection(draft(), CSI_SOURCE_POLICY);
  assert.ok(!selection.groupKey.includes(TOKEN));
  assert.ok(!selection.groupKey.includes("j="));
  assert.ok(selection.groupKey.startsWith("sha256:"));
  assert.ok(!stripGroupToken(selection.groupUrl).includes(TOKEN));
  assert.equal(stripGroupToken(selection.groupUrl), "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/");
  assert.ok(!selectionFingerprint(selection).includes(TOKEN));
});

test("sibling groups sharing one C-segment get distinct identities", () => {
  // Observed on the live index: 11 distinct groups under /C203/.
  const keys = new Set<string>();
  for (let index = 0; index < 11; index += 1) {
    const { selection } = createCsiSourceSelection(
      draft({ groupUrl: `https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=TOKEN${index}` }),
      CSI_SOURCE_POLICY,
    );
    keys.add(selection.groupKey);
  }
  assert.equal(keys.size, 11);
});

test("a group URL without the opaque token is accepted but flagged", () => {
  const { selection, diagnostics } = createCsiSourceSelection(
    draft({ groupUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/" }),
    CSI_SOURCE_POLICY,
  );
  assert.equal(selection.groupUrl, "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/");
  assert.ok(diagnostics.some((entry) => entry.code === "selection_missing_opaque_token" && entry.severity === "warning"));
});

test("the token-free URL is the same for two token variants, the key is not", () => {
  const a = createCsiSourceSelection(draft({ groupUrl: `${GROUP_URL}` }), CSI_SOURCE_POLICY).selection;
  const b = createCsiSourceSelection(draft({ groupUrl: `${GROUP_URL}BIS` }), CSI_SOURCE_POLICY).selection;
  assert.equal(stripGroupToken(a.groupUrl), stripGroupToken(b.groupUrl));
  assert.notEqual(a.groupKey, b.groupKey);
});

test("rejects URLs and fields the acquisition layer would reject later", () => {
  const cases: Array<[string, Partial<CsiSelectionDraft>]> = [
    ["http scheme", { groupUrl: "http://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/" }],
    ["foreign host", { groupUrl: "https://evil.example/26/Calcio-a-5/Lombardia/Bergamo/C203/" }],
    ["credentials", { groupUrl: "https://admin:secret@live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/" }],
    ["ip literal", { groupUrl: "https://127.0.0.1/26/Calcio-a-5/Lombardia/Bergamo/C203/" }],
    ["season mismatch", { seasonSegment: "25" }],
    ["competition not in path", { competitionSegment: "C208" }],
    ["missing season segment", { seasonSegment: "  " }],
  ];
  for (const [label, overrides] of cases) {
    assert.throws(() => createCsiSourceSelection(draft(overrides), CSI_SOURCE_POLICY), /./, label);
  }
});

test("a stored selection is re-validated before use", () => {
  const { selection } = createCsiSourceSelection(draft(), CSI_SOURCE_POLICY);

  assert.equal(validateCsiSourceSelection(selection, CSI_SOURCE_POLICY).length, 0);

  const tamperedUrl: CsiSourceSelection = { ...selection, groupUrl: "https://evil.example/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=x" };
  const tamperedReport = validateCsiSourceSelection(tamperedUrl, CSI_SOURCE_POLICY);
  assert.ok(hasErrors(tamperedReport));
  assert.ok(tamperedReport.some((entry) => entry.code === "selection_url_rejected"));

  const keyMismatch: CsiSourceSelection = { ...selection, groupKey: csiGroupKey(`${GROUP_URL}BIS`) };
  assert.ok(validateCsiSourceSelection(keyMismatch, CSI_SOURCE_POLICY).some((entry) => entry.code === "selection_key_mismatch"));

  const oldSchema = { ...selection, schemaVersion: 2 } as unknown as CsiSourceSelection;
  assert.ok(validateCsiSourceSelection(oldSchema, CSI_SOURCE_POLICY).some((entry) => entry.code === "selection_unsupported_schema"));
});

test("a tightened policy invalidates a previously accepted selection", () => {
  const { selection } = createCsiSourceSelection(draft(), CSI_SOURCE_POLICY);
  const stricter = { ...CSI_SOURCE_POLICY, allowedHosts: ["sport.centrosportivoitaliano.it"] };
  assert.ok(hasErrors(validateCsiSourceSelection(selection, stricter)));
});
