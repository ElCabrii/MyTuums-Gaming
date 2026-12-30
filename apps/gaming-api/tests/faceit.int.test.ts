import { createHash } from "node:crypto";
import {
  gamingInternalContract,
  gamingInternalPhase1bContract,
  statsPublicPhase1bContract,
  type Call,
  type GamingInternalProps,
} from "@mytuums-gaming/contract";
import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { runFaceitCron } from "@mytuums-gaming/gaming-ingest/testing";
import {
  buildMockFaceitCallback,
  MOCK_FACEIT_PLAYERS as PLAYERS,
  MOCK_FACEIT_PRIVATE,
  MOCK_FACEIT_ROOMS as ROOMS,
} from "@mytuums-gaming/providers/mock-server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import * as z from "zod";
import { fakeBindings } from "./bindings.js";
import { startProviders } from "./providers.js";
import type { GamingEnv } from "../src/config.js";
import { runCron } from "../src/cron.js";
import { createInternalService } from "../src/internal-service.js";
import { hashAccount } from "../src/opt-out.js";
import { createPublicService } from "../src/public-service.js";

// FACEIT from the sign-in to the opt-out: real Postgres, the loopback mock, and the Cron of
// gaming-ingest for every sync.

const { accountSync, cs2EloSnapshot, cs2Match, cs2Profile, endedLink } = schema;
const { platformAccount, privacyEpoch, suppression } = schema;
type PlayerName = keyof typeof PLAYERS;

const app: GamingInternalProps = { caller: "core-app", environment: "test" };
const statsWeb = { caller: "stats-web", environment: "test" } as const;
const PRIVACY_HMAC_KEY = "a-local-key-of-at-least-32-characters";
const DAY_MS = 86_400_000;
const CS2_IGDB_ID = 242_408;
const EMPTY = { items: [], nextCursor: null };
const HIDDEN = { ok: true, data: { status: "not_found" } };

let database: TestDatabase;
let providers: Awaited<ReturnType<typeof startProviders>>;
let env: GamingEnv;
let fakes: ReturnType<typeof fakeBindings>;
let service: ReturnType<typeof createInternalService>;
let stats: ReturnType<typeof createPublicService>;
const logged: string[] = [];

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
  expect(lines).toContain('"event":"opt_out_completed"');
  const secrets = Object.values(MOCK_FACEIT_PRIVATE);
  for (const secret of [...secrets, "mock_", "mock-secret", PRIVACY_HMAC_KEY, "opt-out/faceit"]) {
    expect(lines).not.toContain(secret);
  }
  for (const playerId of Object.values(PLAYERS)) expect(lines).not.toContain(playerId);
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
    FACEIT_LINKING_STATUS: "live",
    FACEIT_CLIENT_ID: "mock-link-client",
    FACEIT_CLIENT_SECRET: "mock-secret",
    FACEIT_OPT_OUT_CLIENT_ID: "mock-opt-out-client",
    FACEIT_OPT_OUT_CLIENT_SECRET: "mock-secret",
    PRIVACY_HMAC_KEY,
    STATS_ORIGIN: "https://stats.example.test",
    ...providers.env,
  };
  service = createInternalService(env, app);
  stats = createPublicService(env, statsWeb);
  providers.requests.length = 0;
  await withDb(database.migratorUrl, async (db) => {
    for (const table of [platformAccount, endedLink, suppression]) await db.delete(table);
  });
});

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
const count = (table: Parameters<Database["$count"]>[0]) => inDb((db) => db.$count(table));
const epoch = async () => (await inDb((db) => db.select().from(privacyEpoch)))[0]?.epoch ?? 0;

/** One minute of gaming-ingest. */
const sync = () => runFaceitCron({ ...env, RIOT_API_KEY: "mock-key", FACEIT_API_KEY: "mock-key" });

