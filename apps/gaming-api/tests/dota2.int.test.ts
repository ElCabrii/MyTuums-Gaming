import {
  gamingInternalContract,
  gamingInternalPhase1bContract,
  type Call,
} from "@mytuums-gaming/contract";
import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBindings } from "./bindings.js";
import type { GamingEnv } from "../src/config.js";
import { createInternalService } from "../src/internal-service.js";

// Dota 2 from the consent to the withdrawal: real Postgres. What gaming-ingest stores is inserted
// here; `e2e/three-workers.test.ts` reads it from the mock.

const { accountSync, dota2Match, platformAccount } = schema;
const { listDota2Matches, getDota2MatchCard, getSharedDota2Matches } =
  gamingInternalPhase1bContract;
const EMPTY = { items: [], nextCursor: null };
const DAY_MS = 86_400_000;

let database: TestDatabase;
let service: ReturnType<typeof createInternalService>;
/** The same with `DOTA2_STATUS` on `coming-soon`. */
let closed: typeof service;

beforeAll(async () => {
  database = await createTestDatabase();
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  const env: GamingEnv = {
    ...fakeBindings().bindings,
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    DOTA2_STATUS: "live",
  };
  const app = { caller: "core-app", environment: "test" } as const;
  service = createInternalService(env, app);
  closed = createInternalService({ ...env, DOTA2_STATUS: "coming-soon" }, app);
});
afterAll(() => database.drop());
beforeEach(() => withDb(database.migratorUrl, (db) => db.delete(platformAccount)));

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
const call = (): Call => ({
  requestId: crypto.randomUUID(),
  deadline: new Date(Date.now() + 10_000).toISOString(),
});
const code = (expected: string) => ({ ok: false, error: { code: expected } });
/** The answer as the caller parses it: a field that the contract does not allow fails here. */
function dataOf<T>(answer: { ok: true; data: T } | { ok: false; error: { code: string } }): T {
  if (!answer.ok) throw new Error(answer.error.code);
  return answer.data;
}

interface Link {
  id: string;
  linkId: string;
}
/** What linkAccount stores. */
async function linked(provider: "steam" | "faceit" = "steam"): Promise<Link> {
  const [id, linkId] = [newId(), newId()];
  await inDb(async (db) => {
    await db.insert(platformAccount).values({
      id,
      provider,
      providerAccountId: id,
      displayName: "player",
      linkId,
      linkedAt: new Date(),
    });
    await db.insert(accountSync).values({
      platformAccountId: id,
      scope: provider === "steam" ? "library" : "faceit",
      nextSyncAt: sql`now()`,
    });
  });
  return { id, linkId };
}
let revision = 1;
const prefer = (
  { linkId }: Link,
  change: { syncDota2?: boolean; paused?: boolean },
  from = service,
) =>
  from.updateLinkPreferences(call(), {
    linkId,
    linkRevision: (revision += 1),
    publicProfile: false,
    syncLibrary: true,
    paused: false,
    ...change,
  });
async function turnedOn(): Promise<Link> {
  const link = await linked();
  dataOf(await prefer(link, { syncDota2: true }));
  return link;
}
type Match = typeof dota2Match.$inferInsert;
const START = Date.now() - 10 * DAY_MS;
/** One match a minute, by its number. */
const play = ({ id }: Link, ids: number[], change: Partial<Match> = {}) =>
  inDb((db) =>
    db.insert(dota2Match).values(
      ids.map((matchId) => ({
        platformAccountId: id,
        matchId,
        startedAt: new Date(START + matchId * 60_000),
        durationSeconds: 1800,
        heroId: 2,
        heroName: "Axe",
        gameMode: 22,
        isRanked: true,
        isRadiant: true,
        isWin: true,
        kills: 12,
        deaths: 3,
        assists: 8,
        lastHits: 210,
        denies: 14,
        goldPerMinute: 612,
        experiencePerMinute: 701,
        ...change,
      })),
    ),
  );
