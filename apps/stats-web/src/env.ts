import type { StatsPublicService } from "@mytuums-gaming/contract";

/** The bindings of wrangler*.jsonc. There is no database URL and no provider secret. */
export interface StatsEnv {
  ASSETS: Pick<Fetcher, "fetch">;
  /** Absent only where the Worker runs alone, as in tests. */
  GAMING_PUBLIC?: Pick<StatsPublicService, "health">;
  ENVIRONMENT: string;
  STATS_ORIGIN: string;
  ACCESS_MODE: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUDIENCE?: string;
  PUBLIC_PROFILE_SCOPE: string;
  /** "coming-soon" until MyTuums lets people link Steam, then "live". Only the wording changes. */
  STEAM_LINKING_STATUS: string;
  /** What /riot.txt answers, to prove to Riot who owns the domain. Empty means a 404. */
  RIOT_VERIFY_TOKEN?: string;
  /** Absent only in tests. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}