const codeVerifier = "v".repeat(43);
const signIn = {
  state: "s".repeat(32),
  nonce: "n".repeat(32),
  codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
  returnTo: "https://mytuums.com/settings/gaming/callback/faceit",
};
/** What MyTuums sends after a sign-in at FACEIT. */
async function linkInput(name: PlayerName, existingUserLinkIds: string[] = []) {
  const begun = dataOf(await service.beginLink(call(), { provider: "faceit", ...signIn }));
  const callback = buildMockFaceitCallback({ ...begun, playerId: PLAYERS[name] });
  const proof = {
    kind: "faceit_oauth" as const,
    code: callback.get("code") ?? "",
    codeVerifier,
    nonce: signIn.nonce,
    redirectUri: signIn.returnTo,
    issuer: callback.get("iss") ?? "",
  };
  return { provider: "faceit" as const, linkId: newId(), existingUserLinkIds, proof };
}
const accountOf = async (linkId: string) =>
  (
    await inDb((db) => db.select().from(platformAccount).where(eq(platformAccount.linkId, linkId)))
  )[0];
const syncOf = async (accountId: string) =>
  (
    await inDb((db) =>
      db.select().from(accountSync).where(eq(accountSync.platformAccountId, accountId)),
    )
  )[0];

async function linked(name: PlayerName) {
  const input = await linkInput(name);
  dataOf(await service.linkAccount(call(), input));
  const { linkId } = input;
  return { linkId, accountId: (await accountOf(linkId))?.id ?? "" };
}
let revision = 1;
const prefer = (linkId: string, publicProfile: boolean, paused = false) =>
  service.updateLinkPreferences(call(), {
    linkId,
    linkRevision: (revision += 1),
    publicProfile,
    syncLibrary: true,
    paused,
  });
/** Linked, public, and read once. */
async function published(name: PlayerName) {
  const link = await linked(name);
  await prefer(link.linkId, true);
  await sync();
  return link;
}

const summaryOf = async (linkId: string, from = service) =>
  dataOf(
    gamingInternalContract.getUserGamingSummary.result.parse(
      await from.getUserGamingSummary(call(), { linkIds: [linkId] }),
    ),
  ).accounts[0];
const gameData = async (linkIds: string[], from = service) =>
  dataOf(
    gamingInternalPhase1bContract.getGameData.result.parse(
      await from.getGameData(call(), { linkIds, igdbId: CS2_IGDB_ID }),
    ),
  ).items;
const listOf = async (linkIds: string[], cursor?: string, limit = 20) =>
  dataOf(
    gamingInternalPhase1bContract.listCs2Matches.result.parse(
      await service.listCs2Matches(call(), { linkIds, cursor, limit }),
    ),
  );
const sharedOf = async (viewer: string, target: string, cursor?: string, limit = 20) =>
  dataOf(
    gamingInternalPhase1bContract.getSharedCs2Matches.result.parse(
      await service.getSharedCs2Matches(call(), {
        viewerLinkIds: [viewer],
        targetLinkIds: [target],
        cursor,
        limit,
      }),
    ),
  );
const resolve = async (nickname: string) =>
  dataOf(
    statsPublicPhase1bContract.resolveCs2Profile.result.parse(
      await stats.resolveCs2Profile(call(), { nickname }),
    ),
  );
const profileOf = async (accountId: string, cursor?: string) =>
  dataOf(
    statsPublicPhase1bContract.loadCs2ProfilePage.result.parse(
      await stats.loadCs2ProfilePage(call(), { accountId, cursor }),
    ),
  );

/** From the button on stats-web to its page after the sign-in. */
async function optOutInput(name: PlayerName, locale: "en" | "fr" = "en") {
  const begun = dataOf(
    statsPublicPhase1bContract.beginOptOut.result.parse(
      await stats.beginOptOut(call(), { locale, provider: "faceit" }),
    ),
  );
  const callback = buildMockFaceitCallback({ ...begun, playerId: PLAYERS[name] });
  return {
    provider: "faceit" as const,
    code: callback.get("code") ?? "",
    state: begun.state,
    issuer: callback.get("iss") ?? "",
  };
}
const optOut = async (name: PlayerName) =>
  dataOf(await stats.completeOptOut(call(), await optOutInput(name)));

/** The two hold this player's own numbers, and nobody else's. */
const FACEIT_DETAILS = z.object({ level: z.number(), elo: z.number() });