const syncOf = async ({ id }: Link) =>
  (
    await inDb((db) =>
      db
        .select()
        .from(accountSync)
        .where(and(eq(accountSync.platformAccountId, id), eq(accountSync.scope, "dota2"))),
    )
  )[0];
const changeSync = ({ id }: Link, change: Partial<typeof accountSync.$inferInsert>) =>
  inDb((db) =>
    db
      .update(accountSync)
      .set(change)
      .where(and(eq(accountSync.platformAccountId, id), eq(accountSync.scope, "dota2"))),
  );
const storedOf = ({ id }: Link) =>
  inDb((db) => db.$count(dota2Match, eq(dota2Match.platformAccountId, id)));
const accountOf = async ({ linkId }: Link, from = service) =>
  dataOf(
    gamingInternalContract.getUserGamingSummary.result.parse(
      await from.getUserGamingSummary(call(), { linkIds: [linkId] }),
    ),
  ).accounts[0];
const listOf = async (links: Link[], cursor?: string, limit = 20, from = service) =>
  dataOf(
    listDota2Matches.result.parse(
      await from.listDota2Matches(call(), {
        linkIds: links.map(({ linkId }) => linkId),
        cursor,
        limit,
      }),
    ),
  );
const cardOf = async ({ linkId }: Link, matchId: number, from = service) =>
  getDota2MatchCard.result.parse(
    await from.getDota2MatchCard(call(), { linkId, matchId: String(matchId) }),
  );
const sharedOf = async (
  viewers: Link[],
  targets: Link[],
  cursor?: string,
  limit = 20,
  from = service,
) =>
  dataOf(
    getSharedDota2Matches.result.parse(
      await from.getSharedDota2Matches(call(), {
        viewerLinkIds: viewers.map(({ linkId }) => linkId),
        targetLinkIds: targets.map(({ linkId }) => linkId),
        cursor,
        limit,
      }),
    ),
  );
const refresh = ({ linkId }: Link) => service.requestRefresh(call(), { linkId });

