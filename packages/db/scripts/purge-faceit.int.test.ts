import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { withDb, type Database } from "../src/request-database.js";
import {
  accountSync,
  cs2EloSnapshot,
  cs2Match,
  cs2Profile,
  endedLink,
  platformAccount,
  privacyEpoch,
  suppression,
} from "../src/schema/index.js";
import { asAdmin, createTestDatabase, type TestDatabase } from "../src/testing/index.js";
import { countFaceit, deleteAccounts, run, type Journal, type System } from "./purge-faceit.js";

let database: TestDatabase;
/** As the migration of that environment has written it. */
const becomes = (environment: string) =>
  asAdmin(
    (admin) => admin.query("update environment_identity set environment = $1", [environment]),
    database.migratorUrl,
  );
/** As the app login, which is all that the script is given. */
const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);

const entries = new Set<string>();
/** One entry to a page, as R2 gives a thousand. */
const journal: Journal = {
  list({ prefix, cursor = "" }) {
    const [key, next] = [...entries].filter((it) => it.startsWith(prefix) && it > cursor).sort();
    const objects = key === undefined ? [] : [{ key }];
    return Promise.resolve({ objects, truncated: next !== undefined, cursor: key });
  },
  delete(keys) {
    for (const key of keys) entries.delete(key);
    return Promise.resolve();
  },
};
const RIOT_ENTRY = "opt-out/riot/global/1/hash/1.json";

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());
beforeEach(async () => {
  await becomes("preview");
  entries.clear();
  for (const name of [RIOT_ENTRY, "opt-out/faceit/global/1/a/1.json"]) entries.add(name);
  entries.add("opt-out/faceit/global/1/b/2.json");
  await inDb(async (db) => {
    for (const table of [platformAccount, endedLink, suppression]) await db.delete(table);
    await db.insert(platformAccount).values(
      (["faceit", "faceit", "riot", "steam"] as const).map((provider, index) => ({
        id: `account-${index}`,
        provider,
        providerAccountId: `player-${index}`,
        displayName: `Somebody ${index}`,
        linkId: `link-${index}`,
        linkedAt: new Date(),
      })),
    );
    await db.insert(accountSync).values({ platformAccountId: "account-0", scope: "faceit" });
    await db.insert(cs2Profile).values({ platformAccountId: "account-0", level: 10, elo: 2100 });
    await db
      .insert(cs2EloSnapshot)
      .values({ platformAccountId: "account-0", capturedOn: "2026-12-30", elo: 2100, level: 10 });
    await db.execute(sql`insert into cs2_match values
      ('account-0', 'room', 1, now(), 'de_nuke', 'win', 13, 5, 20, 10, 5, 50, 3, null)`);
    await db.insert(suppression).values(
      (["faceit", "faceit", "riot"] as const).map((provider, index) => ({
        provider,
        idNamespace: "global",
        keyVersion: 1,
        accountHmac: `hash-${index}`,
      })),
    );
  });
});

const state = () =>
  inDb(async (db) => ({
    accounts: (await db.select({ id: platformAccount.id }).from(platformAccount))
      .map(({ id }) => id)
      .sort(),
    ofFaceit:
      (await db.$count(cs2Profile)) +
      (await db.$count(cs2EloSnapshot)) +
      (await db.$count(cs2Match)) +
      (await db.$count(accountSync)),
    ended: (await db.select().from(endedLink)).map(({ linkId }) => linkId).sort(),
    suppressed: (await db.select().from(suppression)).map(({ provider }) => provider).sort(),
    epoch: (await db.select().from(privacyEpoch))[0]?.epoch ?? 0,
    journal: [...entries].sort(),
  }));
/** Its address is that of a test database, which `realSystem` would refuse. */
const system = (answer: string, bucket = journal): System & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    databaseUrl: () => database.appUrl,
    ask: (question) => {
      asked.push(question);
      return Promise.resolve(answer);
    },
    withJournal: (_environment, work) => work(bucket),
  };
};
const PURGE = ["--environment=preview", "--apply"];

test("without --apply, or without the right answer, it counts and changes nothing", async () => {
  const before = await state();
  const dryRun = system("purge faceit preview");
  const said = await run(["--environment=preview", "--forget-opt-outs"], dryRun);
  expect(said).toContain("FACEIT accounts: 2");
  expect(said).toContain("opt-outs in the journal: 2");
  expect(said).toContain("opt-outs in the database: 2");
  expect(dryRun.asked).toEqual([]);
  for (const answer of ["", "yes", "purge faceit production"]) {
    await expect(run(PURGE, system(answer))).rejects.toThrow("Nothing was changed.");
  }
  expect(await state()).toEqual(before);
});

test("a purge ends every FACEIT link, and touches no other provider and no opt-out", async () => {
  const before = await state();
  const said = await run(PURGE, system("purge faceit preview"));
  expect(said).toContain("FACEIT accounts: 2");
  expect(said).not.toMatch(/Somebody|player-|link-/);
  expect(await state()).toEqual({
    ...before,
    accounts: ["account-2", "account-3"],
    ofFaceit: 0,
    ended: ["link-0", "link-1"],
    epoch: before.epoch + 1,
  });
  expect(await run(["--environment=preview"], system(""))).toContain("FACEIT accounts: 0");
});

test("--forget-opt-outs also clears the journal, and then the database, of FACEIT alone", async () => {
  await run([...PURGE, "--forget-opt-outs"], system("purge faceit preview"));
  expect(await state()).toMatchObject({ suppressed: ["riot"], journal: [RIOT_ENTRY] });

  // The Cron of gaming-api would bring back what is deleted before the journal.
  await inDb((db) =>
    db
      .insert(suppression)
      .values({ provider: "faceit", idNamespace: "global", keyVersion: 1, accountHmac: "hash" }),
  );
  entries.add("opt-out/faceit/global/1/c/3.json");
  const failing = { ...journal, delete: () => Promise.reject(new Error("R2 is down.")) };
  await expect(
    run([...PURGE, "--forget-opt-outs"], system("purge faceit preview", failing)),
  ).rejects.toThrow("R2 is down.");
  expect((await state()).suppressed).toEqual(["faceit", "riot"]);
});

test("a database that says it is another environment is not touched", async () => {
  const before = await state();
  for (const environment of ["production", "development", "test"]) {
    await becomes(environment);
    const mismatch = { check: "environment" };
    await expect(inDb((db) => countFaceit(db, "preview"))).rejects.toMatchObject(mismatch);
    await expect(inDb((db) => deleteAccounts(db, "preview"))).rejects.toMatchObject(mismatch);
    await expect(run(PURGE, system("purge faceit preview"))).rejects.toMatchObject(mismatch);
  }
  expect(await state()).toEqual(before);
});