describe("a link", () => {
  test("goes from the sign-in to the first sync, and leaves nothing when it ends", async () => {
    const begun = dataOf(await service.beginLink(call(), { provider: "faceit", ...signIn }));
    const query = new URL(begun.authorizeUrl).searchParams;
    expect(query.get("client_id")).toBe("mock-link-client");
    expect(query.get("scope")).toBe("openid");
    expect(query.get("redirect_uri")).toBe(signIn.returnTo);

    const input = await linkInput("player");
    const answer = await service.linkAccount(call(), input);
    const linkedOnce = { displayName: "mock_player", created: true, reusedLinkId: null };
    expect(answer).toEqual({ ok: true, data: linkedOnce });
    // The answer was lost: the code is spent, and the same link must still be found.
    const retried = { ...linkedOnce, created: false };
    expect(await service.linkAccount(call(), input)).toEqual({ ok: true, data: retried });
    const { linkId } = input;
    expect(await summaryOf(linkId)).toMatchObject({
      provider: "faceit",
      steam: null,
      faceit: null,
      publicPath: null,
      sync: { status: "queued" },
    });

    await sync();
    await prefer(linkId, true);
    const summary = await summaryOf(linkId);
    expect(summary).toMatchObject({ steam: null, publicPath: "/cs2/mock_player" });
    expect(summary?.sync.status).toBe("ok");
    expect(FACEIT_DETAILS.safeParse(summary?.faceit).success).toBe(true);
    expect(await gameData([linkId])).toEqual([
      { linkId, playtimeMinutes: null, achievements: null, ranks: [], faceit: summary?.faceit },
    ]);

    expect(await service.unlinkAccount(call(), { linkId })).toMatchObject({
      data: { removed: true },
    });
    for (const table of [platformAccount, accountSync, cs2Profile, cs2EloSnapshot, cs2Match]) {
      expect(await count(table)).toBe(0);
    }
  });

  test.each<[string, Partial<Awaited<ReturnType<typeof linkInput>>["proof"]>]>([
    ["another issuer", { issuer: "https://evil.example" }],
    ["no issuer", { issuer: undefined }],
    ["another verifier", { codeVerifier: "w".repeat(43) }],
  ])("a proof with %s links nobody", async (_name, change) => {
    const input = await linkInput("player");
    const answer = await service.linkAccount(call(), {
      ...input,
      proof: { ...input.proof, ...change },
    });
    expect(answer).toMatchObject(code("PROOF_INVALID"));
    expect(await count(platformAccount)).toBe(0);
  });

  test("a second sign-in takes over the new nickname, keeps the link and reads again", async () => {
    // FACEIT's sign-in and its statistics can disagree for a while after a rename.
    const { linkId, accountId } = await linked("renamed");
    await sync();
    const synced = await accountOf(linkId);
    expect(synced).toMatchObject({ displayName: "mock_renamed", searchKey: "mock_renamed" });

    const another = await linkInput("renamed", [linkId]);
    expect(await service.linkAccount(call(), another)).toEqual({
      ok: true,
      data: { displayName: "mock_before", created: false, reusedLinkId: linkId },
    });
    expect(await accountOf(another.linkId)).toBeUndefined();
    expect(await accountOf(linkId)).toMatchObject({
      displayName: "mock_before",
      searchKey: "mock_before",
      rev: (synced?.rev ?? 0) + 1,
    });
    const due = await syncOf(accountId);
    expect(due).toMatchObject({ priorityTier: 0, failures: 0 });
    expect(due?.nextSyncAt?.getTime()).toBeLessThanOrEqual(Date.now() + 1000);

    // Not of somebody else, and a paused account stays out of the queue.
    expect(await service.linkAccount(call(), await linkInput("renamed"))).toMatchObject(
      code("ALREADY_LINKED"),
    );
    await prefer(linkId, true, true);
    dataOf(await service.linkAccount(call(), await linkInput("renamed", [linkId])));
    expect((await syncOf(accountId))?.nextSyncAt).toBeNull();
  });

  test("an account that FACEIT closed loses its numbers, and can still be unlinked", async () => {
    const { linkId } = await linked("closed");
    await sync();
    expect(await summaryOf(linkId)).toMatchObject({ faceit: null, publicPath: null });
    expect(await gameData([linkId])).toEqual([]);
    expect(await service.unlinkAccount(call(), { linkId })).toMatchObject({
      data: { removed: true },
    });
  });

  test("somebody who never played CS2 has an account and no game", async () => {
    const { linkId } = await linked("unplayed");
    await sync();
    expect(await summaryOf(linkId)).toMatchObject({ faceit: { level: null, lifetime: null } });
    expect(await gameData([linkId])).toEqual([]);
  });

  test("a refresh is one in 15 minutes, and sends no message to Riot's queue", async () => {
    const { linkId } = await linked("player");
    await sync();
    const refresh = () => service.requestRefresh(call(), { linkId });
    expect(await refresh()).toMatchObject({ ok: true, data: { status: "queued" } });
    expect(await refresh()).toMatchObject(code("COOLDOWN"));
    expect(fakes.sent).toEqual([]);
  });
});

