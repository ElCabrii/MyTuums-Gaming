import {
  gamingInternalPhase1bContract,
  type Call,
  type GamingInternalProps,
} from "@mytuums-gaming/contract";
import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import {
  findDueAchievements,
  findDueSyncs,
  findUnreadPrivateLibraries,
  runSteamCron as runCron,
  type IngestVariables,
} from "@mytuums-gaming/gaming-ingest/testing";
import {
  buildMockSteamCallback,
  MOCK_STEAM_APPS,
  MOCK_STEAM_IDS,
} from "@mytuums-gaming/providers/mock-server";
import { and, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBindings } from "./bindings.js";
import { startProviders } from "./providers.js";
import type { GamingEnv } from "../src/config.js";
import { createInternalService, findLibraryPage, findSteamGame } from "../src/internal-service.js";
import { createPublicService } from "../src/public-service.js";

const { accountSync, endedLink, gameExternalId, gameOwnership, gameTitle, openidNonce } = schema;
const { platformAccount } = schema;

let database: TestDatabase;
let providers: Awaited<ReturnType<typeof startProviders>>;
/** For both Workers: gaming-api answers, and the Cron of gaming-ingest reads Steam in between. */
let env: GamingEnv & IngestVariables;
let service: ReturnType<typeof createInternalService>;
const app: GamingInternalProps = { caller: "core-app", environment: "test" };
const logged: string[] = [];

beforeAll(async () => {
  [database, providers] = await Promise.all([createTestDatabase(), startProviders()]);
  env = {
    ...fakeBindings().bindings,
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    IGDB_CLIENT_ID: "mock-id",
    IGDB_CLIENT_SECRET: "mock-secret",
    RIOT_API_KEY: "mock-key",
    ...providers.env,
  };
  service = createInternalService(env, app);
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(JSON.stringify(line)));
  }
});
afterAll(async () => {
  await providers.close();
  await database.drop();
});
beforeEach(async () => {
  providers.requests.length = 0;
  // As the owner: the app login may not delete games.
  await withDb(database.migratorUrl, async (db) => {
    await db.execute(sql`delete from platform_account`);
    await db.delete(gameExternalId);
    await db.delete(gameTitle);
    await db.delete(openidNonce);
    await db.delete(endedLink);
  });
});
afterEach(() => {
  providers.during.clear();
  providers.nextAnswer.clear();
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
const call = (deadlineInMs = 10_000): Call => ({
  requestId: crypto.randomUUID(),
  deadline: new Date(Date.now() + deadlineInMs).toISOString(),
});
const code = (expected: string) => ({ ok: false, error: { code: expected } });

/** What MyTuums sends after a sign-in, its own `state` parameter included. */
function proofOf(steamId64: string) {
  const expectedReturnTo = "https://mytuums.com/link/steam?state=opaque";
  const params = buildMockSteamCallback({
    returnTo: expectedReturnTo,
    steamId64,
    opEndpoint: providers.env.STEAM_OPENID_ENDPOINT,
  });
  return {
    kind: "steam_openid" as const,
    params: { state: "opaque", ...Object.fromEntries(params) },
    expectedReturnTo,
  };
}
function link(steamId64: string, linkId = newId(), existingUserLinkIds: string[] = []) {
  return { provider: "steam" as const, linkId, existingUserLinkIds, proof: proofOf(steamId64) };
}
async function linked(steamId64: string): Promise<string> {
  const input = link(steamId64);
  const answer = await service.linkAccount(call(), input);
  if (!answer.ok) throw new Error(answer.error.code);
  return input.linkId;
}

describe("linking", () => {
  test("a retry of the same link answers from the database, without Steam", async () => {
    const input = link(MOCK_STEAM_IDS.publicLibrary);
    const created = { displayName: "Mock Player 1", created: true, reusedLinkId: null };
    expect(await service.linkAccount(call(), input)).toEqual({ ok: true, data: created });
    expect(providers.requests).toEqual(["login", "GetPlayerSummaries"]);

    providers.requests.length = 0;
    expect(await service.linkAccount(call(), input)).toEqual({
      ok: true,
      data: { ...created, created: false },
    });
    expect(providers.requests).toEqual([]);

    const [account] = await inDb((db) => db.select().from(platformAccount));
    expect(account).toMatchObject({
      linkId: input.linkId,
      publicProfile: false,
      syncLibrary: true,
      paused: false,
      rev: 1,
    });
    const syncs = await inDb((db) => db.select().from(accountSync).orderBy(accountSync.scope));
    expect(syncs).toMatchObject([
      { scope: "library", priorityTier: 0 },
      { scope: "profile", priorityTier: 0 },
    ]);
  });

  test("the owner gets the surviving link back; anyone else is refused", async () => {
    const steamId = MOCK_STEAM_IDS.publicLibrary;
    const linkId = await linked(steamId);
    expect(await service.linkAccount(call(), link(steamId, newId(), [linkId]))).toEqual({
      ok: true,
      data: { displayName: "Mock Player 1", created: false, reusedLinkId: linkId },
    });
    expect(await service.linkAccount(call(), link(steamId, newId(), [newId()]))).toMatchObject(
      code("ALREADY_LINKED"),
    );
    const accounts = await inDb((db) => db.select().from(platformAccount));
    expect(accounts.map((account) => account.linkId)).toEqual([linkId]);
  });

  test("two users who link one account at once cannot both have it", async () => {
    const answers = await Promise.all(
      [1, 2, 3].map(() => service.linkAccount(call(), link(MOCK_STEAM_IDS.publicLibrary))),
    );
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    const refused = answers.filter((answer) => !answer.ok);
    for (const answer of refused) expect(answer).toMatchObject(code("ALREADY_LINKED"));
  });

  test("a proof is accepted once, even after its link is gone", async () => {
    const input = link(MOCK_STEAM_IDS.publicLibrary);
    expect(await service.linkAccount(call(), input)).toMatchObject({ ok: true });
    await service.unlinkAccount(call(), { linkId: input.linkId });
    expect(await service.linkAccount(call(), { ...input, linkId: newId() })).toMatchObject(
      code("PROOF_INVALID"),
    );
  });

  test("a proof for another return address, and one Steam rejects, are refused", async () => {
    const input = link(MOCK_STEAM_IDS.publicLibrary);
    input.proof.expectedReturnTo = "https://mytuums.com/other";
    expect(await service.linkAccount(call(), input)).toMatchObject(code("PROOF_INVALID"));
    expect(providers.requests).toEqual([]);
    expect(await service.linkAccount(call(), link(MOCK_STEAM_IDS.openIdRejected))).toMatchObject(
      code("PROOF_INVALID"),
    );
    expect(await service.linkAccount(call(), link(MOCK_STEAM_IDS.openIdServerError))).toMatchObject(
      code("PROVIDER_UNAVAILABLE"),
    );
    // Without this line, nobody could tell why no one can sign in.
    const reported = logged.find((line) => line.includes('"check_authentication"'));
    expect(reported).toContain('"outcome":"SERVER_ERROR","status":500');
  });

  test("a link ID that another provider holds is no retry, so its proof is refused", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    const riot = {
      provider: "riot" as const,
      linkId,
      existingUserLinkIds: [linkId],
      proof: {
        kind: "riot_rso" as const,
        code: "code",
        codeVerifier: "v".repeat(43),
        nonce: "n".repeat(32),
        redirectUri: "https://mytuums.com/link/riot",
      },
    };
    expect(await service.linkAccount(call(), riot)).toMatchObject(code("PROOF_INVALID"));
    // Once the link has ended, that is the answer again, whoever asks.
    await service.unlinkAccount(call(), { linkId });
    expect(await service.linkAccount(call(), riot)).toMatchObject(code("LINK_ENDED"));
  });

  test("nothing is stored once the deadline has passed", async () => {
    expect(await service.linkAccount(call(-1), link(MOCK_STEAM_IDS.publicLibrary))).toMatchObject(
      code("UNAVAILABLE"),
    );
    expect(await inDb((db) => db.$count(platformAccount))).toBe(0);
    expect(await inDb((db) => db.$count(openidNonce))).toBe(0);
  });

  test("an unlink during the sign-in check beats the link", async () => {
    const input = link(MOCK_STEAM_IDS.publicLibrary);
    const { linkId } = input;
    providers.during.set("login", async () => {
      expect(await service.unlinkAccount(call(), { linkId })).toEqual({
        ok: true,
        data: { removed: false },
      });
    });
    expect(await service.linkAccount(call(), input)).toMatchObject(code("LINK_ENDED"));
    providers.requests.length = 0;
    expect(await service.linkAccount(call(), input)).toMatchObject(code("LINK_ENDED"));
    expect(providers.requests).toEqual([]);
    expect(await inDb((db) => db.$count(platformAccount))).toBe(0);
  });

  test("a write freeze refuses a link before the person signs in at Steam", async () => {
    const input = {
      provider: "steam" as const,
      state: "s".repeat(32),
      nonce: "n".repeat(32),
      codeChallenge: "c".repeat(43),
      returnTo: "https://mytuums.com/link/steam?state=opaque",
    };
    const frozen = createInternalService({ ...env, MAINTENANCE_MODE: "writes-blocked" }, app);
    expect(await frozen.beginLink(call(), input)).toMatchObject(code("MAINTENANCE"));
    expect(await service.beginLink(call(), input)).toMatchObject({ ok: true });
  });
});

test("preferences apply in the order of their revisions, and bump rev only on a change", async () => {
  const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
  const base = { linkId, publicProfile: true, syncLibrary: true };
  const update = (linkRevision: number, paused: boolean) =>
    service.updateLinkPreferences(call(), { ...base, linkRevision, paused });
  const applied = (appliedRevision: number) => ({ ok: true, data: { appliedRevision } });

  // The first revision MyTuums sends for a new link is 1.
  expect(await update(1, false)).toEqual(applied(1));
  const [fresh] = await inDb((db) => db.select().from(platformAccount));
  expect(fresh).toMatchObject({ publicProfile: true, linkRevision: 1, rev: 2 });

  expect(await update(5, true)).toEqual(applied(5));
  expect(await update(4, false)).toEqual(applied(5));
  expect(await update(6, true)).toEqual(applied(6));
  const [account] = await inDb((db) => db.select().from(platformAccount));
  expect(account).toMatchObject({ paused: true, publicProfile: true, linkRevision: 6, rev: 3 });

  expect(
    await service.updateLinkPreferences(call(), {
      ...base,
      linkId: newId(),
      linkRevision: 9,
      paused: true,
    }),
  ).toMatchObject(code("NOT_FOUND"));
});

test("reconcileLinks pages through every link, for core-jobs only", async () => {
  const links = [
    await linked(MOCK_STEAM_IDS.publicLibrary),
    await linked(MOCK_STEAM_IDS.emptyLibrary),
    await linked(MOCK_STEAM_IDS.privateLibrary),
  ].sort();
  const jobs = createInternalService(env, { ...app, caller: "core-jobs" });
  const first = await jobs.reconcileLinks(call(), { limit: 2 });
  expect(first).toEqual({
    ok: true,
    data: { linkIds: links.slice(0, 2), endedLinkIds: [], nextCursor: links[1] },
  });
  expect(await jobs.reconcileLinks(call(), { limit: 2, cursor: links[1] })).toEqual({
    ok: true,
    data: { linkIds: links.slice(2), endedLinkIds: [], nextCursor: null },
  });
  expect(await jobs.reconcileLinks(call(), { limit: 2, cursor: "no" })).toMatchObject(
    code("INVALID_ARGUMENT"),
  );
  expect(await service.reconcileLinks(call(), { limit: 2 })).toMatchObject(
    code("INVALID_ARGUMENT"),
  );
});

test("health checks that this is the database of the caller's environment", async () => {
  const props = { caller: "stats-web", environment: "test" } as const;
  expect(await createPublicService(env, props).health(call())).toEqual({
    ok: true,
    data: { status: "ok" },
  });
  const other = createPublicService(
    { ...env, ENVIRONMENT: "development" },
    {
      ...props,
      environment: "development",
    },
  );
  expect(await other.health(call())).toMatchObject(code("UNAVAILABLE"));
});

test("reads stuck behind a lock end at their deadline and give their connections back", async () => {
  const linkIds = [await linked(MOCK_STEAM_IDS.publicLibrary)];
  const stats = createPublicService(env, { caller: "stats-web", environment: "test" });
  await withDb(database.migratorUrl, (db) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`lock table platform_account in access exclusive mode`);
      const started = Date.now();
      // PgBouncer has two connections for them, and `health` needs one too.
      const answers = await Promise.all(
        [1, 2, 3].map(() => service.getUserGamingSummary(call(500), { linkIds })),
      );
      for (const answer of answers) expect(answer).toMatchObject(code("UNAVAILABLE"));
      expect(await stats.health(call())).toMatchObject({ ok: true });
      expect(Date.now() - started).toBeLessThan(5_000);
    }),
  );
});

