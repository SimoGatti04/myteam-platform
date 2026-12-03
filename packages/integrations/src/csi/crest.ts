import { CSI_SOURCE_POLICY, validateSourceUrl } from "../security/url-policy.js";

const CSI_CREST_HOSTS = [
  "static.centrosportivoitaliano.it",
  "cdncsi.csi-net.it",
  "tesseramento.csi-net.it",
] as const;
const CSI_CREST_POLICY = {
  ...CSI_SOURCE_POLICY,
  allowedHosts: [...CSI_SOURCE_POLICY.allowedHosts, ...CSI_CREST_HOSTS],
};

export function isSafeCsiCrestUrl(value: string): boolean {
  if (value.length > 1_000) return false;
  try {
    validateSourceUrl(value, CSI_CREST_POLICY);
    return true;
  } catch {
    return false;
  }
}

/** Drop CSI's generic team placeholder before using a crest as team identity. */
export function isUsableCsiCrestUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || !isSafeCsiCrestUrl(trimmed)) return false;
  try {
    return !new URL(trimmed).pathname.toLowerCase().endsWith("/sport_team_icon.png");
  } catch {
    return false;
  }
}