describe("matches", () => {
  test("are listed page by page, one card for each map", async () => {
    const [player, friend] = [await linked("player"), await linked("friend")];
    await sync();
    const all = await listOf([player.linkId]);
    expect(all.items.map(({ matchId }) => matchId)).toEqual([
      ROOMS.withFriend,
      ROOMS.againstFriend,
      ROOMS.drawnWithFriend,
      `${ROOMS.series}.2`,
      ROOMS.series,
    ]);
    expect(all.items.map(({ result }) => result)).toEqual(["win", "win", "draw", "loss", "win"]);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listOf([player.linkId, friend.linkId], cursor, 3);
      seen.push(...page.items.map((it) => `${it.linkId} ${it.matchId}`));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect([seen.length, new Set(seen).size]).toEqual([8, 8]);

    const forged = await service.listCs2Matches(call(), {
      linkIds: [player.linkId],
      cursor: "WzEsMl0",
      limit: 5,
    });
    expect(forged).toMatchObject(code("BAD_CURSOR"));
    // By its owner alone.
    const cardOf = (linkId: string, matchId: string) =>
      service.getCs2MatchCard(call(), { linkId, matchId });
    const card = gamingInternalPhase1bContract.getCs2MatchCard.result.parse(
      await cardOf(player.linkId, `${ROOMS.series}.2`),
    );
    expect(card).toMatchObject({ data: { roomId: ROOMS.series, roundsWon: 5, roundsLost: 13 } });
    expect(await cardOf(friend.linkId, ROOMS.series)).toMatchObject(code("NOT_FOUND"));
  });

  test("two players share each map once, on the same side unless a draw hides it", async () => {
    const [player, friend] = [await linked("player"), await linked("friend")];
    await sync();
    const shared = await sharedOf(player.linkId, friend.linkId);
    expect(shared).toMatchObject({ total: 3, totalIsCapped: false, nextCursor: null });
    expect(shared.items.map(({ matchId, sameTeam }) => [matchId, sameTeam])).toEqual([
      [ROOMS.withFriend, true],
      [ROOMS.againstFriend, false],
      [ROOMS.drawnWithFriend, null],
    ]);
    const first = await sharedOf(player.linkId, friend.linkId, undefined, 2);
    const rest = await sharedOf(player.linkId, friend.linkId, first.nextCursor ?? "", 2);
    expect([first.items.length, first.total]).toEqual([2, 3]);
    expect(rest.items.map(({ matchId }) => matchId)).toEqual([ROOMS.drawnWithFriend]);
    expect([rest.total, rest.nextCursor]).toEqual([3, null]);

    await prefer(friend.linkId, false, true);
    expect(await sharedOf(player.linkId, friend.linkId)).toMatchObject({ ...EMPTY, total: 0 });
  });

  test("the count of shared maps stops at 1,000", async () => {
    const [player, friend] = [await linked("player"), await linked("friend")];
    await inDb((db) =>
      db.execute(sql`insert into cs2_match
        select account.id, 'room-' || n, 1, now() - n * interval '1 minute', 'de_nuke', 'win',
          13, 5, 20, 10, 5, 50, 3, null
        from platform_account account, generate_series(1, 1001) n`),
    );
    const shared = await sharedOf(player.linkId, friend.linkId, undefined, 2);
    expect(shared).toMatchObject({ total: 1000, totalIsCapped: true });
    expect(shared.items).toHaveLength(2);
  });

  test("what is older than 13 months is not shown, even before it is deleted", async () => {
    const [player, friend] = [await published("player"), await linked("friend")];
    await sync();
    await inDb(async (db) => {
      await db.execute(sql`delete from cs2_match`);
      await db.execute(sql`insert into cs2_match
        select id, 'old-room', 1, now() - interval '14 months', 'de_nuke', 'win',
          13, 5, 20, 10, 5, 50, 3, null from platform_account`);
      await db.execute(
        sql`update cs2_elo_snapshot set captured_on = captured_on - interval '14 months'`,
      );
    });
    expect(await count(cs2Match)).toBe(2);
    expect(await listOf([player.linkId])).toEqual(EMPTY);
    expect(await sharedOf(player.linkId, friend.linkId)).toMatchObject({ ...EMPTY, total: 0 });
    const input = { linkId: player.linkId, matchId: "old-room" };
    expect(await service.getCs2MatchCard(call(), input)).toMatchObject(code("NOT_FOUND"));
    expect(await profileOf(player.accountId)).toMatchObject({
      data: { eloHistory: [], recentMatches: [] },
    });
  });
});