describe("the library", () => {
  const library = async (linkId: string) => {
    const answer = await service.getSteamLibrary(call(), { linkId, sort: "playtime", limit: 100 });
    if (!answer.ok) throw new Error(answer.error.code);
    return answer.data;
  };
  const summary = async (linkId: string) => {
    const answer = await service.getUserGamingSummary(call(), { linkIds: [newId(), linkId] });
    return answer.ok ? answer.data.accounts[0] : undefined;
  };
  const changeSync = (change: Partial<typeof accountSync.$inferInsert>) =>
    inDb((db) => db.update(accountSync).set(change).where(eq(accountSync.scope, "library")));
  /** Runs the Cron as if the next sync were due, on a manual refresh or not. */
  const syncNow = async (priorityTier = 0) => {
    await changeSync({ nextSyncAt: new Date(0), priorityTier });
    providers.requests.length = 0;
    await runCron(env);
  };
  const preferences =
    (linkId: string) => (linkRevision: number, paused: boolean, syncLibrary: boolean) =>
      service.updateLinkPreferences(call(), {
        linkId,
        linkRevision,
        publicProfile: false,
        syncLibrary,
        paused,
      });
  const syncs = () => inDb((db) => db.select().from(accountSync));
  const nextSyncs = async () => (await syncs()).map((sync) => sync.nextSyncAt);
  /** The mock chooses its scenario by SteamID, so a new one is Steam changing its answer. */
  const steamNowAnswersLike = (providerAccountId: string) =>
    inDb((db) => db.update(platformAccount).set({ providerAccountId }));

  test("is stored by the Cron and matched with IGDB", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    expect(await library(linkId)).toMatchObject({ items: [], sync: { status: "queued" } });
    expect(await summary(linkId)).toMatchObject({ steam: null });
    await inDb((db) => db.update(platformAccount).set({ displayName: "Old name" }));
    await inDb((db) =>
      db.insert(gameExternalId).values([
        { provider: "steam", externalId: MOCK_STEAM_APPS.ambiguous },
        { provider: "steam", externalId: "42" },
      ]),
    );
    providers.requests.length = 0;
    await runCron(env);
    // Twitch is asked for a token only when an earlier run left none.
    expect(providers.requests.filter((name) => name !== "token")).toEqual([
      "GetPlayerSummaries",
      "GetOwnedGames",
      "external_games",
    ]);

    const { items, sync } = await library(linkId);
    expect(items).toEqual([
      {
        appId: 570,
        name: "Dota 2",
        igdbId: 2963,
        playtimeMinutes: 1200,
        playtime2wMinutes: 90,
        lastPlayedAt: "2025-12-24T00:00:00.000Z",
        achievements: null,
      },
      expect.objectContaining({ appId: 730, igdbId: 1372, playtimeMinutes: 0, lastPlayedAt: null }),
    ]);
    expect(sync.status).toBe("ok");
    expect(await summary(linkId)).toMatchObject({
      linkId,
      displayName: "Mock Player 1",
      publicPath: null,
      steam: { gameCount: 2, totalPlaytimeMinutes: 1200 },
    });
    const statuses = await inDb((db) =>
      db
        .select({ id: gameExternalId.externalId, status: gameExternalId.igdbStatus })
        .from(gameExternalId)
        .orderBy(gameExternalId.externalId),
    );
    expect(statuses).toEqual([
      { id: MOCK_STEAM_APPS.ambiguous, status: "ambiguous" },
      { id: "42", status: "miss" },
      { id: "570", status: "matched" },
      { id: "730", status: "matched" },
    ]);
    const [account] = await inDb((db) => db.select().from(platformAccount));
    expect(account?.rev).toBe(2);

    // Nothing is due any more.
    providers.requests.length = 0;
    await runCron(env);
    expect(providers.requests).toEqual([]);
  });

  test("is written only where Steam's answer differs", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const { items } = await library(linkId);
    /** Every write and every row lock changes these. */
    const rowVersions = async () => {
      const { rows } = await inDb((db) =>
        db.execute<{ id: string; version: string }>(sql`
          select 'owned ' || external_id as id, concat_ws(' ', ctid, xmin, xmax) as version
          from game_ownership
          union all
          select 'game ' || external_id, concat_ws(' ', ctid, xmin, xmax) from game_external_id`),
      );
      return new Map(rows.map(({ id, version }) => [id, version]));
    };
    /** The rows that the next sync writes. It must bring the library back to Steam's answer. */
    const writtenBySync = async (priorityTier?: number) => {
      const before = await rowVersions();
      await syncNow(priorityTier);
      const after = await rowVersions();
      expect((await library(linkId)).items).toEqual(items);
      return [...after.keys()].filter((id) => after.get(id) !== before.get(id));
    };
    const change = (values: Partial<typeof gameOwnership.$inferInsert>) =>
      inDb((db) => db.update(gameOwnership).set(values).where(eq(gameOwnership.externalId, "570")));

    expect(await writtenBySync(1)).toEqual([]);
    expect(providers.requests).toContain("GetRecentlyPlayedGames");
    expect(await writtenBySync()).toEqual([]);
    expect(providers.requests).toContain("GetOwnedGames");

    for (const stale of [
      { playtimeMinutes: 1 },
      { playtime2wMinutes: 1 },
      { lastPlayedAt: new Date(0) },
      { lastPlayedAt: null },
      { removedAt: new Date() },
    ]) {
      await change(stale);
      expect(await writtenBySync(), JSON.stringify(stale)).toEqual(["owned 570"]);
    }
    await inDb((db) =>
      db
        .update(gameExternalId)
        .set({ providerName: "Old name" })
        .where(eq(gameExternalId.externalId, "570")),
    );
    expect(await writtenBySync()).toEqual(["game 570"]);
  });

  test("is polled lightly between full syncs, and only a full one removes games", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const [account] = await inDb((db) => db.select().from(platformAccount));
    if (!account) throw new Error("No account.");
    await inDb((db) => db.insert(gameExternalId).values({ provider: "steam", externalId: "99" }));
    await inDb((db) =>
      db.insert(gameOwnership).values({
        platformAccountId: account.id,
        provider: "steam",
        externalId: "99",
        syncedAt: new Date(0),
      }),
    );
    await syncNow(1);
    expect(providers.requests).toContain("GetRecentlyPlayedGames");
    expect(providers.requests).not.toContain("GetOwnedGames");
    expect((await library(linkId)).items).toHaveLength(3);

    await syncNow();
    expect((await library(linkId)).items.map((item) => item.appId)).toEqual([570, 730]);

    await changeSync({ cursor: { lastFullSyncAt: new Date(0).toISOString() } });
    await syncNow(1);
    expect(providers.requests).toContain("GetOwnedGames");
  });

  test("reads as empty only when two full readings in a row say so", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const before = await library(linkId);
    const readAs = async (steamId: string) => {
      await steamNowAnswersLike(steamId);
      await syncNow(1);
      expect(providers.requests).toContain("GetOwnedGames");
    };

    await changeSync({ cursor: { lastFullSyncAt: new Date(0).toISOString() } });
    await readAs(MOCK_STEAM_IDS.emptyLibrary);
    expect((await library(linkId)).items).toEqual(before.items);
    const [sync] = await inDb((db) =>
      db.select().from(accountSync).where(eq(accountSync.scope, "library")),
    );
    // Not counted as the weekly full reading, and read again soon.
    expect(sync?.cursor).toEqual({
      lastFullSyncAt: new Date(0).toISOString(),
      emptyFullReadings: 1,
    });
    expect(sync?.nextSyncAt?.getTime()).toBeLessThan(Date.now() + 60 * 60_000);

    // A reading with games, or a private one, starts the count again.
    await readAs(MOCK_STEAM_IDS.publicLibrary);
    await changeSync({ cursor: {} });
    await readAs(MOCK_STEAM_IDS.emptyLibrary);
    await readAs(MOCK_STEAM_IDS.privateLibrary);
    await readAs(MOCK_STEAM_IDS.emptyLibrary);
    const live = () => inDb((db) => db.$count(gameOwnership, isNull(gameOwnership.removedAt)));
    expect(await live()).toBe(2);

    await readAs(MOCK_STEAM_IDS.emptyLibrary);
    expect(await live()).toBe(0);
    expect(await library(linkId)).toMatchObject({ items: [], sync: { status: "ok" } });
  });

  test("hidden playtime stays visible on light sync and does not overwrite known playtime", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const before = await library(linkId);
    providers.requests.length = 0;
    await steamNowAnswersLike(MOCK_STEAM_IDS.hiddenPlaytime);
    await syncNow(1);
    expect(providers.requests).toEqual(
      expect.arrayContaining(["GetRecentlyPlayedGames", "GetOwnedGames"]),
    );
    expect(await library(linkId)).toMatchObject({
      items: before.items,
      sync: { status: "ok" },
    });
  });

  test("is hidden as soon as it is private, and deleted after seven days", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await steamNowAnswersLike(MOCK_STEAM_IDS.privateLibrary);
    await syncNow();
    expect(await library(linkId)).toMatchObject({
      items: [],
      nextCursor: null,
      sync: { status: "provider_private" },
    });
    expect(await summary(linkId)).toMatchObject({
      steam: null,
      sync: { status: "provider_private" },
    });
    expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);

    const day = 24 * 60 * 60_000;
    const [first] = await inDb((db) =>
      db.select().from(accountSync).where(eq(accountSync.scope, "library")),
    );
    expect(first?.privateSince?.getTime()).toBeGreaterThan(Date.now() - 60_000);
    await changeSync({ privateSince: new Date(Date.now() - 6 * day) });
    await syncNow(1);
    expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);
    // Before the eighth day only a reading can delete it.
    await changeSync({ privateSince: new Date(Date.now() - 7.5 * day) });
    await syncNow(1);
    expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
    expect(await inDb((db) => db.$count(accountSync, sql`private_since is not null`))).toBe(0);

    // Public again: listed in full, and a new private period starts from zero.
    await steamNowAnswersLike(MOCK_STEAM_IDS.publicLibrary);
    await syncNow(1);
    expect((await library(linkId)).items).toHaveLength(2);
    expect(await inDb((db) => db.$count(accountSync, sql`private_since is not null`))).toBe(0);
  });

  test("is read again within minutes when it turns private, and once a day when it stays so", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const { items } = await library(linkId);
    const minutesToNextReading = async () => {
      const [sync] = await inDb((db) =>
        db.select().from(accountSync).where(eq(accountSync.scope, "library")),
      );
      return ((sync?.nextSyncAt?.getTime() ?? 0) - Date.now()) / 60_000;
    };
    // Steam in trouble answers for a public library as it does for a private one.
    await steamNowAnswersLike(MOCK_STEAM_IDS.privateLibrary);
    await syncNow(1);
    expect(await minutesToNextReading()).toBeLessThan(20);
    await steamNowAnswersLike(MOCK_STEAM_IDS.publicLibrary);
    await syncNow(1);
    expect((await library(linkId)).items).toEqual(items);

    await steamNowAnswersLike(MOCK_STEAM_IDS.privateLibrary);
    for (let reading = 1; reading <= 8; reading += 1) await syncNow(1);
    expect(await minutesToNextReading()).toBeGreaterThan(23 * 60);
  });

  test("a manual refresh does not double the wait between automatic readings of a private one", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await steamNowAnswersLike(MOCK_STEAM_IDS.privateLibrary);
    await syncNow(1);
    const librarySync = async () => (await syncs()).find((sync) => sync.scope === "library");
    expect((await librarySync())?.cursor).toEqual({ privateReadings: 1 });

    expect(await service.requestRefresh(call(), { linkId })).toMatchObject({ ok: true });
    providers.requests.length = 0;
    await runCron(env);
    expect(providers.requests).toEqual(["GetOwnedGames"]);
    expect((await librarySync())?.cursor).toEqual({ privateReadings: 1 });

    // Half an hour follows the second automatic reading, as it does without the refresh.
    await syncNow(1);
    const next = (await librarySync())?.nextSyncAt?.getTime();
    expect(next).toBeLessThan(Date.now() + 35 * 60_000);
  });

  describe("last read as private, without a new reading", () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000);
    const privateSince = async () => {
      const [sync] = await inDb((db) =>
        db.select().from(accountSync).where(eq(accountSync.scope, "library")),
      );
      return sync?.privateSince ?? null;
    };
    const privateLibrary = async () => {
      const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
      await runCron(env);
      await steamNowAnswersLike(MOCK_STEAM_IDS.privateLibrary);
      await syncNow();
      return linkId;
    };

    test.each([{ paused: true }, { syncLibrary: false }])(
      "is deleted after seven days with %o",
      async (change) => {
        await privateLibrary();
        await inDb((db) => db.update(platformAccount).set(change));
        await changeSync({ privateSince: daysAgo(6) });
        await syncNow();
        expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);
        await changeSync({ privateSince: daysAgo(7.5) });
        await syncNow();
        expect(providers.requests).toEqual([]);
        expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
        expect(await privateSince()).toBeNull();
      },
    );

    test("keeps counting its private days when it is paused and resumed", async () => {
      const update = preferences(await privateLibrary());
      const since = daysAgo(6);
      await changeSync({ privateSince: since });
      await update(1, true, true);
      expect(await privateSince()).toEqual(since);
      await update(2, false, true);
      expect(await privateSince()).toEqual(since);
      await update(3, false, false);
      await update(4, false, true);
      expect(await privateSince()).toEqual(since);

      // Neither does a private reading start the count again.
      await syncNow();
      expect(providers.requests).toContain("GetOwnedGames");
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);
      expect(await privateSince()).toEqual(since);
    });

    test("is deleted a day later when Steam keeps failing for an active account", async () => {
      await privateLibrary();
      await steamNowAnswersLike(MOCK_STEAM_IDS.serverError);
      await changeSync({ privateSince: daysAgo(7.5) });
      await syncNow();
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);
      await changeSync({ privateSince: daysAgo(8.1) });
      await syncNow();
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
      expect(await privateSince()).toBeNull();
    });

    test("is deleted after seven days while ingestion is paused for everyone", async () => {
      await privateLibrary();
      await changeSync({ privateSince: daysAgo(6) });
      const paused = { ...env, INGEST_MODE: "paused" } as const;
      await runCron(paused);
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);
      await changeSync({ privateSince: daysAgo(7.5) });
      await runCron(paused);
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
    });
  });

  test("a write that times out backs off, and every other account is still synced", async () => {
    // Claimed in this order: a slow database is no outage of Steam, so the others are still asked.
    const { publicLibrary, privateLibrary, emptyLibrary } = MOCK_STEAM_IDS;
    const steamIds = [publicLibrary, privateLibrary, emptyLibrary];
    await inDb(async (db) => {
      const accounts = steamIds.map((providerAccountId) => ({
        id: newId(),
        provider: "steam" as const,
        providerAccountId,
        displayName: "Player",
        linkId: newId(),
        linkedAt: new Date(),
      }));
      await db.insert(platformAccount).values(accounts);
      await db.insert(accountSync).values(
        accounts.map(({ id }, index) => ({
          platformAccountId: id,
          scope: "library" as const,
          nextSyncAt: new Date(index),
        })),
      );
      await db.insert(gameExternalId).values({ provider: "steam", externalId: "570" });
    });
    await inDb((db) =>
      db.transaction(async (tx) => {
        // Only the public library needs this row.
        await tx.select().from(gameExternalId).for("update");
        await runCron(env);
      }),
    );
    const syncs = await inDb((db) =>
      db
        .select({
          steamId: platformAccount.providerAccountId,
          state: accountSync.sourceState,
          failures: accountSync.failures,
          code: accountSync.lastErrorCode,
          leaseId: accountSync.leaseId,
        })
        .from(accountSync)
        .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId)),
    );
    const syncOf = (steamId: string) => syncs.find((sync) => sync.steamId === steamId);
    expect(syncOf(publicLibrary)).toMatchObject({
      failures: 1,
      code: "ETIMEDOUT",
      leaseId: null,
    });
    expect(syncOf(privateLibrary)).toMatchObject({ state: "private", failures: 0 });
    expect(syncOf(emptyLibrary)).toMatchObject({ state: "visible", failures: 0 });
  }, 30_000);

  test("a failed sync backs off and says so, without stopping the others", async () => {
    const failing = await linked(MOCK_STEAM_IDS.malformedJson);
    const working = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    expect(await library(failing)).toMatchObject({ items: [], sync: { status: "failed" } });
    expect(await library(working)).toMatchObject({ sync: { status: "ok" } });
    const [sync] = await inDb((db) =>
      db
        .select()
        .from(accountSync)
        .where(and(eq(accountSync.failures, 1), eq(accountSync.scope, "library"))),
    );
    expect(sync).toMatchObject({ lastErrorCode: "BAD_RESPONSE", leaseId: null });
    expect(sync?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
  });

  describe("of several accounts due in one run", () => {
    /** Links them all, and makes only `scope` due, in this order. */
    const due = async (steamIds: string[], scope: "library" | "achievements" = "library") => {
      for (const steamId of steamIds) await linked(steamId);
      await inDb(async (db) => {
        if (scope === "achievements") {
          await db.update(platformAccount).set({ syncAchievements: true });
          const accounts = await db.select({ id: platformAccount.id }).from(platformAccount);
          await db
            .insert(accountSync)
            .values(accounts.map(({ id }) => ({ platformAccountId: id, scope })));
          await db
            .insert(gameExternalId)
            .values({ provider: "steam", externalId: MOCK_STEAM_APPS.matched });
          await db.insert(gameOwnership).values(
            accounts.map(({ id }) => ({
              platformAccountId: id,
              provider: "steam" as const,
              externalId: MOCK_STEAM_APPS.matched,
              playtimeMinutes: 5,
              syncedAt: new Date(),
            })),
          );
        }
        await db.update(accountSync).set({ nextSyncAt: null });
        for (const [index, steamId] of steamIds.entries()) {
          await db
            .update(accountSync)
            // Whatever a run must leave alone: a wait that had grown, and days spent private.
            .set({ nextSyncAt: new Date(index), failures: 3, privateSince: new Date(1e12) })
            .where(
              and(
                eq(accountSync.scope, scope),
                sql`platform_account_id = (select id from platform_account where provider_account_id = ${steamId})`,
              ),
            );
        }
      });
      providers.requests.length = 0;
    };
    const syncOf = async (steamId: string, scope: "library" | "achievements" = "library") => {
      const [row] = await inDb((db) =>
        db
          .select({ sync: accountSync })
          .from(accountSync)
          .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
          .where(and(eq(platformAccount.providerAccountId, steamId), eq(accountSync.scope, scope))),
      );
      return row?.sync;
    };
    const { publicLibrary, emptyLibrary, privateLibrary } = MOCK_STEAM_IDS;

    test.each([
      { answer: "RATE_LIMITED", first: MOCK_STEAM_IDS.rateLimited, scope: "library" as const },
      { answer: "SERVER_ERROR", first: MOCK_STEAM_IDS.serverError, scope: "library" as const },
      { answer: "RATE_LIMITED", first: MOCK_STEAM_IDS.rateLimited, scope: "achievements" as const },
    ])(
      "$answer for the first of the $scope syncs leaves the others due and untouched",
      async ({ answer, first, scope }) => {
        const others = [publicLibrary, emptyLibrary];
        await due([first, ...others], scope);
        const before = await Promise.all(others.map((steamId) => syncOf(steamId, scope)));
        expect(before).toMatchObject([
          { failures: 3, leaseId: null, leaseUntil: null },
          { failures: 3, leaseId: null, leaseUntil: null },
        ]);
        await runCron(env);
        const asked = scope === "library" ? "GetOwnedGames" : "GetTopAchievementsForGames";
        expect(providers.requests.filter((name) => name.startsWith("Get"))).toEqual([asked]);
        expect(await syncOf(first, scope)).toMatchObject({
          failures: 4,
          lastErrorCode: answer,
          leaseId: null,
        });
        expect(await Promise.all(others.map((steamId) => syncOf(steamId, scope)))).toEqual(before);

        // Steam is back: the next run takes them at once.
        await runCron(env);
        for (const steamId of others) {
          expect(await syncOf(steamId, scope)).toMatchObject({ failures: 0, leaseId: null });
        }
      },
    );

    test("an outage that starts later stops the groups after it, and achievements", async () => {
      const { serverError, hiddenPlaytime, achievementsPrivate, achievementsEmpty } =
        MOCK_STEAM_IDS;
      const { achievementsOversized } = MOCK_STEAM_IDS;
      const asked = [
        publicLibrary,
        serverError,
        emptyLibrary,
        hiddenPlaytime,
        achievementsPrivate,
        achievementsEmpty,
      ];
      await due([...asked, achievementsOversized]);
      const before = await syncOf(achievementsOversized);
      await inDb(async (db) => {
        await db.update(platformAccount).set({ syncAchievements: true });
        const [account] = await db.select().from(platformAccount);
        if (!account) throw new Error("No account.");
        await db.insert(accountSync).values({
          platformAccountId: account.id,
          scope: "achievements",
          nextSyncAt: new Date(0),
        });
      });
      await runCron(env);
      const calls = providers.requests.filter((name) => name.startsWith("Get"));
      expect(calls).toEqual(asked.map(() => "GetOwnedGames"));
      expect(await syncOf(achievementsEmpty)).toMatchObject({
        sourceState: "visible",
        failures: 0,
      });
      expect(await syncOf(achievementsOversized)).toEqual(before);
    });

    test.each([
      { status: 429, calls: ["GetPlayerSummaries"], failures: 3 },
      { status: 503, calls: ["GetPlayerSummaries", "GetOwnedGames", "GetOwnedGames"], failures: 0 },
    ])("a $status for the names makes the calls $calls", async ({ status, calls, failures }) => {
      await due([publicLibrary, emptyLibrary]);
      await inDb((db) =>
        db
          .update(accountSync)
          .set({ nextSyncAt: new Date(0) })
          .where(eq(accountSync.scope, "profile")),
      );
      providers.nextAnswer.set("GetPlayerSummaries", new Response(null, { status }));
      await runCron(env);
      expect(providers.requests.filter((name) => name.startsWith("Get"))).toEqual(calls);
      for (const steamId of [publicLibrary, emptyLibrary]) {
        expect(await syncOf(steamId)).toMatchObject({ failures, leaseId: null });
      }
    });

    test("a timeout leaves the others alone, also one that another run has taken over", async () => {
      await due([publicLibrary, emptyLibrary, privateLibrary]);
      const before = await syncOf(emptyLibrary);
      const taken = { leaseId: "another-run", leaseUntil: new Date(Date.now() + 300_000) };
      const clock = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(clock.signal);
      providers.during.set("GetOwnedGames", async () => {
        await inDb((db) =>
          db
            .update(accountSync)
            .set(taken)
            .where(
              sql`scope = 'library' and platform_account_id = (select id from platform_account where provider_account_id = ${privateLibrary})`,
            ),
        );
        clock.abort();
      });
      try {
        await runCron(env);
      } finally {
        timeout.mockRestore();
      }
      expect(await syncOf(publicLibrary)).toMatchObject({ failures: 4, lastErrorCode: "TIMEOUT" });
      expect(await syncOf(emptyLibrary)).toEqual(before);
      expect(await syncOf(privateLibrary)).toMatchObject({ failures: 3, ...taken });
    });

    test.each([
      { code: "UNAUTHORIZED", answer: () => new Response(null, { status: 403 }) },
      { code: "TOO_LARGE", answer: () => new Response("x".repeat(16 * 1024 * 1024 + 1)) },
    ])("$code for the first alone stops nobody else", async ({ code: lastErrorCode, answer }) => {
      await due([publicLibrary, emptyLibrary]);
      providers.nextAnswer.set("GetOwnedGames", answer());
      await runCron(env);
      expect(await syncOf(publicLibrary)).toMatchObject({ failures: 4, lastErrorCode });
      expect(await syncOf(emptyLibrary)).toMatchObject({ sourceState: "visible", failures: 0 });
    });

    test("a write the database refuses does not stop the rest of its group", async () => {
      await due([emptyLibrary, publicLibrary, privateLibrary]);
      const asOwner = (statement: string) =>
        withDb(database.migratorUrl, (db) => db.execute(sql.raw(statement)));
      await asOwner(
        "alter table game_external_id add constraint refuse_570 check (external_id <> '570')",
      );
      try {
        await runCron(env);
      } finally {
        await asOwner("alter table game_external_id drop constraint refuse_570");
      }
      expect(await syncOf(publicLibrary)).toMatchObject({ failures: 4, lastErrorCode: "23514" });
      expect(await syncOf(privateLibrary)).toMatchObject({ sourceState: "private", failures: 0 });
    });

    test.each([privateLibrary, MOCK_STEAM_IDS.malformedJson])(
      "what is wrong with the first alone (%s) stops nobody else",
      async (first) => {
        await due([first, publicLibrary, emptyLibrary]);
        await runCron(env);
        expect(providers.requests.filter((name) => name === "GetOwnedGames")).toHaveLength(3);
        for (const steamId of [publicLibrary, emptyLibrary]) {
          expect(await syncOf(steamId)).toMatchObject({ sourceState: "visible", failures: 0 });
        }
      },
    );
  });

  test("a paused or opted-out account is not synced", async () => {
    await linked(MOCK_STEAM_IDS.publicLibrary);
    for (const change of [{ paused: true }, { paused: false, syncLibrary: false }]) {
      await inDb((db) => db.update(platformAccount).set(change));
      await syncNow();
      expect(providers.requests).toEqual([]);
    }
  });

  test.each([
    { paused: true, syncLibrary: true },
    { paused: false, syncLibrary: false },
  ])(
    "leaves the queue with %o, and comes back a day after its last sync",
    async ({ paused, syncLibrary }) => {
      const update = preferences(await linked(MOCK_STEAM_IDS.publicLibrary));
      await update(1, paused, syncLibrary);
      expect(await nextSyncs()).toEqual([null, null]);
      // Never synced, so there is nothing to wait for.
      await update(2, false, true);
      providers.requests.length = 0;
      await runCron(env);
      expect(providers.requests).toContain("GetOwnedGames");

      const planned = await nextSyncs();
      await update(3, false, true);
      expect(await nextSyncs()).toEqual(planned);

      await update(4, paused, syncLibrary);
      expect(await nextSyncs()).toEqual([null, null]);
      await update(5, false, true);
      const day = 24 * 60 * 60_000;
      const synced = await syncs();
      expect(synced).toHaveLength(2);
      for (const { nextSyncAt, lastSuccessAt } of synced) {
        expect(nextSyncAt).toEqual(new Date((lastSuccessAt?.getTime() ?? 0) + day));
      }
    },
  );

  test.each([
    ["library", "failed", MOCK_STEAM_IDS.serverError, { failures: 1, sourceState: "unknown" }],
    [
      "library",
      "was private",
      MOCK_STEAM_IDS.privateLibrary,
      { failures: 0, sourceState: "private" },
    ],
    // The mock has no such account, so its answer lists nobody.
    ["profile", "found nobody", "76561190000000099", { failures: 0, sourceState: "not_found" }],
  ] as const)(
    "waits a day after a resume when its last %s sync %s, however old its last success",
    async (scope, _name, steamId, state) => {
      const update = preferences(await linked(MOCK_STEAM_IDS.publicLibrary));
      await steamNowAnswersLike(steamId);
      await runCron(env);
      const ofScope = eq(accountSync.scope, scope);
      const [sync] = await inDb((db) => db.select().from(accountSync).where(ofScope));
      expect(sync).toMatchObject({ ...state, lastSuccessAt: null });

      const day = 24 * 60 * 60_000;
      for (const [index, lastSuccessAt] of [null, new Date(0)].entries()) {
        await inDb((db) => db.update(accountSync).set({ lastSuccessAt }).where(ofScope));
        await update(2 * index + 1, true, true);
        expect(await nextSyncs()).toEqual([null, null]);
        const resumedAt = Date.now();
        await update(2 * index + 2, false, true);
        for (const next of await nextSyncs()) {
          expect(next?.getTime()).toBeGreaterThan(resumedAt + day - 60_000);
          expect(next?.getTime()).toBeLessThan(resumedAt + day + 60_000);
        }
        providers.requests.length = 0;
        await runCron(env);
        expect(providers.requests).toEqual([]);
      }
    },
  );

  test("stays out of the queue when a sync or a refresh meets the pause", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    const update = preferences(linkId);
    providers.during.set("GetOwnedGames", async () => {
      await update(1, true, true);
    });
    await runCron(env);
    expect(await nextSyncs()).toEqual([null, null]);
    expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);

    await update(2, false, true);
    const isBlocked = async () => {
      const { rows } = await inDb((db) =>
        db.execute(sql`
          select from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`),
      );
      return rows.length > 0;
    };
    const refreshed = await inDb((db) =>
      db.transaction(async (tx) => {
        await tx.update(platformAccount).set({ paused: true });
        await tx.update(accountSync).set({ nextSyncAt: null });
        const refresh = service.requestRefresh(call(), { linkId });
        await expect.poll(isBlocked).toBe(true);
        // Not awaited here: it needs the commit that follows.
        return { refresh };
      }),
    );
    expect(await refreshed.refresh).toMatchObject(code("NOT_FOUND"));
    expect(await nextSyncs()).toEqual([null, null]);
  });

  test("an unlink during a sync leaves nothing behind", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    providers.during.set("GetOwnedGames", async () => {
      expect(await service.unlinkAccount(call(), { linkId })).toEqual({
        ok: true,
        data: { removed: true },
      });
    });
    await runCron(env);
    expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
    expect(await inDb((db) => db.$count(accountSync))).toBe(0);
    expect(await service.getSteamLibrary(call(), { linkId, sort: "name", limit: 1 })).toMatchObject(
      code("NOT_FOUND"),
    );
  });

  test("two overlapping runs do not sync an account twice", async () => {
    await linked(MOCK_STEAM_IDS.publicLibrary);
    providers.requests.length = 0;
    await Promise.all([runCron(env), runCron(env)]);
    expect(providers.requests.filter((name) => name === "GetOwnedGames")).toHaveLength(1);
  });

  test("a refresh is queued once in fifteen minutes", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const refresh = () => service.requestRefresh(call(), { linkId });

    await changeSync({ leaseId: newId(), leaseUntil: new Date(Date.now() + 60_000) });
    expect(await refresh()).toMatchObject({ ok: true, data: { status: "running" } });
    await changeSync({ leaseId: null, leaseUntil: null });

    const answers = await Promise.all([refresh(), refresh()]);
    expect(answers.filter((answer) => answer.ok)).toMatchObject([{ data: { status: "queued" } }]);
    const refused = answers.find((answer) => !answer.ok);
    expect(refused).toMatchObject(code("COOLDOWN"));
    const seconds = refused?.ok === false ? refused.error.retryAfterSeconds : 0;
    expect(seconds).toBeGreaterThan(890);
    expect(seconds).toBeLessThanOrEqual(900);
    expect((await library(linkId)).sync.status).toBe("queued");

    providers.requests.length = 0;
    await runCron(env);
    expect(providers.requests).toEqual(["GetOwnedGames"]);
  });

  test("a refresh that fails is tried again in minutes, whatever failed before it, and in full", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await steamNowAnswersLike(MOCK_STEAM_IDS.serverError);
    await changeSync({ failures: 6 });

    expect(await service.requestRefresh(call(), { linkId })).toMatchObject({ ok: true });
    await runCron(env);
    const librarySync = (await syncs()).find((sync) => sync.scope === "library");
    expect(librarySync?.failures).toBe(1);
    expect(librarySync?.nextSyncAt?.getTime()).toBeLessThan(Date.now() + 6 * 60_000);

    // Not `syncNow`, which would set the tier that the retry must have kept.
    await changeSync({ nextSyncAt: new Date(0) });
    providers.requests.length = 0;
    await runCron(env);
    expect(providers.requests).toEqual(["GetOwnedGames"]);
  });

  test("pages in every order without a gap or a repeat, and filters", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const [account] = await inDb((db) => db.select().from(platformAccount));
    if (!account) throw new Error("No account.");
    // Ties in every sort key, a missing name and a wildcard.
    const names = ["Alpha", "alpha", "Élan", null, "100% Orange", "Zeta"];
    const extra = names.map((providerName, index) => ({ providerName, id: String(1000 + index) }));
    await inDb((db) =>
      db.insert(gameExternalId).values(
        extra.map(({ providerName, id }) => ({
          provider: "steam" as const,
          externalId: id,
          providerName,
        })),
      ),
    );
    await inDb((db) =>
      db.insert(gameOwnership).values(
        extra.map(({ id }, index) => ({
          platformAccountId: account.id,
          provider: "steam" as const,
          externalId: id,
          playtimeMinutes: index % 2,
          lastPlayedAt: index % 3 === 0 ? null : new Date(1.7e12 + (index % 2)),
          // Two are complete, one is half done, and three show nothing, each for its own reason.
          ...[
            { achievementsUnlocked: 0, achievementsTotal: 9 },
            { achievementsUnlocked: 5, achievementsTotal: 5 },
            { achievementsUnlocked: 70, achievementsTotal: 70 },
            { achievementsUnlocked: null, achievementsTotal: null },
            { achievementsUnlocked: 0, achievementsTotal: 0 },
            { achievementsUnlocked: 6, achievementsTotal: 12 },
          ][index],
          syncedAt: new Date(),
        })),
      ),
    );
    // Steam left out a name: the game shows its title's, but is found and sorted as its app.
    await inDb((db) =>
      db
        .update(gameExternalId)
        .set({ providerName: null })
        .where(eq(gameExternalId.externalId, "570")),
    );

    const read = async (query: Omit<Parameters<typeof service.getSteamLibrary>[1], "linkId">) => {
      const answer = await service.getSteamLibrary(call(), { linkId, ...query });
      if (!answer.ok) throw new Error(answer.error.code);
      return answer.data;
    };
    type Item = Awaited<ReturnType<typeof read>>["items"][number];
    const compare = <T extends string | number>(a: T, b: T) => (a < b ? -1 : Number(a > b));
    const nameKey = ({ appId, name }: Item) =>
      appId === 570 ? "steam app 570" : name.toLowerCase();
    const completion = ({ achievements }: Item) =>
      achievements ? achievements.unlocked / achievements.total : -1;
    const orders = {
      playtime: (a: Item, b: Item) => compare(b.playtimeMinutes, a.playtimeMinutes),
      // Never played comes last.
      recent: (a: Item, b: Item) => compare(b.lastPlayedAt ?? "", a.lastPlayedAt ?? ""),
      name: (a: Item, b: Item) => compare(nameKey(a), nameKey(b)),
      // By completion, not by number, and last without any.
      achievements: (a: Item, b: Item) => compare(completion(b), completion(a)),
    };
    const filters = [
      [{}, 8],
      [{ q: "a" }, 7],
      [{ minPlaytimeMinutes: 1 }, 4],
      [{ matchedOnly: true }, 2],
    ] as const;
    for (const sort of ["playtime", "recent", "name", "achievements"] as const) {
      for (const [filter, count] of filters) {
        const { items: whole } = await read({ sort, limit: 100, ...filter });
        expect(whole).toHaveLength(count);
        expect(whole).toEqual([...whole].sort(orders[sort]));
        const paged: Item[] = [];
        let cursor: string | undefined;
        do {
          const page = await read({ sort, limit: 1, ...filter, cursor });
          paged.push(...page.items);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(paged).toEqual(whole);
      }
    }
    const byCompletion = await read({ sort: "achievements", limit: 3 });
    expect(byCompletion.items.map((item) => item.achievements)).toEqual([
      { unlocked: 70, total: 70 },
      { unlocked: 5, total: 5 },
      { unlocked: 6, total: 12 },
    ]);

    const found = async (filter: { q?: string; matchedOnly?: boolean; min?: number }) =>
      (
        await read({
          sort: "name",
          limit: 100,
          q: filter.q,
          matchedOnly: filter.matchedOnly,
          minPlaytimeMinutes: filter.min,
        })
      ).items.map((item) => item.name);
    expect(await found({ q: "ALPHA" })).toEqual(["Alpha", "alpha"]);
    expect(await found({ q: "élan" })).toEqual(["Élan"]);
    expect(await found({ q: "%" })).toEqual(["100% Orange"]);
    expect(await found({ q: "app 570" })).toEqual(["Dota 2"]);
    expect(await found({ matchedOnly: true })).toEqual(["Counter-Strike 2", "Dota 2"]);
    expect(await found({ min: 2 })).toEqual(["Dota 2"]);
    expect(await found({ q: "\0", min: 3_000_000_000 })).toEqual([]);

    const { nextCursor } = await read({ sort: "name", limit: 1 });
    expect(
      await service.getSteamLibrary(call(), {
        linkId,
        sort: "playtime",
        limit: 1,
        cursor: nextCursor ?? "",
      }),
    ).toMatchObject(code("BAD_CURSOR"));
  });

  test("answers one game by its App ID, and nothing for one the account does not show", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const otherLinkId = await linked(MOCK_STEAM_IDS.emptyLibrary);
    await inDb(async (db) => {
      await db.insert(gameExternalId).values([
        { provider: "steam", externalId: "1000", providerName: "Unmatched" },
        { provider: "steam", externalId: "2000", providerName: "Somebody else's" },
      ]);
      const accounts = await db.select().from(platformAccount);
      const own = (owner: string, externalId: string) => ({
        platformAccountId: accounts.find((account) => account.linkId === owner)?.id ?? "",
        provider: "steam" as const,
        externalId,
        syncedAt: new Date(),
      });
      await db.insert(gameOwnership).values([own(linkId, "1000"), own(otherLinkId, "2000")]);
    });
    const read = async (appId: number, owner = linkId) => {
      const query = { linkId: owner, sort: "playtime" as const, limit: 1, appId };
      const answer = await service.getSteamLibrary(call(), query);
      if (!answer.ok) throw new Error(answer.error.code);
      // The library has more games than the page, but none of them is another page of this one.
      expect(answer.data.nextCursor).toBeNull();
      return answer.data.items;
    };

    expect(await read(570)).toMatchObject([{ appId: 570, igdbId: 2963, playtimeMinutes: 1200 }]);
    expect(await read(1000)).toMatchObject([{ appId: 1000, name: "Unmatched", igdbId: null }]);
    expect(await read(2000)).toEqual([]);
    expect(await read(2000, otherLinkId)).toMatchObject([{ appId: 2000 }]);

    expect(await read(730)).toHaveLength(1);
    await inDb((db) =>
      db
        .update(gameOwnership)
        .set({ removedAt: new Date() })
        .where(eq(gameOwnership.externalId, "730")),
    );
    expect(await read(730)).toEqual([]);

    await changeSync({ sourceState: "private", privateSince: new Date() });
    expect(await read(570)).toEqual([]);
  });
});

