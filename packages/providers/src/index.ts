/**
 * Worker-safe provider clients. The mock server needs Node, so it is only
 * reachable as `@mytuums-gaming/providers/mock-server`.
 */
export type { ComplianceTier, Lookup, ProviderAdapter, ProviderName } from "./types.js";
export {
  assertLoopbackOrigin,
  fetchCappedJson,
  fetchCappedText,
  ProviderError,
  stripNul,
  type FetchImpl,
  type ProviderErrorCode,
  type ProviderRequest,
} from "./http.js";
export {
  buildSteamAuthorizeUrl,
  STEAM_OPENID_ENDPOINT,
  verifySteamOpenId,
  type SteamOpenIdParams,
  type SteamOpenIdResult,
} from "./steam-openid.js";
export {
  createSteamWebApiClient,
  detectHiddenPlaytime,
  steamAdapter,
  type SteamGame,
  type SteamOwnedGames,
  type SteamPlayerSummary,
  type SteamWebApiClient,
} from "./steam-web-api.js";
export {
  createIgdbExternalClient,
  type IgdbExternalClient,
  type IgdbSteamMatch,
} from "./igdb-external.js";
