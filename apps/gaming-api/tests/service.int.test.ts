import type { Call, GamingInternalProps, GamingInternalService } from "@mytuums-gaming/contract";
import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import {
  buildMockSteamCallback,
  MOCK_STEAM_APPS,
  MOCK_STEAM_IDS,
} from "@mytuums-gaming/providers/mock-server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { startProviders } from "./providers.js";
import type { GamingEnv } from "../src/config.js";
import { runCron } from "../src/cron.js";
import { createInternalService } from "../src/internal-service.js";
import { createPublicService } from "../src/public-service.js";

const { accountSync, endedLink, gameExternalId, gameOwnership, gameTitle, openidNonce } = schema;
const { platformAccount } = schema;

let database: TestDatabase;
let providers: Awaited<ReturnType<typeof startProviders>>;
let env: GamingEnv;
let service: GamingInternalService;
const app: GamingInternalProps = { caller: "core-app", environment: "test" };
const logged: string[] = [];

beforeAll(async () => {
  [database, providers] = await Promise.all([createTestDatabase(), startProviders()]);
  env = {
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    IGDB_CLIENT_ID: "mock-id",
    IGDB_CLIENT_SECRET: "mock-secret",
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
  await inDb((db) =>
    db.execute(sql`delete from platform_account`).then(() => db.delete(gameExternalId)),
  );
  await inDb((db) => db.delete(gameTitle));
  await inDb((db) => db.delete(openidNonce));
});
afterEach(() => providers.during.clear());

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

  test("Riot is refused in Phase 1A", async () => {
    const proof = {
      kind: "riot_rso" as const,
      code: "code",
      codeVerifier: "v".repeat(43),
      nonce: "n".repeat(32),
      redirectUri: "https://mytuums.com/link/riot",
    };
    const input = { provider: "riot" as const, linkId: newId(), existingUserLinkIds: [], proof };
    expect(await service.linkAccount(call(), input)).toMatchObject(code("PROOF_INVALID"));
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
  expect(first).toEqual({ ok: true, data: { linkIds: links.slice(0, 2), nextCursor: links[1] } });
  expect(await jobs.reconcileLinks(call(), { limit: 2, cursor: links[1] })).toEqual({
    ok: true,
    data: { linkIds: links.slice(2), nextCursor: null },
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
    expect(providers.requests).toEqual([
      "GetPlayerSummaries",
      "GetOwnedGames",
      "token",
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

  test("hidden playtime does not overwrite known playtime", async () => {
    const linkId = await linked(MOCK_STEAM_IDS.publicLibrary);
    await runCron(env);
    const before = await library(linkId);
    await steamNowAnswersLike(MOCK_STEAM_IDS.hiddenPlaytime);
    await syncNow();
    expect((await library(linkId)).items).toEqual(before.items);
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
    await changeSync({ privateSince: new Date(Date.now() - 8 * day) });
    await syncNow(1);
    expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);

    // Public again: listed in full, and a new private period starts from zero.
    await steamNowAnswersLike(MOCK_STEAM_IDS.publicLibrary);
    await syncNow(1);
    expect((await library(linkId)).items).toHaveLength(2);
    expect(await inDb((db) => db.$count(accountSync, sql`private_since is not null`))).toBe(0);
  });

  describe("last read as private, of an account nobody reads any more", () => {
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
        await changeSync({ privateSince: daysAgo(8) });
        await syncNow();
        expect(providers.requests).toEqual([]);
        expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
        expect(await privateSince()).toBeNull();
      },
    );

    const preferences =
      (linkId: string) => (linkRevision: number, paused: boolean, syncLibrary: boolean) =>
        service.updateLinkPreferences(call(), {
          linkId,
          linkRevision,
          publicProfile: false,
          syncLibrary,
          paused,
        });

    test("counts its private days again once the account is read again", async () => {
      const update = preferences(await privateLibrary());
      await update(1, true, false);
      const stale = daysAgo(8);
      await changeSync({ privateSince: stale });
      // Still not read, so still due for deletion.
      await update(2, false, false);
      expect(await privateSince()).toEqual(stale);

      await update(3, false, true);
      const restarted = await privateSince();
      expect(restarted?.getTime()).toBeGreaterThan(Date.now() - 60_000);
      await syncNow();
      expect(providers.requests).toContain("GetOwnedGames");
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);
      expect(await privateSince()).toEqual(restarted);
    });

    test("is still deleted when sync goes off, on and off again before a reading", async () => {
      const update = preferences(await privateLibrary());
      await update(1, false, false);
      await update(2, false, true);
      await update(3, false, false);
      const since = await privateSince();
      expect(since?.getTime()).toBeGreaterThan(Date.now() - 60_000);
      await changeSync({ privateSince: daysAgo(8) });
      await syncNow();
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
    });

    test("a visible library that is read again has no private days to count", async () => {
      const update = preferences(await linked(MOCK_STEAM_IDS.publicLibrary));
      await runCron(env);
      await update(1, false, false);
      await update(2, false, true);
      expect(await privateSince()).toBeNull();
    });

    test("is deleted after seven days while ingestion is paused for everyone", async () => {
      await privateLibrary();
      await changeSync({ privateSince: daysAgo(6) });
      const paused = { ...env, INGEST_MODE: "paused" } as const;
      await runCron(paused);
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(2);
      await changeSync({ privateSince: daysAgo(8) });
      await runCron(paused);
      expect(await inDb((db) => db.$count(gameOwnership))).toBe(0);
    });
  });

  test("a write that times out backs off, and every other account is still synced", async () => {
    // Claimed in this order, five at a time: the last one is alone in the second group.
    const { publicLibrary, serverError, malformedJson, rateLimited } = MOCK_STEAM_IDS;
    const { privateLibrary, emptyLibrary } = MOCK_STEAM_IDS;
    const steamIds = [
      publicLibrary,
      serverError,
      malformedJson,
      rateLimited,
      privateLibrary,
      emptyLibrary,
    ];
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
          scope: "library",
          nextSyncAt: new Date(index),
        })),
      );
      await db.insert(gameExternalId).values({ provider: "steam", externalId: "570" });
    });
    await inDb((db) =>
      db.transaction(async (tx) => {
        // Only the first account's library needs this row.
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
    const failing = await linked(MOCK_STEAM_IDS.rateLimited);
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
    expect(sync).toMatchObject({ lastErrorCode: "RATE_LIMITED", leaseId: null });
    expect(sync?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
  });

  test("a paused or opted-out account is not synced", async () => {
    await linked(MOCK_STEAM_IDS.publicLibrary);
    for (const change of [{ paused: true }, { paused: false, syncLibrary: false }]) {
      await inDb((db) => db.update(platformAccount).set(change));
      await syncNow();
      expect(providers.requests).toEqual([]);
    }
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
          syncedAt: new Date(),
        })),
      ),
    );

    const read = async (query: Omit<Parameters<typeof service.getSteamLibrary>[1], "linkId">) => {
      const answer = await service.getSteamLibrary(call(), { linkId, ...query });
      if (!answer.ok) throw new Error(answer.error.code);
      return answer.data;
    };
    for (const sort of ["playtime", "recent", "name"] as const) {
      const whole = (await read({ sort, limit: 100 })).items.map((item) => item.appId);
      expect(whole).toHaveLength(8);
      const paged: number[] = [];
      let cursor: string | undefined;
      do {
        const page = await read({ sort, limit: 3, cursor });
        paged.push(...page.items.map((item) => item.appId));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(paged).toEqual(whole);
    }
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
});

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
  await runCron(env);
  expect(await left("matched")).toBe(1);
});

test.each<[string, Partial<GamingEnv>, boolean]>([
  ["deletes", {}, true],
  ["deletes, while ingestion is paused,", { INGEST_MODE: "paused" }, true],
  ["keeps, while writes are blocked,", { MAINTENANCE_MODE: "writes-blocked" }, false],
])("the Cron %s week-old ended links and expired nonces", async (_name, change, isDeleted) => {
  await linked(MOCK_STEAM_IDS.publicLibrary);
  await inDb((db) => db.delete(openidNonce));
  providers.requests.length = 0;
  const [old, recent] = [newId(), newId()];
  await inDb((db) =>
    db.insert(endedLink).values([
      { linkId: old, endedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) },
      { linkId: recent, endedAt: new Date(Date.now() - 6 * 24 * 60 * 60_000) },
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
