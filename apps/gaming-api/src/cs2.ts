import {
  faceitNicknameSchema,
  opaqueIdSchema,
  publicationDecision,
  type Cs2MatchCardDto,
  type EloPointDto,
  type FaceitAccountDto,
  type SharedCs2MatchDto,
} from "@mytuums-gaming/contract";
import { schema, type Database } from "@mytuums-gaming/db";
import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as z from "zod";
import type { GamingConfig } from "./config.js";
import { decode, encode } from "./cursor.js";

// CS2 on FACEIT. A row of `cs2_match` is one linked player's own line of one map, and a card is that
// row: no query here reads another player's, except the target's own in a shared match.

const { cs2EloSnapshot, cs2Match, cs2Profile, platformAccount } = schema;
type Reader = Pick<Database, "select" | "selectDistinct" | "selectDistinctOn">;
type Account = typeof platformAccount.$inferSelect;
type Row = typeof cs2Match.$inferSelect;
const sideAs = (name: string) => alias(cs2Match, name);
type Side = ReturnType<typeof sideAs> | typeof cs2Match;

/** Shared matches are counted up to here. */
const COUNTED = 1000;

/** While it is not, nothing that FACEIT told us is shown, and the account can still be unlinked. */
export const isFaceitLive = (config: GamingConfig) => config.FACEIT_LINKING_STATUS === "live";

/** Whether this account has a public page now. stats-web and every `publicPath` go through here. */
export function hasCs2Page(
  { displayName, publicProfile, paused }: Pick<Account, "displayName" | "publicProfile" | "paused">,
  config: GamingConfig,
): boolean {
  const { status } = publicationDecision({
    environment: config.ENVIRONMENT,
    // stats-web holds PUBLIC_PROFILE_SCOPE, which can only close more.
    scope: "opted-in",
    // An opt-out deletes the account, so there is none here.
    page: { kind: "profile", profile: { publicProfile, paused, optedOut: false } },
  });
  const hasAddress = faceitNicknameSchema.safeParse(displayName).success;
  return isFaceitLive(config) && status === 200 && hasAddress;
}

/** Whose matches may be read: linked, at FACEIT, and not paused. */
export const isFaceitReadable = and(
  eq(platformAccount.provider, "faceit"),
  eq(platformAccount.paused, false),
);

/** Where a page ended: the end of its last map, the room, the map in it, and whose card it was. */
const cursorParts = z.tuple([
  // The last instant of the year 9999, as in the cursor of a Riot match.
  z.int().nonnegative().max(253_402_300_799_999),
  z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  z.int().min(1).max(9),
  opaqueIdSchema,
]);
type Position = z.infer<typeof cursorParts>;
interface PageQuery {
  after: Position | undefined;
  limit: number;
}
/** Undefined without a cursor, for the first page. Null for one that nobody issued. */
export const decodeCs2Cursor = (cursor: string | undefined) =>
  cursor === undefined ? undefined : decode(cursor, cursorParts);

function toCard({ mapNumber, finishedAt, ...row }: Row): Cs2MatchCardDto {
  const { roomId, map, result, roundsWon, roundsLost, kills, deaths, assists } = row;
  const { headshotPercent, mvps, adr } = row;
  return {
    v: 1,
    matchId: mapNumber === 1 ? roomId : `${roomId}.${mapNumber}`,
    roomId,
    map,
    finishedAt: finishedAt.toISOString(),
    result,
    roundsWon,
    roundsLost,
    kills,
    deaths,
    assists,
    headshotPercent,
    mvps,
    adr,
  };
}

/** What the retention has not deleted yet must not be shown either. */
const isKept = (side: Side) => sql`${side.finishedAt} > now() - interval '13 months'`;
const newestFirst = (side: Side) => [
  desc(side.finishedAt),
  desc(side.roomId),
  desc(side.mapNumber),
];
const mapOf = (side: Side) => sql`${side.finishedAt}, ${side.roomId}, ${side.mapNumber}`;
const mapAt = ([finishedAt, roomId, mapNumber]: Position) =>
  sql`${new Date(finishedAt).toISOString()}::timestamptz, ${roomId}, ${mapNumber}::smallint`;

/** The first `limit` of the rows, and the cursor of the page after them when there is one. */
function pageOf<Item>(rows: Item[], limit: number, rowOf: (item: Item) => Row) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const end = last && rows.length > limit ? rowOf(last) : null;
  return {
    page,
    nextCursor:
      end && encode([end.finishedAt.getTime(), end.roomId, end.mapNumber, end.platformAccountId]),
  };
}

/** The matches of the accounts that `accounts` selects, newest first. */
export async function listCs2Matches(
  db: Reader,
  accounts: SQL | undefined,
  { after, limit }: PageQuery,
) {
  // Per account, so that Postgres reads one page of each from the index and sorts only those.
  const newest = db
    .select()
    .from(cs2Match)
    .where(
      and(
        eq(cs2Match.platformAccountId, platformAccount.id),
        isKept(cs2Match),
        // Two of these accounts can have played the same map, and a page can end between them.
        after &&
          sql`(${mapOf(cs2Match)}, ${cs2Match.platformAccountId}) < (${mapAt(after)}, ${after[3]})`,
      ),
    )
    .orderBy(...newestFirst(cs2Match))
    .limit(limit + 1)
    .as("newest");
  const rows = await db
    .select({ linkId: platformAccount.linkId, match: newest._.selectedFields })
    .from(platformAccount)
    .crossJoinLateral(newest)
    .where(accounts)
    .orderBy(
      desc(newest.finishedAt),
      desc(newest.roomId),
      desc(newest.mapNumber),
      desc(newest.platformAccountId),
    )
    .limit(limit + 1);
  const { page, nextCursor } = pageOf(rows, limit, ({ match }) => match);
  return { items: page.map(({ linkId, match }) => ({ linkId, card: toCard(match) })), nextCursor };
}

