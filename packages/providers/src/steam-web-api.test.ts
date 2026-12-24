import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createSteamWebApiClient,
  detectHiddenPlaytime,
  type FetchImpl,
  type SteamWebApiClient,
} from "./index.js";
import { MOCK_STEAM_IDS, startMockProviderServer, type MockProviderServer } from "./mock-server.js";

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
        playtimeHidden: false,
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

  it("tells a private library from an empty one and from hidden playtime", async () => {
    expect(await steam.getOwnedGames(MOCK_STEAM_IDS.privateLibrary)).toEqual({ status: "private" });
    expect(await steam.getOwnedGames(MOCK_STEAM_IDS.emptyLibrary)).toEqual({
      status: "found",
      value: { games: [], playtimeHidden: false },
    });
    expect(await steam.getOwnedGames(MOCK_STEAM_IDS.hiddenPlaytime)).toMatchObject({
      status: "found",
      value: { playtimeHidden: true },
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
    "{}",
  ])("does not read %s as a complete, an emptied or a private library", async (body) => {
    const client = createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () => Promise.resolve(new Response(body)),
    });
    await expect(client.getOwnedGames("1")).rejects.toMatchObject({ code: "BAD_RESPONSE" });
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
          avatarHash: "fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb",
          communityVisibilityState: 3,
        },
      ],
    ]);
    const batches = fetchImpl.mock.calls.map(
      ([url]) => new URL(url).searchParams.get("steamids")?.split(",").length,
    );
    expect(batches).toEqual([100, 50]);
  });

  it("drops an avatar hash that is not one", async () => {
    const player = {
      steamid: "1",
      personaname: "x",
      avatarhash: "../../evil",
      communityvisibilitystate: 3,
    };
    const client = createSteamWebApiClient({
      apiKey: "k",
      fetchImpl: () => Promise.resolve(Response.json({ response: { players: [player] } })),
    });
    expect((await client.getPlayerSummaries(["1"])).get("1")?.avatarHash).toBeNull();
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