describe("achievements", () => {
  const QUESTION = "GetTopAchievementsForGames";
  const { matched, alsoMatched, noneUnlocked, zeroAchievements, unknown, omitted, failing } =
    MOCK_STEAM_APPS;
  const preferences = (
    linkId: string,
    linkRevision: number,
    change: { syncAchievements?: boolean; paused?: boolean; syncLibrary?: boolean } = {},
  ) =>
    service.updateLinkPreferences(call(), {
      linkId,
      linkRevision,
      publicProfile: false,
      syncLibrary: true,
      paused: false,
      ...change,
    });
  const on = { syncAchievements: true };
  const off = { syncAchievements: false };
  const questions = () => providers.requests.filter((name) => name === QUESTION).length;
  /** What the Cron logged of achievements from line `from` on. */
  const synced = (from: number) =>
    logged
      .slice(from)
      .filter((line) => /(?=.*"steam_sync_completed").*"scope":"achievements"/.test(line));
  const syncOf = async (scope: "library" | "achievements") =>
    (await inDb((db) => db.select().from(accountSync).where(eq(accountSync.scope, scope))))[0];
  const change = (externalId: string, values: Partial<typeof gameOwnership.$inferInsert>) =>
    inDb((db) =>
      db.update(gameOwnership).set(values).where(eq(gameOwnership.externalId, externalId)),
    );
  /** Unlocked, total, and whether it was counted. */
  const counts = async () => {
    const rows = await inDb((db) => db.select().from(gameOwnership));
    return Object.fromEntries(
      rows.map((row) => [
        row.externalId,
        [row.achievementsUnlocked, row.achievementsTotal, row.achievementsCheckedAt !== null],
      ]),
    );
  };
  const NOTHING = [null, null, false];
  /** Games the library already has, each played for five minutes. */
  const own = (externalIds: string[]) =>
    inDb(async (db) => {
      const [account] = await db.select().from(platformAccount);
      if (!account) throw new Error("No account.");
      await db
        .insert(gameExternalId)
        .values(externalIds.map((externalId) => ({ provider: "steam" as const, externalId })))
        .onConflictDoNothing();
      await db.insert(gameOwnership).values(
        externalIds.map((externalId) => ({
          platformAccountId: account.id,
          provider: "steam" as const,
          externalId,
          playtimeMinutes: 5,
          syncedAt: new Date(),
        })),
      );
    });
  const runWith = async (scope: "library" | "achievements") => {
    await inDb((db) =>
      db
        .update(accountSync)
        .set({ nextSyncAt: new Date(0), priorityTier: 1 })
        .where(eq(accountSync.scope, scope)),
    );
    await runCron(env);
  };

  test("are asked for only with their own consent, and not while the account is paused", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await preferences(linkId, 1);
    await runWith("library");
    expect(await syncOf("achievements")).toBeUndefined();
    await preferences(linkId, 2, { ...on, paused: true });
    await runCron(env);
    // Even a row that is due by mistake is not read.
    await runWith("achievements");
    expect(questions()).toBe(0);

    await preferences(linkId, 3, on);
    const from = logged.length;
    await runCron(env);
    expect(questions()).toBe(1);
    expect((await counts())[matched]).toEqual([12, 50, true]);
    expect(synced(from)).toEqual([expect.stringContaining('"outcome":"ok","count":1')]);
  });

  test("stay as they are when MyTuums does not mention them", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await preferences(linkId, 1, on);
    await runCron(env);
    const before = [await counts(), await syncOf("achievements")];
    await preferences(linkId, 2);
    expect([await counts(), await syncOf("achievements")]).toEqual(before);
    const [account] = await inDb((db) => db.select().from(platformAccount));
    expect(account?.syncAchievements).toBe(true);

    // Neither does an older MyTuums end them by a pause: the next library sync goes on.
    await preferences(linkId, 3, { paused: true });
    await preferences(linkId, 4);
    await change(matched, { playtimeMinutes: 1 });
    await runWith("library");
    expect(questions()).toBe(2);
  });

  test("are not asked for again until a game is played, when it has none or Steam knows none", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await own([noneUnlocked, zeroAchievements, unknown]);
    await preferences(linkId, 1, on);
    await runCron(env);
    const counted = {
      [matched]: [12, 50, true],
      // Never played, so never asked about.
      [alsoMatched]: NOTHING,
      [noneUnlocked]: [0, 80, true],
      [zeroAchievements]: [null, null, true],
      [unknown]: [null, null, true],
    };
    expect(await counts()).toEqual(counted);
    expect(questions()).toBe(1);
    expect((await syncOf("achievements"))?.nextSyncAt).toBeNull();

    // Not even a month later, and a library sync that finds nothing new asks nothing.
    const monthAgo = { achievementsCheckedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) };
    await change(zeroAchievements, monthAgo);
    await change(unknown, monthAgo);
    await runWith("library");
    expect(questions()).toBe(1);
    expect(await counts()).toEqual(counted);

    const page = await service.getSteamLibrary(call(), { linkId, sort: "achievements", limit: 9 });
    expect(page.ok && page.data.items.map((game) => [game.appId, game.achievements])).toEqual([
      [Number(matched), { unlocked: 12, total: 50 }],
      [Number(noneUnlocked), { unlocked: 0, total: 80 }],
      [Number(alsoMatched), null],
      [Number(unknown), null],
      [Number(zeroAchievements), null],
    ]);
    const summary = await service.getUserGamingSummary(call(), { linkIds: [linkId] });
    expect(summary).toMatchObject({
      data: { accounts: [{ steam: { achievementsUnlocked: 12 } }] },
    });
  });

  test("are counted again after a game is played, and after a month", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await preferences(linkId, 1, on);
    await runCron(env);
    await change(matched, { playtimeMinutes: 1 });
    await runWith("library");
    expect(questions()).toBe(2);
    await change(matched, { achievementsCheckedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) });
    await runWith("library");
    expect(questions()).toBe(3);
    await runWith("library");
    expect(questions()).toBe(3);
  });

  test("are asked for never-played games only when Steam hides all playtime", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.hiddenPlaytime);
    await preferences(linkId, 1, on);
    await runCron(env);
    expect(await counts()).toEqual({ [matched]: [12, 50, true], [alsoMatched]: [12, 50, true] });
  });

  test("are all erased when they are turned off, and an answer on its way is dropped", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await own([zeroAchievements]);
    await preferences(linkId, 1, on);
    await runCron(env);
    // Played since: it has numbers, but waits to be counted and has no date.
    await change(matched, { achievementsCheckedAt: null });
    await preferences(linkId, 2, off);
    const erased = { [matched]: NOTHING, [alsoMatched]: NOTHING, [zeroAchievements]: NOTHING };
    expect(await counts()).toEqual(erased);
    expect(await syncOf("achievements")).toMatchObject({
      sourceState: "unknown",
      nextSyncAt: null,
      lastSuccessAt: null,
    });

    await preferences(linkId, 3, on);
    providers.during.set(QUESTION, async () => {
      await preferences(linkId, 4, off);
    });
    await runCron(env);
    expect(questions()).toBe(2);
    expect(await counts()).toEqual(erased);
    const summary = await service.getUserGamingSummary(call(), { linkIds: [linkId] });
    expect(summary).toMatchObject({
      data: { accounts: [{ steam: { gameCount: 3, achievementsUnlocked: null } }] },
    });
  });

  test("do not start again when a paused account resumes with them off", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await preferences(linkId, 1, on);
    await runCron(env);
    await preferences(linkId, 2, off);
    // With what this MyTuums sends, and with what an older one does.
    for (const [index, sent] of [off, {}].entries()) {
      await preferences(linkId, 2 * index + 3, { ...sent, paused: true });
      await preferences(linkId, 2 * index + 4, sent);
      expect((await syncOf("achievements"))?.nextSyncAt).toBeNull();
      await runWith("library");
      await runWith("achievements");
      expect(questions()).toBe(1);
    }
  });

  test("are erased when Steam says that they are private, and asked for a day later at most", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.achievementsPrivate);
    await runCron(env);
    await change(matched, { achievementsUnlocked: 1, achievementsTotal: 2 });
    await preferences(linkId, 1, on);
    const from = logged.length;
    await runCron(env);
    // Not "ok": the logs must tell this from counts that Steam gave.
    expect(synced(from)).toEqual([expect.stringContaining('"outcome":"private","count":0')]);
    expect((await counts())[matched]).toEqual(NOTHING);
    expect(await syncOf("achievements")).toMatchObject({
      sourceState: "private",
      nextSyncAt: null,
    });
    // Saving the settings again must not ask at once.
    await preferences(linkId, 2, on);
    await runCron(env);
    expect(questions()).toBe(1);
    await runWith("achievements");
    expect(questions()).toBe(2);
  });

  test.each([
    ["fails", MOCK_STEAM_IDS.serverError, "SERVER_ERROR"],
    ["is empty without saying private", MOCK_STEAM_IDS.achievementsEmpty, "BAD_RESPONSE"],
  ])(
    "keep their counts and leave the library alone when the answer %s",
    async (_name, steamId, lastErrorCode) => {
      const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
      await runCron(env);
      const known = { achievementsUnlocked: 1, achievementsTotal: 2, achievementsCheckedAt: null };
      await change(matched, known);
      await inDb((db) => db.update(platformAccount).set({ providerAccountId: steamId }));
      const library = await syncOf("library");
      await preferences(linkId, 1, on);
      await runCron(env);
      const failed = await syncOf("achievements");
      expect(failed).toMatchObject({ failures: 1, lastErrorCode, leaseId: null });
      expect(failed?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
      expect((await counts())[matched]).toEqual([1, 2, false]);
      expect(await syncOf("library")).toEqual(library);

      // Pausing and resuming does not skip the wait.
      await preferences(linkId, 2, { ...on, paused: true });
      await preferences(linkId, 3, on);
      await runCron(env);
      expect(questions()).toBe(1);
    },
  );

  test("keep the count of a game that Steam left out of its answer, and do not ask at once again", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await own([omitted]);
    await change(omitted, { achievementsUnlocked: 3, achievementsTotal: 4 });
    await preferences(linkId, 1, on);
    await runCron(env);
    expect((await counts())[omitted]).toEqual([3, 4, true]);
  });

  test("of every other game are counted when Steam always fails for one", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const healthy = Array.from({ length: 129 }, (_, index) => String(2000 + index));
    await own([failing, ...healthy]);
    // The first one asked about, each time.
    const known = { achievementsUnlocked: 3, achievementsTotal: 4 };
    await change(failing, { ...known, lastPlayedAt: new Date() });
    await preferences(linkId, 1, on);
    // 100, 50, 25, 12, 6, 3 and 1 games fail, then 1, 100 and the last 29 are counted.
    for (let run = 0; run < 10; run += 1) await runWith("achievements");
    expect(await syncOf("achievements")).toMatchObject({ failures: 0, nextSyncAt: null });
    expect(questions()).toBe(10);
    expect(await counts()).toEqual({
      ...Object.fromEntries([matched, ...healthy].map((id) => [id, [12, 50, true]])),
      [failing]: [3, 4, true],
      [alsoMatched]: NOTHING,
    });

    await preferences(linkId, 2, off);
    expect((await counts())[failing]).toEqual(NOTHING);
  });

  test("are not passed over when Steam refuses for a reason that is not the game's", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await preferences(linkId, 1, on);
    await inDb((db) =>
      db.update(platformAccount).set({ providerAccountId: MOCK_STEAM_IDS.rateLimited }),
    );
    await inDb((db) =>
      db.update(accountSync).set({ failures: 7 }).where(eq(accountSync.scope, "achievements")),
    );
    await runWith("achievements");
    expect(await syncOf("achievements")).toMatchObject({ failures: 8 });
    expect((await counts())[matched]).toEqual(NOTHING);
  });

  test("are not stored for a game removed while Steam answered", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await preferences(linkId, 1, on);
    providers.during.set(QUESTION, async () => {
      await change(matched, { removedAt: new Date() });
    });
    await runCron(env);
    expect(questions()).toBe(1);
    expect((await counts())[matched]).toEqual(NOTHING);
  });

  test("of 250 games take three questions, the last played first", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    await own(Array.from({ length: 249 }, (_, index) => String(2000 + index)));
    await preferences(linkId, 1, on);
    const left = () =>
      inDb((db) =>
        db.$count(
          gameOwnership,
          and(isNull(gameOwnership.achievementsCheckedAt), sql`playtime_minutes > 0`),
        ),
      );
    await runCron(env);
    expect((await counts())[matched]).toEqual([12, 50, true]);
    expect(await left()).toBe(150);
    for (let run = 0; run < 3; run += 1) await runCron(env);
    expect(await left()).toBe(0);
    expect(questions()).toBe(3);
  });

  test("of a library whose answer is over 4 MiB are read in halves", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.achievementsOversized);
    await runCron(env);
    await own(Array.from({ length: 119 }, (_, index) => String(2000 + index)));
    await preferences(linkId, 1, on);
    const counted = () =>
      inDb((db) => db.$count(gameOwnership, eq(gameOwnership.achievementsUnlocked, 12)));
    await runCron(env);
    expect(await syncOf("achievements")).toMatchObject({ failures: 1, lastErrorCode: "TOO_LARGE" });
    expect(await counted()).toBe(0);
    await runWith("achievements");
    expect(await syncOf("achievements")).toMatchObject({ failures: 0, lastErrorCode: null });
    expect(await counted()).toBe(50);
    // The 70 that are left fit in one answer.
    await runCron(env);
    expect(await counted()).toBe(120);
    expect(questions()).toBe(3);

    // After many failures it still asks about one game, and not about 100 again.
    await inDb((db) => db.update(gameOwnership).set({ achievementsCheckedAt: null }));
    await inDb((db) =>
      db.update(accountSync).set({ failures: 32 }).where(eq(accountSync.scope, "achievements")),
    );
    await runWith("achievements");
    expect(
      await inDb((db) => db.$count(gameOwnership, sql`achievements_checked_at is not null`)),
    ).toBe(1);
  });
});

