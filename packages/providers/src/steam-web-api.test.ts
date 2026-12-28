import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createSteamWebApiClient,
  detectHiddenPlaytime,
  type FetchImpl,
  type SteamWebApiClient,
} from "./index.js";
import {
  MOCK_STEAM_APPS,
  MOCK_STEAM_IDS,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

let mock: MockProviderServer;
let steam: SteamWebApiClient;
beforeAll(async () => {
  mock = await startMockProviderServer({ port: 0 });
  steam = createSteamWebApiClient({ apiKey: "mock-key", baseUrl: mock.origin });
});
afterAll(() => mock.close());

describe("getOwnedGames", () => {
  it("returns the library with clean names and real dates only", async () => {
    expect(await steam.getOwnedGames(MOCK_STEAM_IDS.publicLibrary)).toEqual({
      status: "found",
      value: {
        games: [
          {
            appId: 570,
            name: "Dota 2",
            iconHash: "0bbb630d63262dd66d2fdd0f7d37e8661a410075",
            playtimeMinutes: 1200,
            playtime2wMinutes: 90,
            lastPlayedAt: new Date("2025-12-24T00:00:00Z"),
          },
          {
            appId: 730,
            name: "Counter-Strike 2",
            iconHash: null,
            playtimeMinutes: 0,
            playtime2wMinutes: 0,
            lastPlayedAt: null,
          },
        ],
      },
    });
  });

  it("tells a private library from an empty one", async () => {
    expect(await steam.getOwnedGames(MOCK_STEAM_IDS.privateLibrary)).toEqual({ status: "private" });
    expect(await steam.getOwnedGames(MOCK_STEAM_IDS.emptyLibrary)).toEqual({
      status: "found",
      value: { games: [] },
    });
  });

  it.each([
    ["rateLimited", { code: "RATE_LIMITED", retryAfterSeconds: 30 }],
    ["serverError", { code: "SERVER_ERROR", status: 500 }],
    ["malformedJson", { code: "BAD_RESPONSE" }],
  ] as const)("throws a typed error for %s", async (scenario, expected) => {
    await expect(steam.getOwnedGames(MOCK_STEAM_IDS[scenario])).rejects.toMatchObject(expected);
  });

  it.each([
    '{"response":{"game_count":3}}',
    '{"response":{"game_count":3,"games":[]}}',
    '{"response":{"game_count":2,"games":[{"appid":570,"playtime_forever":1}]}}',
    // An app ID above 32 bits, which would stop the IGDB matching of its whole batch.
    '{"response":{"game_count":1,"games":[{"appid":4294967296,"playtime_forever":1}]}}',
    // Read as private, these would hide the library and start the count to its deletion.
    '{"response":{"games":[]}}',
    '{"response":{"error":"busy"}}',
    "{}",
  ])("does not read %s as a complete, an emptied or a private library", async (body) => {
    const client = createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () => Promise.resolve(new Response(body)),
    });
    await expect(client.getOwnedGames("1")).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  it("requires x-eresult 15 when present on an empty response", async () => {
    const denied = createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () =>
        Promise.resolve(new Response('{"response":{}}', { headers: { "x-eresult": "15" } })),
    });
    expect(await denied.getOwnedGames("1")).toEqual({ status: "private" });
    expect(await denied.getRecentlyPlayedGames("1")).toEqual({ status: "private" });

    const failed = createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () =>
        Promise.resolve(new Response('{"response":{}}', { headers: { "x-eresult": "2" } })),
    });
    await expect(failed.getOwnedGames("1")).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    await expect(failed.getRecentlyPlayedGames("1")).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
  });

  it("drops an icon hash that is not one, and a playtime below zero", async () => {
    const game = { appid: 1, img_icon_url: "../../evil", playtime_forever: -1 };
    const client = createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () =>
        Promise.resolve(Response.json({ response: { game_count: 1, games: [game] } })),
    });
    expect(await client.getOwnedGames("1")).toMatchObject({
      value: { games: [{ appId: 1, iconHash: null, playtimeMinutes: 0 }] },
    });
  });
});

it("keeps known playtime only when every incoming game says zero", () => {
  const zero = { playtimeMinutes: 0 };
  expect(detectHiddenPlaytime([zero, zero], true)).toBe(true);
  expect(detectHiddenPlaytime([zero, zero], false)).toBe(false);
  expect(detectHiddenPlaytime([zero, { playtimeMinutes: 1 }], true)).toBe(false);
  expect(detectHiddenPlaytime([], true)).toBe(false);
});

