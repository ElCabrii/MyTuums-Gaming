import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { DatabaseError, withDb, type Database } from "./request-database.js";
import { gameTitle } from "./schema/index.js";
import { asAdmin, createTestDatabase, type TestDatabase } from "./testing/index.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

const pidOf = async (db: Database) => {
  const { rows } = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
  return rows[0]?.pid;
};

test("many clients share PgBouncer's few connections, one transaction at a time", async () => {
  const clients = Array.from({ length: 8 }, (_, index) => `game-${index}`);
  const backends = await Promise.all(
    clients.map((id) =>
      withDb(database.pooledUrl, (db) =>
        db.transaction(async (tx) => {
          await tx.insert(gameTitle).values({ id, name: id });
          const { rows } = await tx.execute<{ pid: number }>(
            sql`select pg_backend_pid() as pid, pg_sleep(0.05)`,
          );
          return rows[0]?.pid;
        }),
      ),
    ),
  );
  // compose.dev.yml sets the pool to 2.
  expect(new Set(backends).size).toBeLessThanOrEqual(2);
  const stored = await withDb(database.pooledUrl, (db) =>
    db
      .select()
      .from(gameTitle)
      .where(sql`${gameTitle.id} like 'game-%'`),
  );
  expect(stored).toHaveLength(clients.length);
});

test("the connection closes whether the work succeeds or fails", async () => {
  const pids = [await withDb(database.appUrl, pidOf)];
  const failure = new Error("not a database error");
  await expect(
    withDb(database.appUrl, async (db) => {
      pids.push(await pidOf(db));
      throw failure;
    }),
  ).rejects.toBe(failure);
  const stillOpen = () =>
    asAdmin(async (client) => {
      const query = "select from pg_stat_activity where pid = any($1)";
      return (await client.query(query, [pids])).rowCount;
    });
  await expect.poll(stillOpen).toBe(0);
});

test("a failed query reaches the caller without its SQL or its values", async () => {
  const failed = withDb(database.appUrl, (db) =>
    db.insert(gameTitle).values({ id: "76561197960287930 PRIVATE", name: "PRIVATE" }),
  );
  const error: unknown = await failed.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(DatabaseError);
  expect(error).toMatchObject({ code: "23514", message: "The database failed (23514)." });
  expect(error).not.toHaveProperty("cause");
});

test("a failed connection reaches the caller without the host or the login", async () => {
  const closedPort = new URL(database.appUrl);
  closedPort.port = "1";
  await expect(withDb(closedPort.href, () => Promise.resolve())).rejects.toMatchObject({
    code: "ECONNREFUSED",
    message: "The database failed (ECONNREFUSED).",
  });
});

test("a query that takes too long is cut off, inside a transaction too", async () => {
  const started = performance.now();
  await expect(
    withDb(database.appUrl, (db) => db.transaction((tx) => tx.execute(sql`select pg_sleep(20)`)), {
      queryTimeoutMillis: 500,
    }),
  ).rejects.toMatchObject({ name: "DatabaseError", code: "ETIMEDOUT" });
  expect(performance.now() - started).toBeLessThan(5_000);
});

test("a deadline covers all the statements together, not each one", async () => {
  const started = Date.now();
  let finished = 0;
  const endless = withDb(
    database.appUrl,
    async (db) => {
      for (;;) {
        await db.execute(sql`select pg_sleep(0.2)`);
        finished += 1;
      }
    },
    { deadline: started + 700 },
  );
  await expect(endless).rejects.toMatchObject({ name: "DatabaseError", code: "ETIMEDOUT" });
  expect(finished).toBeGreaterThan(0);
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("both sides of a deadlock commit, because the loser runs again", async () => {
  // As the owner: the app login may not update a title.
  await withDb(database.migratorUrl, (db) =>
    db.insert(gameTitle).values([
      { id: "left", name: "" },
      { id: "right", name: "" },
    ]),
  );
  let attempts = 0;
  let arrived = 0;
  let bothHoldOne = () => {};
  const meeting = new Promise<void>((resolve) => (bothHoldOne = resolve));
  const append = (db: Pick<Database, "update">, id: string) =>
    db
      .update(gameTitle)
      .set({ name: sql`${gameTitle.name} || 'x'` })
      .where(eq(gameTitle.id, id));
  const lockBoth = (first: string, second: string) =>
    withDb(database.migratorUrl, (db) =>
      db.transaction(async (tx) => {
        attempts += 1;
        await append(tx, first);
        if (++arrived === 2) bothHoldOne();
        await meeting;
        await append(tx, second);
      }),
    );
  await Promise.all([lockBoth("left", "right"), lockBoth("right", "left")]);
  expect(attempts).toBe(3);
  const names = await withDb(database.migratorUrl, (db) =>
    db
      .select({ name: gameTitle.name })
      .from(gameTitle)
      .where(sql`${gameTitle.id} in ('left', 'right')`),
  );
  expect(names).toEqual([{ name: "xx" }, { name: "xx" }]);
});

test("a second transaction on the same connection is refused, not merged", async () => {
  await withDb(database.appUrl, async (db) => {
    const first = db.transaction((tx) => tx.execute(sql`select pg_sleep(0.05)`));
    await expect(db.transaction((tx) => tx.execute(sql`select 1`))).rejects.toThrow("already");
    await first;
  });
});
