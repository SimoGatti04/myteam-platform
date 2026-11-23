export * from "./errors.js";
export * from "./diagnostics.js";
export * from "./types.js";

export * from "./html/entities.js";
export * from "./html/tokenizer.js";
export * from "./html/dom.js";
export * from "./html/selector.js";

export * from "./security/url-policy.js";
export * from "./security/rate-limit.js";

export * from "./acquire/client.js";

export * from "./csi/ids.js";
export * from "./csi/normalize.js";
export * from "./csi/profile.js";
export * from "./csi/parse.js";
export * from "./csi/detail.js";
export * from "./csi/discovery.js";
export * from "./csi/snapshot.js";
export * from "./csi/diff.js";
export * from "./csi/matching.js";
export * from "./csi/import-plan.js";
export * from "./csi/selection.js";
export * from "./csi/binding.js";
export * from "./csi/degradation.js";
export * from "./csi/pipeline.js";

export * from "./source-config.js";
export type * from "./contracts/admin-csi.js";
export { CSI_ADMIN_ROUTES } from "./contracts/admin-csi.js";
export * from "./csi/core-mapping.js";
export { createCsiDocumentClient, createImpitTransport, csiImpitFetch, type CsiDocumentClientOptions } from "./acquire/impit-transport.js";
export {
  resolveDiscoveryCampaignPolicy,
  type DiscoveryCampaignPolicy,
  type DiscoveryMode,
  type DiscoveryPolicyInput,
} from "./csi/campaign-policy.js";

export {
  MobileCsiClient,
  createMobileCsiClient,
  type MobileClientOptions,
  type MobileClientLimits,
  type MobileFetchLike,
  type MobileGroupScope,
  type MobileRequestOptions,
  type MobileResultDocument,
  type MobileResultOperation,
  type MobileMatchFacts,
  type MobileMatchdayFacts,
  type MobileTeamDetailFacts,
  type MobileStandingRow,
  type MobileCsiSnapshot,
  type MobileParseResult,
  type MobileSnapshotScope,
  type MobileToSnapshotInput,
  type MobileSnapshotResult,
  type MobileSourceScope,
  MOBILE_SOURCE_REFERENCE_PREFIX,
  mobileScopeKey,
  mobileSourceReference,
  parseMobileSourceReference,
  isMobileScopeComponent,
  parseMobileMatchdays,
  parseMobileMatchDetail,
  parseMobileTeamDetail,
  parseMobileStandingRows,
  mobileMatchdaysToSnapshot,
  type MobileField,
  type MobileOption,
  type MobileFilterLists,
  type MobileParticipant,
  type MobileParticipants,
  type MobileCommitteeEntry,
  type MobileDiscoveryScope,
  type MobileDiscoveryOperation,
  buildMobileDiscoveryUrl,
  parseMobileFilterLists,
  parseMobileParticipantRows,
  parseMobileCommitteeList,
  parseMobileScopeEcho,
  mobileScopeEchoMismatch,
  CSI_MOBILE_COMMITTEE_BOOTSTRAP,
  CSI_MOBILE_COMMITTEE_BOOTSTRAP_AS_OF,
  CSI_MOBILE_COMMITTEE_BOOTSTRAP_STALE_AFTER_DAYS,
  type CsiMobileCommitteeBootstrapEntry,
  type CsiMobileCommitteeBootstrapView,
  csiMobileCommitteeBootstrapView,
  findCsiMobileCommittee,
} from "./csi/mobile/index.js";

export * from "./contracts/provider.js";
export * from "./provider-registry.js";
export * from "./csi/provider-adapter.js";
export * from "./csi/hold-transport.js";
export * from "./csi/mobile/to-provider-data.js";
