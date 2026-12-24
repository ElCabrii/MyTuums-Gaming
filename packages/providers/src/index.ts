/**
 * Worker-safe provider clients. The mock server needs Node, so it is only
 * reachable as `@mytuums-gaming/providers/mock-server`.
 */
export type { Lookup, ProviderName } from "./types.js";
export {
  assertLoopbackOrigin,
  ProviderError,
  stripNul,
  type FetchImpl,
  type ProviderErrorCode,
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
  type SteamGame,
  type SteamPlayerSummary,
  type SteamWebApiClient,
} from "./steam-web-api.js";
export {
  createIgdbExternalClient,
  type IgdbExternalClient,
  type IgdbSteamMatch,
} from "./igdb-external.js";
