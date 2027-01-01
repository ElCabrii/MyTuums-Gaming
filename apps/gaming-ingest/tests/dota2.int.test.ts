import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { createDota2ApiClient } from "@mytuums-gaming/providers";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { readConfig, type IngestVariables } from "../src/config.js";
import { runDota2Cron, syncDota2 } from "../src/dota2.js";

// Dota 2's lane in Node: real Postgres and PgBouncer. Valve is a function here and not the loopback
// mock, because a first sync needs a history of more than a hundred matches.

const { accountSync, dota2Match, platformAccount } = schema;
const DAY_MS = 86_400_000;
const ACCOUNT_ID_OFFSET = 76_561_197_960_265_728n;
const STEAM_IDS = { ana: "76561198000000101", bo: "76561198000000102" };
type PlayerName = keyof typeof STEAM_IDS;
const numberOf = (steamId: string) => Number(BigInt(steamId) - ACCOUNT_ID_OFFSET);
const EVENT = 12;
const RANKED = 7;

interface Played {
  id: number;
  lobby: number;
  daysAgo: number;
  seconds?: number;
  /** Its sequence number gives the match of strangers. */
  isMissing?: boolean;
  isGarbled?: boolean;
}

let database: TestDatabase;
let env: IngestVariables;
/** The same for every player, oldest first. */
let played: Played[] = [];
let isPrivate = false;
const asked: string[] = [];
/** Runs while Valve is being asked. A response takes the place of the answer. */
let during: ((method: string) => Promise<Response | void> | Response | void) | undefined;
const logged: string[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  env = {
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    RIOT_API_KEY: "mock-key",
    DOTA2_STATUS: "live",
  };
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(JSON.stringify(line)));
  }
});
afterAll(async () => {
  await database.drop();
  // Of every test above: no number of a player or of a match is in a line.
  const lines = logged.join("\n");
  expect(lines).toContain('"event":"dota2_sync_completed"');
  expect(lines).toContain('"event":"dota2_sync_failed"');
  expect(lines).not.toMatch(/76561198|account_id|mock-key/);
  for (const steamId of Object.values(STEAM_IDS)) {
    expect(lines).not.toContain(String(numberOf(steamId)));
  }
});
beforeEach(async () => {
  played = [];
  isPrivate = false;
  asked.length = 0;
  during = undefined;
  await withDb(database.migratorUrl, (db) => db.delete(platformAccount));
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
const secondsAgo = (days: number) => Math.floor(Date.now() / 1000) - days * 86_400;
const answer = <Result>(result: Result) => Response.json({ result });

function history(url: URL): Response {
  if (isPrivate) return answer({ status: 15, statusDetail: "Cannot get match history" });
  const from = Number(url.searchParams.get("start_at_match_id") ?? Infinity);
  const older = played.filter(({ id }) => id <= from).sort((a, b) => b.id - a.id);
  return answer({
    status: 1,
    results_remaining: Math.max(older.length - 100, 0),
    matches: older.slice(0, 100).map(({ id, lobby, daysAgo }) => ({
      match_id: id,
      match_seq_num: id * 10,
      start_time: secondsAgo(daysAgo),
      lobby_type: lobby,
    })),
  });
}

function bySequence(url: URL): Response {
  const sequence = Number(url.searchParams.get("start_at_match_seq_num"));
  const match = played.find(({ id, isMissing }) => id * 10 === sequence && !isMissing);
  const line = (accountId: number) => ({
    account_id: accountId,
    player_slot: 128,
    hero_id: 1,
    kills: match?.isGarbled ? "many" : 12,
    deaths: 3,
    assists: 8,
    last_hits: 210,
    denies: 14,
    gold_per_min: 612,
    xp_per_min: 701,
  });
  return answer({
    status: 1,
    matches: [
      {
        match_id: match?.id ?? 999_999,
        start_time: secondsAgo(match?.daysAgo ?? 1),
        duration: match?.seconds ?? 1800,
        radiant_win: true,
        lobby_type: match?.lobby ?? 0,
        game_mode: 22,
        players: Object.values(STEAM_IDS).map((steamId) => line(numberOf(steamId))),
      },
    ],
  });
}

const valve = createDota2ApiClient({
  apiKey: "mock-key",
  async fetchImpl(href) {
    const url = new URL(href);
    const method = url.pathname.split("/")[2] ?? "";
    asked.push(method);
    const other = await during?.(method);
    if (other) return other;
    if (method === "GetMatchHistory") return history(url);
    if (method === "GetMatchHistoryBySequenceNum") return bySequence(url);
    return answer({ heroes: [{ id: 1, localized_name: "Anti-Mage" }] });
  },
});
/** One minute of the Cron, without its second between two calls. */
const sync = () =>
  syncDota2({ config: readConfig(env), requestId: crypto.randomUUID(), pauseMs: 0 }, valve);

/** What updateLinkPreferences does with `syncDota2: true`. */
async function turnedOn(name: PlayerName): Promise<string> {
  const id = newId();
  await inDb(async (db) => {
    await db.insert(platformAccount).values({
      id,
      provider: "steam",
      providerAccountId: STEAM_IDS[name],
      displayName: name,
      linkId: newId(),
      linkedAt: new Date(),
      syncDota2: true,
    });
    await db
      .insert(accountSync)
      .values({ platformAccountId: id, scope: "dota2", nextSyncAt: sql`now()` });
  });
  return id;
}
/** What it does with `syncDota2: false`. */
const turnOff = (id: string) =>
  inDb((db) =>
    db.transaction(async (tx) => {
      await tx.update(platformAccount).set({ syncDota2: false }).where(eq(platformAccount.id, id));
      await tx.delete(dota2Match).where(eq(dota2Match.platformAccountId, id));
      await tx
        .update(accountSync)
        .set({ leaseId: null, leaseUntil: null, nextSyncAt: null, cursor: {} })
        .where(eq(accountSync.platformAccountId, id));
    }),
  );
const makeDue = () => inDb((db) => db.update(accountSync).set({ nextSyncAt: sql`now()` }));
const stored = (id: string) =>
  inDb((db) =>
    db
      .select()
      .from(dota2Match)
      .where(eq(dota2Match.platformAccountId, id))
      .orderBy(asc(dota2Match.matchId)),
  );
const storedIds = async (id: string) => (await stored(id)).map(({ matchId }) => matchId);
const syncRow = async (id: string) =>
  (
    await inDb((db) => db.select().from(accountSync).where(eq(accountSync.platformAccountId, id)))
  )[0];
/** `count` matches numbered from 1, a day apart, every second one ranked. */
const matches = (count: number): Played[] =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    lobby: index % 2 === 0 ? 0 : RANKED,
    daysAgo: count - index,
  }));