describe("a public page", () => {
  test("is found by the exact nickname, and shows nobody else", async () => {
    const [player, friend] = [await published("player"), await linked("friend")];
    await sync();
    expect(await resolve("mock_player")).toMatchObject({
      decision: "ok",
      accountId: player.accountId,
    });
    for (const nickname of ["Mock_Player", "mock_friend", "nobody"]) {
      expect(await resolve(nickname)).toEqual({ decision: "not_found" });
    }
    const page = await profileOf(player.accountId);
    if (page.status !== "ok") throw new Error("Hidden.");
    expect(page.data.nickname).toBe("mock_player");
    expect(page.data.recentMatches).toHaveLength(5);
    expect(page.data.eloHistory).toHaveLength(1);

    const input = { accountId: player.accountId, matchId: ROOMS.withFriend };
    const matchPage = await stats.loadCs2MatchPage(call(), input);
    expect(statsPublicPhase1bContract.loadCs2MatchPage.result.parse(matchPage)).toMatchObject({
      data: { status: "ok", data: { nickname: "mock_player" } },
    });
    // Before parsing, which would hide a field too many: nobody else, no link and no ID of FACEIT.
    const raw = JSON.stringify([
      await stats.loadCs2ProfilePage(call(), { accountId: player.accountId }),
      matchPage,
    ]);
    const others = [friend.accountId, friend.linkId, player.linkId, "mock_friend"];
    for (const hidden of [...others, ...Object.values(PLAYERS)]) expect(raw).not.toContain(hidden);
  });

  test("belongs to whoever had the nickname last, and to nobody when that one is private", async () => {
    const [older, newer] = [await published("player"), await linked("friend")];
    await sync();
    // `friend` took over the nickname that `player` gave up, which no sync has seen yet.
    await inDb((db) =>
      db
        .update(platformAccount)
        .set({ displayName: "mock_player", searchKey: "mock_player" })
        .where(eq(platformAccount.id, newer.accountId)),
    );
    await inDb((db) =>
      db
        .update(accountSync)
        .set({ lastSuccessAt: new Date(Date.now() - DAY_MS) })
        .where(eq(accountSync.platformAccountId, older.accountId)),
    );
    await inDb((db) =>
      db
        .update(platformAccount)
        .set({ linkedAt: new Date(Date.now() - 2 * DAY_MS) })
        .where(eq(platformAccount.id, older.accountId)),
    );
    expect(await resolve("mock_player")).toEqual({ decision: "not_found" });
    await prefer(newer.linkId, true);
    expect(await resolve("mock_player")).toMatchObject({ accountId: newer.accountId });
  });

  test("closes every method at once, for the same answer as an unknown one", async () => {
    const [player, friend] = [await published("player"), await linked("friend")];
    await prefer(player.linkId, true, true);
    for (const accountId of [player.accountId, friend.accountId, newId()]) {
      const answers = [
        await stats.loadCs2ProfilePage(call(), { accountId }),
        await stats.loadCs2MatchPage(call(), { accountId, matchId: ROOMS.withFriend }),
        await stats.requestCs2Refresh(call(), { accountId }),
      ];
      for (const answer of answers) expect(answer).toEqual(HIDDEN);
    }
  });

  test("can be refreshed by anyone, once in 15 minutes", async () => {
    const { linkId, accountId } = await published("player");
    const rev = (await accountOf(linkId))?.rev ?? 0;
    const refresh = () => stats.requestCs2Refresh(call(), { accountId });
    for (const answer of await Promise.all([refresh(), refresh(), refresh()])) {
      expect(answer).toEqual({ ok: true, data: { status: "queued" } });
    }
    // A cached page would otherwise still offer the button.
    expect((await accountOf(linkId))?.rev).toBe(rev + 1);
    await sync();
    const again = statsPublicPhase1bContract.requestCs2Refresh.result.parse(await refresh());
    expect(again).toMatchObject({ data: { status: "cooldown" } });
  });
});