describe("one game, for its page on MyTuums", () => {
  const IGDB_ID = 2963;
  const PLAYED = { playtimeMinutes: 90, achievementsUnlocked: 12, achievementsTotal: 50 };
  type Account = Partial<typeof platformAccount.$inferInsert>;

  /** A linked account whose library was read. */
  async function account(change: Account = {}, sourceState: "visible" | "private" = "visible") {
    const [id, linkId] = [newId(), newId()];
    await inDb(async (db) => {
      await db.insert(platformAccount).values({
        id,
        linkId,
        provider: "steam",
        providerAccountId: id,
        displayName: "Player",
        linkedAt: new Date(),
        syncAchievements: true,
        ...change,
      });
      await db.insert(accountSync).values({
        platformAccountId: id,
        scope: "library",
        sourceState,
        lastSuccessAt: new Date(),
      });
    });
    return { id, linkId };
  }
  /** Steam apps of the one IGDB game. */
  const apps = (externalIds: string[], igdbStatus: "matched" | "pending" | "miss" | "ambiguous") =>
    inDb(async (db) => {
      await db.insert(gameTitle).values({ id: "igdb-2963", name: "Dota 2", igdbId: IGDB_ID });
      await db.insert(gameExternalId).values(
        externalIds.map((externalId) => ({
          provider: "steam" as const,
          externalId,
          igdbStatus,
          gameTitleId: "igdb-2963",
        })),
      );
    });
  const own = (
    { id }: { id: string },
    externalId: string,
    values: Partial<typeof gameOwnership.$inferInsert> = PLAYED,
  ) =>
    inDb((db) =>
      db.insert(gameOwnership).values({
        platformAccountId: id,
        provider: "steam",
        externalId,
        syncedAt: new Date(),
        ...values,
      }),
    );
  const read = async (accounts: { linkId: string }[], igdbId = IGDB_ID) => {
    const linkIds = accounts.map(({ linkId }) => linkId);
    const answer = gamingInternalPhase1bContract.getGameData.result.parse(
      await service.getGameData(call(), { linkIds, igdbId }),
    );
    if (!answer.ok) throw new Error(answer.error.code);
    return new Map(answer.data.items.map(({ linkId, ...item }) => [linkId, item]));
  };
  const item = (playtimeMinutes: number, unlocked?: number, total = 50) => ({
    playtimeMinutes,
    achievements: unlocked === undefined ? null : { unlocked, total },
    ranks: [],
  });

  test("has one item for each account that owns it, and none for the others", async () => {
    await apps(["570"], "matched");
    const [first, second, third, without, notAsked] = [
      await account(),
      await account(),
      await account(),
      await account(),
      await account(),
    ];
    await own(first, "570");
    await own(second, "570", { playtimeMinutes: 0 });
    await own(third, "570", { ...PLAYED, playtimeMinutes: 7 });
    await own(notAsked, "570");
    const accounts = [first, second, third, without];
    expect(await read(accounts)).toEqual(
      new Map([
        [first.linkId, item(90, 12)],
        [second.linkId, item(0)],
        [third.linkId, item(7, 12)],
      ]),
    );
    expect(await read(accounts, 404)).toEqual(new Map());
  });

  test("takes playtime and achievements from the app played most", async () => {
    await apps(["10", "20", "30"], "matched");
    const player = await account();
    await own(player, "10", { ...PLAYED, playtimeMinutes: 5 });
    await own(player, "20", {
      playtimeMinutes: 600,
      achievementsUnlocked: 3,
      achievementsTotal: 40,
    });
    // Played most of all, but no longer in the library.
    await own(player, "30", { ...PLAYED, playtimeMinutes: 900, removedAt: new Date() });
    expect(await read([player])).toEqual(new Map([[player.linkId, item(600, 3, 40)]]));
  });

  test("takes the first app by its ID when Steam hides the playtime of both", async () => {
    await apps(["9", "10"], "matched");
    const player = await account();
    const hidden = { playtimeMinutes: 0, achievementsTotal: 50 };
    await own(player, "9", { ...hidden, achievementsUnlocked: 1 });
    await own(player, "10", { ...hidden, achievementsUnlocked: 2 });
    // IDs are text, so "10" comes before "9".
    expect(await read([player])).toEqual(new Map([[player.linkId, item(0, 2)]]));
  });

  test("shows achievements only with their consent, and as the library does", async () => {
    await apps(["570"], "matched");
    const cases = [
      { change: { syncAchievements: false }, owned: PLAYED, expected: item(90) },
      { owned: { ...PLAYED, achievementsUnlocked: 0 }, expected: item(90, 0) },
      {
        owned: { playtimeMinutes: 0, achievementsUnlocked: 0, achievementsTotal: 50 },
        expected: item(0),
      },
      {
        owned: { playtimeMinutes: 90, achievementsUnlocked: 0, achievementsTotal: 0 },
        expected: item(90),
      },
    ];
    for (const { change, owned, expected } of cases) {
      const player = await account(change);
      await own(player, "570", owned);
      expect(await read([player])).toEqual(new Map([[player.linkId, expected]]));
    }
  });

  test("leaves out a removed game, a private library and a paused account", async () => {
    await apps(["570"], "matched");
    const [removed, hidden, paused] = [
      await account(),
      await account({}, "private"),
      await account({ paused: true }),
    ];
    await own(removed, "570", { ...PLAYED, removedAt: new Date() });
    await own(hidden, "570");
    await own(paused, "570");
    expect(await read([removed, hidden, paused])).toEqual(new Map());
  });

  test.each(["pending", "miss", "ambiguous"] as const)(
    "leaves out an app whose IGDB match is %s",
    async (status) => {
      // Even when the title of an earlier match is still there.
      await apps(["570"], status);
      const player = await account();
      await own(player, "570");
      expect(await read([player])).toEqual(new Map());
    },
  );
});

