import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { createChesscomApiClient } from "@mytuums-gaming/providers";
import {
  MOCK_CHESS_PLAYERS as PLAYERS,
  startMockProviderServer,
  type MockProviderServer,
} from "@mytuums-gaming/providers/mock-server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { syncChess } from "../src/chesscom.js";
import { readConfig, type IngestVariables } from "../src/config.js";
import { runCron } from "../src/ingest.js";
import { startRun, type IngestBindings } from "../src/run.js";

// The lane of Chess.com: real Postgres and PgBouncer, and the loopback mock.

const { accountSync, chessProfile, chessRating, platformAccount } = schema;

let database: TestDatabase;
let mock: MockProviderServer;
let env: IngestVariables;
const logged: string[] = [];

/** What was asked, as "<path> <status>", and the most requests that were ever open together. */
const asked: string[] = [];
let open = 0;
let mostOpen = 0;
/** Answers this path in the place of the mock. */
const canned = new Map<string, () => Promise<Response> | Response>();

const nothing = () => {
  throw new Error("Chess.com needs none of these.");
};
const bindings: IngestBindings = {
  limiterOf: nothing,
  queues: { interactive: { sendBatch: nothing }, background: { sendBatch: nothing } },
  backfills: { createBatch: nothing },
};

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
    CHESSCOM_PUBAPI_BASE_URL: mock.origin,
  };
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(JSON.stringify(line)));
  }
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    open += 1;
    mostOpen = Math.max(mostOpen, open);
    try {
      const response = await (canned.get(path)?.() ?? real(input, init));
      asked.push(`${path.replace("/pub/player/", "")} ${response.status}`);
      return response;
    } finally {
      open -= 1;
    }
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await mock.close();
  await database.drop();
});
beforeEach(async () => {
  for (const list of [asked, logged]) list.length = 0;
  canned.clear();
  mostOpen = 0;
  await withDb(database.migratorUrl, (db) => db.delete(platformAccount));
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
/** One run of the lane, and how many accounts it read. */
const sync = () => {
  const run = startRun(readConfig(env), bindings, "background");
  return syncChess(run, createChesscomApiClient({ baseUrl: mock.origin }));
};

/** What linkAccount does. `order` puts the accounts one after the other in the queue. */
async function link(username: string, order = 0): Promise<string> {
  const id = newId();
  await inDb(async (db) => {
    await db.insert(platformAccount).values({
      id,
      provider: "chesscom",
      providerAccountId: id,
      displayName: username,
      linkId: newId(),
      linkedAt: new Date(),
    });
    const nextSyncAt = sql`now() - interval '1 hour' + ${order} * interval '1 second'`;
    await db.insert(accountSync).values({ platformAccountId: id, scope: "chess", nextSyncAt });
  });
  return id;
}
const makeDue = () => inDb((db) => db.update(accountSync).set({ nextSyncAt: sql`now()` }));
const syncOf = async (id: string) =>
  (
    await inDb((db) => db.select().from(accountSync).where(eq(accountSync.platformAccountId, id)))
  )[0];
const stored = (id: string) =>
  inDb(async (db) => ({
    profile: (
      await db.select().from(chessProfile).where(eq(chessProfile.platformAccountId, id))
    )[0],
    modes: (
      await db
        .select({ mode: chessRating.mode })
        .from(chessRating)
        .where(eq(chessRating.platformAccountId, id))
        .orderBy(chessRating.mode)
    ).map(({ mode }) => mode),
  }));

test("three runs at once read each account once, and never two requests at a time", async () => {
  const names = Array.from({ length: 7 }, (_, index) => `mock-player-${index + 1}`);
  await Promise.all(names.map((name) => link(name)));
  const handled = await Promise.all([sync(), sync(), sync()]);
  expect(handled.sort()).toEqual([0, 0, 7]);
  expect(mostOpen).toBe(1);
  expect([...asked].sort()).toEqual(names.flatMap((name) => [`${name} 200`, `${name}/stats 200`]));
});

test("stores the latest numbers, and the next day asks only whether they changed", async () => {
  const id = await link(PLAYERS.titled);
  await sync();
  const { profile, modes } = await stored(id);
  expect(profile).toEqual({
    platformAccountId: id,
    playerId: "900001",
    title: "GM",
    league: "Legend",
    puzzleHighest: 2450,
    puzzleRushBest: 37,
  });
  expect(modes).toEqual(["blitz", "daily", "rapid"]);
  const first = await syncOf(id);
  expect(first).toMatchObject({ sourceState: "visible", failures: 0, leaseId: null });
  const wait = (first?.nextSyncAt?.getTime() ?? 0) - Date.now();
  expect(wait / 3_600_000).toBeGreaterThan(23.9);
  expect(wait / 3_600_000).toBeLessThan(26.5);

  // Nothing is due, so nothing is asked and nothing is logged.
  for (const list of [asked, logged]) list.length = 0;
  expect(await sync()).toBe(0);
  expect([asked, logged]).toEqual([[], []]);

  await makeDue();
  expect(await sync()).toBe(1);
  expect(asked).toEqual(["mock-titled 304", "mock-titled/stats 304"]);
  expect(await stored(id)).toEqual({ profile, modes });
  const second = await syncOf(id);
  expect(second?.cursor).toEqual(first?.cursor);
  expect(second?.lastSuccessAt?.getTime()).toBeGreaterThan(first?.lastSuccessAt?.getTime() ?? 0);
});

test.each<[string, () => Response]>([
  ["is not found", () => new Response("{}", { status: 404 })],
  ["is gone", () => new Response("{}", { status: 410 })],
  ["is closed", () => Response.json({ player_id: 900_001, status: "closed:fair_play_violations" })],
  ["now belongs to somebody else", () => Response.json({ player_id: 5, status: "basic" })],
])(
  "a name that %s loses its numbers, without a word on why, until it is back",
  async (_name, gone) => {
    const id = await link(PLAYERS.titled);
    await sync();
    canned.set("/pub/player/mock-titled", gone);
    await makeDue();
    await sync();
    expect(await stored(id)).toEqual({
      profile: {
        platformAccountId: id,
        // Kept, or the next owner of the name would pass for this player.
        playerId: "900001",
        title: null,
        league: null,
        puzzleHighest: null,
        puzzleRushBest: null,
      },
      modes: [],
    });
    const row = await syncOf(id);
    expect(row).toMatchObject({ sourceState: "not_found", cursor: {}, failures: 0 });
    for (const text of [JSON.stringify(row), logged.join("\n")]) {
      expect(text).not.toMatch(/closed|fair_play|violation/i);
    }
    // Nobody else's statistics are asked for.
    expect(asked.filter((it) => it.startsWith("mock-titled/stats"))).toHaveLength(1);

    canned.clear();
    await makeDue();
    await sync();
    expect(await syncOf(id)).toMatchObject({ sourceState: "visible" });
    expect((await stored(id)).modes).toHaveLength(3);
  },
);

test("a 429 ends the run, and nobody asks again before Chess.com allows it", async () => {
  const limited = await link(PLAYERS.rateLimited);
  const waiting = await link("mock-player-1", 1);
  expect(await sync()).toBe(0);
  expect(asked).toEqual(["mock-limited 429"]);
  expect(await syncOf(limited)).toMatchObject({ failures: 1, lastErrorCode: "RATE_LIMITED" });
  // It was not asked about, so it has not failed, and stays due.
  expect(await syncOf(waiting)).toMatchObject({ failures: 0, leaseId: null, leaseUntil: null });
  expect(logged.join("\n")).toContain('"event":"chess_sync_failed"');
  expect(logged.join("\n")).not.toContain("riot_ingest_failed");
  expect(logged.join("\n")).not.toMatch(/mock-/);

  expect(await sync()).toBe(0);
  expect(asked).toHaveLength(1);
  // The two minutes of its Retry-After are over.
  await inDb((db) =>
    db
      .update(accountSync)
      .set({ leaseUntil: sql`now() - interval '1 second'` })
      .where(eq(accountSync.platformAccountId, limited)),
  );
  expect(await sync()).toBe(1);
  expect(asked.slice(1)).toEqual(["mock-player-1 200", "mock-player-1/stats 200"]);
});

test("a pause holds for everybody, also when its account was paused meanwhile", async () => {
  const id = await link("mock-player-1");
  await link("mock-player-2", 1);
  canned.set("/pub/player/mock-player-1", async () => {
    await inDb((db) =>
      db
        .update(platformAccount)
        .set({ paused: true, rev: sql`${platformAccount.rev} + 1` })
        .where(eq(platformAccount.id, id)),
    );
    // A date, which is not read: the five minutes are our own.
    return new Response("", { status: 429, headers: { "Retry-After": new Date().toUTCString() } });
  });
  await sync();
  const row = await syncOf(id);
  expect(row).toMatchObject({ failures: 0, lastErrorCode: null, leaseId: "queued" });
  const minutes = ((row?.leaseUntil?.getTime() ?? 0) - Date.now()) / 60_000;
  expect(minutes).toBeGreaterThan(4);
  expect(minutes).toBeLessThanOrEqual(5);
  expect(await sync()).toBe(0);
  expect(asked).toEqual(["mock-player-1 429"]);
});

test("a failure of theirs ends the run, and an answer that cannot be read only its account", async () => {
  await link(PLAYERS.serverError);
  await link("mock-player-1", 1);
  await link("mock-player-2", 2);
  canned.set("/pub/player/mock-player-1", () => new Response("<html>"));
  expect(await sync()).toBe(0);
  expect(asked).toEqual(["mock-server-error 503"]);
  // The next minute goes on with the others.
  expect(await sync()).toBe(1);
  expect(asked.slice(1)).toEqual([
    "mock-player-1 200",
    "mock-player-2 200",
    "mock-player-2/stats 200",
  ]);
});

test("an answer for an account that was unlinked, signed in to again or paused meanwhile is dropped", async () => {
  const during = new Map<string, (id: string) => Promise<object>>([
    [
      "mock-player-1",
      (id) => inDb((db) => db.delete(platformAccount).where(eq(platformAccount.id, id))),
    ],
    [
      "mock-player-2",
      (id) =>
        inDb((db) =>
          db
            .update(platformAccount)
            .set({ rev: sql`${platformAccount.rev} + 1` })
            .where(eq(platformAccount.id, id)),
        ),
    ],
    [
      "mock-player-3",
      (id) =>
        inDb((db) =>
          db.update(platformAccount).set({ paused: true }).where(eq(platformAccount.id, id)),
        ),
    ],
  ]);
  let order = 0;
  for (const [name, change] of during) {
    const id = await link(name, (order += 1));
    canned.set(`/pub/player/${name}/stats`, async () => {
      await change(id);
      return Response.json({ chess_rapid: { last: { rating: 1000 } } });
    });
  }
  await sync();
  await inDb(async (db) => {
    expect(await db.$count(chessProfile)).toBe(0);
    expect(await db.$count(chessRating)).toBe(0);
    const rows = await db.select().from(accountSync);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.leaseId === null && row.lastSuccessAt === null)).toBe(true);
  });
});

test("unlinking a synced account deletes everything of it", async () => {
  const id = await link(PLAYERS.titled);
  await sync();
  await inDb(async (db) => {
    await db.delete(platformAccount).where(eq(platformAccount.id, id));
    for (const table of [accountSync, chessProfile, chessRating]) {
      expect(await db.$count(table)).toBe(0);
    }
  });
});

test("the Cron reads Chess.com, and not while writes are frozen or the providers are paused", async () => {
  await link("mock-player-1");
  await runCron({ ...env, MAINTENANCE_MODE: "writes-blocked" }, bindings);
  await runCron({ ...env, INGEST_MODE: "paused" }, bindings);
  expect(asked).toEqual([]);
  await runCron(env, bindings);
  expect(asked).toEqual(["mock-player-1 200", "mock-player-1/stats 200"]);
});
