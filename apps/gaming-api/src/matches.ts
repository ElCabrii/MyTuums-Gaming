import type { MatchCardDto, RiotGame, SharedMatchDto } from "@mytuums-gaming/contract";
import { schema, type Database } from "@mytuums-gaming/db";
import { stripNul } from "@mytuums-gaming/providers";
import { and, asc, desc, eq, inArray, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { encodeMatchCursor, type MatchPosition } from "./cursor.js";

// Reads matches as cards. A card is one linked player's own side: no query here selects another
// row of `match_participant`, except the target's own in a shared match.

const { match, matchParticipant, platformAccount } = schema;
type Reader = Pick<Database, "select" | "selectDistinctOn">;
const sideAs = (name: string) => alias(matchParticipant, name);
type Side = ReturnType<typeof sideAs>;

/** Shared matches are counted up to here. */
const COUNTED = 1000;

/**
 * What the retention has not deleted yet must not be shown either. The start also lets Postgres
 * skip the older months once the table has partitions.
 */
const isKept = (startedAt: SQLWrapper) => sql`${startedAt} > now() - interval '13 months'`;

/** Whose matches may be read: linked, at Riot, and not paused. */
export const isReadable = and(
  eq(platformAccount.provider, "riot"),
  eq(platformAccount.paused, false),
);

const matchFields = {
  matchId: match.providerMatchId,
  game: match.game,
  queueId: match.queueId,
  patch: match.patch,
  startedAt: match.startedAt,
  durationSeconds: match.durationSeconds,
};
const sideFields = (side: Side) => ({
  result: side.result,
  placement: side.placement,
  unitId: side.unitId,
  kills: side.kills,
  deaths: side.deaths,
  assists: side.assists,
  cs: side.cs,
  traits: side.traits,
});
type MatchRow = Pick<
  typeof match.$inferSelect,
  "game" | "queueId" | "patch" | "startedAt" | "durationSeconds"
> & { matchId: string };
type SideRow = Pick<Side["$inferSelect"], keyof ReturnType<typeof sideFields>>;

function toCard({ queueId, startedAt, ...played }: MatchRow, side: SideRow): MatchCardDto {
  const { result, placement, unitId, kills, deaths, assists, cs, traits } = side;
  const hasStats = kills !== null && deaths !== null && assists !== null && cs !== null;
  return {
    v: 1,
    ...played,
    // Riot's number. Who shows it has the names, in every language.
    queue: String(queueId),
    startedAt: startedAt.toISOString(),
    result,
    placement,
    unit: unitId === null ? null : { id: unitId, name: unitId, iconKey: null },
    stats: hasStats ? { kills, deaths, assists, cs } : null,
    traits: traits.map(({ id, tier }) => ({ id, name: id, tier })),
  };
}

const sideOf = (side: Side) => and(eq(side.matchId, match.id), eq(side.startedAt, match.startedAt));

export interface MatchPageQuery {
  game?: RiotGame;
  after?: MatchPosition | null;
  limit: number;
}

/** The first `limit` of the rows, and the cursor of the page after them when there is one. */
function pageOf<Row extends { position: MatchPosition }>(rows: Row[], limit: number) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = last && rows.length > limit ? encodeMatchCursor(last.position) : null;
  return { page, nextCursor };
}

/** The matches of the accounts that `accounts` selects, newest first. */
export async function listMatches(
  db: Reader,
  accounts: SQL | undefined,
  { game, after, limit }: MatchPageQuery,
) {
  // Per account, so that Postgres reads one page of each from the index and sorts only those.
  const newest = db
    .select({
      matchId: matchParticipant.matchId,
      startedAt: matchParticipant.startedAt,
      participantNo: matchParticipant.participantNo,
    })
    .from(matchParticipant)
    .innerJoin(match, sideOf(matchParticipant))
    .where(
      and(
        eq(matchParticipant.platformAccountId, platformAccount.id),
        isKept(matchParticipant.startedAt),
        game && eq(match.game, game),
        after
          ? sql`(${matchParticipant.startedAt}, ${matchParticipant.matchId}, ${matchParticipant.participantNo})
              < (${after.startedAt.toISOString()}::timestamptz, ${after.matchId}, ${after.participantNo}::smallint)`
          : undefined,
      ),
    )
    .orderBy(
      desc(matchParticipant.startedAt),
      desc(matchParticipant.matchId),
      desc(matchParticipant.participantNo),
    )
    .limit(limit + 1)
    .as("newest");
  const rows = await db
    .select({
      linkId: platformAccount.linkId,
      position: {
        startedAt: newest.startedAt,
        matchId: newest.matchId,
        participantNo: newest.participantNo,
      },
      match: matchFields,
      side: sideFields(matchParticipant),
    })
    .from(platformAccount)
    .crossJoinLateral(newest)
    .innerJoin(
      matchParticipant,
      and(
        eq(matchParticipant.matchId, newest.matchId),
        eq(matchParticipant.startedAt, newest.startedAt),
        eq(matchParticipant.participantNo, newest.participantNo),
      ),
    )
    .innerJoin(match, sideOf(matchParticipant))
    .where(accounts)
    .orderBy(desc(newest.startedAt), desc(newest.matchId), desc(newest.participantNo))
    .limit(limit + 1);
  const { page, nextCursor } = pageOf(rows, limit);
  return {
    items: page.map(({ linkId, match: played, side }) => ({ linkId, card: toCard(played, side) })),
    nextCursor,
  };
}

