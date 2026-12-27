import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { lockLink } from "../link-lock.js";
import { withDb, type Database } from "../request-database.js";
import { asAdmin, createTestDatabase, type TestDatabase } from "../testing/index.js";
import { newId } from "../values.js";
import {
  accountSync,
  endedLink,
  gameExternalId,
  gameOwnership,
  gameTitle,
  platformAccount,
} from "./index.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

const now = new Date();
const account = (providerAccountId: string, linkId = newId()) => ({
  provider: "steam" as const,
  providerAccountId,
  displayName: "Player",
  linkId,
  linkedAt: now,
});
const accountsOf = (linkId: string) =>
  withDb(database.appUrl, (db) => db.$count(platformAccount, eq(platformAccount.linkId, linkId)));

/** What linkAccount does: refuse a link that already ended. */
const link = (linkId: string, providerAccountId: string) =>
  withDb(database.pooledUrl, (db) =>
    db.transaction(async (tx) => {
      await lockLink(tx, linkId);
      if ((await tx.$count(endedLink, eq(endedLink.linkId, linkId))) > 0) return "ended";
      await tx.insert(platformAccount).values(account(providerAccountId, linkId));
      return "linked";
    }),
  );

test("a link that arrives during its own unlink waits, then is refused", async () => {
  const linkId = newId();
  let late: Promise<string> | undefined;
  await withDb(database.pooledUrl, (db) =>
    db.transaction(async (tx) => {
      await lockLink(tx, linkId);
      await tx.delete(platformAccount).where(eq(platformAccount.linkId, linkId));
      late = link(linkId, "race-1");
      await expect.poll(waitingForLock).toBe(1);
      await tx.insert(endedLink).values({ linkId });
    }),
  );
  expect(await late).toBe("ended");
  expect(await accountsOf(linkId)).toBe(0);
});

test("a link that comes first is removed by the unlink that waited for it", async () => {
  const linkId = newId();
  expect(await link(linkId, "race-2")).toBe("linked");
  await withDb(database.pooledUrl, (db) =>
    db.transaction(async (tx) => {
      await lockLink(tx, linkId);
      await tx.insert(endedLink).values({ linkId });
      await tx.delete(platformAccount).where(eq(platformAccount.linkId, linkId));
    }),
  );
  expect(await accountsOf(linkId)).toBe(0);
  expect(await link(linkId, "race-2")).toBe("ended");
});

function waitingForLock() {
  return asAdmin(async (client) => {
    const { rows } = await client.query<{ waiting: number }>(
      `select count(*)::int as waiting from pg_stat_activity
       where usename = $1 and wait_event = 'advisory'`,
      [database.appRole],
    );
    return rows[0]?.waiting;
  });
}

test("unlinking an account deletes its library and sync state, not the games", async () => {
  await withDb(database.appUrl, async (db) => {
    const game = { provider: "steam", externalId: "220" } as const;
    await db.insert(gameExternalId).values(game);
    const [kept, removed] = await db
      .insert(platformAccount)
      .values([account("cascade-1"), account("cascade-2")])
      .returning({ platformAccountId: platformAccount.id });
    if (!kept || !removed) throw new Error("The accounts were not created.");
    for (const owner of [kept, removed]) {
      await db.insert(gameOwnership).values({ ...owner, ...game, syncedAt: now });
      await db.insert(accountSync).values({ ...owner, scope: "library" });
    }
    await db.delete(platformAccount).where(eq(platformAccount.id, removed.platformAccountId));

    const owners = { platformAccountId: gameOwnership.platformAccountId };
    expect(await db.select(owners).from(gameOwnership)).toEqual([kept]);
    const synced = { platformAccountId: accountSync.platformAccountId };
    expect(await db.select(synced).from(accountSync)).toEqual([kept]);
    expect(await db.$count(gameExternalId)).toBe(1);
  });
});

async function ownWith(db: Database, counts: Partial<typeof gameOwnership.$inferInsert>) {
  const platformAccountId = newId();
  const game = { provider: "steam", externalId: "counted" } as const;
  await db.insert(gameExternalId).values(game).onConflictDoNothing();
  await db.insert(platformAccount).values({ ...account(platformAccountId), id: platformAccountId });
  await db.insert(gameOwnership).values({ ...game, platformAccountId, syncedAt: now, ...counts });
}

const UNIQUE = "23505";
const FOREIGN_KEY = "23503";
const RESTRICT = "23001";
const CHECK = "23514";

test.each<[string, string, (db: Database) => Promise<object | void>]>([
  [
    "one provider account linked twice",
    UNIQUE,
    (db) => db.insert(platformAccount).values([account("twice"), account("twice")]),
  ],
  [
    "one IGDB game under two titles",
    UNIQUE,
    (db) =>
      db.insert(gameTitle).values([
        { id: "igdb-a", name: "A", igdbId: 1 },
        { id: "igdb-b", name: "B", igdbId: 1 },
      ]),
  ],
  [
    "a title that a store ID still uses, deleted",
    RESTRICT,
    async (db) => {
      await db.insert(gameTitle).values({ id: "used", name: "Used" });
      await db
        .insert(gameExternalId)
        .values({ provider: "epic", externalId: "used", gameTitleId: "used" });
      await db.delete(gameTitle).where(eq(gameTitle.id, "used"));
    },
  ],
  ["a title ID with capitals", CHECK, (db) => db.insert(gameTitle).values({ id: "HL2", name: "" })],
  [
    "a library row for an unknown game",
    FOREIGN_KEY,
    async (db) => {
      const id = newId();
      await db.insert(platformAccount).values({ ...account("unknown-game"), id });
      await db.insert(gameOwnership).values({
        platformAccountId: id,
        provider: "steam",
        externalId: "missing",
        syncedAt: now,
      });
    },
  ],
  [
    "more achievements unlocked than a game has",
    CHECK,
    (db) => ownWith(db, { achievementsUnlocked: 2, achievementsTotal: 1 }),
  ],
  [
    "a number of achievements without how many are unlocked",
    CHECK,
    (db) => ownWith(db, { achievementsTotal: 1 }),
  ],
  [
    "a sync scope that no queue reads",
    CHECK,
    (db) =>
      db.execute(`
        with owner as (
          insert into platform_account
            (id, link_id, provider, provider_account_id, display_name, linked_at)
          values ('no-queue', 'no-queue', 'riot', 'no-queue', '', now()) returning id
        )
        insert into account_sync (platform_account_id, scope) select id, 'valorant' from owner`),
  ],
  [
    "a second privacy epoch",
    CHECK,
    (db) => db.execute("insert into privacy_epoch (id) values (false)"),
  ],
  [
    "a lease without an end",
    CHECK,
    async (db) => {
      const id = newId();
      await db.insert(platformAccount).values({ ...account("half-lease"), id });
      await db
        .insert(accountSync)
        .values({ platformAccountId: id, scope: "library", leaseId: newId() });
    },
  ],
])("the database refuses %s", async (_name, code, write) => {
  // As the owner, so that no missing grant refuses it first.
  await expect(withDb(database.migratorUrl, write)).rejects.toMatchObject({ code });
});
