/**
 * Request construction for the observed CSI mobile JSON surface (`mobile-api`).
 *
 * Only GET read-only operations actually attested in the operator capture are
 * modelled here. The `action` selectors below are the static labels observed in
 * that capture (`classifica`, `incontro_list`, `incontro_singolo`, `squadra`,
 * `filtri_list`); they are provider function selectors, not credentials.
 *
 * Never constructed here: cookies, authorization headers, session values or any
 * personal-identifier query parameter. The observed traffic carried a personal
 * identifier parameter; it is deliberately excluded so this client can only make
 * anonymous read-only requests.
 */
import { IntegrationError } from "../../errors.js";

export const CSI_MOBILE_HOST = "ws.mycsi.it";
export const CSI_MOBILE_RESULT_PATH = "/risultati.php";
export const CSI_MOBILE_ENDPOINT = `https://${CSI_MOBILE_HOST}${CSI_MOBILE_RESULT_PATH}`;

/** Observed read-only operations and their `action` label. */
export const MOBILE_OPERATION_ACTIONS = {
  classifica: "classifica",
  incontro_list: "incontro_list",
  incontro_singolo: "incontro_singolo",
  squadra: "squadra",
  filtri_list: "filtri_list",
} as const;

export type MobileResultOperation = keyof typeof MOBILE_OPERATION_ACTIONS;

/** Group coordinates published by the provider (opaque identifiers, not secrets). */
export interface MobileGroupScope {
  /** `CODGRUPPO` */
  gruppo: string;
  /** `CODICE_CAMPIONATO` */
  campionato: string;
  /** `GIRONE` */
  girone: string;
  /** `TACSICodiceComitato` */
  comitato: string;
}

export interface MobileRequestOptions {
  /** `AppVersion` — observed in every request; supplied by the caller, never invented. */
  appVersion: string;
  /** `CODICE_SEGRETERIA` — observed on calendar and team operations. */
  segreteria?: string;
  /** `INCONTRO` — required by the single-match operation only. */
  incontro?: string;
  /** `CODICE_SQUADRA` — required by the team operation only. */
  squadra?: string;
}

const MAX_VALUE_LENGTH = 128;

function requireValue(value: string | undefined, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new IntegrationError("missing_required_data", `CSI mobile request requires ${name}`, {
      details: { parameter: name },
    });
  }
  if (value.length > MAX_VALUE_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new IntegrationError("configuration_invalid", `CSI mobile parameter ${name} is not a usable value`, {
      details: { parameter: name },
    });
  }
  return value;
}

function optionalValue(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  return requireValue(value, name);
}

/**
 * Build the exact query for one observed operation.
 *
 * Order is stable (observed order) so request logs and tests are comparable.
 * The personal-identifier parameter seen in the capture is never added here.
 */
export function buildMobileResultUrl(
  operation: MobileResultOperation,
  scope: MobileGroupScope,
  options: MobileRequestOptions,
): URL {
  const action = MOBILE_OPERATION_ACTIONS[operation];
  if (action === undefined) {
    throw new IntegrationError("configuration_invalid", "Unknown CSI mobile operation");
  }
  const url = new URL(CSI_MOBILE_ENDPOINT);
  const params: Array<[string, string]> = [
    ["action", action],
    ["AppVersion", requireValue(options.appVersion, "AppVersion")],
    ["CODGRUPPO", requireValue(scope.gruppo, "CODGRUPPO")],
    ["CODICE_CAMPIONATO", requireValue(scope.campionato, "CODICE_CAMPIONATO")],
    ["GIRONE", requireValue(scope.girone, "GIRONE")],
    ["TACSICodiceComitato", requireValue(scope.comitato, "TACSICodiceComitato")],
  ];
  const segreteria = optionalValue(options.segreteria, "CODICE_SEGRETERIA");
  if (segreteria !== undefined) params.push(["CODICE_SEGRETERIA", segreteria]);
  if (operation === "incontro_singolo") {
    params.push(["INCONTRO", requireValue(options.incontro, "INCONTRO")]);
  }
  if (operation === "squadra") {
    params.push(["CODICE_SQUADRA", requireValue(options.squadra, "CODICE_SQUADRA")]);
  }
  for (const [name, value] of params) url.searchParams.append(name, value);
  return url;
}

/**
 * Partial scope for the discovery cascade.
 *
 * The observed drill-down is strictly monotonic: committee → sport
 * (`CODGRUPPO`) → championship (`CODICE_CAMPIONATO`) → group (`GIRONE`). A later
 * level is never sent without all the previous ones, and absent levels are
 * omitted instead of being sent empty.
 */
export interface MobileDiscoveryScope {
  /** `TACSICodiceComitato` — always required. */
  comitato: string;
  /** `CODGRUPPO` (sport code, e.g. `MAS`). */
  gruppo?: string;
  /** `CODICE_CAMPIONATO`. */
  campionato?: string;
  /** `GIRONE`. */
  girone?: string;
}

/** Operations that legitimately accept a partial scope in the observed trace. */
export type MobileDiscoveryOperation = "filtri_list" | "classifica" | "incontro_list" | "incontro_singolo";

function requireStage(scope: MobileDiscoveryScope): void {
  if (scope.girone !== undefined && scope.campionato === undefined) {
    throw new IntegrationError("configuration_invalid", "CSI mobile discovery requires the championship before the group");
  }
  if (scope.campionato !== undefined && scope.gruppo === undefined) {
    throw new IntegrationError("configuration_invalid", "CSI mobile discovery requires the sport before the championship");
  }
}

/**
 * Query for one partial-scope discovery GET.
 *
 * Differences from {@link buildMobileResultUrl} are limited to what the capture
 * attests: `filtri_list` also carries `json=1`, and the scope levels may be
 * absent. The personal identifier and any credential are still never added, and
 * `OnlyCount` (the empty-selection probe) is never added.
 */
export function buildMobileDiscoveryUrl(
  operation: MobileDiscoveryOperation,
  scope: MobileDiscoveryScope,
  options: MobileRequestOptions,
): URL {
  requireStage(scope);
  const url = new URL(CSI_MOBILE_ENDPOINT);
  const params: Array<[string, string]> = [
    ["action", MOBILE_OPERATION_ACTIONS[operation]],
    ["AppVersion", requireValue(options.appVersion, "AppVersion")],
    ["TACSICodiceComitato", requireValue(scope.comitato, "TACSICodiceComitato")],
  ];
  if (scope.gruppo !== undefined) params.push(["CODGRUPPO", requireValue(scope.gruppo, "CODGRUPPO")]);
  if (scope.campionato !== undefined) params.push(["CODICE_CAMPIONATO", requireValue(scope.campionato, "CODICE_CAMPIONATO")]);
  if (scope.girone !== undefined) params.push(["GIRONE", requireValue(scope.girone, "GIRONE")]);
  if (operation === "filtri_list") params.push(["json", "1"]);
  if (operation === "incontro_singolo") params.push(["INCONTRO", requireValue(options.incontro, "INCONTRO")]);
  for (const [name, value] of params) url.searchParams.append(name, value);
  return url;
}