/** One match by Riot's ID, from the side of the account that `account` selects. */
export async function findMatchCard(
  db: Reader,
  account: SQL | undefined,
  matchId: string,
): Promise<MatchCardDto | null> {
  const [row] = await db
    .select({ match: matchFields, side: sideFields(matchParticipant) })
    .from(match)
    .innerJoin(matchParticipant, sideOf(matchParticipant))
    .innerJoin(platformAccount, eq(platformAccount.id, matchParticipant.platformAccountId))
    // Postgres refuses a NUL, and this ID can come from an address bar.
    .where(and(eq(match.providerMatchId, stripNul(matchId)), isKept(match.startedAt), account));
  return row ? toCard(row.match, row.side) : null;
}

/** The accounts of these links whose matches may be read. */
async function readableAccounts(db: Reader, linkIds: string[]): Promise<string[]> {
  const rows = await db
    .select({ id: platformAccount.id })
    .from(platformAccount)
    .where(and(inArray(platformAccount.linkId, linkIds), isReadable));
  return rows.map(({ id }) => id);
}

export interface SharedMatches {
  items: SharedMatchDto[];
  nextCursor: string | null;
  total: number;
  totalIsCapped: boolean;
}

/** The matches that an account of each list was in, newest first. */
export async function listSharedMatches(
  db: Reader,
  { viewerLinkIds, targetLinkIds }: { viewerLinkIds: string[]; targetLinkIds: string[] },
  { game, after, limit }: MatchPageQuery,
): Promise<SharedMatches> {
  const viewers = await readableAccounts(db, viewerLinkIds);
  const targets = await readableAccounts(db, targetLinkIds);
  if (viewers.length === 0 || targets.length === 0) {
    return { items: [], nextCursor: null, total: 0, totalIsCapped: false };
  }
  const viewer = sideAs("viewer");
  const target = sideAs("target");
  /** Once each, even when one of the two played it with two accounts. */
  const shared = (from?: SQL) =>
    db
      .selectDistinctOn([viewer.startedAt, viewer.matchId], {
        startedAt: viewer.startedAt,
        matchId: viewer.matchId,
        viewerNo: viewer.participantNo,
        targetNo: sql<number>`${target.participantNo}`.as("target_no"),
      })
      .from(viewer)
      .innerJoin(
        target,
        and(
          eq(target.matchId, viewer.matchId),
          eq(target.startedAt, viewer.startedAt),
          ne(target.participantNo, viewer.participantNo),
        ),
      )
      .innerJoin(match, sideOf(viewer))
      .where(
        and(
          inArray(viewer.platformAccountId, viewers),
          inArray(target.platformAccountId, targets),
          isKept(viewer.startedAt),
          game && eq(match.game, game),
          from,
        ),
      )
      .orderBy(
        desc(viewer.startedAt),
        desc(viewer.matchId),
        asc(viewer.participantNo),
        asc(target.participantNo),
      );
  const counted = shared()
    .limit(COUNTED + 1)
    .as("counted");
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(counted);

  const newest = shared(
    after
      ? sql`(${viewer.startedAt}, ${viewer.matchId}) < (${after.startedAt.toISOString()}::timestamptz, ${after.matchId})`
      : undefined,
  )
    .limit(limit + 1)
    .as("newest");
  const inNewest = (side: Side, participantNo: SQL) =>
    and(
      eq(side.matchId, newest.matchId),
      eq(side.startedAt, newest.startedAt),
      sql`${side.participantNo} = ${participantNo}`,
    );
  const rows = await db
    .select({
      position: {
        startedAt: newest.startedAt,
        matchId: newest.matchId,
        participantNo: newest.viewerNo,
      },
      match: matchFields,
      viewer: { ...sideFields(viewer), teamNo: viewer.teamNo },
      target: { ...sideFields(target), teamNo: target.teamNo },
    })
    .from(newest)
    .innerJoin(match, and(eq(match.id, newest.matchId), eq(match.startedAt, newest.startedAt)))
    .innerJoin(viewer, inNewest(viewer, sql`${newest.viewerNo}`))
    .innerJoin(target, inNewest(target, sql`${newest.targetNo}`))
    .orderBy(desc(newest.startedAt), desc(newest.matchId));
  const { page, nextCursor } = pageOf(rows, limit);
  return {
    items: page.map((row) => ({
      matchId: row.match.matchId,
      game: row.match.game,
      startedAt: row.match.startedAt.toISOString(),
      sameTeam: row.viewer.teamNo !== null && row.viewer.teamNo === row.target.teamNo,
      viewerCard: toCard(row.match, row.viewer),
      targetCard: toCard(row.match, row.target),
    })),
    nextCursor,
    total: Math.min(count, COUNTED),
    totalIsCapped: count > COUNTED,
  };
}