const numbers = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("a sync", () => {
  test("reads the newest 50 in three runs, oldest first, and then only what is new", async () => {
    played = matches(120);
    const id = await turnedOn("ana");
    await sync();
    expect(await storedIds(id)).toEqual(numbers(71, 90));
    await sync();
    await sync();
    expect(await storedIds(id)).toEqual(numbers(71, 120));
    const [first] = await stored(id);
    expect(first).toMatchObject({
      heroName: "Anti-Mage",
      isRadiant: false,
      isWin: false,
      isRanked: false,
      kills: 12,
      experiencePerMinute: 701,
    });
    const row = await syncRow(id);
    expect(row).toMatchObject({ sourceState: "visible", priorityTier: 1, leaseId: null });
    const delay = (row?.nextSyncAt?.getTime() ?? 0) - Date.now();
    expect(delay).toBeGreaterThan(DAY_MS * 0.99);
    expect(delay).toBeLessThan(DAY_MS * 1.11);
    // The sync of the library drops its answer when this has moved.
    const [account] = await inDb((db) =>
      db.select({ rev: platformAccount.rev }).from(platformAccount),
    );
    expect(account).toEqual({ rev: 1 });

    played.push({ id: 121, lobby: EVENT, daysAgo: 0 }, { id: 122, lobby: RANKED, daysAgo: 0 });
    await makeDue();
    asked.length = 0;
    await sync();
    expect(asked).toEqual(["GetMatchHistory", "GetHeroes", "GetMatchHistoryBySequenceNum"]);
    expect(await storedIds(id)).toEqual(numbers(71, 120).concat(122));

    await makeDue();
    asked.length = 0;
    await sync();
    expect(asked).toEqual(["GetMatchHistory"]);
  });

  test("pages through events, and is never blocked by a match that it cannot read", async () => {
    const events = numbers(10, 159).map((id) => ({ id, lobby: EVENT, daysAgo: 0 }));
    const [read, missing, empty] = matches(3);
    if (!read || !missing || !empty) throw new Error("Expected three matches.");
    const tooOld = { ...read, id: 2, daysAgo: 400 };
    played = [
      read,
      tooOld,
      { ...missing, id: 3, isMissing: true },
      { ...empty, id: 4, seconds: 0 },
      ...events,
    ];
    const id = await turnedOn("ana");
    await sync();
    expect(asked.filter((method) => method === "GetMatchHistory")).toHaveLength(2);
    expect(await storedIds(id)).toEqual([1]);
    expect(await syncRow(id)).toMatchObject({ cursor: { lastMatchId: 4 }, failures: 0 });
  });

  test("waits for a match that Valve lists and does not give yet, for an hour after its start", async () => {
    played = [
      { id: 1, lobby: RANKED, daysAgo: 1 },
      { id: 2, lobby: RANKED, daysAgo: 0.5 / 24, isMissing: true },
      { id: 3, lobby: RANKED, daysAgo: 0 },
    ];
    const id = await turnedOn("ana");
    await sync();
    expect(await storedIds(id)).toEqual([1]);
    const row = await syncRow(id);
    expect(row).toMatchObject({ cursor: { lastMatchId: 1 }, failures: 0, leaseId: null });
    expect(row?.nextSyncAt?.getTime()).toBeLessThanOrEqual(Date.now());
    played = played.map((match) => ({ ...match, isMissing: false }));
    await sync();
    expect(await storedIds(id)).toEqual([1, 2, 3]);

    // The one of 61 minutes ago is given up.
    played.push(
      { id: 4, lobby: RANKED, daysAgo: 61 / 1440, isMissing: true },
      { id: 5, lobby: RANKED, daysAgo: 0 },
    );
    await makeDue();
    await sync();
    expect(await storedIds(id)).toEqual([1, 2, 3, 5]);
  });

  test("makes 30 calls a run at most, and keeps what it read until then", async () => {
    played = matches(50);
    const [ana, bo] = [await turnedOn("ana"), await turnedOn("bo")];
    await sync();
    // A history, the heroes once, and 20 matches. Then a history and the 7 that are left.
    expect(asked).toHaveLength(30);
    expect([(await storedIds(ana)).length, (await storedIds(bo)).length].sort()).toEqual([20, 7]);
    for (const id of [ana, bo]) {
      expect(await syncRow(id)).toMatchObject({ failures: 0, leaseId: null });
    }
    for (let run = 0; run < 4; run += 1) await sync();
    expect([(await storedIds(ana)).length, (await storedIds(bo)).length]).toEqual([50, 50]);
  });
});