/** One map, from the side of the account that `account` selects. */
export async function findCs2Card(
  db: Reader,
  account: SQL | undefined,
  matchId: string,
): Promise<Cs2MatchCardDto | null> {
  const [roomId = "", mapNumber = "1"] = matchId.split(".");
  const [row] = await db
    .select({ match: cs2Match })
    .from(cs2Match)
    .innerJoin(platformAccount, eq(platformAccount.id, cs2Match.platformAccountId))
    .where(
      and(
        eq(cs2Match.roomId, roomId),
        eq(cs2Match.mapNumber, Number(mapNumber)),
        isKept(cs2Match),
        account,
      ),
    );
  return row ? toCard(row.match) : null;
}

/** The accounts of these links whose matches may be read. */
async function readableAccounts(db: Reader, linkIds: string[]): Promise<string[]> {
  const rows = await db
    .select({ id: platformAccount.id })
    .from(platformAccount)
    .where(and(inArray(platformAccount.linkId, linkIds), isFaceitReadable));
  return rows.map(({ id }) => id);
}

/** The maps that an account of each list was in, newest first. */
export async function listSharedCs2Matches(
  db: Reader,
  { viewerLinkIds, targetLinkIds }: { viewerLinkIds: string[]; targetLinkIds: string[] },
  { after, limit }: PageQuery,
) {
  const viewers = await readableAccounts(db, viewerLinkIds);
  const targets = await readableAccounts(db, targetLinkIds);
  if (viewers.length === 0 || targets.length === 0) {
    return { items: [], nextCursor: null, total: 0, totalIsCapped: false };
  }
  const viewer = sideAs("viewer");
  const target = sideAs("target");
  const isSameMap = and(
    eq(target.roomId, viewer.roomId),
    eq(target.mapNumber, viewer.mapNumber),
    ne(target.platformAccountId, viewer.platformAccountId),
  );
  const isShared = and(
    inArray(viewer.platformAccountId, viewers),
    inArray(target.platformAccountId, targets),
    isKept(viewer),
  );
  // Both take each map once, even when one of the two played it with two accounts.
  const map = [viewer.finishedAt, viewer.roomId, viewer.mapNumber] as const;
  const counted = db
    .selectDistinct({ finishedAt: map[0], roomId: map[1], mapNumber: map[2] })
    .from(viewer)
    .innerJoin(target, isSameMap)
    .where(isShared)
    .limit(COUNTED + 1)
    .as("counted");
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(counted);
  const rows = await db
    .selectDistinctOn([...map], { viewer, target })
    .from(viewer)
    .innerJoin(target, isSameMap)
    .where(and(isShared, after && sql`(${mapOf(viewer)}) < (${mapAt(after)})`))
    .orderBy(...newestFirst(viewer), asc(viewer.platformAccountId), asc(target.platformAccountId))
    .limit(limit + 1);
  const { page, nextCursor } = pageOf(rows, limit, (row) => row.viewer);
  return {
    items: page.map((row): SharedCs2MatchDto => {
      const viewerCard = toCard(row.viewer);
      const targetCard = toCard(row.target);
      // Nothing we store names a team. Two players of one map had the same result exactly when they
      // were on the same side, except after a draw.
      const isDraw = viewerCard.result === "draw" || targetCard.result === "draw";
      return {
        matchId: viewerCard.matchId,
        finishedAt: viewerCard.finishedAt,
        sameTeam: isDraw ? null : viewerCard.result === targetCard.result,
        viewerCard,
        targetCard,
      };
    }),
    nextCursor,
    total: Math.min(count, COUNTED),
    totalIsCapped: count > COUNTED,
  };
}

/** What FACEIT last said of these accounts, by account. None before the first sync. */
export async function readFaceit(
  db: Reader,
  accountIds: string[],
): Promise<Map<string, FaceitAccountDto>> {
  if (accountIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(cs2Profile)
    .where(inArray(cs2Profile.platformAccountId, accountIds));
  return new Map(
    rows.map(({ platformAccountId, level, elo, region, ...stats }) => {
      const { matches, winRatePercent, headshotPercent, kdRatio } = stats;
      const hasLifetime =
        matches !== null && winRatePercent !== null && headshotPercent !== null && kdRatio !== null;
      const lifetime = hasLifetime ? { matches, winRatePercent, headshotPercent, kdRatio } : null;
      return [platformAccountId, { level, elo, region, lifetime }];
    }),
  );
}

/** Oldest first, and only what the 13 months still allow. */
export async function readEloHistory(db: Reader, accountId: string): Promise<EloPointDto[]> {
  const points = await db
    .select()
    .from(cs2EloSnapshot)
    .where(
      and(
        eq(cs2EloSnapshot.platformAccountId, accountId),
        sql`${cs2EloSnapshot.capturedOn} >= (now() at time zone 'utc' - interval '13 months')::date`,
      ),
    )
    .orderBy(asc(cs2EloSnapshot.capturedOn));
  return points.map(({ elo, level, capturedOn }) => ({
    elo,
    level,
    capturedAt: `${capturedOn}T00:00:00.000Z`,
  }));
}
