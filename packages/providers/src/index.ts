/**
 * Worker-safe provider clients. The mock server needs Node, so it is only
 * reachable as `@mytuums-gaming/providers/mock-server`.
 */
export type { Lookup, ProviderName } from "./types.js";
export {
  assertLoopbackOrigin,
  parseRiotRateLimitHeaders,
  ProviderError,
  stripNul,
  type FetchImpl,
  type ProviderErrorCode,
  type RateLimitBucket,
  type RateLimitType,
  type RiotRateLimits,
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
  type AchievementCount,
  type SteamGame,
  type SteamPlayerSummary,
  type SteamWebApiClient,
} from "./steam-web-api.js";
export {
  createIgdbExternalClient,
  type IgdbExternalClient,
  type IgdbSteamMatch,
} from "./igdb-external.js";
export type { RiotAccount } from "./riot-account.js";
export { buildRiotAuthorizeUrl, exchangeRiotCode, type RiotSignInResult } from "./riot-rso.js";
export {
  createRiotApiClient,
  RIOT_PLATFORMS,
  type RiotAccountRouting,
  type RiotActiveRegion,
  type RiotAnswer,
  type RiotApiClient,
  type RiotGameName,
  type RiotLeagueEntry,
  type RiotMatch,
  type RiotMatchIdsQuery,
  type RiotMatchParticipant,
  type RiotMatchResult,
  type RiotMatchRouting,
  type RiotPlatform,
} from "./riot-api.js";
export {
  createFaceitApiClient,
  type FaceitApiClient,
  type FaceitLifetime,
  type FaceitMatch,
  type FaceitPlayer,
} from "./faceit-api.js";
export {
  buildFaceitAuthorizeUrl,
  exchangeFaceitCode,
  type FaceitSignInResult,
} from "./faceit-oauth.js";
export {
  createDota2ApiClient,
  DOTA2_RANKED_LOBBY,
  type Dota2ApiClient,
  type Dota2HistoryEntry,
  type Dota2Match,
} from "./dota2-api.js";