describe("a refusal", () => {
  test("of everybody: what was read is kept, and no run asks before it is over", async () => {
    played = matches(30);
    const id = await turnedOn("ana");
    during = () =>
      asked.length === 8
        ? new Response(null, { status: 429, headers: { "retry-after": "60" } })
        : undefined;
    await sync();
    expect(asked).toHaveLength(8);
    expect(await storedIds(id)).toEqual(numbers(1, 5));
    expect(await syncRow(id)).toMatchObject({
      failures: 1,
      lastErrorCode: "RATE_LIMITED",
      cursor: { lastMatchId: 5 },
      leaseId: "queued",
    });
    await turnedOn("bo");
    await makeDue();
    await sync();
    expect(asked).toHaveLength(8);
  });

  test("of a server: what was read is kept, and the run ends", async () => {
    played = matches(3);
    const ids = [await turnedOn("ana"), await turnedOn("bo")];
    during = () => (asked.length === 4 ? new Response(null, { status: 500 }) : undefined);
    await sync();
    expect(asked).toHaveLength(4);
    const rows = await Promise.all(ids.map((id) => syncRow(id)));
    expect(rows.map((row) => row?.failures).sort()).toEqual([0, 1]);
    expect(await inDb((db) => db.$count(dota2Match))).toBe(1);
    expect(rows.find((row) => row?.failures === 1)).toMatchObject({
      lastErrorCode: "SERVER_ERROR",
      leaseId: null,
      cursor: { lastMatchId: 1 },
    });
  });

  test.each<[string, () => Response]>([
    ["404", () => new Response(null, { status: 404 })],
    ["500", () => new Response(null, { status: 500 })],
    ["an answer without heroes", () => answer({})],
  ])("of the heroes' names, by %s, ends the run and marks nobody", async (_name, refuse) => {
    played = matches(3);
    const ids = [await turnedOn("ana"), await turnedOn("bo")];
    const rowsNow = () => Promise.all(ids.map((id) => syncRow(id)));
    const before = await rowsNow();
    during = (method) => (method === "GetHeroes" ? refuse() : undefined);
    await sync();
    expect(asked).toEqual(["GetMatchHistory", "GetHeroes"]);
    expect(await rowsNow()).toEqual(before);
    expect(await inDb((db) => db.$count(dota2Match))).toBe(0);
    during = undefined;
    await sync();
    for (const id of ids) {
      expect((await stored(id)).map(({ heroName }) => heroName)).toEqual(
        matches(3).map(() => "Anti-Mage"),
      );
    }
  });

  test("of the heroes' names, by a limit, pauses the lane and marks nobody", async () => {
    played = matches(3);
    const id = await turnedOn("ana");
    during = (method) =>
      method === "GetHeroes"
        ? new Response(null, { status: 429, headers: { "retry-after": "60" } })
        : undefined;
    await sync();
    expect(await syncRow(id)).toMatchObject({ failures: 0, cursor: {}, leaseId: "queued" });
    await sync();
    expect(asked).toHaveLength(2);
  });

  test("to understand the player's own line fails that account alone, and skips nothing", async () => {
    played = matches(3).map((match) => ({ ...match, isGarbled: match.id === 2 }));
    const ids = [await turnedOn("ana"), await turnedOn("bo")];
    await sync();
    for (const id of ids) {
      expect(await storedIds(id)).toEqual([1]);
      expect(await syncRow(id)).toMatchObject({
        failures: 1,
        lastErrorCode: "BAD_RESPONSE",
        cursor: { lastMatchId: 1 },
      });
    }
  });
});

