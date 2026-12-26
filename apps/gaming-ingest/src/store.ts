import { newId, schema, type Database, type Transaction } from "@mytuums-gaming/db";
import type { RiotLeagueEntry, RiotMatchResult } from "@mytuums-gaming/providers";
import { and, asc, eq, gte, inArray, notInArray, or, sql } from "drizzle-orm";
import type { RiotBackfillParams } from "./messages.js";

const { currentRank, match, matchParticipant, platformAccount, rankSnapshot } = schema;

export type Game = RiotBackfillParams["game"];
/** The account that a run reads for. Its PUUID stays in memory. */
export interface Target {
  accountId: string;
  idNamespace: string;
  puuid: string;
}
type FoundMatch = Extract<RiotMatchResult, { status: "found" }>;

/** Accounts that may be read and written now. An unlinked or opted-out one has no row at all. */
export const isIngestible = and(
  eq(platformAccount.provider, "riot"),
  eq(platformAccount.paused, false),
  eq(platformAccount.syncLibrary, true),
);

const excluded = (column: { name: string }) => sql`excluded.${sql.identifier(column.name)}`;

/** Replaces the ranks of one game, and today's point of the chart. False when the account is gone. */
export function storeRanks(
  db: Database,
  { accountId }: Target,
  { game, region, entries }: { game: Game; region: string; entries: RiotLeagueEntry[] },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Holds up an unlink or a pause until the commit, so neither can be written over.
    const [account] = await tx
      .select({ id: platformAccount.id })
      .from(platformAccount)
      .where(and(eq(platformAccount.id, accountId), isIngestible))
      .for("share");
    if (!account) return false;
    const queues = entries.map(({ queue }) => queue);
    // Riot lists no rank for a queue after a reset, until the player is placed again.
    await tx
      .delete(currentRank)
      .where(
        and(
          eq(currentRank.platformAccountId, accountId),
          eq(currentRank.game, game),
          notInArray(currentRank.queue, queues),
        ),
      );
    if (entries.length === 0) return true;
    const capturedAt = new Date();
    const capturedOn = capturedAt.toISOString().slice(0, 10);
    const ranks = entries.map((entry) => ({
      ...entry,
      platformAccountId: accountId,
      game,
      region,
    }));
    const latest = {
      region: excluded(currentRank.region),
      tier: excluded(currentRank.tier),
      division: excluded(currentRank.division),
      leaguePoints: excluded(currentRank.leaguePoints),
      wins: excluded(currentRank.wins),
      losses: excluded(currentRank.losses),
    };
    await tx
      .insert(currentRank)
      .values(ranks.map((rank) => ({ ...rank, capturedAt })))
      .onConflictDoUpdate({
        target: [currentRank.platformAccountId, currentRank.game, currentRank.queue],
        set: { ...latest, capturedAt },
      });
    await tx
      .insert(rankSnapshot)
      .values(ranks.map((rank) => ({ ...rank, capturedOn })))
      .onConflictDoUpdate({
        target: [
          rankSnapshot.platformAccountId,
          rankSnapshot.game,
          rankSnapshot.queue,
          rankSnapshot.capturedOn,
        ],
        set: latest,
      });
    return true;
  });
}

/** Leaves out the matches that this account already has. A friend's sync may have stored others. */
export async function findNewMatchIds(
  db: Database,
  { accountId }: Target,
  matchIds: string[],
  since: Date,
): Promise<string[]> {
  const stored = await db
    .select({ id: match.providerMatchId })
    .from(matchParticipant)
    .innerJoin(
      match,
      and(eq(match.id, matchParticipant.matchId), eq(match.startedAt, matchParticipant.startedAt)),
    )
    .where(
      and(
        eq(matchParticipant.platformAccountId, accountId),
        gte(matchParticipant.startedAt, since),
        inArray(match.providerMatchId, matchIds),
      ),
    );
  const known = new Set(stored.map(({ id }) => id));
  return matchIds.filter((id) => !known.has(id));
}

/**
 * Locks the players of a stored match, and returns its ID. Nothing when an unlink has just deleted
 * it. The app login may not lock `match` itself.
 */
async function lockStoredMatch(tx: Transaction, { match: { matchId, startedAt } }: FoundMatch) {
  const [player] = await tx
    .select({ matchId: matchParticipant.matchId })
    .from(matchParticipant)
    .innerJoin(
      match,
      and(eq(match.id, matchParticipant.matchId), eq(match.startedAt, matchParticipant.startedAt)),
    )
    .where(and(eq(match.providerMatchId, matchId), eq(match.startedAt, startedAt)))
    // The order in which `detachMatches` takes them.
    .orderBy(asc(matchParticipant.participantNo))
    .for("update", { of: matchParticipant });
  return player?.matchId;
}

/**
 * Stores a match once and says which side each linked player had. Everyone else stays a number: the
 * PUUIDs are only compared, here and in memory. Riot's client orders the players by PUUID, so a
 * player who links later finds the row that waited for them.
 *
 * False when the account was unlinked, paused or opted out in the meantime. Nothing is then written.
 */
export function storeMatch(db: Database, target: Target, found: FoundMatch): Promise<boolean> {
  const { match: played, participantPuuids } = found;
  const { matchId: providerMatchId, participants, startedAt, ...facts } = played;
  return db.transaction(async (tx) => {
    // An unlink locks its account first, then takes it out of its matches. So whoever is locked
    // here stays linked until the commit, and whoever is gone is not attached.
    const linked = await tx
      .select({ id: platformAccount.id, puuid: platformAccount.providerAccountId })
      .from(platformAccount)
      .where(
        and(
          isIngestible,
          or(
            eq(platformAccount.id, target.accountId),
            and(
              eq(platformAccount.idNamespace, target.idNamespace),
              inArray(platformAccount.providerAccountId, participantPuuids),
            ),
          ),
        ),
      )
      .orderBy(asc(platformAccount.id))
      .for("share");
    if (!linked.some(({ id }) => id === target.accountId)) return false;
    // A match without its own player would belong to nobody.
    if (!participantPuuids.includes(target.puuid)) return true;
    const accountIds = new Map(linked.map(({ id, puuid }) => [puuid, id]));

    // An unlink of its last player can delete a stored match just before it is locked. Once more
    // is then enough, unless the same happens again.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [added] = await tx
        .insert(match)
        .values({ ...facts, id: newId(), startedAt, providerMatchId })
        .onConflictDoNothing()
        .returning({ id: match.id });
      const matchId = added?.id ?? (await lockStoredMatch(tx, found));
      if (matchId === undefined) continue;
      await tx
        .insert(matchParticipant)
        .values(
          participants.map((side, participantNo) => ({
            ...side,
            matchId,
            startedAt,
            participantNo,
            platformAccountId: accountIds.get(participantPuuids[participantNo] ?? "") ?? null,
          })),
        )
        .onConflictDoUpdate({
          target: [
            matchParticipant.matchId,
            matchParticipant.startedAt,
            matchParticipant.participantNo,
          ],
          set: {
            platformAccountId: sql`coalesce(${matchParticipant.platformAccountId}, ${excluded(matchParticipant.platformAccountId)})`,
          },
          setWhere: sql`${matchParticipant.platformAccountId} is null and ${excluded(matchParticipant.platformAccountId)} is not null`,
        });
      return true;
    }
    throw new Error("A stored match was deleted each time before it could be locked.");
  });
}