it("polls recently played games", async () => {
  expect(await steam.getRecentlyPlayedGames(MOCK_STEAM_IDS.publicLibrary)).toMatchObject({
    status: "found",
    value: { games: [{ appId: 570, playtime2wMinutes: 90 }] },
  });
  expect(await steam.getRecentlyPlayedGames(MOCK_STEAM_IDS.emptyLibrary)).toEqual({
    status: "found",
    value: { games: [] },
  });
  expect(await steam.getRecentlyPlayedGames(MOCK_STEAM_IDS.privateLibrary)).toEqual({
    status: "private",
  });
});

describe("getAchievementCounts", () => {
  const { matched, noneUnlocked, zeroAchievements, unknown, omitted } = MOCK_STEAM_APPS;
  const answering = (body: string, xEresult?: string) =>
    createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () =>
        Promise.resolve(
          new Response(body, { headers: xEresult ? { "x-eresult": xEresult } : undefined }),
        ),
    });

  it("tells none unlocked from no achievements, and from a game left out", async () => {
    const appIds = [matched, noneUnlocked, zeroAchievements, unknown, omitted];
    const answer = await steam.getAchievementCounts(MOCK_STEAM_IDS.publicLibrary, appIds);
    expect(answer).toEqual({
      status: "found",
      value: new Map([
        [matched, { unlocked: 12, total: 50 }],
        [noneUnlocked, { unlocked: 0, total: 80 }],
        [zeroAchievements, null],
        [unknown, null],
      ]),
    });
  });

  it("reads only an empty answer with x-eresult 15 as private", async () => {
    expect(await answering('{"response":{}}', "15").getAchievementCounts("1", ["570"])).toEqual({
      status: "private",
    });
    const game = '{"response":{"games":[{"appid":570}]}}';
    // Read as private, or as a game without any, these would delete the stored counts.
    for (const [body, xEresult] of [
      ['{"response":{}}', "1"],
      ['{"response":{}}', "2"],
      ['{"response":{}}', undefined],
      ['{"response":{"games":[]}}', "15"],
      ['{"response":{"games":[]}}', "1"],
      ['{"response":{"error":"busy"}}', "15"],
      ["{}", "15"],
      [game, "2"],
    ] as const) {
      const call = answering(body, xEresult).getAchievementCounts("1", ["570"]);
      await expect(call, `${body} ${xEresult}`).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    }
  });

  it("refuses an answer over 4 MiB, which fewer games bring below it", async () => {
    const appIds = Array.from({ length: 100 }, (_, index) => String(2000 + index));
    const ask = (count: number) =>
      steam.getAchievementCounts(MOCK_STEAM_IDS.achievementsOversized, appIds.slice(0, count));
    await expect(ask(100)).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(await ask(50)).toMatchObject({ status: "found", value: { size: 50 } });
  });
});

describe("getPlayerSummaries", () => {
  it("asks for each ID once, 100 at a time, and leaves unknown accounts out", async () => {
    const fetchImpl = vi.fn<FetchImpl>((url, init) => fetch(url, init));
    const client = createSteamWebApiClient({ apiKey: "k", baseUrl: mock.origin, fetchImpl });
    const unknown = Array.from({ length: 149 }, (_, index) =>
      String(76561199000000000n + BigInt(index)),
    );
    const known = MOCK_STEAM_IDS.publicLibrary;

    const summaries = await client.getPlayerSummaries([known, known, ...unknown]);

    expect([...summaries]).toEqual([
      [
        known,
        {
          steamId64: known,
          personaName: "Mock Player 1",
          communityVisibilityState: 3,
        },
      ],
    ]);
    const batches = fetchImpl.mock.calls.map(
      ([url]) => new URL(url).searchParams.get("steamids")?.split(",").length,
    );
    expect(batches).toEqual([100, 50]);
  });

  it("reads every other account when one has no name or visibility", async () => {
    const players = [
      { steamid: "1" },
      { steamid: "2", personaname: "B", communityvisibilitystate: 3 },
    ];
    const client = createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () => Promise.resolve(Response.json({ response: { players } })),
    });
    const summaries = await client.getPlayerSummaries(["1", "2"]);
    expect(summaries.get("1")).toMatchObject({ personaName: "" });
    expect(summaries.get("2")).toMatchObject({ personaName: "B", communityVisibilityState: 3 });
  });
});

it("never sends the key to a host off this machine", () => {
  expect(() => createSteamWebApiClient({ apiKey: "k", baseUrl: "https://evil.example" })).toThrow(
    "loopback",
  );
});

it("answers a route the mock does not know with 501", async () => {
  const response = await fetch(`${mock.origin}/IPlayerService/GetBadges/v1/?key=k`);
  expect(response.status).toBe(501);
  expect(await response.text()).toContain("has no route GET /IPlayerService/GetBadges/v1/");
});
