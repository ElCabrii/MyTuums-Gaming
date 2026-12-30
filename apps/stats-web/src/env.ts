import type { StatsPublicService } from "@mytuums-gaming/contract";

/** The bindings of wrangler*.jsonc. There is no database URL and no provider secret. */
export interface StatsEnv {
  ASSETS: Pick<Fetcher, "fetch">;
  /** Absent only where the Worker runs alone, as in tests. */
  GAMING_PUBLIC?: StatsPublicService;
  /** Counts the public refreshes and the opt-outs of each visitor. Without it, all are refused. */
  REFRESH_LIMIT?: Pick<RateLimit, "limit">;
  /** Counts the look-ups of players of each visitor. Without it, all are refused. */
  PAGE_LIMIT?: Pick<RateLimit, "limit">;
  ENVIRONMENT: string;
  STATS_ORIGIN: string;
  ACCESS_MODE: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUDIENCE?: string;
  PUBLIC_PROFILE_SCOPE: string;
  /** "coming-soon" until MyTuums lets people link Steam, then "live". Only the wording changes. */
  STEAM_LINKING_STATUS: string;
  /**
   * "coming-soon" until Riot approves its sign-in, then "live", like that of gaming-api. It opens the
   * opt-out through Riot, and changes the wording.
   */
  RIOT_LINKING_STATUS: string;
  /**
   * The same for FACEIT, and the same in all three Workers. It also opens the pages of CS2, within
   * `PUBLIC_PROFILE_SCOPE`.
   */
  FACEIT_LINKING_STATUS: string;
  /** What /riot.txt answers, to prove to Riot who owns the domain. Empty means a 404. */
  RIOT_VERIFY_TOKEN?: string;
  /** Absent only in tests. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}
