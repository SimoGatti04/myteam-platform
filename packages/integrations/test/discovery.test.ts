import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCompetitionDiscovery, parseDiscoveryOptions } from "../src/csi/discovery.js";
import { CSI_PROFILE_LIVE_V1, CSI_PROFILE_V0, CSI_PROFILE_V0_LINKED_DISCOVERY } from "../src/csi/profile.js";
import { fixture, testLocator } from "./helpers.js";

test("discovers season options and drops unsafe links", () => {
  const baseUrl = testLocator().url;
  const result = parseDiscoveryOptions(fixture("discovery.html"), { profile: CSI_PROFILE_V0, baseUrl });
  assert.equal(result.options.length, 3);
  assert.deepEqual(result.options[0], {
    label: "2024/25",
    value: "24",
    href: "https://live.centrosportivoitaliano.it/24/",
  });
  assert.equal(result.options[1]?.href, "https://live.centrosportivoitaliano.it/25/");
  assert.equal(result.options[2]?.href, null);
  assert.ok(result.diagnostics.some((entry) => entry.code === "discovery_unsafe_link"));
});

test("a different markup is supported only by changing the profile", () => {
  const baseUrl = testLocator().url;
  const result = parseDiscoveryOptions(fixture("discovery-linked.html"), {
    profile: CSI_PROFILE_V0_LINKED_DISCOVERY,
    baseUrl,
  });
  assert.equal(result.options.length, 2);
  assert.equal(result.options[1]?.value, "25");
  assert.equal(result.options[1]?.label, "2025/26");
});

test("missing options produce a warning instead of an exception", () => {
  const result = parseDiscoveryOptions("<html><body><p>niente</p></body></html>", {
    profile: CSI_PROFILE_V0,
    baseUrl: testLocator().url,
  });
  assert.deepEqual(result.options, []);
  assert.ok(result.diagnostics.some((entry) => entry.code === "discovery_no_options"));
});


test("CSI Live discovery keeps source context, category text and exact opaque group link", () => {
  const groupUrl = "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=RklYVFVSRUdST1VQ";
  const result = parseCompetitionDiscovery(fixture("csi-live/group-page.html"), {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: groupUrl,
  });

  assert.equal(result.seasons.some((season) => season.segment === "26"), true);
  assert.equal(result.competitionTitle, "Lombardia / CSI Bergamo");
  assert.equal(result.committee, "Lombardia / CSI Bergamo");
  assert.equal(result.currentGroupLabel, "Girone A");
  assert.equal(result.currentCategory, "CAC / Dilettanti A 5 Gruppo C");
  assert.equal(result.groups.some((group) => group.href === groupUrl), true);
  assert.equal(result.groups.some((group) => group.href.includes("j=RklYVFVSRUdST1VQ")), true);
});


test("CSI season index reports its published tree but does not invent page-only context", () => {
  const result = parseCompetitionDiscovery(fixture("csi-live/season-index.html"), {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/",
  });

  assert.equal(result.seasons.length, 2);
  assert.equal(result.groups.length, 2);
  assert.equal(result.groups[0]?.category, "CAC / Dilettanti A 5 Gruppo C");
  assert.equal(result.competitionTitle, null);
  assert.equal(result.committee, null);
  assert.equal(result.currentGroupLabel, null);
  assert.equal(result.currentCategory, null);
});

const COMMITTEE_URL = "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/";

/**
 * A committee page publishes every sport it runs, and calcio a 5 / calcio a 7
 * group links are indistinguishable by URL shape. The accordion section is the
 * only thing that says which discipline a link belongs to.
 */
const mixedDisciplinePage = `
<html><body>
  <div id="accordion_level-1">
    <div class="accordion-item">
      <button type="button">Calcio a 5</button>
      <div class="accordion-body">
        <div class="categoria">
          <button type="button">Dilettanti a 5 Gruppo C</button>
          <ul class="list-gironi">
            <li><a href="https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=AAA">Girone A</a></li>
            <li><a href="https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=BBB">Girone B</a></li>
          </ul>
        </div>
      </div>
    </div>
    <div class="accordion-item">
      <button type="button">Calcio a 7</button>
      <div class="accordion-body">
        <div class="categoria">
          <button type="button">Dilettanti a 7 Gruppo A</button>
          <ul class="list-gironi">
            <li><a href="https://live.centrosportivoitaliano.it/26/Calcio-a-7/Lombardia/Bergamo/C999/?j=CCC">Girone A</a></li>
          </ul>
        </div>
      </div>
    </div>
  </div>
</body></html>`;

test("discovery scoped to one discipline never offers another sport's group", () => {
  const result = parseCompetitionDiscovery(mixedDisciplinePage, {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: COMMITTEE_URL,
    // Case- and spacing-insensitive: the caller passes the label, not a slug.
    disciplineLabel: "  CALCIO A 5 ",
  });

  assert.deepEqual(
    result.groups.map((group) => [group.label, group.token, group.category]),
    [
      ["Girone A", "AAA", "Dilettanti a 5 Gruppo C"],
      ["Girone B", "BBB", "Dilettanti a 5 Gruppo C"],
    ],
  );
  assert.equal(result.groups.some((group) => group.href.includes("Calcio-a-7")), false);
});

test("discovery fails closed when the wanted discipline is not published", () => {
  const result = parseCompetitionDiscovery(mixedDisciplinePage, {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: COMMITTEE_URL,
    disciplineLabel: "Calcio a 9",
  });

  // Falling back to the whole page would silently mix sports: no group at all.
  assert.deepEqual(result.groups, []);
  assert.ok(result.diagnostics.some((entry) => entry.code === "discovery_discipline_section_missing"));
});

test("discovery reads the whole page only when the source publishes no accordion", () => {
  const page = `<html><body>
    <ul class="list-gironi">
      <li><a href="https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=AAA">Girone A</a></li>
    </ul></body></html>`;

  const result = parseCompetitionDiscovery(page, { profile: CSI_PROFILE_LIVE_V1, baseUrl: COMMITTEE_URL });

  assert.equal(result.groups.length, 1);
  // The fallback is never silent.
  assert.ok(result.diagnostics.some((entry) => entry.code === "discovery_discipline_scope_unavailable"));
});

test("discovery without an explicit discipline takes it from a discipline-scoped URL only", () => {
  // `/26/Calcio-a-5/Lombardia/Bergamo/` carries the discipline ...
  const fromUrl = parseCompetitionDiscovery(mixedDisciplinePage, { profile: CSI_PROFILE_LIVE_V1, baseUrl: COMMITTEE_URL });
  assert.equal(fromUrl.groups.length, 2);
  // ... while a 3-segment committee path (`/26/Lombardia/Bergamo/`) does not, so
  // every sport is offered instead of one being silently guessed.
  const noDiscipline = parseCompetitionDiscovery(mixedDisciplinePage, {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: "https://live.centrosportivoitaliano.it/26/Lombardia/Bergamo/",
  });
  assert.equal(noDiscipline.groups.length, 3);
});
