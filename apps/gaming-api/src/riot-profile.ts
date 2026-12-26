import {
  parseRiotIdSlug,
  publicationDecision,
  regionSchema,
  type Environment,
  type RankDto,
  type Region,
  type RiotGame,
  type RiotId,
} from "@mytuums-gaming/contract";
import { schema, type Database } from "@mytuums-gaming/db";
import { and, inArray, type SQL } from "drizzle-orm";

// The name, the public page and the ranks of a Riot account.

const { currentRank } = schema;

type Account = typeof schema.platformAccount.$inferSelect;

/** What a person calls the account: "Name#TAG" at Riot, a plain name at Steam. */
export const accountLabel = ({ displayName, tagLine }: Pick<Account, "displayName" | "tagLine">) =>
  tagLine ? `${displayName}#${tagLine}` : displayName;

export type PublicProfile = RiotId & { game: RiotGame; region: Region };

/**
 * The public page of one game, or null when the account must not have one. Every answer to
 * stats-web and every `publicPath` goes through here.
 */
export function publicProfileOf(
  account: Pick<Account, "displayName" | "tagLine" | "publicProfile" | "paused">,
  { game, region }: { game: RiotGame; region: string | null },
  environment: Environment,
): PublicProfile | null {
  const { publicProfile, paused } = account;
  const { status } = publicationDecision({
    environment,
    // stats-web holds PUBLIC_PROFILE_SCOPE, which can only close more.
    scope: "opted-in",
    // An opt-out deletes the account, so there is none here.
    page: { kind: "profile", profile: { publicProfile, paused, optedOut: false } },
  });
  // As stats-web will read the address, so that a page and its path always agree.
  const riotId = account.tagLine && parseRiotIdSlug(`${account.displayName}-${account.tagLine}`);
  const knownRegion = regionSchema.safeParse(region).data;
  if (status !== 200 || !riotId || !knownRegion) return null;
  return { game, region: knownRegion, ...riotId };
}

const TIERS = [
  "IRON",
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
  "MASTER",
  "GRANDMASTER",
  "CHALLENGER",
];
const DIVISIONS = ["IV", "III", "II", "I"];
/** Highest first. Only an order between Riot's own ranks: no number of ours is ever shown. */
const byRank = (a: RankDto, b: RankDto) =>
  TIERS.indexOf(b.tier) - TIERS.indexOf(a.tier) ||
  DIVISIONS.indexOf(b.division ?? "") - DIVISIONS.indexOf(a.division ?? "") ||
  b.leaguePoints - a.leaguePoints;

/** The current ranks of these accounts, by account, highest first. */
export async function readRanks(
  db: Pick<Database, "select">,
  accountIds: string[],
  where?: SQL,
): Promise<Map<string, RankDto[]>> {
  const rows = await db
    .select()
    .from(currentRank)
    .where(and(inArray(currentRank.platformAccountId, accountIds), where));
  const ranks = new Map<string, RankDto[]>();
  for (const { platformAccountId, capturedAt, ...rank } of rows) {
    const known = ranks.get(platformAccountId) ?? [];
    ranks.set(platformAccountId, [...known, { ...rank, capturedAt: capturedAt.toISOString() }]);
  }
  for (const list of ranks.values()) list.sort(byRank);
  return ranks;
}
