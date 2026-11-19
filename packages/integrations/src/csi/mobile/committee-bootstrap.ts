/**
 * Bootstrap cache of CSI mobile committees — surface `mobile-api` only.
 *
 * Provenance: one authenticated `umcomitato_list` response captured from the
 * official mobile app on 2026-11-18T17:07:09Z. Only the published committee
 * metadata is kept here: internal numeric id, `TACSICodiceComitato`, label and
 * provider type. No session, token, personal identifier or request parameter is
 * part of this cache.
 *
 * Why a static cache: the observed `umcomitato_list` operation is a POST that
 * carried an authenticated personal identifier and a token. Anonymous access to
 * that operation is therefore UNVERIFIED, and this project may not replay
 * captured credentials. The cache is a BOOTSTRAP for the first discovery step
 * only: it is not an authoritative permanent catalog, and refreshing it
 * dynamically requires a separately authorised authenticated call.
 */
export interface CsiMobileCommitteeBootstrapEntry {
  /** Provider numeric id from the `ID` field (stable within the capture). */
  internalId: number;
  /** `TACSICodiceComitato` — the code used by every later discovery request. */
  code: string;
  /** Published committee label. */
  label: string;
  /** Published provider type; every captured row carried `tacsi`. */
  type: string;
}

export const CSI_MOBILE_COMMITTEE_BOOTSTRAP_AS_OF = "2026-11-18T17:07:09Z";
/** After this many days the cache is reported as stale to the admin UI. */
export const CSI_MOBILE_COMMITTEE_BOOTSTRAP_STALE_AFTER_DAYS = 180;

