import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { deleteExpiredHistory, detachMatches } from "./match-lifetime.js";
import { withDb, type Database } from "./request-database.js";
import {
  cs2EloSnapshot,
  cs2Match,
  dota2Match,
  match,
  matchParticipant,
  platformAccount,
  rankSnapshot,
} from "./schema/index.js";
import { createTestDatabase, type TestDatabase } from "./testing/index.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
const DAY_MS = 24 * 60 * 60_000;

/** `players` are linked. Nobody else who played has a row. */
async function played(id: string, players: string[], daysAgo = 1) {
  const startedAt = new Date(Date.now() - daysAgo * DAY_MS);
  await inDb(async (db) => {
    await db.insert(match).values({
      id,
      startedAt,
      game: "lol",
      platform: "euw1",
      providerMatchId: `EUW1_${id}`,
      queueId: 420,
      patch: "26.1",
      durationSeconds: 1800,
    });
    await db.insert(matchParticipant).values(
      players.map((platformAccountId, participantNo) => ({
        matchId: id,
        startedAt,
        participantNo,
        platformAccountId,
        kills: 7,
      })),
    );
  });
}
const matchesLeft = async () =>
  (await inDb((db) => db.select({ id: match.id }).from(match))).map(({ id }) => id).sort();

/** What an unlink of a Riot account does. */
const unlink = (id: string) =>
  inDb((db) =>
    db.transaction(async (tx) => {
      const account = eq(platformAccount.id, id);
      await tx
        .select({ id: platformAccount.id })
        .from(platformAccount)
        .where(account)
        .for("update");
      await detachMatches(tx, id);
      await tx.delete(platformAccount).where(account);
    }),
  );

beforeEach(async () => {
  await inDb(async (db) => {
    await db.delete(match);
    await db.delete(platformAccount);
    await db.insert(platformAccount).values(
      ["ana", "bo"].map((id) => ({
        id,
        provider: "riot" as const,
        providerAccountId: id,
        displayName: "Player",
        linkId: id,
        linkedAt: new Date(),
      })),
    );
  });
});

test("an unlink deletes the player's side of a match that another linked player keeps", async () => {
  await played("alone", ["ana"]);
  await played("shared", ["ana", "bo"]);
  // Without `detachMatches` first, the matches nobody is left in would stay.
  await expect(
    inDb((db) => db.delete(platformAccount).where(eq(platformAccount.id, "ana"))),
  ).rejects.toMatchObject({ code: "23503" });

  await unlink("ana");
  expect(await matchesLeft()).toEqual(["shared"]);
  const players = await inDb((db) =>
    db
      .select({ account: matchParticipant.platformAccountId, no: matchParticipant.participantNo })
      .from(matchParticipant),
  );
  expect(players).toEqual([{ account: "bo", no: 1 }]);

  await unlink("bo");
  expect(await matchesLeft()).toEqual([]);
});

test("the database refuses a side whose player is not linked", async () => {
  await played("shared", ["ana"]);
  const stranger = sql`insert into match_participant (match_id, started_at, participant_no)
    select match_id, started_at, 9 from match_participant`;
  await expect(inDb((db) => db.execute(stranger))).rejects.toMatchObject({ code: "23502" });
});

test("two players who leave their shared matches at once leave none behind", async () => {
  const ids = Array.from({ length: 20 }, (_, n) => `shared-${n}`);
  for (const id of ids) await played(id, ["ana", "bo"]);
  await Promise.all([unlink("ana"), unlink("bo")]);
  expect(await matchesLeft()).toEqual([]);
});

test("matches, rank points and Elo points go after 13 months, a batch at a time", async () => {
  for (const [id, daysAgo] of [
    ["old-1", 500],
    ["old-2", 400],
    ["kept", 390],
  ] as const) {
    await played(id, ["ana"], daysAgo);
    const capturedOn = sql`(now() at time zone 'utc')::date - ${daysAgo}::int`;
    await inDb(async (db) => {
      await db.insert(rankSnapshot).values({
        platformAccountId: "ana",
        game: "lol",
        queue: "RANKED_SOLO_5x5",
        region: "euw",
        tier: "GOLD",
        leaguePoints: 1,
        wins: 1,
        losses: 1,
        capturedOn,
      });
      await db
        .insert(cs2EloSnapshot)
        .values({ platformAccountId: "ana", elo: 1, level: 1, capturedOn });
      await db.insert(cs2Match).values({
        platformAccountId: "ana",
        roomId: id,
        mapNumber: 1,
        finishedAt: new Date(Date.now() - daysAgo * DAY_MS),
        map: "de_nuke",
        result: "win",
        roundsWon: 13,
        roundsLost: 1,
        kills: 1,
        deaths: 1,
        assists: 1,
        headshotPercent: 1,
        mvps: 1,
      });
      await db.insert(dota2Match).values({
        platformAccountId: "ana",
        matchId: daysAgo,
        startedAt: new Date(Date.now() - daysAgo * DAY_MS),
        durationSeconds: 1,
        heroId: 1,
        heroName: "Anti-Mage",
        gameMode: 22,
        isRanked: true,
        isRadiant: true,
        isWin: true,
        kills: 1,
        deaths: 1,
        assists: 1,
        lastHits: 1,
        denies: 1,
        goldPerMinute: 1,
        experiencePerMinute: 1,
      });
    });
  }
  const expire = () => inDb((db) => deleteExpiredHistory(db, 1));
  const each = (count: number) => ({
    matches: count,
    rankSnapshots: count,
    cs2Matches: count,
    eloSnapshots: count,
    dota2Matches: count,
  });
  expect(await expire()).toEqual(each(1));
  expect(await matchesLeft()).toEqual(["kept", "old-2"]);
  expect(await expire()).toEqual(each(1));
  expect(await expire()).toEqual(each(0));
  expect(await matchesLeft()).toEqual(["kept"]);
  expect(await inDb((db) => db.$count(matchParticipant))).toBe(1);
  const maps = await inDb((db) => db.select({ roomId: cs2Match.roomId }).from(cs2Match));
  expect(maps).toEqual([{ roomId: "kept" }]);
  const dota2 = await inDb((db) => db.select({ matchId: dota2Match.matchId }).from(dota2Match));
  expect(dota2).toEqual([{ matchId: 390 }]);
});
