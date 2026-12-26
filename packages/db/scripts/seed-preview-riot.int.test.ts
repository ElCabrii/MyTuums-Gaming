import type { RiotAccount } from "@mytuums-gaming/providers";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { withDb, type Database } from "../src/request-database.js";
import {
  accountSync,
  endedLink,
  match,
  matchParticipant,
  platformAccount,
  suppression,
} from "../src/schema/index.js";
import { asAdmin, createTestDatabase, type TestDatabase } from "../src/testing/index.js";
import { newId } from "../src/values.js";
import { removeAccount, storeAccount } from "./seed-preview-riot.js";

let database: TestDatabase;
/** As the migration of that environment has written it. */
const becomes = (environment: string) =>
  asAdmin(
    (admin) => admin.query("update environment_identity set environment = $1", [environment]),
    database.migratorUrl,
  );
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

/** As the app login, which is all that the script is given. */
const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
const PLAYER: RiotAccount = { puuid: "p".repeat(78), gameName: "Some Name", tagLine: "EUW" };

beforeEach(async () => {
  await becomes("preview");
  await inDb(async (db) => {
    await db.delete(match);
    await db.delete(platformAccount);
    await db.delete(suppression);
  });
});

const stored = () =>
  inDb((db) =>
    db
      .select()
      .from(platformAccount)
      .innerJoin(accountSync, eq(accountSync.platformAccountId, platformAccount.id)),
  );

test("an account is stored once, due now, and hidden unless asked", async () => {
  await inDb((db) => storeAccount(db, PLAYER, false));
  const [first] = await stored();
  expect(first).toMatchObject({
    platform_account: {
      provider: "riot",
      providerAccountId: PLAYER.puuid,
      searchKey: "some name#euw",
      publicProfile: false,
      linkRevision: 0,
    },
    account_sync: { scope: "riot_account", priorityTier: 0, leaseId: null },
  });
  // The contract takes no other form, and MyTuums would refuse a whole page of its daily check.
  expect(first?.platform_account.linkId).toMatch(/^preview-seed[A-Za-z0-9_-]{4}$/);
  expect(first?.account_sync.nextSyncAt?.getTime()).toBeLessThanOrEqual(Date.now());

  await inDb((db) => storeAccount(db, { ...PLAYER, gameName: "New Name" }, true));
  const again = await stored();
  expect(again).toHaveLength(1);
  expect(again[0]?.platform_account).toMatchObject({
    id: first?.platform_account.id,
    linkId: first?.platform_account.linkId,
    displayName: "New Name",
    publicProfile: true,
    rev: 2,
  });
});

test("a removal leaves nothing of the account, nor the matches that were only theirs", async () => {
  await inDb((db) => storeAccount(db, PLAYER, true));
  const [account] = await stored();
  const startedAt = new Date();
  await inDb(async (db) => {
    await db.insert(match).values({
      id: "match",
      startedAt,
      game: "lol",
      platform: "euw1",
      providerMatchId: "EUW1_1",
      queueId: 420,
      patch: "26.24",
      durationSeconds: 1800,
    });
    await db.insert(matchParticipant).values({
      matchId: "match",
      startedAt,
      participantNo: 0,
      platformAccountId: account?.platform_account.id,
    });
  });
  await inDb((db) => removeAccount(db, PLAYER));
  expect(await stored()).toEqual([]);
  expect(await inDb((db) => db.$count(match))).toBe(0);
  const ended = await inDb((db) => db.select({ linkId: endedLink.linkId }).from(endedLink));
  expect(ended).toEqual([{ linkId: account?.platform_account.linkId }]);
  await expect(inDb((db) => removeAccount(db, PLAYER))).rejects.toThrow("is not stored");
});

test("a database that says it is production, or anything but preview, is not touched", async () => {
  await inDb((db) => storeAccount(db, PLAYER, false));
  for (const environment of ["production", "development", "test"]) {
    await becomes(environment);
    const mismatch = { check: "environment" };
    await expect(inDb((db) => storeAccount(db, PLAYER, true))).rejects.toMatchObject(mismatch);
    await expect(inDb((db) => removeAccount(db, PLAYER))).rejects.toMatchObject(mismatch);
  }
  expect((await stored()).map((row) => row.platform_account.publicProfile)).toEqual([false]);
});

test("an account that MyTuums has linked, and a database with opt-outs, are left alone", async () => {
  // Before the first preferences of MyTuums, so only its link ID tells it from one of the script.
  await inDb((db) =>
    db.insert(platformAccount).values({
      provider: "riot",
      providerAccountId: PLAYER.puuid,
      displayName: PLAYER.gameName,
      linkId: newId(),
      linkRevision: 0,
      linkedAt: new Date(),
    }),
  );
  await expect(inDb((db) => storeAccount(db, PLAYER, true))).rejects.toThrow("MyTuums has linked");
  await expect(inDb((db) => removeAccount(db, PLAYER))).rejects.toThrow("MyTuums has linked");

  await inDb((db) =>
    db
      .insert(suppression)
      .values({ provider: "riot", idNamespace: "global", keyVersion: 1, accountHmac: "hash" }),
  );
  const other = { ...PLAYER, puuid: "q".repeat(78) };
  await expect(inDb((db) => storeAccount(db, other, true))).rejects.toThrow("opted out");
  expect(await inDb((db) => db.$count(platformAccount))).toBe(1);
});