test("closing FACEIT hides everything of it at once, and an account can still be unlinked", async () => {
  const [player, friend] = [await published("player"), await linked("friend")];
  await sync();
  const { linkId, accountId } = player;
  const closed: GamingEnv = { ...env, FACEIT_LINKING_STATUS: "coming-soon" };
  const inside = createInternalService(closed, app);
  const outside = createPublicService(closed, statsWeb);

  expect(await summaryOf(linkId)).toMatchObject({ publicPath: "/cs2/mock_player" });
  expect(await summaryOf(linkId, inside)).toMatchObject({
    linkId,
    displayName: "mock_player",
    publicPath: null,
    faceit: null,
  });
  expect(await gameData([linkId], inside)).toEqual([]);
  expect(await inside.listCs2Matches(call(), { linkIds: [linkId], limit: 5 })).toEqual({
    ok: true,
    data: EMPTY,
  });
  const both = { viewerLinkIds: [linkId], targetLinkIds: [friend.linkId], limit: 5 };
  expect(await inside.getSharedCs2Matches(call(), both)).toEqual({
    ok: true,
    data: { ...EMPTY, total: 0, totalIsCapped: false },
  });
  const card = { linkId, matchId: ROOMS.withFriend };
  expect(await inside.getCs2MatchCard(call(), card)).toMatchObject(code("NOT_FOUND"));
  expect(await inside.requestRefresh(call(), { linkId })).toMatchObject(code("NOT_FOUND"));
  expect(await inside.linkAccount(call(), await linkInput("veteran"))).toMatchObject(
    code("PROOF_INVALID"),
  );

  expect(await outside.resolveCs2Profile(call(), { nickname: "mock_player" })).toEqual({
    ok: true,
    data: { decision: "not_found" },
  });
  const answers = [
    await outside.loadCs2ProfilePage(call(), { accountId }),
    await outside.loadCs2MatchPage(call(), { accountId, matchId: ROOMS.withFriend }),
    await outside.requestCs2Refresh(call(), { accountId }),
  ];
  for (const answer of answers) expect(answer).toEqual(HIDDEN);

  expect(await inside.unlinkAccount(call(), { linkId })).toMatchObject({ data: { removed: true } });
});