describe("what its owner decides", () => {
  test("hiding the matches in Dota 2 deletes ours, and showing them again brings them back", async () => {
    played = matches(3);
    const id = await turnedOn("ana");
    await sync();
    expect(await storedIds(id)).toEqual([1, 2, 3]);
    isPrivate = true;
    await makeDue();
    await sync();
    expect(await storedIds(id)).toEqual([]);
    const row = await syncRow(id);
    expect(row).toMatchObject({ sourceState: "private", cursor: {}, failures: 0 });
    expect(row?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now() + DAY_MS * 0.99);
    isPrivate = false;
    await makeDue();
    await sync();
    expect(await storedIds(id)).toEqual([1, 2, 3]);
  });

  test("turning it off while Valve is asked drops the answer", async () => {
    played = matches(3);
    const id = await turnedOn("ana");
    during = (method) => (method === "GetHeroes" ? turnOff(id) : undefined);
    await sync();
    expect(asked.length).toBeGreaterThan(2);
    expect(await storedIds(id)).toEqual([]);
    expect(await syncRow(id)).toMatchObject({ nextSyncAt: null, cursor: {} });
    asked.length = 0;
    await sync();
    expect(asked).toEqual([]);
  });
});

test.each<[string, Partial<IngestVariables>]>([
  ["Dota 2 is closed", { DOTA2_STATUS: "coming-soon" }],
  ["nothing says that it is open", { DOTA2_STATUS: undefined }],
  ["the providers are paused", { INGEST_MODE: "paused" }],
  ["writes are frozen", { MAINTENANCE_MODE: "writes-blocked" }],
])("the Cron claims nothing while %s", async (_name, change) => {
  const id = await turnedOn("ana");
  const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No call expected."));
  const before = await syncRow(id);
  await runDota2Cron({ ...env, ...change });
  expect(fetched).not.toHaveBeenCalled();
  expect(await syncRow(id)).toEqual(before);
  fetched.mockRestore();
});