export const CSI_MOBILE_COMMITTEE_BOOTSTRAP: readonly CsiMobileCommitteeBootstrapEntry[] = [
  { internalId: 3, code: "000", label: "ROMA", type: "tacsi" },
  { internalId: 7, code: "004", label: "LATINA", type: "tacsi" },
  { internalId: 9, code: "006", label: "PERUGIA", type: "tacsi" },
  { internalId: 10, code: "007", label: "SASSARI", type: "tacsi" },
  { internalId: 15, code: "012", label: "CUNEO", type: "tacsi" },
  { internalId: 17, code: "014", label: "ASTI", type: "tacsi" },
  { internalId: 18, code: "015", label: "ALESSANDRIA", type: "tacsi" },
  { internalId: 23, code: "020", label: "MILANO", type: "tacsi" },
  { internalId: 24, code: "021", label: "VARESE", type: "tacsi" },
  { internalId: 25, code: "022", label: "COMO", type: "tacsi" },
  { internalId: 26, code: "023", label: "SONDRIO", type: "tacsi" },
  { internalId: 27, code: "024", label: "BERGAMO", type: "tacsi" },
  { internalId: 28, code: "025", label: "BRESCIA", type: "tacsi" },
  { internalId: 29, code: "026", label: "CREMONA", type: "tacsi" },
  { internalId: 32, code: "029", label: "PIACENZA", type: "tacsi" },
  { internalId: 33, code: "030", label: "VENEZIA", type: "tacsi" },
  { internalId: 34, code: "031", label: "TREVISO", type: "tacsi" },
  { internalId: 38, code: "035", label: "PADOVA", type: "tacsi" },
  { internalId: 40, code: "037", label: "VERONA", type: "tacsi" },
  { internalId: 41, code: "038", label: "TRENTO", type: "tacsi" },
  { internalId: 44, code: "041", label: "MODENA", type: "tacsi" },
  { internalId: 45, code: "042", label: "REGGIO EMILIA", type: "tacsi" },
  { internalId: 46, code: "043", label: "PARMA", type: "tacsi" },
  { internalId: 48, code: "045", label: "ROVIGO", type: "tacsi" },
  { internalId: 49, code: "046", label: "MANTOVA", type: "tacsi" },
  { internalId: 50, code: "047", label: "FORLI", type: "tacsi" },
  { internalId: 1, code: "048", label: "RAVENNA", type: "tacsi" },
  { internalId: 62, code: "062", label: "MACERATA", type: "tacsi" },
  { internalId: 63, code: "063", label: "ASCOLI PICENO", type: "tacsi" },
  { internalId: 64, code: "064", label: "TERAMO", type: "tacsi" },
  { internalId: 67, code: "067", label: "L'AQUILA", type: "tacsi" },
  { internalId: 68, code: "068", label: "LANCIANO-ORTONA", type: "tacsi" },
  { internalId: 71, code: "072", label: "BRINDISI", type: "tacsi" },
  { internalId: 72, code: "073", label: "LECCE", type: "tacsi" },
  { internalId: 75, code: "080", label: "NAPOLI", type: "tacsi" },
  { internalId: 76, code: "081", label: "CASERTA", type: "tacsi" },
  { internalId: 77, code: "082", label: "BENEVENTO", type: "tacsi" },
  { internalId: 80, code: "085", label: "POTENZA", type: "tacsi" },
  { internalId: 81, code: "086", label: "CAMPOBASSO", type: "tacsi" },
  { internalId: 84, code: "089", label: "REGGIO CALABRIA", type: "tacsi" },
  { internalId: 85, code: "090", label: "PALERMO", type: "tacsi" },
  { internalId: 91, code: "096", label: "SIRACUSA", type: "tacsi" },
  { internalId: 93, code: "098", label: "MESSINA", type: "tacsi" },
  { internalId: 96, code: "105", label: "ALBA", type: "tacsi" },
  { internalId: 100, code: "112", label: "CALTAGIRONE", type: "tacsi" },
  { internalId: 101, code: "113", label: "CARPI", type: "tacsi" },
  { internalId: 102, code: "115", label: "CAVA DEI TIRRENI", type: "tacsi" },
  { internalId: 104, code: "117", label: "CESENA", type: "tacsi" },
  { internalId: 107, code: "122", label: "CREMA", type: "tacsi" },
  { internalId: 109, code: "124", label: "FAENZA", type: "tacsi" },
  { internalId: 111, code: "127", label: "FERMO", type: "tacsi" },
  { internalId: 115, code: "136", label: "LECCO", type: "tacsi" },
  { internalId: 116, code: "137", label: "LODI", type: "tacsi" },
  { internalId: 117, code: "139", label: "MELFI", type: "tacsi" },
  { internalId: 120, code: "144", label: "ORISTANO", type: "tacsi" },
  { internalId: 121, code: "146", label: "OSTUNI", type: "tacsi" },
  { internalId: 132, code: "173", label: "BARLETTA A.T.", type: "tacsi" },
  { internalId: 133, code: "175", label: "IMOLA", type: "tacsi" },
  { internalId: 134, code: "180", label: "VALLECAMONICA", type: "tacsi" },
  { internalId: 136, code: "193", label: "LEGNAGO", type: "tacsi" },
  { internalId: 163, code: "200", label: "SUBALPINO", type: "tacsi" },
  { internalId: 138, code: "228", label: "VERBANIA", type: "tacsi" },
  { internalId: 146, code: "R05", label: "EMILIA ROMAGNA", type: "tacsi" },
  { internalId: 157, code: "R16", label: "TOSCANA", type: "tacsi" },
];

export interface CsiMobileCommitteeBootstrapView {
  asOf: string;
  ageDays: number;
  stale: boolean;
}

/** Staleness is computed, never stored, so the label cannot silently rot. */
export function csiMobileCommitteeBootstrapView(now = Date.now()): CsiMobileCommitteeBootstrapView {
  const asOf = Date.parse(CSI_MOBILE_COMMITTEE_BOOTSTRAP_AS_OF);
  const ageDays = Math.max(0, Math.floor((now - asOf) / 86_400_000));
  return { asOf: CSI_MOBILE_COMMITTEE_BOOTSTRAP_AS_OF, ageDays, stale: ageDays > CSI_MOBILE_COMMITTEE_BOOTSTRAP_STALE_AFTER_DAYS };
}

/** Exact match on the provider code only: labels are never used as identity. */
export function findCsiMobileCommittee(code: string): CsiMobileCommitteeBootstrapEntry | null {
  return CSI_MOBILE_COMMITTEE_BOOTSTRAP.find((entry) => entry.code === code) ?? null;
}