describe("opting out", () => {
  test("Riot's hashes are the ones from before FACEIT, or every opt-out there would be lost", () => {
    expect(hashAccount(PRIVACY_HMAC_KEY, "riot", "mock-puuid")).toBe(
      "yAxbeCywcON-KnYpIComXt2CuN6k8WB4BzkTtGApdMU",
    );
    expect(hashAccount(PRIVACY_HMAC_KEY, "faceit", "mock-puuid")).not.toBe(
      hashAccount(PRIVACY_HMAC_KEY, "riot", "mock-puuid"),
    );
  });

  test("sends the person to FACEIT with a client of its own, and back to one address", async () => {
    for (const locale of ["en", "fr"] as const) {
      const begun = dataOf(await stats.beginOptOut(call(), { locale, provider: "faceit" }));
      const query = new URL(begun.authorizeUrl).searchParams;
      expect(query.get("client_id")).toBe("mock-opt-out-client");
      expect(query.get("redirect_uri")).toBe("https://stats.example.test/opt-out/faceit/callback");
      expect(query.get("state")).toBe(begun.state);
    }
  });

  test("deletes everything, writes the journal without a name, and ends with a new link", async () => {
    const player = await published("player");
    const before = await epoch();
    expect(await optOut("player")).toEqual({ status: "done" });
    for (const table of [platformAccount, cs2Profile, cs2EloSnapshot, cs2Match]) {
      expect(await count(table)).toBe(0);
    }
    const accountHmac = hashAccount(PRIVACY_HMAC_KEY, "faceit", PLAYERS.player);
    expect(await inDb((db) => db.select().from(suppression))).toMatchObject([
      { provider: "faceit", accountHmac },
    ]);
    expect(await inDb((db) => db.select().from(endedLink))).toMatchObject([
      { linkId: player.linkId },
    ]);
    expect(await epoch()).toBe(before + 1);
    const [[name, body] = ["", ""]] = fakes.journal;
    expect(name).toMatch(new RegExp(`^opt-out/faceit/global/1/${accountHmac}`));
    expect(name + body).not.toMatch(/mock_|0000-4000/);

    // A fresh sign-in after a fresh consent.
    await linked("player");
    expect(await count(suppression)).toBe(0);
  });

  test("a state is worth nothing at the other provider, and neither is another issuer", async () => {
    await linked("player");
    const riot = createPublicService(
      { ...env, RIOT_LINKING_STATUS: "live", RSO_CLIENT_ID: "client", RSO_PRIVATE_KEY: "pem" },
      statsWeb,
    );
    const good = await optOutInput("player");
    const atRiot = dataOf(await riot.beginOptOut(call(), { locale: "en" }));
    providers.requests.length = 0;
    const answers = [
      await riot.completeOptOut(call(), { ...good, state: atRiot.state }),
      await riot.completeOptOut(call(), { ...good, provider: "riot" }),
      await stats.completeOptOut(call(), { ...good, issuer: undefined }),
    ];
    for (const answer of answers) expect(answer).toEqual({ ok: true, data: { status: "expired" } });
    expect(providers.requests).toEqual([]);
    expect([await count(platformAccount), await count(suppression)]).toEqual([1, 0]);
    expect(await stats.completeOptOut(call(), good)).toMatchObject({ data: { status: "done" } });
  });

  test("the Cron repeats what a restore lost, also while FACEIT is closed", async () => {
    const player = await linked("player");
    expect(await optOut("player")).toEqual({ status: "done" });
    // A database from before the opt-out: the account is back, and the opt-out unknown.
    await inDb(async (db) => {
      await db.delete(suppression);
      await db.delete(endedLink);
      await db.insert(platformAccount).values({
        id: player.accountId,
        linkId: player.linkId,
        provider: "faceit",
        providerAccountId: PLAYERS.player,
        displayName: "mock_player",
        linkedAt: new Date(Date.now() - DAY_MS),
      });
    });
    await runCron({ ...env, FACEIT_LINKING_STATUS: "coming-soon" });
    expect([await count(platformAccount), await count(suppression)]).toEqual([0, 1]);
    expect(await inDb((db) => db.select().from(endedLink))).toMatchObject([
      { linkId: player.linkId },
    ]);
  });

  test("the Cron still repeats FACEIT's when Riot's part of the journal fails", async () => {
    expect(await optOut("player")).toEqual({ status: "done" });
    await inDb((db) => db.delete(suppression));
    const { STATE_BUCKET: journal } = env;
    vi.spyOn(journal, "list").mockImplementationOnce(() => Promise.reject(new Error("R2 is down")));
    const before = logged.length;
    await runCron(env);
    expect(await count(suppression)).toBe(1);
    expect(logged.slice(before).join()).toContain('"event":"opt_out_replay_failed"');
  });
});
