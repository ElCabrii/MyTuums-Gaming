import type {
  Dota2MatchCardDto,
  Dota2RecentDto,
  SharedDota2MatchDto,
} from "@mytuums-gaming/contract";
import { schema, type Database } from "@mytuums-gaming/db";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as z from "zod";
import type { GamingConfig } from "./config.js";
import { decode, encode } from "./cursor.js";
import { syncFields, type SyncRow } from "./sync-state.js";

// Dota 2 on Steam. A row of `dota2_match` is one linked player's own line of one match, and a card is
// that row: no query here reads another player's, except the target's own in a shared match.

const { accountSync, dota2Match, platformAccount, DOTA2_SCOPE } = schema;
type Reader = Pick<Database, "select" | "selectDistinct" | "selectDistinctOn">;
type Row = typeof dota2Match.$inferSelect;
const sideAs = (name: string) => alias(dota2Match, name);
type Side = ReturnType<typeof sideAs> | typeof dota2Match;

/** Shared matches are counted up to here. */
const COUNTED = 1000;
/** What the short summary of an account counts over. */
const RECENT = 50;

/** While it is not, nothing of Dota 2 is shown, and it can still be turned off. */
export const isDota2Live = (config: GamingConfig) => config.DOTA2_STATUS === "live";

const isReadable = and(
  eq(platformAccount.provider, "steam"),
  eq(platformAccount.syncDota2, true),
  eq(platformAccount.paused, false),
);

/** Where a page ended: the start of its last match, and the match. */
const cursorParts = z.tuple([
  z.int().nonnegative().max(253_402_300_799_999),
  z.int().positive(),
  // Two of the accounts can have played the same match, and a page can end between them.
  z.string().regex(/^[A-Za-z0-9_-]{16}$/),
]);
type Position = z.infer<typeof cursorParts>;
interface PageQuery {
  after: Position | undefined;
  limit: number;
}
/** Undefined without a cursor, for the first page. Null for one that nobody issued. */
export const decodeDota2Cursor = (cursor: string | undefined) =>
  cursor === undefined ? undefined : decode(cursor, cursorParts);

function toCard(row: Row): Dota2MatchCardDto {
  const { durationSeconds, gameMode, isRanked, kills, deaths, assists, lastHits, denies } = row;
  const { goldPerMinute, experiencePerMinute } = row;
  return {
    v: 1,
    matchId: String(row.matchId),
    startedAt: row.startedAt.toISOString(),
    durationSeconds,
    hero: { id: row.heroId, name: row.heroName },
    gameMode,
    isRanked,
    side: row.isRadiant ? "radiant" : "dire",
    result: row.isWin ? "win" : "loss",
    kills,
    deaths,
    assists,
    lastHits,
    denies,
    goldPerMinute,
    experiencePerMinute,
  };
}

/** What the retention has not deleted yet must not be shown either. */
const isKept = (side: Side) => sql`${side.startedAt} > now() - interval '13 months'`;
const matchOf = (side: Side) => sql`${side.startedAt}, ${side.matchId}`;
const matchAt = ([startedAt, matchId]: Position) =>
  sql`${new Date(startedAt).toISOString()}::timestamptz, ${matchId}::bigint`;

/** The first `limit` of the rows, and the cursor of the page after them when there is one. */
function pageOf<Item>(rows: Item[], limit: number, rowOf: (item: Item) => Row) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const end = last && rows.length > limit ? rowOf(last) : null;
  return {
    page,
    nextCursor: end && encode([end.startedAt.getTime(), end.matchId, end.platformAccountId]),
  };
}

/** The matches of these links, newest first. */
export async function listDota2Matches(db: Reader, linkIds: string[], { after, limit }: PageQuery) {
  // Per account, so that Postgres reads one page of each from the index and sorts only those.
  const newest = db
    .select()
    .from(dota2Match)
    .where(
      and(
        eq(dota2Match.platformAccountId, platformAccount.id),
        isKept(dota2Match),
        after &&
          sql`(${matchOf(dota2Match)}, ${dota2Match.platformAccountId}) < (${matchAt(after)}, ${after[2]})`,
      ),
    )
    .orderBy(desc(dota2Match.startedAt), desc(dota2Match.matchId))
    .limit(limit + 1)
    .as("newest");
  const rows = await db
    .select({ linkId: platformAccount.linkId, match: newest._.selectedFields })
    .from(platformAccount)
    .crossJoinLateral(newest)
    .where(and(inArray(platformAccount.linkId, linkIds), isReadable))
    .orderBy(desc(newest.startedAt), desc(newest.matchId), desc(newest.platformAccountId))
    .limit(limit + 1);
  const { page, nextCursor } = pageOf(rows, limit, ({ match }) => match);
  return { items: page.map(({ linkId, match }) => ({ ...toCard(match), linkId })), nextCursor };
}