describe("the consent", () => {
  test("is off after linking, queues a reading when given, and is refused for another provider", async () => {
    const link = await linked();
    expect(await accountOf(link)).toMatchObject({ dota2: null });
    expect(await syncOf(link)).toBeUndefined();
    dataOf(await prefer(link, { syncDota2: true }));
    expect(await accountOf(link)).toMatchObject({
      dota2: { recent: null, sync: { status: "queued", lastSyncedAt: null } },
    });

    const other = await linked("faceit");
    dataOf(await prefer(other, { syncDota2: true }));
    expect(await syncOf(other)).toBeUndefined();
    expect(await accountOf(other)).not.toHaveProperty("dota2");
  });

  test("a refresh does not turn it on, and waits for both readings once it is", async () => {
    const link = await linked();
    dataOf(await prefer(link, { syncDota2: true }));
    dataOf(await prefer(link, { syncDota2: false }));
    dataOf(await refresh(link));
    expect(await syncOf(link)).toMatchObject({ nextSyncAt: null });

    dataOf(await prefer(link, { syncDota2: true }));
    // The library was refreshed a moment ago, and the account has one wait.
    const account = await accountOf(link);
    expect(account?.sync.nextRefreshAt).not.toBeNull();
    expect(account?.dota2?.sync.nextRefreshAt).toBe(account?.sync.nextRefreshAt);

    await inDb((db) =>
      db
        .update(accountSync)
        .set({ lastManualRefreshAt: null, nextSyncAt: new Date(Date.now() + DAY_MS) }),
    );
    dataOf(await refresh(link));
    // As when the library was being read: only Dota 2 was marked, and the library says so too.
    await inDb((db) =>
      db
        .update(accountSync)
        .set({ lastManualRefreshAt: null })
        .where(and(eq(accountSync.platformAccountId, link.id), eq(accountSync.scope, "library"))),
    );
    const library = dataOf(
      await service.getSteamLibrary(call(), { linkId: link.linkId, sort: "playtime", limit: 1 }),
    );
    expect(library.sync.nextRefreshAt).not.toBeNull();
    const row = await syncOf(link);
    expect(row).toMatchObject({ priorityTier: 0 });
    expect(row?.nextSyncAt?.getTime()).toBeLessThan(Date.now() + 5_000);
  });

  test("a pause hides everything, and its end puts only what was on back", async () => {
    const [on, off] = [await turnedOn(), await linked()];
    await play(on, [1]);
    for (const link of [on, off]) dataOf(await prefer(link, { paused: true }));
    expect(await syncOf(on)).toMatchObject({ nextSyncAt: null });
    expect(await accountOf(on)).toMatchObject({ dota2: null });
    expect(await listOf([on])).toEqual(EMPTY);
    expect(await cardOf(on, 1)).toMatchObject(code("NOT_FOUND"));
    // A MyTuums from before 1.8.0 says nothing of Dota 2.
    for (const link of [on, off]) dataOf(await prefer(link, {}));
    expect((await syncOf(on))?.nextSyncAt).not.toBeNull();
    expect(await syncOf(off)).toBeUndefined();
    expect(await cardOf(on, 1)).toMatchObject({ ok: true });
  });

  test("a pause does not shorten the day between two readings, and off and on does", async () => {
    const link = await turnedOn();
    const lastSuccessAt = new Date(Date.now() - DAY_MS / 4);
    await changeSync(link, { lastSuccessAt, nextSyncAt: new Date(Date.now() + DAY_MS) });
    for (const change of [{}, { syncDota2: true }]) {
      dataOf(await prefer(link, { ...change, paused: true }));
      dataOf(await prefer(link, change));
      expect((await syncOf(link))?.nextSyncAt).toEqual(new Date(lastSuccessAt.getTime() + DAY_MS));
    }
    dataOf(await prefer(link, { syncDota2: false }));
    dataOf(await prefer(link, { syncDota2: true }));
    expect((await syncOf(link))?.nextSyncAt?.getTime()).toBeLessThan(Date.now() + 5_000);
  });

  test("its withdrawal deletes every match, and ends a reading that runs now", async () => {
    const [link, other] = [await turnedOn(), await turnedOn()];
    await play(link, [1, 2, 3]);
    await play(other, [1]);
    await changeSync(link, {
      leaseId: "a-run",
      leaseUntil: new Date(Date.now() + 60_000),
      cursor: { lastMatchId: 3 },
      lastSuccessAt: new Date(),
    });
    dataOf(await prefer(link, { syncDota2: false }));
    expect([await storedOf(link), await storedOf(other)]).toEqual([0, 1]);
    expect(await syncOf(link)).toMatchObject({
      nextSyncAt: null,
      leaseId: null,
      lastSuccessAt: null,
      // On again, all 50 are read again.
      cursor: {},
    });
    expect(await accountOf(link)).toMatchObject({ dota2: null });
  });

  test("unlinking deletes every match too", async () => {
    const link = await turnedOn();
    await play(link, [1, 2]);
    dataOf(await service.unlinkAccount(call(), { linkId: link.linkId }));
    expect(await inDb((db) => db.$count(dota2Match))).toBe(0);
  });
});

