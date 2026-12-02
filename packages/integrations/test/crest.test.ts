import assert from "node:assert/strict";
import test from "node:test";
import { isSafeCsiCrestUrl, isUsableCsiCrestUrl } from "../src/csi/crest.js";

test("accepts allowlisted CSI crest URLs and rejects generic or unsafe assets", () => {
  assert.equal(isSafeCsiCrestUrl("https://static.centrosportivoitaliano.it/logo.png"), true);
  assert.equal(isUsableCsiCrestUrl("https://tesseramento.csi-net.it/logo/02400323_202610070859.jpg"), true);
  assert.equal(isUsableCsiCrestUrl("https://tesseramento.csi-net.it/logo/sport_team_icon.png"), false);
  assert.equal(isUsableCsiCrestUrl(" https://tesseramento.csi-net.it/logo/ok.png "), false);
  assert.equal(isUsableCsiCrestUrl("https://attacker.example/sport_team_icon.png"), false);
});
