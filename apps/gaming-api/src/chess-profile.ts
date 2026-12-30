import type { ChessAccountDto } from "@mytuums-gaming/contract";
import { schema, type Database } from "@mytuums-gaming/db";
import { inArray } from "drizzle-orm";

const { chessProfile, chessRating } = schema;

/** What gaming-ingest stored of these Chess.com accounts, by account. */
export async function readChess(
  db: Pick<Database, "select">,
  accountIds: string[],
): Promise<Map<string, ChessAccountDto>> {
  const found = new Map<string, ChessAccountDto>();
  if (accountIds.length === 0) return found;
  const {
    platformAccountId: accountId,
    title,
    league,
    puzzleHighest,
    puzzleRushBest,
  } = chessProfile;
  const profiles = await db
    .select({ accountId, title, league, puzzleHighest, puzzleRushBest })
    .from(chessProfile)
    .where(inArray(chessProfile.platformAccountId, accountIds));
  for (const { accountId: id, ...profile } of profiles) {
    found.set(id, {
      ...profile,
      rapid: null,
      blitz: null,
      bullet: null,
      daily: null,
    });
  }
  const ratings = await db
    .select()
    .from(chessRating)
    .where(inArray(chessRating.platformAccountId, accountIds));
  for (const { platformAccountId, mode, ...rating } of ratings) {
    const account = found.get(platformAccountId);
    if (account) account[mode] = rating;
  }
  return found;
}