describe("what is shown", () => {
  test("a card and the numbers of the last 50, without what is older than 13 months", async () => {
    const link = await turnedOn();
    await play(link, [1], { startedAt: new Date(Date.now() - 400 * DAY_MS) });
    await play(link, [2, 3], { heroId: 1, heroName: "Anti-Mage", isWin: false, isRadiant: false });
    await play(
      link,
      Array.from({ length: 49 }, (_, index) => index + 4),
    );
    expect(await cardOf(link, 3)).toEqual({
      ok: true,
      data: {
        v: 1,
        matchId: "3",
        startedAt: new Date(START + 3 * 60_000).toISOString(),
        durationSeconds: 1800,
        hero: { id: 1, name: "Anti-Mage" },
        gameMode: 22,
        isRanked: true,
        side: "dire",
        result: "loss",
        kills: 12,
        deaths: 3,
        assists: 8,
        lastHits: 210,
        denies: 14,
        goldPerMinute: 612,
        experiencePerMinute: 701,
      },
    });
    expect(await cardOf(link, 1)).toMatchObject(code("NOT_FOUND"));
    expect((await listOf([link], undefined, 50)).items.at(-1)?.matchId).toBe("3");
    expect((await accountOf(link))?.dota2?.recent).toEqual({
      matches: 50,
      wins: 49,
      kills: 600,
      deaths: 150,
      assists: 400,
      topHeroes: [
        { id: 2, name: "Axe", matches: 49, wins: 49 },
        { id: 1, name: "Anti-Mage", matches: 1, wins: 0 },
      ],
    });
  });

  test("the pages of two accounts in the same matches give each line once", async () => {
    const links = [await turnedOn(), await turnedOn()];
    for (const link of links) await play(link, [1, 2, 3, 4, 5]);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listOf(links, cursor, 3);
      seen.push(...page.items.map(({ linkId, matchId }) => `${matchId} ${linkId}`));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.map((line) => line[0]).join("")).toBe("5544332211");
    expect(new Set(seen).size).toBe(10);
    for (const bad of ["nonsense", "W10"]) {
      expect(
        await service.listDota2Matches(call(), {
          linkIds: links.map(({ linkId }) => linkId),
          cursor: bad,
          limit: 3,
        }),
      ).toMatchObject(code("BAD_CURSOR"));
    }
  });

  test("shared matches are counted once, and say who was on which side", async () => {
    const [viewer, second, target] = [await turnedOn(), await turnedOn(), await turnedOn()];
    await play(viewer, [1, 2, 3, 4]);
    await play(second, [3]);
    await play(target, [2, 3]);
    await play(target, [4, 5], { isRadiant: false, isWin: false });
    const first = await sharedOf([viewer, second], [target], undefined, 2);
    expect(first).toMatchObject({ total: 3, totalIsCapped: false });
    const rest = await sharedOf([viewer, second], [target], first.nextCursor ?? undefined, 2);
    expect(rest.nextCursor).toBeNull();
    const items = [...first.items, ...rest.items];
    expect(items.map(({ matchId, sameTeam }) => [matchId, sameTeam])).toEqual([
      ["4", false],
      ["3", true],
      ["2", true],
    ]);
    expect(items[0]).toMatchObject({
      viewerCard: { side: "radiant", result: "win" },
      targetCard: { side: "dire", result: "loss" },
    });
    // Both have to have it on.
    dataOf(await prefer(viewer, { syncDota2: false }));
    expect(await sharedOf([viewer], [target])).toMatchObject({ ...EMPTY, total: 0 });
  });
});

test("while Dota 2 is closed nothing of it is shown, and it can still be turned off", async () => {
  const [link, other] = [await turnedOn(), await turnedOn()];
  await play(link, [1]);
  await play(other, [1]);
  expect(await accountOf(link, closed)).not.toHaveProperty("dota2");
  expect(await listOf([link], undefined, 20, closed)).toEqual(EMPTY);
  expect(await cardOf(link, 1, closed)).toMatchObject(code("NOT_FOUND"));
  expect(await sharedOf([link], [other], undefined, 20, closed)).toEqual({
    ...EMPTY,
    total: 0,
    totalIsCapped: false,
  });
  dataOf(await prefer(link, { syncDota2: false }, closed));
  expect(await storedOf(link)).toBe(0);
  dataOf(await closed.unlinkAccount(call(), { linkId: other.linkId }));
  expect(await storedOf(other)).toBe(0);
});