/** One match, from the side of this link. */
export async function findDota2Card(
  db: Reader,
  { linkId, matchId }: { linkId: string; matchId: string },
): Promise<Dota2MatchCardDto | null> {
  const [row] = await db
    .select({ match: dota2Match })
    .from(dota2Match)
    .innerJoin(platformAccount, eq(platformAccount.id, dota2Match.platformAccountId))
    .where(
      and(
        eq(platformAccount.linkId, linkId),
        isReadable,
        eq(dota2Match.matchId, Number(matchId)),
        isKept(dota2Match),
      ),
    );
  return row ? toCard(row.match) : null;
}

/** The matches that an account of each list was in, newest first. */
export async function listSharedDota2Matches(
  db: Reader,
  { viewerLinkIds, targetLinkIds }: { viewerLinkIds: string[]; targetLinkIds: string[] },
  { after, limit }: PageQuery,
) {
  const viewer = sideAs("viewer");
  const target = sideAs("target");
  const accountsOf = (linkIds: string[]) =>
    db
      .select({ id: platformAccount.id })
      .from(platformAccount)
      .where(and(inArray(platformAccount.linkId, linkIds), isReadable));
  const isSameMatch = and(
    eq(target.matchId, viewer.matchId),
    ne(target.platformAccountId, viewer.platformAccountId),
  );
  const isShared = and(
    inArray(viewer.platformAccountId, accountsOf(viewerLinkIds)),
    inArray(target.platformAccountId, accountsOf(targetLinkIds)),
    isKept(viewer),
  );
  // Both take each match once, even when one of the two played it with two accounts.
  const counted = db
    .selectDistinct({ matchId: viewer.matchId })
    .from(viewer)
    .innerJoin(target, isSameMatch)
    .where(isShared)
    .limit(COUNTED + 1)
    .as("counted");
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(counted);
  const rows = await db
    .selectDistinctOn([viewer.startedAt, viewer.matchId], { viewer, target })
    .from(viewer)
    .innerJoin(target, isSameMatch)
    .where(and(isShared, after && sql`(${matchOf(viewer)}) < (${matchAt(after)})`))
    .orderBy(
      desc(viewer.startedAt),
      desc(viewer.matchId),
      viewer.platformAccountId,
      target.platformAccountId,
    )
    .limit(limit + 1);
  const { page, nextCursor } = pageOf(rows, limit, (row) => row.viewer);
  return {
    items: page.map((row): SharedDota2MatchDto => {
      const viewerCard = toCard(row.viewer);
      const { matchId, startedAt } = viewerCard;
      const sameTeam = row.viewer.isRadiant === row.target.isRadiant;
      return { matchId, startedAt, sameTeam, viewerCard, targetCard: toCard(row.target) };
    }),
    nextCursor,
    total: Math.min(count, COUNTED),
    totalIsCapped: count > COUNTED,
  };
}

function summarise(rows: Row[]): Dota2RecentDto | null {
  if (rows.length === 0) return null;
  const sum = (of: (row: Row) => number) => rows.reduce((total, row) => total + of(row), 0);
  const heroes = new Map<number, Dota2RecentDto["topHeroes"][number]>();
  for (const { heroId: id, heroName: name, isWin } of rows) {
    const hero = heroes.get(id) ?? { id, name, matches: 0, wins: 0 };
    heroes.set(id, { ...hero, matches: hero.matches + 1, wins: hero.wins + Number(isWin) });
  }
  return {
    matches: rows.length,
    wins: sum(({ isWin }) => Number(isWin)),
    kills: sum(({ kills }) => kills),
    deaths: sum(({ deaths }) => deaths),
    assists: sum(({ assists }) => assists),
    topHeroes: [...heroes.values()].sort((a, b) => b.matches - a.matches).slice(0, 3),
  };
}

export interface Dota2State {
  sync: SyncRow;
  recent: Dota2RecentDto | null;
}

/** By account, and only for those whose owner has turned it on. */
export async function readDota2(
  db: Reader,
  accountIds: string[],
): Promise<Map<string, Dota2State>> {
  if (accountIds.length === 0) return new Map();
  const newest = db
    .select()
    .from(dota2Match)
    .where(and(eq(dota2Match.platformAccountId, platformAccount.id), isKept(dota2Match)))
    .orderBy(desc(dota2Match.startedAt), desc(dota2Match.matchId))
    .limit(RECENT)
    .as("newest");
  const rows = await db
    .select({ id: platformAccount.id, sync: syncFields, match: newest._.selectedFields })
    .from(platformAccount)
    .innerJoin(
      accountSync,
      and(
        eq(accountSync.platformAccountId, platformAccount.id),
        eq(accountSync.scope, DOTA2_SCOPE),
      ),
    )
    .leftJoinLateral(newest, sql`true`)
    .where(and(inArray(platformAccount.id, accountIds), isReadable));
  const syncs = new Map(rows.map(({ id, sync }) => [id, sync]));
  return new Map(
    [...syncs].map(([id, sync]) => [
      id,
      { sync, recent: summarise(rows.flatMap((row) => (row.id === id ? (row.match ?? []) : []))) },
    ]),
  );
}
