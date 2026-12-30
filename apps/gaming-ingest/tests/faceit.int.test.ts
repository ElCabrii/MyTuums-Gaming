import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { createFaceitApiClient } from "@mytuums-gaming/providers";
import {
  MOCK_FACEIT_PLAYERS as PLAYERS,
  MOCK_FACEIT_PRIVATE as PRIVATE,
  startMockProviderServer,
  type MockProviderServer,
} from "@mytuums-gaming/providers/mock-server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { readConfig, type IngestVariables } from "../src/config.js";
import { claimFaceit, runFaceitCron, syncFaceit } from "../src/faceit.js";

// FACEIT's lane in Node: real Postgres and PgBouncer, and the loopback mock.

const { accountSync, cs2EloSnapshot, cs2Match, cs2Profile, platformAccount } = schema;
type PlayerName = keyof typeof PLAYERS;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

let database: TestDatabase;
let mock: MockProviderServer;
let env: IngestVariables;
const logged: string[] = [];
/** What was asked of FACEIT, as "<player> <path>". */
const asked: string[] = [];
/** Runs while FACEIT is being asked. A response takes the place of the mock's. */
let during: ((path: string) => Promise<Response | undefined | void>) | undefined;

beforeAll(async () => {
  [database, mock] = await Promise.all([
    createTestDatabase(),
    startMockProviderServer({ port: 0 }),
  ]);
  env = {
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    RIOT_API_KEY: "mock-key",
    FACEIT_LINKING_STATUS: "live",
    FACEIT_API_KEY: "mock-key",
    FACEIT_API_BASE_URL: mock.origin,
  };
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(JSON.stringify(line)));
  }
});
afterAll(async () => {
  await mock.close();
  await database.drop();
  // Of every test above: no name and no ID of a player is in a line.
  const lines = logged.join("\n");
  expect(lines).toContain('"event":"faceit_sync_failed"');
  expect(lines).not.toMatch(/mock_|00000000-0000-4000/);
});
beforeEach(async () => {
  asked.length = 0;
  during = undefined;
  await withDb(database.migratorUrl, (db) => db.delete(platformAccount));
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);

/** One minute of the Cron. */
function sync() {
  const nameOf = new Map<string, string>(Object.entries(PLAYERS).map(([name, id]) => [id, name]));
  const client = createFaceitApiClient({
    apiKey: "mock-key",
    baseUrl: mock.origin,
    async fetchImpl(url, init) {
      const [, playerId = "", path = ""] = /\/players\/([^/]+)([^?]*)/.exec(url) ?? [];
      asked.push(`${nameOf.get(playerId)} ${path}`.trim());
      return (await during?.(path)) ?? fetch(url, init);
    },
  });
  return syncFaceit({ config: readConfig(env), requestId: crypto.randomUUID() }, client);
}

/** What linkAccount does. */
async function link(name: PlayerName, { tier = 0 } = {}): Promise<string> {
  const id = newId();
  await inDb(async (db) => {
    await db.insert(platformAccount).values({
      id,
      provider: "faceit",
      providerAccountId: PLAYERS[name],
      displayName: "before",
      searchKey: "before",
      linkId: newId(),
      linkedAt: new Date(),
    });
    await db.insert(accountSync).values({
      platformAccountId: id,
      scope: "faceit",
      priorityTier: tier,
      nextSyncAt: sql`now()`,
    });
  });
  return id;
}
const unlink = (id: string) =>
  inDb((db) => db.delete(platformAccount).where(eq(platformAccount.id, id)));
/** What updateLinkPreferences does. */
const pause = (id: string) =>
  inDb((db) =>
    db.transaction(async (tx) => {
      await tx.update(platformAccount).set({ paused: true }).where(eq(platformAccount.id, id));
      await tx
        .update(accountSync)
        .set({ nextSyncAt: null })
        .where(eq(accountSync.platformAccountId, id));
    }),
  );
/** What a second link of the same account does. */
const relink = (id: string) =>
  inDb((db) =>
    db
      .update(platformAccount)
      .set({ rev: sql`${platformAccount.rev} + 1` })
      .where(eq(platformAccount.id, id)),
  );
const makeDue = (id: string) =>
  inDb((db) =>
    db
      .update(accountSync)
      .set({ nextSyncAt: sql`now()` })
      .where(eq(accountSync.platformAccountId, id)),
  );
const syncRow = async (id: string) =>
  (
    await inDb((db) => db.select().from(accountSync).where(eq(accountSync.platformAccountId, id)))
  )[0];
const accountRow = async (id: string) =>
  (await inDb((db) => db.select().from(platformAccount).where(eq(platformAccount.id, id))))[0];
const count = (table: typeof cs2Profile | typeof cs2EloSnapshot | typeof cs2Match) =>
  inDb((db) => db.$count(table));
/** For how many more seconds a lease keeps every run away. */
const pausedFor = async () => {
  const { rows } = await inDb((db) =>
    db.execute<{ seconds: number | null }>(
      sql`select extract(epoch from max(lease_until) - now())::float8 as seconds from account_sync`,
    ),
  );
  return rows[0]?.seconds ?? 0;
};

describe("a sync", () => {
  test("stores the numbers of the player alone, follows a new nickname, and is due in a day", async () => {
    const id = await link("renamed");
    await sync();
    expect(asked).toEqual(["renamed", "renamed /stats/cs2", "renamed /games/cs2/stats"]);
    expect(await accountRow(id)).toMatchObject({
      displayName: "mock_renamed",
      searchKey: "mock_renamed",
      rev: 2,
    });
    const row = await syncRow(id);
    expect(row).toMatchObject({ sourceState: "visible", priorityTier: 1, leaseId: null });
    const delay = (row?.nextSyncAt?.getTime() ?? 0) - Date.now();
    expect(delay).toBeGreaterThan(DAY_MS - MINUTE_MS);
    expect(delay).toBeLessThan(DAY_MS * 1.1 + MINUTE_MS);
    expect(await inDb((db) => db.select().from(cs2Profile))).toEqual([
      {
        platformAccountId: id,
        level: 8,
        elo: 1688,
        region: "EU",
        matches: 394,
        winRatePercent: 52,
        headshotPercent: 47,
        kdRatio: 1.34,
      },
    ]);
    expect(await count(cs2EloSnapshot)).toBe(1);

    // Everything that the sync has written, everywhere.
    const { rows } = await inDb((db) =>
      db.execute<{ written: string }>(sql`select json_build_array(
        (select json_agg(it) from platform_account it), (select json_agg(it) from cs2_match it),
        (select json_agg(it) from cs2_profile it), (select json_agg(it) from account_sync it)
      )::text as written`),
    );
    expect(rows[0]?.written).toContain("1-mock-room-renamed");
    for (const secret of Object.values(PRIVATE)) expect(rows[0]?.written).not.toContain(secret);
  });

  test("reads 300 maps at first, and then only what is new", async () => {
    const id = await link("veteran");
    await sync();
    expect(asked.filter((it) => it.endsWith("/games/cs2/stats"))).toHaveLength(3);
    expect(await count(cs2Match)).toBe(300);

    asked.length = 0;
    await inDb((db) =>
      db.delete(cs2Match).where(sql`${cs2Match.finishedAt} > now() - interval '60 hours'`),
    );
    await makeDue(id);
    await sync();
    expect(asked).toHaveLength(3);
    expect(await count(cs2Match)).toBe(300);
    // The same day's second reading changes its point of the chart.
    expect(await count(cs2EloSnapshot)).toBe(1);
  });

  test("knows a player who never played CS2", async () => {
    const id = await link("unplayed");
    await sync();
    expect(await syncRow(id)).toMatchObject({ sourceState: "visible", failures: 0 });
    expect(await inDb((db) => db.select().from(cs2Profile))).toMatchObject([
      { level: null, elo: null, matches: null, kdRatio: null },
    ]);
    expect(await count(cs2EloSnapshot)).toBe(0);
  });

  test("deletes everything once FACEIT misses an account twice in a row, and keeps its link", async () => {
    const id = await link("player");
    await sync();
    const missing = () => Promise.resolve(Response.json({ errors: [] }, { status: 404 }));
    const readAgain = async (answer: typeof during) => {
      during = answer;
      await makeDue(id);
      await sync();
    };
    const stored = async () => [
      await count(cs2Profile),
      await count(cs2EloSnapshot),
      await count(cs2Match),
    ];

    await readAgain(missing);
    const row = await syncRow(id);
    expect(row).toMatchObject({ sourceState: "not_found", failures: 0 });
    expect(row?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now() + DAY_MS - MINUTE_MS);
    expect(await stored()).toEqual([1, 1, 5]);

    // Found again, so the next miss is a first one.
    await readAgain(undefined);
    expect(await syncRow(id)).toMatchObject({ sourceState: "visible", failures: 0 });
    await readAgain(missing);
    expect(await stored()).toEqual([1, 1, 5]);

    // Somebody who refreshes minutes later does not make it the second.
    await inDb((db) => db.update(accountSync).set({ priorityTier: 0 }));
    await readAgain(missing);
    expect(await stored()).toEqual([1, 1, 5]);

    const before = await accountRow(id);
    await readAgain(missing);
    expect(await stored()).toEqual([0, 0, 0]);
    expect(await syncRow(id)).toMatchObject({ sourceState: "not_found", failures: 0 });
    // Its cached pages go too.
    expect(await accountRow(id)).toMatchObject({ rev: (before?.rev ?? 0) + 1 });
  });

  test("takes the 404 of a gateway for a failure, and deletes nothing", async () => {
    const id = await link("player");
    await sync();
    during = () => Promise.resolve(new Response("<html>no route</html>", { status: 404 }));
    for (const failures of [1, 2]) {
      await makeDue(id);
      await sync();
      expect(await syncRow(id)).toMatchObject({
        sourceState: "visible",
        failures,
        lastErrorCode: "BAD_RESPONSE",
      });
    }
    expect((await syncRow(id))?.nextSyncAt?.getTime()).toBeLessThan(Date.now() + 15 * MINUTE_MS);
    expect([await count(cs2Profile), await count(cs2Match)]).toEqual([1, 5]);
  });

  test("keeps the lifetime numbers when FACEIT garbles them, and stores the rest", async () => {
    const id = await link("player");
    await sync();
    await inDb(async (db) => {
      await db.delete(cs2Match);
      await db.update(cs2Profile).set({ elo: 1 });
    });
    during = (path) =>
      Promise.resolve(path === "/stats/cs2" ? Response.json({ lifetime: {} }) : undefined);
    await makeDue(id);
    await sync();
    expect(await syncRow(id)).toMatchObject({ sourceState: "visible", failures: 0 });
    expect(await inDb((db) => db.select().from(cs2Profile))).toMatchObject([
      { elo: 1688, matches: 394, kdRatio: 1.34 },
    ]);
    expect(await count(cs2Match)).toBe(5);
  });

  test("drops the answer of an account that was paused, linked again or unlinked meanwhile", async () => {
    for (const change of [pause, relink, unlink]) {
      const id = await link("player");
      during = async (path) => {
        if (path.endsWith("/games/cs2/stats")) await change(id);
      };
      await sync();
      expect(await count(cs2Match), change.name).toBe(0);
      expect((await syncRow(id))?.leaseId ?? null).toBeNull();
      await unlink(id);
    }
  });
});

describe("the lane", () => {
  test("reads nobody while another run reads, and who waits longest or was just linked first", async () => {
    await link("friend", { tier: 1 });
    await link("player");
    let hasTried = false;
    during = async () => {
      if (hasTried) return;
      hasTried = true;
      const before = asked.length;
      await link("renamed");
      await Promise.all([sync(), sync()]);
      expect(asked).toHaveLength(before);
    };
    await sync();
    expect(hasTried).toBe(true);
    expect(asked.filter((it) => !it.includes("/"))).toEqual(["player", "friend"]);
    await sync();
    expect(asked).toContain("renamed");
  });

  test("two runs that start together never claim together", async () => {
    await link("player");
    await link("friend");
    for (let round = 0; round < 10; round += 1) {
      const claims = await Promise.all([inDb(claimFaceit), inDb(claimFaceit), inDb(claimFaceit)]);
      expect(claims.map((it) => it.length).sort()).toEqual([0, 0, 2]);
      await inDb((db) => db.update(accountSync).set({ leaseId: null, leaseUntil: null }));
    }
  });

  test.each<[PlayerName, string, number]>([
    ["forbidden", "UNAUTHORIZED", 300],
    ["rateLimited", "RATE_LIMITED", 97],
  ])("stands still after %s, and leaves the others due", async (name, code, seconds) => {
    const refused = await link(name);
    await link("player", { tier: 1 });
    await sync();
    expect(asked).toEqual([name]);
    expect(await syncRow(refused)).toMatchObject({ failures: 1, lastErrorCode: code });
    expect(await pausedFor()).toBeGreaterThan(seconds - 10);
    expect(await pausedFor()).toBeLessThanOrEqual(seconds);
    // Whoever links meanwhile waits too.
    await link("friend");
    await sync();
    expect(asked).toHaveLength(1);

    await inDb((db) =>
      db.execute(sql`update account_sync set lease_until = now() - interval '1 second'
        where lease_id is not null`),
    );
    await sync();
    expect(asked).toContain("player /games/cs2/stats");
  });

  test.each([
    ["no time", {}, 300],
    ["zero seconds", { "Retry-After": "0" }, 300],
    ["a day", { "Retry-After": "86400" }, 3600],
  ])("after a 503 that asks for %s waits %s s", async (_name, headers, seconds) => {
    await link("player");
    during = () => Promise.resolve(new Response(null, { status: 503, headers }));
    await sync();
    expect(Math.abs((await pausedFor()) - seconds)).toBeLessThan(10);
  });

  test("still stands still when the refused account was paused, linked again or unlinked", async () => {
    for (const change of [pause, relink, unlink]) {
      const id = await link("player");
      const other = await link("friend", { tier: 1 });
      during = async () => {
        await change(id);
        return new Response(null, { status: 429, headers: { "Retry-After": "600" } });
      };
      await sync();
      expect(await pausedFor(), change.name).toBeGreaterThan(590);
      asked.length = 0;
      await sync();
      expect(asked).toEqual([]);
      for (const it of [id, other]) await unlink(it);
    }
  });

  test("goes on after an answer that only one account gets, and stops at an outage", async () => {
    const garbled = await link("malformedJson");
    await link("player", { tier: 1 });
    await sync();
    expect(await syncRow(garbled)).toMatchObject({ failures: 1, lastErrorCode: "BAD_RESPONSE" });
    expect(await count(cs2Match)).toBe(5);

    asked.length = 0;
    const failing = await link("serverError");
    const waiting = await link("friend", { tier: 1 });
    await sync();
    expect(asked).toEqual(["serverError"]);
    // Nobody is told to wait: the next minute tries the next account.
    expect(await syncRow(failing)).toMatchObject({ failures: 1, leaseId: null });
    expect(await syncRow(waiting)).toMatchObject({ failures: 0, leaseId: null });
    await sync();
    expect(asked).toContain("friend");
  });

  test("asks nothing while FACEIT is closed or ingestion is stopped", async () => {
    const id = await link("player");
    for (const change of [
      { FACEIT_LINKING_STATUS: "coming-soon" },
      { INGEST_MODE: "paused" },
      { MAINTENANCE_MODE: "writes-blocked" },
    ] as const) {
      await runFaceitCron({ ...env, ...change });
      expect(await syncRow(id)).toMatchObject({ lastSuccessAt: null, leaseId: null });
    }
    await runFaceitCron(env);
    expect((await syncRow(id))?.lastSuccessAt).not.toBeNull();
  });
});