const explain = async (build: (db: Database) => SQLWrapper) => {
  const { rows } = await inDb((db) =>
    db.execute<{ "QUERY PLAN": string }>(sql`explain analyze ${build(db).getSQL()}`),
  );
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
};
/** The pages a query read: the first line of its plan counts those of all the others. */
const buffersOf = (plan: string) => {
  const [, hit, read = 0] = /Buffers: shared hit=(\d+)(?: read=(\d+))?/.exec(plan) ?? [];
  return Number(hit) + Number(read);
};

test("20,000 due Riot rows cost the Steam queue nothing", async () => {
  await withDb(database.migratorUrl, async (db) => {
    // Three of 5,000 Steam accounts are due. Riot's rows are more urgent and older, so one shared
    // queue would read them all first.
    await db.execute(sql`
      insert into platform_account
        (id, link_id, provider_account_id, provider, display_name, linked_at)
      select id, id, id, case when n <= 5000 then 'steam' else 'riot' end, '', now()
      from generate_series(1, 15000) as n, lpad(n::text, 16, '0') as id`);
    await db.execute(sql`
      insert into account_sync (platform_account_id, scope, priority_tier, next_sync_at)
      select id, scope, case provider when 'steam' then 1 else 0 end,
        case when provider = 'riot' then now() - interval '1 day'
          when id <= lpad('3', 16, '0') then now() - interval '1 minute'
          else now() + interval '1 hour' end
      from platform_account
      join (values ('steam', 'profile'), ('steam', 'library'), ('riot', 'lol'), ('riot', 'tft'))
        as part (provider, scope) using (provider)`);
    await db.execute(sql`analyze platform_account, account_sync`);
  });
  const plan = await explain(findDueSyncs);
  expect(plan).toContain("using account_sync_steam_due_idx");
  expect(plan).not.toMatch(/Seq Scan on (account_sync|platform_account)/);
  // Not one row of Riot is read and thrown away.
  const [, rows, loops] =
    /account_sync_steam_due_idx on account_sync .*actual .*rows=(\S+) loops=(\d+)/.exec(plan) ?? [];
  expect(Number(rows) * Number(loops)).toBe(6);
  expect(plan).not.toContain("Rows Removed by Filter");

  const due = await inDb(findDueSyncs);
  expect(due.map((row) => row.scope).sort()).toEqual([
    ...Array<string>(3).fill("library"),
    ...Array<string>(3).fill("profile"),
  ]);
});

