import { createHash, generateKeyPairSync } from "node:crypto";
import {
  gamingInternalContract,
  gamingInternalPhase1bContract,
  statsPublicPhase1bContract,
  type Call,
  type GamingInternalProps,
} from "@mytuums-gaming/contract";
import { newId, riotSearchKey, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { QUEUED_LEASE, riotSyncMessageSchema } from "@mytuums-gaming/gaming-ingest/messages";
import { runSteamCron } from "@mytuums-gaming/gaming-ingest/testing";
import {
  buildMockRiotCallback,
  MOCK_RIOT_ACCOUNTS as PUUIDS,
  MOCK_RIOT_CODES,
} from "@mytuums-gaming/providers/mock-server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import * as z from "zod";
import { fakeBindings } from "./bindings.js";
import { startProviders } from "./providers.js";
import type { GamingEnv } from "../src/config.js";
import { runCron } from "../src/cron.js";
import { createInternalService } from "../src/internal-service.js";
import { hashAccount } from "../src/opt-out.js";
import { createPublicService } from "../src/public-service.js";

const { accountSync, currentRank, endedLink, match, matchParticipant } = schema;
const { platformAccount, privacyEpoch, rankSnapshot, suppression } = schema;

const app: GamingInternalProps = { caller: "core-app", environment: "test" };
const statsWeb = { caller: "stats-web", environment: "test" } as const;
const PRIVACY_HMAC_KEY = "a-local-key-of-at-least-32-characters";
const DAY_MS = 86_400_000;

let database: TestDatabase;
let providers: Awaited<ReturnType<typeof startProviders>>;
let env: GamingEnv;
let fakes: ReturnType<typeof fakeBindings>;
let service: ReturnType<typeof createInternalService>;
let stats: ReturnType<typeof createPublicService>;
const logged: string[] = [];
const { privateKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

beforeAll(async () => {
  [database, providers] = await Promise.all([createTestDatabase(), startProviders()]);
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(JSON.stringify(line)));
  }
});
afterAll(async () => {
  await providers.close();
  await database.drop();
  // Of every test above: what identifies a player, a sign-in or a key is in no line.
  const lines = logged.join("\n");
  for (const secret of ["mock-", "Mock ", "PRIVATE KEY", PRIVACY_HMAC_KEY, "opt-out/riot"]) {
    expect(lines).not.toContain(secret);
  }
  expect(lines).toContain('"event":"opt_out_completed"');
});
beforeEach(async () => {
  fakes = fakeBindings();
  env = {
    ...fakes.bindings,
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    RIOT_LINKING_STATUS: "live",
    RSO_CLIENT_ID: "mock-client",
    RSO_PRIVATE_KEY: privateKey,
    PRIVACY_HMAC_KEY,
    STATS_ORIGIN: "https://stats.example.test",
    ...providers.env,
  };
  service = createInternalService(env, app);
  stats = createPublicService(env, statsWeb);
  providers.requests.length = 0;
  providers.during.clear();
  await withDb(database.migratorUrl, async (db) => {
    await db.delete(match);
    for (const table of [platformAccount, endedLink, suppression]) await db.delete(table);
  });
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
const call = (): Call => ({
  requestId: crypto.randomUUID(),
  deadline: new Date(Date.now() + 10_000).toISOString(),
});
const code = (expected: string) => ({ ok: false, error: { code: expected } });

const codeVerifier = "v".repeat(43);
const signIn = {
  state: "s".repeat(32),
  nonce: "n".repeat(32),
  codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
  returnTo: "https://mytuums.com/link/riot",
};
type Name = keyof typeof PUUIDS;
/** What MyTuums sends after a sign-in at Riot. */
async function linkInput(name: Name, existingUserLinkIds: string[] = []) {
  const begun = await service.beginLink(call(), { provider: "riot", ...signIn });
  if (!begun.ok) throw new Error(begun.error.code);
  const { authorizeUrl } = begun.data;
  const callback = buildMockRiotCallback({ authorizeUrl, puuid: PUUIDS[name] });
  const { nonce, returnTo: redirectUri } = signIn;
  const proof = {
    kind: "riot_rso" as const,
    code: callback.get("code") ?? "",
    codeVerifier,
    nonce,
    redirectUri,
  };
  return { provider: "riot" as const, linkId: newId(), existingUserLinkIds, proof };
}

const accountOf = async (linkId: string) => {
  const rows = await inDb((db) =>
    db.select().from(platformAccount).where(eq(platformAccount.linkId, linkId)),
  );
  return rows[0];
};
const syncsOf = (accountId: string) =>
  inDb((db) => db.select().from(accountSync).where(eq(accountSync.platformAccountId, accountId)));
const count = (
  table: Parameters<Database["$count"]>[0],
  where?: Parameters<Database["$count"]>[1],
) => inDb((db) => db.$count(table, where));

/** Links an account, and adds the games as the first sync of gaming-ingest does. */
async function linked(name: Name, games: ("lol" | "tft")[] = ["lol", "tft"]) {
  const input = await linkInput(name);
  const answer = await service.linkAccount(call(), input);
  if (!answer.ok) throw new Error(answer.error.code);
  const { linkId } = input;
  const accountId = (await accountOf(linkId))?.id ?? "";
  const synced = { lastSuccessAt: new Date(), leaseId: null, leaseUntil: null };
  const nextSyncAt = new Date(Date.now() + DAY_MS / 2);
  await inDb(async (db) => {
    await db
      .update(accountSync)
      .set({ ...synced, nextSyncAt })
      .where(eq(accountSync.platformAccountId, accountId));
    for (const scope of games) {
      const where = { region: "euw", platformRouting: "euw1" };
      await db
        .insert(accountSync)
        .values({ platformAccountId: accountId, scope, ...where, ...synced, nextSyncAt });
    }
  });
  fakes.sent.length = 0;
  return { linkId, accountId };
}
type Link = Awaited<ReturnType<typeof linked>>;

let revision = 1;
const prefer = (linkId: string, publicProfile: boolean, paused = false) =>
  service.updateLinkPreferences(call(), {
    linkId,
    linkRevision: (revision += 1),
    publicProfile,
    syncLibrary: true,
    paused,
  });
async function published(name: Name, games?: ("lol" | "tft")[]) {
  const link = await linked(name, games);
  await prefer(link.linkId, true);
  return link;
}

interface Played {
  game?: "lol" | "tft";
  daysAgo?: number;
  teams?: number[];
}
/** Stores a match, and the side of each of `players`. One without an account has no row. */
async function played(
  matchId: string,
  players: ({ accountId: string } | null)[],
  { game = "lol", daysAgo = 1, teams = [100, 200] }: Played = {},
) {
  const id = newId();
  const startedAt = new Date(Date.now() - daysAgo * DAY_MS);
  const isLol = game === "lol";
  await inDb(async (db) => {
    await db.insert(match).values({
      id,
      startedAt,
      game,
      platform: "euw1",
      providerMatchId: matchId,
      queueId: isLol ? 420 : 1100,
      patch: "26.24",
      durationSeconds: 1800,
    });
    await db.insert(matchParticipant).values(
      players.flatMap((player, participantNo) => {
        if (!player) return [];
        return [
          {
            matchId: id,
            startedAt,
            participantNo,
            platformAccountId: player.accountId,
            teamNo: teams[participantNo] ?? null,
            result: isLol ? ("win" as const) : null,
            placement: isLol ? null : participantNo + 1,
            unitId: isLol ? `Champion${participantNo}` : null,
            kills: isLol ? participantNo : null,
            deaths: isLol ? 1 : null,
            assists: isLol ? 2 : null,
            cs: isLol ? 3 : null,
            traits: isLol ? [] : [{ id: "TFT19_Mage", tier: 2 }],
          },
        ];
      }),
    );
  });
  return { startedAt: startedAt.toISOString() };
}

/** Whose sides are stored, of whatever match. */
const sidesLeft = async () =>
  (await inDb((db) => db.select().from(matchParticipant))).map((side) => side.platformAccountId);

/** Give it what the contract parsed, as both callers do. */
function dataOf<T>(answer: { ok: true; data: T } | { ok: false; error: { code: string } }): T {
  if (!answer.ok) throw new Error(answer.error.code);
  return answer.data;
}

const summaryOf = async (linkId: string) => {
  const answer = await service.getUserGamingSummary(call(), { linkIds: [linkId] });
  return dataOf(gamingInternalContract.getUserGamingSummary.result.parse(answer)).accounts[0];
};
const profileOf = (link: Link, cursor?: string) =>
  stats
    .loadProfilePage(call(), { accountId: link.accountId, game: "lol", cursor })
    .then((answer) => dataOf(statsPublicPhase1bContract.loadProfilePage.result.parse(answer)));
const resolve = (name: string, change: { region?: "euw" | "na"; game?: "lol" | "tft" } = {}) =>
  stats
    .resolveProfile(call(), { game: "lol", region: "euw", name, tag: "MOCK", ...change })
    .then((answer) => dataOf(statsPublicPhase1bContract.resolveProfile.result.parse(answer)));
const NOT_FOUND = { status: "not_found" };

/** The whole sign-in of an opt-out, up to the confirmation. */
async function optOutInput(puuid: string, locale: "en" | "fr" = "en") {
  const begun = dataOf(
    statsPublicPhase1bContract.beginOptOut.result.parse(
      await stats.beginOptOut(call(), { locale }),
    ),
  );
  const callback = buildMockRiotCallback({ authorizeUrl: begun.authorizeUrl, puuid });
  return { code: callback.get("code") ?? "", state: callback.get("state") ?? "" };
}
const optOut = async (name: Name, locale?: "en" | "fr") => {
  const answer = await stats.completeOptOut(call(), await optOutInput(PUUIDS[name], locale));
  return dataOf(statsPublicPhase1bContract.completeOptOut.result.parse(answer));
};
const epoch = async () => (await inDb((db) => db.select().from(privacyEpoch)))[0]?.epoch ?? 0;

describe("linking a Riot account", () => {
  test("stores it hidden, queues its first sync and says so to gaming-ingest", async () => {
    const input = await linkInput("both");
    const created = { displayName: "Mock both#MOCK", created: true, reusedLinkId: null };
    expect(await service.linkAccount(call(), input)).toEqual({ ok: true, data: created });
    const account = await accountOf(input.linkId);
    expect(account).toMatchObject({
      provider: "riot",
      displayName: "Mock both",
      tagLine: "MOCK",
      searchKey: riotSearchKey("Mock both", "MOCK"),
      publicProfile: false,
    });
    const accountId = account?.id ?? "";
    expect(await syncsOf(accountId)).toMatchObject([
      { scope: "riot_account", priorityTier: 0, leaseId: QUEUED_LEASE },
    ]);
    expect(fakes.sent).toEqual([
      { kind: "sync", platformAccountId: accountId, scope: "riot_account" },
    ]);
    expect(await summaryOf(input.linkId)).toMatchObject({
      displayName: "Mock both#MOCK",
      publicPath: null,
      steam: null,
      sync: { status: "queued" },
      games: [],
    });

    // A retry whose first answer was lost: Riot takes a code once, so it must not be asked.
    providers.requests.length = 0;
    expect(await service.linkAccount(call(), input)).toEqual({
      ok: true,
      data: { ...created, created: false },
    });
    expect(providers.requests).toEqual([]);
    expect(fakes.sent).toHaveLength(1);
  });

  test("a code that is used, or belongs to another sign-in, is refused", async () => {
    const used = await linkInput("both");
    await service.linkAccount(call(), used);
    const refused = [{ ...used, linkId: newId() }];
    for (const change of [{ codeVerifier: "w".repeat(43) }, { nonce: "m".repeat(32) }]) {
      const input = await linkInput("friend");
      refused.push({ ...input, proof: { ...input.proof, ...change } });
    }
    for (const input of refused) {
      expect(await service.linkAccount(call(), input)).toMatchObject(code("PROOF_INVALID"));
    }
    const input = await linkInput("friend");
    const proof = { ...input.proof, code: MOCK_RIOT_CODES.serverError };
    expect(await service.linkAccount(call(), { ...input, proof })).toMatchObject(
      code("PROVIDER_UNAVAILABLE"),
    );
    expect(await count(platformAccount)).toBe(1);
  });

  test.each(["chesscom", "faceit"] as const)(
    "a proof of %s is refused and stores nothing, even with a code that Riot would take",
    async (provider) => {
      const { proof, ...link } = await linkInput("friend");
      providers.requests.length = 0;
      const answer = await service.linkAccount(
        call(),
        provider === "faceit"
          ? { ...link, provider, proof: { ...proof, kind: "faceit_oauth" } }
          : { ...link, provider, proof: { ...proof, kind: "chesscom_oauth" } },
      );
      expect(answer).toEqual(code("PROOF_INVALID"));
      expect(providers.requests).toEqual([]);
      expect(fakes.sent).toEqual([]);
      expect(await count(platformAccount)).toBe(0);
      expect(await count(accountSync)).toBe(0);
    },
  );

  test("the owner gets the surviving link back; anyone else is refused", async () => {
    const { linkId } = await linked("both");
    expect(await service.linkAccount(call(), await linkInput("both", [linkId]))).toMatchObject({
      data: { created: false, reusedLinkId: linkId },
    });
    expect(await service.linkAccount(call(), await linkInput("both"))).toMatchObject(
      code("ALREADY_LINKED"),
    );
    expect(fakes.sent).toEqual([]);
  });

  test("a queue that is down does not undo the link", async () => {
    fakes.before.send = () => Promise.reject(new Error("The queue is down."));
    const input = await linkInput("both");
    expect(await service.linkAccount(call(), input)).toMatchObject({ ok: true });
    expect(await accountOf(input.linkId)).toBeDefined();
  });
});

test("an unlink deletes the matches nobody else is linked to, and leaves the others", async () => {
  const [both, friend] = [await linked("both"), await linked("friend")];
  await played("EUW1_1", [both, null]);
  await played("EUW1_2", [both, friend]);
  expect(await service.unlinkAccount(call(), { linkId: both.linkId })).toEqual({
    ok: true,
    data: { removed: true },
  });
  const left = await inDb((db) => db.select().from(match));
  expect(left.map((row) => row.providerMatchId)).toEqual(["EUW1_2"]);
  // Not even an anonymous side is left of the one who went.
  expect(await sidesLeft()).toEqual([friend.accountId]);
  expect(await count(platformAccount)).toBe(1);
  expect(await service.unlinkAccount(call(), { linkId: both.linkId })).toMatchObject({
    data: { removed: false },
  });
});

test("each game has its region, its sync and, once the owner asks for it, its public path", async () => {
  const { linkId, accountId } = await linked("both");
  const rank = { platformAccountId: accountId, region: "euw", wins: 1, losses: 1 };
  await inDb((db) =>
    db.insert(currentRank).values(
      [
        {
          game: "lol" as const,
          queue: "RANKED_FLEX_SR",
          tier: "GOLD",
          division: "I",
          leaguePoints: 9,
        },
        {
          game: "lol" as const,
          queue: "RANKED_SOLO_5x5",
          tier: "GOLD",
          division: "II",
          leaguePoints: 90,
        },
        {
          game: "tft" as const,
          queue: "RANKED_TFT",
          tier: "MASTER",
          division: null,
          leaguePoints: 1,
        },
        {
          game: "tft" as const,
          queue: "RANKED_TFT_DOUBLE_UP",
          tier: "IRON",
          division: "I",
          leaguePoints: 1,
        },
      ].map((it) => ({ ...rank, ...it, capturedAt: new Date() })),
    ),
  );
  expect(await summaryOf(linkId)).toMatchObject({
    publicPath: null,
    sync: { status: "ok" },
    topRanks: [{ tier: "MASTER" }, { division: "I" }, { division: "II" }],
    games: [
      { game: "lol", region: "euw", publicPath: null, sync: { status: "ok" } },
      { game: "tft", region: "euw", publicPath: null, sync: { status: "ok" } },
    ],
  });
  await prefer(linkId, true);
  expect(await summaryOf(linkId)).toMatchObject({
    publicPath: "/lol/euw/Mock%20both-MOCK",
    games: [
      { publicPath: "/lol/euw/Mock%20both-MOCK" },
      { publicPath: "/tft/euw/Mock%20both-MOCK" },
    ],
  });
  await prefer(linkId, true, true);
  expect(await summaryOf(linkId)).toMatchObject({
    topRanks: [],
    games: [{ publicPath: null }, { publicPath: null }],
  });
});

test("a refresh queues every part of the account once, and not one that runs", async () => {
  const { linkId, accountId } = await linked("both");
  const running = { leaseId: newId(), leaseUntil: new Date(Date.now() + 60_000) };
  await inDb((db) => db.update(accountSync).set(running).where(eq(accountSync.scope, "tft")));
  await inDb((db) =>
    db.update(accountSync).set({ failures: 3 }).where(eq(accountSync.scope, "lol")),
  );
  expect(await service.requestRefresh(call(), { linkId })).toMatchObject({
    data: { status: "queued" },
  });
  expect(fakes.sent.map((body) => riotSyncMessageSchema.parse(body).scope)).toEqual([
    "riot_account",
    "lol",
  ]);
  const rows = await syncsOf(accountId);
  expect(rows.find(({ scope }) => scope === "lol")).toMatchObject({
    priorityTier: 0,
    failures: 0,
    leaseId: QUEUED_LEASE,
  });
  expect(rows.find(({ scope }) => scope === "tft")).toMatchObject(running);
  expect(await summaryOf(linkId)).toMatchObject({
    games: [{ sync: { status: "queued" } }, { sync: { status: "running" } }],
  });
  // One cooldown for the account, on the game that was left alone too.
  const refused = await service.requestRefresh(call(), { linkId });
  expect(refused).toMatchObject(code("COOLDOWN"));
  expect((await summaryOf(linkId))?.games?.[1]?.sync.nextRefreshAt).not.toBeNull();
  await prefer(linkId, false, true);
  expect(await service.requestRefresh(call(), { linkId })).toMatchObject(code("NOT_FOUND"));
  expect(fakes.sent).toHaveLength(2);
});

test("a game's page gets the ranks of that game, from accounts that were read and not paused", async () => {
  const [LOL, TFT] = [115, 120_176];
  const ranked = await linked("both");
  const [unranked, unsynced] = [await linked("unranked"), await linked("friend")];
  const rank = { platformAccountId: ranked.accountId, region: "euw", wins: 9, losses: 4 };
  const capturedAt = new Date();
  await inDb(async (db) => {
    await db.insert(currentRank).values([
      {
        ...rank,
        game: "lol",
        queue: "RANKED_FLEX_SR",
        tier: "GOLD",
        division: "I",
        leaguePoints: 99,
        capturedAt,
      },
      {
        ...rank,
        game: "lol",
        queue: "RANKED_SOLO_5x5",
        tier: "MASTER",
        leaguePoints: 1,
        capturedAt,
      },
      {
        ...rank,
        game: "tft",
        queue: "RANKED_TFT",
        tier: "IRON",
        division: "IV",
        leaguePoints: 0,
        capturedAt,
      },
    ]);
    // The account was read, and its games were not yet.
    await db
      .update(accountSync)
      .set({ lastSuccessAt: null })
      .where(
        and(
          eq(accountSync.platformAccountId, unsynced.accountId),
          inArray(accountSync.scope, ["lol", "tft"]),
        ),
      );
  });
  const linkIds = [ranked, unranked, unsynced].map(({ linkId }) => linkId);
  const read = async (igdbId: number) => {
    const answer = await service.getGameData(call(), { linkIds, igdbId });
    const { items } = dataOf(gamingInternalPhase1bContract.getGameData.result.parse(answer));
    return new Map(
      items.map(({ linkId, ranks, ...item }) => [
        linkId,
        { ...item, tiers: ranks.map(({ tier }) => tier) },
      ]),
    );
  };
  const item = (...tiers: string[]) => ({ playtimeMinutes: null, achievements: null, tiers });
  expect(await read(LOL)).toEqual(
    new Map([
      [ranked.linkId, item("MASTER", "GOLD")],
      [unranked.linkId, item()],
    ]),
  );
  expect(await read(TFT)).toEqual(
    new Map([
      [ranked.linkId, item("IRON")],
      [unranked.linkId, item()],
    ]),
  );
  expect(await read(2963)).toEqual(new Map());
  await prefer(ranked.linkId, false, true);
  expect([...(await read(LOL)).keys()]).toEqual([unranked.linkId]);
});

describe("matches for MyTuums", () => {
  const recent = async (
    linkIds: string[],
    more: { cursor?: string; game?: "tft"; limit?: number },
  ) =>
    dataOf(
      gamingInternalPhase1bContract.listRecentMatches.result.parse(
        await service.listRecentMatches(call(), { linkIds, limit: 2, ...more }),
      ),
    );

  test("come newest first, from every account asked for, each with its link", async () => {
    const [both, friend] = [await linked("both"), await linked("friend")];
    const linkIds = [both.linkId, friend.linkId];
    await played("EUW1_3", [friend, null], { daysAgo: 3 });
    const { startedAt } = await played("EUW1_1", [both, friend], { daysAgo: 1 });
    await played("EUW1_2", [null, both], { daysAgo: 2, game: "tft" });
    await played("EUW1_9", [both], { daysAgo: 400 });

    const first = await recent(linkIds, {});
    expect(first.items.map((it) => [it.matchId, it.linkId])).toEqual([
      ["EUW1_1", friend.linkId],
      ["EUW1_1", both.linkId],
    ]);
    expect(first.items[1]).toEqual({
      v: 1,
      matchId: "EUW1_1",
      linkId: both.linkId,
      game: "lol",
      queue: "420",
      patch: "26.24",
      startedAt,
      durationSeconds: 1800,
      result: "win",
      placement: null,
      unit: { id: "Champion0", name: "Champion0", iconKey: null },
      stats: { kills: 0, deaths: 1, assists: 2, cs: 3 },
      traits: [],
    });
    const second = await recent(linkIds, { cursor: first.nextCursor ?? "" });
    expect(second.items.map((it) => it.matchId)).toEqual(["EUW1_2", "EUW1_3"]);
    // The one of 400 days ago waits for its deletion and is not shown.
    expect(second.nextCursor).toBeNull();

    const tft = await recent(linkIds, { game: "tft" });
    expect(tft.items).toMatchObject([
      { matchId: "EUW1_2", queue: "1100", placement: 2, unit: null, stats: null },
    ]);
    expect(tft.items[0]?.traits).toEqual([{ id: "TFT19_Mage", name: "TFT19_Mage", tier: 2 }]);
    expect(
      await service.listRecentMatches(call(), { linkIds, limit: 2, cursor: "bm8" }),
    ).toMatchObject(code("BAD_CURSOR"));

    await prefer(both.linkId, false, true);
    const items = (await recent(linkIds, { limit: 10 })).items;
    expect(new Set(items.map((it) => it.linkId))).toEqual(new Set([friend.linkId]));
  });

  test("a card is one's own side, and nobody's while paused or in a match of others", async () => {
    const [both, friend] = [await linked("both"), await linked("friend")];
    const { startedAt } = await played("EUW1_1", [both, friend]);
    await played("EUW1_2", [friend]);
    const card = (matchId: string) =>
      service.getMatchCard(call(), { linkId: both.linkId, matchId });
    const own = dataOf(
      gamingInternalPhase1bContract.getMatchCard.result.parse(await card("EUW1_1")),
    );
    expect(own).toMatchObject({ unit: { id: "Champion0" }, matchStartedAt: startedAt, startedAt });
    for (const matchId of ["EUW1_2", "EUW1_404", "\0"]) {
      expect(await card(matchId)).toMatchObject(code("NOT_FOUND"));
    }
    await prefer(both.linkId, false, true);
    expect(await card("EUW1_1")).toMatchObject(code("NOT_FOUND"));
  });

  test("shared matches show both sides once, count them all, and need both accounts", async () => {
    const [both, friend, other] = [
      await linked("both"),
      await linked("friend"),
      await linked("lolOnly"),
    ];
    // The viewer played the first one with two accounts.
    await played("EUW1_1", [both, friend, other], { daysAgo: 1, teams: [100, 100, 200] });
    await played("EUW1_2", [friend, both], { daysAgo: 2 });
    await played("EUW1_3", [both, friend], { daysAgo: 3, game: "tft", teams: [] });
    await played("EUW1_4", [both, null], { daysAgo: 1 });
    const shared = async (more: { cursor?: string; game?: "tft" }) =>
      dataOf(
        gamingInternalPhase1bContract.getSharedMatches.result.parse(
          await service.getSharedMatches(call(), {
            viewerLinkIds: [both.linkId, other.linkId],
            targetLinkIds: [friend.linkId],
            limit: 2,
            ...more,
          }),
        ),
      );
    const first = await shared({});
    expect(first).toMatchObject({
      total: 3,
      totalIsCapped: false,
      items: [
        {
          matchId: "EUW1_1",
          sameTeam: true,
          viewerCard: { unit: { id: "Champion0" } },
          targetCard: { unit: { id: "Champion1" } },
        },
        {
          matchId: "EUW1_2",
          sameTeam: false,
          viewerCard: { unit: { id: "Champion1" } },
          targetCard: { unit: { id: "Champion0" } },
        },
      ],
    });
    expect(first.items).toHaveLength(2);
    const second = await shared({ cursor: first.nextCursor ?? "" });
    // Without teams, two players are not "on the same one".
    expect(second).toMatchObject({ total: 3, nextCursor: null });
    expect(second.items).toMatchObject([{ matchId: "EUW1_3", sameTeam: false }]);
    expect(await shared({ game: "tft" })).toMatchObject({ total: 1 });
    await prefer(friend.linkId, false, true);
    expect(await shared({})).toEqual({
      items: [],
      nextCursor: null,
      total: 0,
      totalIsCapped: false,
    });
  });
});

describe("a public profile", () => {
  test("is found by its Riot ID alone, in any spelling, and only while it is public", async () => {
    const hidden = { decision: "not_found" };
    const { linkId, accountId } = await linked("both");
    expect(await resolve("Mock both")).toEqual(hidden);
    await prefer(linkId, true);
    const rev = (await accountOf(linkId))?.rev;
    expect(await resolve("Mock both")).toEqual({
      decision: "ok",
      accountId,
      canonicalSlug: "Mock both-MOCK",
      rev,
      privacyEpoch: await epoch(),
    });
    expect(await resolve("mock BOTH")).toEqual({
      decision: "redirect_case",
      canonicalPath: "/lol/euw/Mock%20both-MOCK",
    });
    expect(await resolve("Mock both", { region: "na" })).toEqual(hidden);
    expect(await resolve("Mock nobody")).toEqual(hidden);
    await prefer(linkId, true, true);
    expect(await resolve("Mock both")).toEqual(hidden);
    await service.unlinkAccount(call(), { linkId });
    expect(await resolve("Mock both")).toEqual(hidden);
  });

  test("two accounts with one name: whoever is public, then whoever had it last", async () => {
    const [before, now] = [await published("both"), await linked("friend")];
    const { displayName, tagLine, searchKey } = (await accountOf(before.linkId)) ?? {};
    await inDb((db) =>
      db
        .update(platformAccount)
        .set({ displayName, tagLine, searchKey })
        .where(eq(platformAccount.id, now.accountId)),
    );
    const found = async () => {
      const answer = await resolve("Mock both");
      return answer.decision === "ok" ? answer.accountId : null;
    };
    expect(await found()).toBe(before.accountId);
    await prefer(now.linkId, true);
    const seen = (accountId: string, lastSuccessAt: Date) =>
      inDb((db) =>
        db
          .update(accountSync)
          .set({ lastSuccessAt })
          .where(
            and(
              eq(accountSync.platformAccountId, accountId),
              eq(accountSync.scope, "riot_account"),
            ),
          ),
      );
    await seen(now.accountId, new Date(Date.now() + 2_000));
    expect(await found()).toBe(now.accountId);
    await seen(before.accountId, new Date(Date.now() + 4_000));
    expect(await found()).toBe(before.accountId);
    await prefer(before.linkId, true, true);
    expect(await found()).toBe(now.accountId);
  });

  test("shows its ranks, their history and its matches in pages, and nobody else", async () => {
    const [both, friend] = [await published("both"), await published("friend")];
    const rank = {
      platformAccountId: both.accountId,
      game: "lol" as const,
      queue: "RANKED_SOLO_5x5",
      region: "euw",
      tier: "GOLD",
      division: "II",
      leaguePoints: 50,
      wins: 10,
      losses: 5,
    };
    const day = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10);
    await inDb(async (db) => {
      await db.insert(currentRank).values({ ...rank, capturedAt: new Date() });
      await db
        .insert(rankSnapshot)
        .values([0, 1, 500].map((ago) => ({ ...rank, capturedOn: day(ago) })));
    });
    for (let index = 0; index < 21; index += 1) {
      await played(`EUW1_${index}`, [both, friend], { daysAgo: index + 1 });
    }
    const page = await profileOf(both);
    if (page.status !== "ok") throw new Error("Hidden.");
    const { data } = page;
    expect(page.rev).toBe((await accountOf(both.linkId))?.rev);
    expect(data).toMatchObject({
      game: "lol",
      region: "euw",
      gameName: "Mock both",
      tagLine: "MOCK",
      ranks: [{ tier: "GOLD", leaguePoints: 50 }],
      sync: { status: "ok", nextRefreshAt: null },
    });
    expect(data.rankHistory?.map((point) => point.capturedAt.slice(0, 10))).toEqual([
      day(1),
      day(0),
    ]);
    expect(data.recentMatches).toHaveLength(20);

    const older = await profileOf(both, data.nextCursor ?? "");
    if (older.status !== "ok") throw new Error("Hidden.");
    expect(older.data.recentMatches.map((it) => it.matchId)).toEqual(["EUW1_20"]);
    expect(older.data.rankHistory).toBeUndefined();

    const matchPage = await stats.loadMatchPage(call(), {
      accountId: both.accountId,
      game: "lol",
      matchId: "EUW1_0",
    });
    expect(dataOf(statsPublicPhase1bContract.loadMatchPage.result.parse(matchPage))).toMatchObject({
      status: "ok",
      data: { gameName: "Mock both", match: { unit: { id: "Champion0" } } },
    });
    // Before parsing, which would hide a field too many: nobody else and no link.
    const raw = JSON.stringify([
      await stats.loadProfilePage(call(), { accountId: both.accountId, game: "lol" }),
      matchPage,
    ]);
    for (const other of [friend.accountId, friend.linkId, both.linkId, "friend", "Champion1"]) {
      expect(raw).not.toContain(other);
    }
    expect(raw).not.toMatch(/mock-/);
  });

  test("closes every method at once, for the same answer as an unknown one", async () => {
    const [both, friend] = [await published("both"), await linked("friend")];
    await played("EUW1_1", [both]);
    await played("EUW1_2", [friend]);
    const at = { accountId: both.accountId, game: "lol" as const };
    const matchOf = (matchId: string) => stats.loadMatchPage(call(), { ...at, matchId });
    expect(await matchOf("EUW1_1")).toMatchObject({ data: { status: "ok" } });
    // Another player's match, one of another game, and an address with a NUL.
    expect(await matchOf("EUW1_2")).toEqual({ ok: true, data: NOT_FOUND });
    expect(await stats.loadMatchPage(call(), { ...at, game: "tft", matchId: "EUW1_1" })).toEqual({
      ok: true,
      data: NOT_FOUND,
    });
    expect(await resolve("Mock\0 nobody")).toEqual({ decision: "not_found" });

    await prefer(both.linkId, true, true);
    for (const accountId of [both.accountId, friend.accountId, newId()]) {
      const input = { accountId, game: "lol" as const };
      const answers = [
        await stats.loadProfilePage(call(), input),
        await stats.loadMatchPage(call(), { ...input, matchId: "EUW1_1" }),
        await stats.requestPublicRefresh(call(), input),
      ];
      for (const answer of answers) expect(answer).toEqual({ ok: true, data: NOT_FOUND });
    }
    expect(fakes.sent).toEqual([]);
  });

  test("can be refreshed by anyone, once in 15 minutes", async () => {
    const both = await published("both");
    const refresh = () =>
      stats.requestPublicRefresh(call(), { accountId: both.accountId, game: "lol" });
    const rev = (await accountOf(both.linkId))?.rev ?? 0;
    const answers = await Promise.all([refresh(), refresh(), refresh()]);
    for (const answer of answers) expect(answer).toEqual({ ok: true, data: { status: "queued" } });
    expect(fakes.sent.map(({ scope }) => scope)).toEqual(["riot_account", "lol", "tft"]);
    // A cached page would otherwise still offer the button.
    expect((await accountOf(both.linkId))?.rev).toBe(rev + 1);
    const page = await profileOf(both);
    expect(page).toMatchObject({ data: { sync: { status: "queued" } } });

    // As gaming-ingest ends a sync.
    await inDb((db) =>
      db
        .update(accountSync)
        .set({ leaseId: null, leaseUntil: null, nextSyncAt: new Date(Date.now() + DAY_MS) }),
    );
    const again = dataOf(
      statsPublicPhase1bContract.requestPublicRefresh.result.parse(await refresh()),
    );
    if (again.status !== "cooldown") throw new Error(again.status);
    expect(Date.parse(again.retryAt)).toBeGreaterThan(Date.now() + 14 * 60_000);
    expect(fakes.sent).toHaveLength(3);
  });
});

describe("opting out", () => {
  test("nobody who opts out of FACEIT is sent to Riot, or opts out there", async () => {
    await linked("friend");
    const answer = await stats.beginOptOut(call(), { locale: "en", provider: "faceit" });
    expect(answer).toEqual(code("PROVIDER_DISABLED"));
    const input = await optOutInput(PUUIDS.friend);
    providers.requests.length = 0;
    expect(await stats.completeOptOut(call(), { ...input, provider: "faceit" })).toEqual({
      ok: true,
      data: { status: "unavailable" },
    });
    expect(providers.requests).toEqual([]);
    expect([await count(platformAccount), await count(suppression)]).toEqual([1, 0]);
  });

  test("sends the person to Riot, and back to the page of their language", async () => {
    for (const [locale, path] of [
      ["en", "/opt-out/callback"],
      ["fr", "/fr/opt-out/callback"],
    ] as const) {
      const answer = await stats.beginOptOut(call(), { locale });
      const { authorizeUrl, state } = dataOf(
        statsPublicPhase1bContract.beginOptOut.result.parse(answer),
      );
      const query = new URL(authorizeUrl).searchParams;
      expect(query.get("redirect_uri")).toBe(`https://stats.example.test${path}`);
      expect(query.get("state")).toBe(state);
      expect(query.get("scope")).toBe("openid");
      expect(query.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    }
    expect(await optOut("neither", "fr")).toEqual({ status: "done" });
  });

  test("deletes the account and its matches, and tells MyTuums which link ended", async () => {
    const [both, friend] = [await published("both"), await linked("friend")];
    await played("EUW1_1", [both, null]);
    await played("EUW1_2", [both, friend]);
    const before = await epoch();
    expect(await optOut("both")).toEqual({ status: "done" });

    expect(await accountOf(both.linkId)).toBeUndefined();
    const left = await inDb((db) => db.select().from(match));
    expect(left.map((row) => row.providerMatchId)).toEqual(["EUW1_2"]);
    expect(await sidesLeft()).toEqual([friend.accountId]);
    expect(await epoch()).toBe(before + 1);
    expect(await inDb((db) => db.select().from(suppression))).toMatchObject([
      { provider: "riot", accountHmac: hashAccount(PRIVACY_HMAC_KEY, "riot", PUUIDS.both) },
    ]);
    expect(await resolve("Mock both")).toEqual({ decision: "not_found" });

    const jobs = createInternalService(env, { ...app, caller: "core-jobs" });
    // MyTuums can have missed its daily check for three months, and no longer.
    const missed = newId();
    await inDb((db) =>
      db.insert(endedLink).values([
        { linkId: missed, endedAt: sql`now() - interval '89 days'` },
        { linkId: newId(), endedAt: sql`now() - interval '91 days'` },
      ]),
    );
    // One link to a page, so that the cursor has to pass through both lists.
    const listed = { linkIds: new Set<string>(), endedLinkIds: new Set<string>() };
    let cursor: string | undefined;
    do {
      const page = dataOf(
        gamingInternalContract.reconcileLinks.result.parse(
          await jobs.reconcileLinks(call(), { limit: 1, cursor }),
        ),
      );
      for (const id of page.linkIds) listed.linkIds.add(id);
      for (const id of page.endedLinkIds ?? []) listed.endedLinkIds.add(id);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(listed).toEqual({
      linkIds: new Set([friend.linkId]),
      endedLinkIds: new Set([both.linkId, missed]),
    });
    // The link that ended cannot come back by a request that arrives late.
    const late = { ...(await linkInput("both")), linkId: both.linkId };
    expect(await service.linkAccount(call(), late)).toMatchObject(code("LINK_ENDED"));
  });

  test("answers and stores the same for an account that was never here", async () => {
    await linked("both");
    const before = await epoch();
    const answers = [await optOut("both"), await optOut("master"), await optOut("master")];
    expect(answers).toEqual([{ status: "done" }, { status: "done" }, { status: "done" }]);
    expect(await count(suppression)).toBe(2);
    expect(await epoch()).toBe(before + 1);
    expect(await count(endedLink)).toBe(1);
  });

  test("writes the journal first, without a PUUID or a name", async () => {
    const { linkId } = await linked("both");
    let seen = 0;
    fakes.before.put = async () => {
      seen = await count(platformAccount);
    };
    await optOut("both");
    expect(seen).toBe(1);
    const [[name, body] = ["", ""]] = fakes.journal;
    const accountHmac = hashAccount(PRIVACY_HMAC_KEY, "riot", PUUIDS.both);
    const entry = z.record(z.string(), z.unknown()).parse(JSON.parse(body));
    expect(entry).toMatchObject({ idNamespace: "global", keyVersion: 1, accountHmac });
    expect(Object.keys(entry)).toEqual(["idNamespace", "keyVersion", "accountHmac", "optedOutAt"]);
    expect(name).toContain(accountHmac);
    expect(name + body).not.toMatch(/mock|both/i);

    // No journal, no opt-out: a restore could bring the account back unnoticed.
    const friend = await linked("friend");
    fakes.before.put = () => Promise.reject(new Error("The bucket is down."));
    await expect(optOut("friend")).rejects.toThrow(/^gaming-api failed to answer completeOptOut/);
    expect(await accountOf(friend.linkId)).toBeDefined();
    expect(await count(endedLink, eq(endedLink.linkId, linkId))).toBe(1);
  });

  test("a state or a code that is old, used or invented changes nothing", async () => {
    await linked("both");
    const good = await optOutInput(PUUIDS.both);
    const other = await optOutInput(PUUIDS.both);
    const [locale = "", endsAt = "", ...rest] = good.state.split(".");
    const later = [locale, Number(endsAt) + 60_000, ...rest].join(".");
    const inputs = [
      { ...good, state: later },
      { ...good, state: "s".repeat(80) },
      { ...good, state: other.state },
    ];
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000 });
    try {
      const answer = await stats.completeOptOut(call(), good);
      expect(answer).toEqual({ ok: true, data: { status: "expired" } });
    } finally {
      vi.useRealTimers();
    }
    for (const input of inputs) {
      expect(await stats.completeOptOut(call(), input)).toEqual({
        ok: true,
        data: { status: "expired" },
      });
    }
    const failing = { ...good, code: MOCK_RIOT_CODES.serverError };
    expect(await stats.completeOptOut(call(), failing)).toEqual({
      ok: true,
      data: { status: "unavailable" },
    });
    expect([await count(platformAccount), await count(suppression), fakes.journal.size]).toEqual([
      1, 0, 0,
    ]);
    expect(await stats.completeOptOut(call(), good)).toMatchObject({ data: { status: "done" } });
    expect(await stats.completeOptOut(call(), good)).toMatchObject({ data: { status: "expired" } });
  });

  test("the Cron finishes what was cut off and repeats what a restore lost, once", async () => {
    const both = await linked("both");
    await played("EUW1_1", [both]);
    const before = await epoch();
    // The database goes away right after the journal was written.
    const { DATABASE_URL } = env;
    const cut = createPublicService({ ...env, DATABASE_URL: `${DATABASE_URL}x` }, statsWeb);
    await expect(
      cut.completeOptOut(call(), await optOutInput(PUUIDS.both)).then((answer) => {
        if (!answer.ok) throw new Error(answer.error.code);
      }),
    ).rejects.toThrow();
    expect([fakes.journal.size, await count(platformAccount)]).toEqual([1, 1]);

    const paused: GamingEnv = { ...env, INGEST_MODE: "paused" };
    await runCron(paused);
    const state = async () => ({
      accounts: await count(platformAccount),
      matches: await count(match),
      suppressed: await count(suppression),
      ended: await inDb((db) => db.select().from(endedLink)),
      epoch: await epoch(),
      journal: [...fakes.journal],
    });
    const done = await state();
    expect(done).toMatchObject({ accounts: 0, matches: 0, suppressed: 1, epoch: before + 1 });
    expect(done.ended.map(({ linkId }) => linkId)).toEqual([both.linkId]);
    await runCron(paused);
    expect(await state()).toEqual(done);

    // A database from before the opt-out: the account is back, and the opt-out unknown.
    await inDb(async (db) => {
      await db.delete(suppression);
      await db.delete(endedLink);
      const restored = { ...both, provider: "riot" as const, providerAccountId: PUUIDS.both };
      const linkedAt = new Date(Date.now() - DAY_MS);
      await db
        .insert(platformAccount)
        .values({ ...restored, id: both.accountId, displayName: "Mock both", linkedAt });
    });
    // With a second entry, so that the journal has two pages.
    await optOut("master");
    await runCron(paused);
    expect(await state()).toMatchObject({ accounts: 0, suppressed: 2, epoch: before + 2 });
  });

  test("a new link after a new sign-in ends it, and the journal does not undo that", async () => {
    await linked("both");
    await optOut("both");
    await optOut("master");
    const input = await linkInput("both");
    expect(await service.linkAccount(call(), input)).toMatchObject({ data: { created: true } });
    expect(await accountOf(input.linkId)).toMatchObject({ publicProfile: false });
    // Only the one of this account.
    expect(await count(suppression)).toBe(1);
    expect(fakes.journal.size).toBe(2);

    await runCron({ ...env, INGEST_MODE: "paused" });
    expect(await accountOf(input.linkId)).toBeDefined();
    expect(await count(suppression)).toBe(1);
    expect(fakes.journal.size).toBe(1);
  });

  test("a link and an opt-out at the same moment leave one of the two, never both", async () => {
    for (let round = 0; round < 5; round += 1) {
      const [input, leaving] = [await linkInput("both"), await optOutInput(PUUIDS.both)];
      await Promise.all([
        service.linkAccount(call(), input),
        stats.completeOptOut(call(), leaving),
      ]);
      expect((await count(platformAccount)) + (await count(suppression))).toBe(1);
      await inDb(async (db) => {
        await db.delete(platformAccount);
        await db.delete(suppression);
      });
    }
  });
});

test("the Cron of gaming-ingest deletes matches and rank points after 13 months, and links that ended after 90 days", async () => {
  const both = await linked("both");
  await played("EUW1_1", [both], { daysAgo: 1 });
  await played("EUW1_2", [both], { daysAgo: 400 });
  const rank = {
    platformAccountId: both.accountId,
    game: "lol" as const,
    queue: "RANKED_SOLO_5x5",
    region: "euw",
    tier: "GOLD",
    leaguePoints: 1,
    wins: 1,
    losses: 1,
  };
  await inDb(async (db) => {
    await db.insert(rankSnapshot).values([
      { ...rank, capturedOn: "2020-01-01" },
      { ...rank, capturedOn: new Date().toISOString().slice(0, 10) },
    ]);
    await db.insert(endedLink).values([
      { linkId: newId(), endedAt: sql`now() - interval '91 days'` },
      { linkId: newId(), endedAt: sql`now() - interval '89 days'` },
    ]);
  });
  const rows = async () => [await count(match), await count(rankSnapshot), await count(endedLink)];
  const ingest = { ...env, RIOT_API_KEY: "mock-key" };
  await runSteamCron({ ...ingest, MAINTENANCE_MODE: "writes-blocked" });
  expect(await rows()).toEqual([2, 2, 2]);
  await runSteamCron({ ...ingest, INGEST_MODE: "paused" });
  expect(await rows()).toEqual([1, 1, 1]);
});
