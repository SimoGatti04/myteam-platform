/**
 * Canonical identity of one `mobile-api` calendar scope.
 *
 * The Core binding stores exactly this string as the source reference, and the
 * generated snapshot repeats it verbatim, so preview and apply can never drift
 * apart or point at different groups. The web-html surface keeps using its
 * canonical https URL; the two formats are disjoint, so one binding can never
 * authorise the other surface.
 */
import { IntegrationError } from "../../errors.js";

export const MOBILE_SOURCE_REFERENCE_PREFIX = "csi-mobile-api:incontro_list";

/** Provider-published identifier component (opaque code, not a secret). */
const COMPONENT = /^[A-Za-z0-9._-]{1,64}$/;

export interface MobileSourceScope {
  /** `TACSICodiceComitato` */
  comitato: string;
  /** `CODICE_CAMPIONATO` */
  campionato: string;
  /** `CODGRUPPO` */
  gruppo: string;
  /** `GIRONE` */
  girone: string;
}

export function isMobileScopeComponent(value: unknown): value is string {
  return typeof value === "string" && COMPONENT.test(value);
}

function requireScope(scope: MobileSourceScope): MobileSourceScope {
  if (!isMobileScopeComponent(scope.comitato) || !isMobileScopeComponent(scope.campionato) ||
      !isMobileScopeComponent(scope.gruppo) || !isMobileScopeComponent(scope.girone)) {
    throw new IntegrationError("configuration_invalid", "CSI mobile scope components must be provider codes");
  }
  return scope;
}

/** Stable, human-readable key of the selected group (also stored as `group_key`). */
export function mobileScopeKey(scope: MobileSourceScope): string {
  const checked = requireScope(scope);
  return [checked.comitato, checked.campionato, checked.gruppo, checked.girone].join("/");
}

/** Exact `sourceReference` persisted in the snapshot and in the enabled binding. */
export function mobileSourceReference(scope: MobileSourceScope): string {
  return `${MOBILE_SOURCE_REFERENCE_PREFIX}:${mobileScopeKey(scope)}`;
}

/** Inverse of `mobileSourceReference`; returns null for any other reference shape. */
export function parseMobileSourceReference(value: string): MobileSourceScope | null {
  if (typeof value !== "string" || !value.startsWith(`${MOBILE_SOURCE_REFERENCE_PREFIX}:`)) return null;
  const parts = value.slice(MOBILE_SOURCE_REFERENCE_PREFIX.length + 1).split("/");
  if (parts.length !== 4) return null;
  const [comitato, campionato, gruppo, girone] = parts;
  if (!isMobileScopeComponent(comitato) || !isMobileScopeComponent(campionato) ||
      !isMobileScopeComponent(gruppo) || !isMobileScopeComponent(girone)) return null;
  return { comitato, campionato, gruppo, girone };
}