test("20,000 due achievements cost the library queue nothing", async () => {
  await withDb(database.migratorUrl, async (db) => {
    // Three libraries are due, all of them later than every achievement.
    await db.execute(sql`
      insert into platform_account
        (id, link_id, provider_account_id, provider, display_name, linked_at, sync_achievements)
      select id, id, id, 'steam', '', now(), true
      from generate_series(1, 20000) as n, lpad(n::text, 16, '0') as id`);
    await db.execute(sql`
      insert into account_sync (platform_account_id, scope, priority_tier, next_sync_at)
      select id, 'achievements', 0, now() - interval '1 day' from platform_account
      union all
      select id, 'library', 1, case when id <= lpad('3', 16, '0')
        then now() - interval '1 minute' else now() + interval '1 hour' end
      from platform_account`);
    await db.execute(sql`analyze platform_account, account_sync`);
  });
  const plan = await explain(findDueSyncs);
  const [, rows, loops] =
    /account_sync_steam_due_idx on account_sync .*actual .*rows=(\S+) loops=(\d+)/.exec(plan) ?? [];
  expect(Number(rows) * Number(loops)).toBe(3);
  expect(plan).not.toMatch(/Rows Removed by Filter|Seq Scan/);
  expect((await inDb(findDueSyncs)).map((row) => row.scope)).toEqual(Array(3).fill("library"));

  const achievements = await explain(findDueAchievements);
  expect(achievements).toContain("using account_sync_achievements_due_idx");
  expect(achievements).not.toMatch(/Seq Scan|Sort/);
});

test("a library page and the private sweep read only what they need, whatever the size", async () => {
  await withDb(database.migratorUrl, async (db) => {
    await db.execute(sql`
      insert into platform_account
        (id, link_id, provider_account_id, provider, display_name, linked_at)
      select id, id, id, 'steam', '', now()
      from (select lpad(n::text, 16, '0') as id from generate_series(1, 3000) as n) as account`);
    await db.execute(sql`
      insert into account_sync (platform_account_id, scope, source_state, private_since)
      select id, scope, 'private', case when id <= lpad('20', 16, '0') then now() - interval '9 days' end
      from platform_account, (values ('library'), ('profile')) as part (scope)`);
    await db.execute(sql`
      insert into game_title (id, name, igdb_id)
      select 'igdb-' || n, 'Title ' || n, n from generate_series(1, 5000) as n`);
    await db.execute(sql`
      insert into game_external_id (provider, external_id, provider_name, game_title_id)
      select 'steam', n, 'Game ' || n, 'igdb-' || n from generate_series(1, 5000) as n`);
    await db.execute(sql`
      insert into game_ownership
        (platform_account_id, provider, external_id, last_played_at, synced_at)
      select lpad('1', 16, '0'), 'steam', n,
        case when n % 3 > 0 then now() - n * interval '1 hour' end, now()
      from generate_series(1, 5000) as n`);
    await db.execute(
      sql`analyze platform_account, account_sync, game_title, game_external_id, game_ownership`,
    );
  });
  const accountId = "1".padStart(16, "0");
  const query = { linkId: accountId, sort: "recent" as const, limit: 50 };
  for (const after of [null, { key: 1.7e9, externalId: "570" }]) {
    const plan = await explain((db) => findLibraryPage(db, accountId, query, after));
    expect(plan).toContain("using game_ownership_recent_idx");
    expect(plan).not.toContain("Sort");
    // A cursor starts inside the index: the rows before it are not read again.
    if (after) expect(plan).toMatch(/Index Cond: .*ROW\(COALESCE/);
  }
  // A search reads every game of the library, but the titles of its page alone.
  const search = { ...query, sort: "name" as const, q: "game" };
  const plan = await explain((db) => findLibraryPage(db, accountId, search, null));
  const titleReads = [...plan.matchAll(/ on game_title .* rows=(\S+) loops=(\d+)/g)];
  expect(titleReads.map(([, rows, loops]) => Number(rows) * Number(loops))).toEqual([51]);
  for (const isNobodyRead of [true, false]) {
    const plan = await explain((db) => findUnreadPrivateLibraries(db, { isNobodyRead }));
    expect(plan).toContain("account_sync_private_since_idx");
    expect(plan).not.toContain("Seq Scan on account_sync");
  }
});

test("one game of 10 or 200 accounts costs the same, however many own it or how much they own", async () => {
  await withDb(database.migratorUrl, async (db) => {
    // For 200 links, Postgres scans account_sync while it is small: with 20,000 accounts it still does.
    await db.execute(sql`
      insert into platform_account
        (id, link_id, provider_account_id, provider, display_name, linked_at)
      select id, id, id, 'steam', '', now()
      from (select lpad(n::text, 16, '0') as id from generate_series(1, 40000) as n) as account`);
    await db.execute(sql`
      insert into account_sync (platform_account_id, scope, source_state)
      select id, scope, 'visible'
      from platform_account, (values ('library'), ('profile')) as part (scope)`);
    await db.execute(sql`
      insert into game_title (id, name, igdb_id)
      select 'igdb-' || n, 'Title ' || n, n from generate_series(1, 5000) as n`);
    await db.execute(sql`
      insert into game_external_id (provider, external_id, igdb_status, game_title_id)
      select 'steam', n, 'matched', 'igdb-' || n from generate_series(1, 5000) as n`);
    // Everyone owns game 1, and the first ten own 3,000 games each. The playtimes differ, or
    // Postgres has no reason to walk a library in their order.
    await db.execute(sql`
      insert into game_ownership (platform_account_id, provider, external_id, playtime_minutes, synced_at)
      select lpad(account::text, 16, '0'), 'steam', game, (game * 7919 + account) % 10007, now()
      from generate_series(1, 40000) as account,
        generate_series(1, case when account <= 10 then 3000 else 1 end) as game`);
    await db.execute(
      sql`analyze platform_account, account_sync, game_title, game_external_id, game_ownership`,
    );
  });
  // The buffers are about 100 and 1,620.
  for (const { links, maxBuffers } of [
    { links: 10, maxBuffers: 150 },
    { links: 200, maxBuffers: 2500 },
  ]) {
    const linkIds = Array.from({ length: links }, (_, index) =>
      String(index + 1).padStart(16, "0"),
    );
    const plan = await explain((db) => findSteamGame(db, { linkIds, igdbId: 1 }));
    expect(plan).not.toContain("Seq Scan");
    expect(plan).toContain(
      "using game_ownership_platform_account_id_provider_external_id_pk on game_ownership",
    );
    const [, rows, loops] = / on game_ownership .*actual .*rows=(\S+) loops=(\d+)/.exec(plan) ?? [];
    expect(Number(rows) * Number(loops)).toBe(links);
    expect(buffersOf(plan)).toBeLessThan(maxBuffers);
    expect(await inDb((db) => findSteamGame(db, { linkIds, igdbId: 1 }))).toHaveLength(links);
  }
  // So does one game of a library, by its App ID: neither its other games nor its other owners are read.
  const accountId = "1".padStart(16, "0");
  for (const sort of ["playtime", "recent", "name", "achievements"] as const) {
    const query = { linkId: accountId, sort, limit: 1, appId: 1 };
    const plan = await explain((db) => findLibraryPage(db, accountId, query, null));
    expect(plan).not.toContain("Seq Scan");
    expect(plan).toContain(
      "using game_ownership_platform_account_id_provider_external_id_pk on game_ownership",
    );
    expect(buffersOf(plan)).toBeLessThan(50);
    expect(await inDb((db) => findLibraryPage(db, accountId, query, null))).toHaveLength(1);
  }
}, 30_000);

test("a game IGDB did not know is looked up again after a month", async () => {
  const day = 24 * 60 * 60_000;
  const miss = (externalId: string, days: number) => ({
    provider: "steam" as const,
    externalId,
    igdbStatus: "miss" as const,
    igdbCheckedAt: new Date(Date.now() - days * day),
  });
  const { matched, alsoMatched } = MOCK_STEAM_APPS;
  await inDb((db) =>
    db.insert(gameExternalId).values([miss(matched, 31), miss(alsoMatched, 29), miss("42", 31)]),
  );
  await runCron(env);
  const games = await inDb((db) => db.select().from(gameExternalId));
  const statusOf = (id: string) => games.find((game) => game.externalId === id)?.igdbStatus;
  expect([matched, alsoMatched, "42"].map(statusOf)).toEqual(["matched", "miss", "miss"]);

  // Still a miss: it waits another month.
  providers.requests.length = 0;
  await runCron(env);
  expect(providers.requests).toEqual([]);
});

test("a game is matched while a sync adds it to a library, so neither waits for the other", async () => {
  const [id, provider, externalId] = [newId(), "steam" as const, MOCK_STEAM_APPS.matched];
  await inDb(async (db) => {
    await db.insert(gameExternalId).values({ provider, externalId });
    await db.insert(platformAccount).values({
      id,
      provider,
      providerAccountId: MOCK_STEAM_IDS.publicLibrary,
      displayName: "Player",
      linkId: newId(),
      linkedAt: new Date(),
    });
    await db.transaction(async (tx) => {
      // Until the commit, its foreign key keeps a lock on the row of the game.
      await tx
        .insert(gameOwnership)
        .values({ platformAccountId: id, provider, externalId, syncedAt: new Date() });
      await runCron(env);
    });
    const [game] = await db.select().from(gameExternalId);
    expect(game?.igdbStatus).toBe("matched");
  });
});

test("a new game is looked up before one IGDB did not know", async () => {
  const provider = "steam" as const;
  // As many new games as one run looks up.
  const pending = Array.from({ length: 500 }, (_, index) => ({
    provider,
    externalId: String(2_000_000 + index),
  }));
  const { matched: externalId } = MOCK_STEAM_APPS;
  const miss = { provider, externalId, igdbStatus: "miss" as const, igdbCheckedAt: new Date(0) };
  await inDb((db) => db.insert(gameExternalId).values(pending));
  await inDb((db) => db.insert(gameExternalId).values(miss));
  const left = (status: "pending" | "matched") =>
    inDb((db) => db.$count(gameExternalId, eq(gameExternalId.igdbStatus, status)));
  await runCron(env);
  expect([await left("pending"), await left("matched")]).toEqual([0, 0]);
  expect(providers.requests.filter((name) => name === "external_games")).toHaveLength(2);

  providers.requests.length = 0;
  await runCron(env);
  expect(await left("matched")).toBe(1);
  // The Twitch token of the run before still serves.
  expect(providers.requests).toEqual(["external_games"]);
});

test.each<[string, Partial<IngestVariables>, boolean]>([
  ["deletes", {}, true],
  ["deletes, while ingestion is paused,", { INGEST_MODE: "paused" }, true],
  ["keeps, while writes are blocked,", { MAINTENANCE_MODE: "writes-blocked" }, false],
])("the Cron %s ended links after 90 days and expired nonces", async (_name, change, isDeleted) => {
  await linked(MOCK_STEAM_IDS.publicLibrary);
  await inDb((db) => db.delete(openidNonce));
  providers.requests.length = 0;
  const [old, recent] = [newId(), newId()];
  await inDb((db) =>
    db.insert(endedLink).values([
      { linkId: old, endedAt: new Date(Date.now() - 91 * 24 * 60 * 60_000) },
      { linkId: recent, endedAt: new Date(Date.now() - 89 * 24 * 60 * 60_000) },
    ]),
  );
  await inDb((db) =>
    db.insert(openidNonce).values([
      { nonceHash: "expired", expiresAt: new Date(Date.now() - 1000) },
      { nonceHash: "live", expiresAt: new Date(Date.now() + 60_000) },
    ]),
  );
  await runCron({ ...env, ...change });
  const links = (await inDb((db) => db.select().from(endedLink))).map((row) => row.linkId);
  expect(links).toContain(recent);
  expect(links.includes(old)).toBe(!isDeleted);
  const nonces = await inDb((db) => db.select().from(openidNonce));
  expect(nonces.map((row) => row.nonceHash).sort()).toEqual(
    isDeleted ? ["live"] : ["expired", "live"],
  );
  // The account is due, so only a gate keeps the Cron away from Steam.
  expect(providers.requests.length > 0).toBe(Object.keys(change).length === 0);
});

test("nothing logged by the tests above names a person, an account or a secret", () => {
  const text = logged.join("\n");
  for (const event of ["link_completed", "steam_sync_completed", "steam_sync_failed"]) {
    expect(text).toContain(event);
  }
  expect(text).not.toMatch(/7656119\d|Mock Player|https?:|mock-key|mock-secret|redacted/);
});
