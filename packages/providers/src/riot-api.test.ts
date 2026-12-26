import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createRiotApiClient,
  RIOT_PLATFORMS,
  type FetchImpl,
  type RiotApiClient,
  type RiotMatchParticipant,
  type RiotPlatform,
} from "./index.js";
import {
  MOCK_RIOT_ACCOUNTS as ACCOUNTS,
  MOCK_RIOT_MATCHES as MATCHES,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

const API_KEY = "RGAPI-00000000-secret";
let mock: MockProviderServer;
let riot: RiotApiClient;
beforeAll(async () => {
  mock = await startMockProviderServer({ port: 0 });
  riot = createRiotApiClient({ apiKey: API_KEY, baseUrl: mock.origin });
});
afterAll(() => mock.close());

type Json = string | number | boolean | Json[] | { [key: string]: Json };
const clientThatReads = (body: Json) =>
  createRiotApiClient({ apiKey: API_KEY, fetchImpl: () => Promise.resolve(Response.json(body)) });

/** What a player who did nothing has, once Riot's missing zeros are back. */
const zeros = { kills: 0, deaths: 0, assists: 0, cs: 0, placement: null, traits: [] };

describe("where a call goes", () => {
  it("sends the key in its header, to the platform or to the region that has the API", async () => {
    const fetchImpl = vi.fn<FetchImpl>(() => Promise.resolve(Response.json([])));
    const client = createRiotApiClient({ apiKey: API_KEY, fetchImpl });
    const startTime = new Date("2026-12-01T00:00:00.900Z");
    await client.getLolLeagueEntries("oc1", ACCOUNTS.both);
    await client.getTftLeagueEntries("kr", ACCOUNTS.both);
    await client.getLolMatchIds("sea", ACCOUNTS.both, { startTime, count: 100, start: 5 });
    await client.getTftMatchIds("europe", ACCOUNTS.both);

    const urls = fetchImpl.mock.calls.map(([url]) => url.replace(ACCOUNTS.both, "*"));
    expect(urls).toEqual([
      "https://oc1.api.riotgames.com/lol/league/v4/entries/by-puuid/*",
      "https://kr.api.riotgames.com/tft/league/v1/by-puuid/*",
      "https://sea.api.riotgames.com/lol/match/v5/matches/by-puuid/*/ids?startTime=1796083200&count=100&start=5",
      "https://europe.api.riotgames.com/tft/match/v1/matches/by-puuid/*/ids",
    ]);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url).not.toContain(API_KEY);
      expect(init).toMatchObject({ headers: { "X-Riot-Token": API_KEY }, redirect: "manual" });
    }
  });

  it("knows that only matches have a host for Oceania and South-East Asia", () => {
    const sea = Object.entries(RIOT_PLATFORMS).filter(([, it]) => it.matchRouting === "sea");
    expect(sea.map(([platform]) => platform)).toEqual(["oc1", "sg2", "tw2", "vn2"]);
    expect(new Set(sea.map(([, it]) => it.accountRouting))).toEqual(new Set(["asia"]));
    for (const it of Object.values(RIOT_PLATFORMS)) {
      if (it.matchRouting !== "sea") expect(it.accountRouting).toBe(it.matchRouting);
    }
  });

  it("never sends the key to another host or another path", async () => {
    expect(() => createRiotApiClient({ apiKey: "k", baseUrl: "https://evil.example" })).toThrow(
      "loopback",
    );
    const fetchImpl = vi.fn<FetchImpl>();
    const client = createRiotApiClient({ apiKey: API_KEY, fetchImpl });
    // SAFETY: what a wrong row of the database could hold, whatever the types say.
    const platform = "evil.example/" as RiotPlatform;
    await expect(client.getLolLeagueEntries(platform, ACCOUNTS.both)).rejects.toThrow("host");
    await expect(client.getAccountByPuuid("europe", "..")).rejects.toThrow("form");
    await expect(client.getLolMatch("europe", "../../x")).rejects.toThrow("form");
    await expect(client.getAccountByRiotId("europe", "..", "EUW")).rejects.toThrow("form");
    await expect(client.getAccountByRiotId("europe", "Name", "..")).rejects.toThrow("form");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("accounts", () => {
  it("reads the current Riot ID, and null for one that is gone", async () => {
    expect(await riot.getAccountByPuuid("europe", ACCOUNTS.renamed)).toMatchObject({
      data: { puuid: ACCOUNTS.renamed, gameName: "Mock new name", tagLine: "MOCK" },
      rateLimits: {
        appRateLimit: [
          { count: 20, windowSeconds: 1 },
          { count: 100, windowSeconds: 120 },
        ],
        methodRateLimitCount: [{ count: 1, windowSeconds: 10 }],
      },
    });
    expect((await riot.getAccountByPuuid("europe", "x".repeat(78))).data).toBeNull();
  });

  it("finds whose a Riot ID is, whatever letters are in it", async () => {
    expect((await riot.getAccountByRiotId("europe", "mock BOTH", "mock")).data).toEqual({
      puuid: ACCOUNTS.both,
      gameName: "Mock both",
      tagLine: "MOCK",
    });
    expect((await riot.getAccountByRiotId("europe", "Nobody", "MOCK")).data).toBeNull();

    const fetchImpl = vi.fn<FetchImpl>(() => Promise.resolve(new Response(null, { status: 404 })));
    const client = createRiotApiClient({ apiKey: API_KEY, fetchImpl });
    await client.getAccountByRiotId("asia", "a/../b é?", "KR1");
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      "https://asia.api.riotgames.com/riot/account/v1/accounts/by-riot-id/a%2F..%2Fb%20%C3%A9%3F/KR1",
    );
  });

  it.each([
    ["lolOnly", { platform: "euw1", region: "euw" }, null],
    ["tftOnly", null, { platform: "oc1", region: "oce" }],
    ["both", { platform: "euw1", region: "euw" }, { platform: "euw1", region: "euw" }],
    ["neither", null, null],
  ] as const)("finds where %s plays each game", async (name, lol, tft) => {
    const answer = await riot.getActiveRegion("europe", "lol", ACCOUNTS[name]);
    expect(answer.data).toEqual(lol);
    // A 404 is an answer, and counts against the limits like any other.
    expect(answer.rateLimits.appRateLimitCount).toHaveLength(2);
    expect((await riot.getActiveRegion("europe", "tft", ACCOUNTS[name])).data).toEqual(tft);
  });

  it("does not take an unknown platform for no region", async () => {
    const client = clientThatReads({ region: "constructor" });
    await expect(client.getActiveRegion("europe", "lol", ACCOUNTS.both)).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
  });
});

describe("ranks", () => {
  it("reads the queues we show, without Arena and Hyper Roll", async () => {
    expect((await riot.getLolLeagueEntries("euw1", ACCOUNTS.both)).data).toEqual([
      {
        queue: "RANKED_SOLO_5x5",
        tier: "GOLD",
        division: "II",
        leaguePoints: 0,
        wins: 51,
        losses: 47,
      },
    ]);
    expect((await riot.getTftLeagueEntries("euw1", ACCOUNTS.both)).data).toEqual([
      {
        queue: "RANKED_TFT",
        tier: "PLATINUM",
        division: "III",
        leaguePoints: 41,
        wins: 12,
        losses: 80,
      },
    ]);
  });

  it("gives Master and above no division, and an unranked player nothing", async () => {
    expect((await riot.getLolLeagueEntries("euw1", ACCOUNTS.master)).data).toMatchObject([
      { tier: "MASTER", division: null, leaguePoints: 312 },
    ]);
    expect((await riot.getTftLeagueEntries("euw1", ACCOUNTS.master)).data).toMatchObject([
      { tier: "CHALLENGER", division: null },
    ]);
    const client = clientThatReads([{ queueType: "RANKED_SOLO_5x5", tier: "GRANDMASTER" }]);
    expect((await client.getLolLeagueEntries("euw1", ACCOUNTS.both)).data).toMatchObject([
      { tier: "GRANDMASTER", division: null, wins: 0 },
    ]);
    expect((await riot.getLolLeagueEntries("euw1", ACCOUNTS.unranked)).data).toEqual([]);
    expect((await riot.getTftLeagueEntries("euw1", ACCOUNTS.unranked)).data).toEqual([]);
  });

  it.each([
    [{ queueType: "RANKED_SOLO_5x5" }],
    [{ queueType: "RANKED_SOLO_5x5", tier: "GOLD" }],
    [{ queueType: "RANKED_SOLO_5x5", tier: "WOOD", rank: "I" }],
  ])("does not take a broken rank for an unranked player: %j", async (entry) => {
    await expect(
      clientThatReads([entry]).getLolLeagueEntries("euw1", ACCOUNTS.both),
    ).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });
});

describe("matches", () => {
  it("lists them newest first, a page at a time or since a date", async () => {
    const ids = async (query?: Parameters<RiotApiClient["getLolMatchIds"]>[2]) =>
      (await riot.getLolMatchIds("europe", ACCOUNTS.both, query)).data;
    const { lolShared, lolRemake, lolCustom, lolTournament } = MATCHES;
    expect(await ids()).toEqual([lolShared, lolRemake, lolCustom, lolTournament]);
    expect(await ids({ start: 1, count: 2 })).toEqual([lolRemake, lolCustom]);
    expect(await ids({ startTime: new Date("2026-12-20T00:00:00Z") })).toEqual([lolShared]);
    expect((await riot.getTftMatchIds("sea", ACCOUNTS.tftOnly)).data).toEqual([MATCHES.tftOceania]);
    expect((await riot.getTftMatchIds("europe", ACCOUNTS.neither)).data).toEqual([]);
  });

  it("reads a League of Legends match of two linked players", async () => {
    const { data } = await riot.getLolMatch("europe", MATCHES.lolShared);
    if (data.status !== "found") throw new Error(data.status);
    const { match, participantPuuids } = data;
    expect(match).toMatchObject({
      matchId: "EUW1_7000000001",
      game: "lol",
      platform: "euw1",
      queueId: 420,
      patch: "16.24",
      startedAt: new Date("2026-12-20T20:00:00Z"),
      durationSeconds: 1894,
      setNumber: null,
      isRemake: false,
    });
    expect(match.participants).toHaveLength(10);
    const sideOf = (puuid: string) => match.participants[participantPuuids.indexOf(puuid)];
    expect(sideOf(ACCOUNTS.both)).toEqual({
      teamNo: 100,
      result: "win",
      placement: null,
      unitId: "Aatrox",
      kills: 7,
      deaths: 2,
      assists: 9,
      cs: 192,
      traits: [],
    });
    // Riot left out every zero of this one.
    expect(sideOf(ACCOUNTS.friend)).toEqual({
      ...zeros,
      teamNo: 200,
      result: "loss",
      unitId: "Aatrox",
    });
  });

  it("reads a TFT match of two linked players", async () => {
    const { data } = await riot.getTftMatch("europe", MATCHES.tftShared);
    if (data.status !== "found") throw new Error(data.status);
    const { match, participantPuuids } = data;
    expect(match).toMatchObject({
      matchId: "EUW1_8000000001",
      game: "tft",
      queueId: 1160,
      patch: "16.24",
      startedAt: new Date("2026-12-20T21:00:00Z"),
      durationSeconds: 2104,
      setNumber: 19,
      isRemake: false,
    });
    const sideOf = (puuid: string) => match.participants[participantPuuids.indexOf(puuid)];
    const expected: RiotMatchParticipant = {
      teamNo: 1,
      result: null,
      placement: 1,
      unitId: null,
      kills: null,
      deaths: null,
      assists: null,
      cs: null,
      traits: [
        { id: "DA_Mosher19", tier: 2 },
        { id: "DA_Jazz19", tier: 0 },
      ],
    };
    expect(sideOf(ACCOUNTS.both)).toEqual(expected);
    expect(sideOf(ACCOUNTS.friend)).toEqual({ ...expected, placement: 2 });
    // Outside Double Up there are no teams.
    const solo = await riot.getTftMatch("sea", MATCHES.tftOceania);
    if (solo.data.status !== "found") throw new Error(solo.data.status);
    expect(solo.data.match.platform).toBe("oc1");
    expect(solo.data.match.participants).toContainEqual({ ...expected, teamNo: null });
  });

  it.each([
    ["lol", MATCHES.lolShared],
    ["tft", MATCHES.tftShared],
  ] as const)(
    "keeps every PUUID and name of a %s match out of what is stored",
    async (game, id) => {
      const { data } = await (game === "lol"
        ? riot.getLolMatch("europe", id)
        : riot.getTftMatch("europe", id));
      if (data.status !== "found") throw new Error(data.status);
      const stored = JSON.stringify(data.match);
      expect(stored).not.toContain("mock-");
      expect(stored).not.toContain("Mock");
      expect(data.participantPuuids).toHaveLength(data.match.participants.length);
      expect(data.participantPuuids).toEqual([...data.participantPuuids].sort());
    },
  );

  it("calls everyone's result in a remake a remake", async () => {
    const { data } = await riot.getLolMatch("europe", MATCHES.lolRemake);
    if (data.status !== "found") throw new Error(data.status);
    expect(data.match).toMatchObject({ isRemake: true, durationSeconds: 195 });
    expect(new Set(data.match.participants.map(({ result }) => result))).toEqual(
      new Set(["remake"]),
    );
  });

  it("returns nothing of a custom or tournament game, and says when a match is gone", async () => {
    const skipped = { status: "skipped_custom" };
    expect((await riot.getLolMatch("europe", MATCHES.lolCustom)).data).toEqual(skipped);
    expect((await riot.getLolMatch("europe", MATCHES.lolTournament)).data).toEqual(skipped);
    expect((await riot.getTftMatch("europe", MATCHES.tftCustom)).data).toEqual(skipped);
    const customWithQueue = clientThatReads({ info: { queueId: 3130, gameType: "CUSTOM_GAME" } });
    expect((await customWithQueue.getLolMatch("europe", "EUW1_1")).data).toEqual(skipped);

    const missing = { status: "missing" };
    expect((await riot.getLolMatch("europe", "EUW1_7999999999")).data).toEqual(missing);
    expect((await riot.getTftMatch("europe", "EUW1_8999999999")).data).toEqual(missing);
  });

  it("puts the pairs of Arena in teams of their own", async () => {
    const player = (puuid: string, playerSubteamId: number) => ({
      puuid,
      championName: "Annie",
      teamId: 100,
      playerSubteamId,
      win: true,
    });
    const client = clientThatReads({
      info: {
        queueId: 1700,
        gameCreation: 1_766_000_000_000,
        participants: [player("b", 2), player("a", 1), player("c", 1)],
      },
    });
    const { data } = await client.getLolMatch("europe", "EUW1_1");
    expect(data).toMatchObject({
      match: { participants: [{ teamNo: 1 }, { teamNo: 2 }, { teamNo: 1 }] },
      participantPuuids: ["a", "b", "c"],
    });
  });

  it("falls back to the older date of TFT, and refuses a match without players or a date", async () => {
    const participants = [{ puuid: "a", placement: 1 }];
    const read = (info: Record<string, Json>) =>
      clientThatReads({ info: { queue_id: 1100, ...info } }).getTftMatch("europe", "EUW1_1");
    expect((await read({ game_datetime: 1_766_000_000_000, participants })).data).toMatchObject({
      match: { startedAt: new Date(1_766_000_000_000) },
    });
    const broken: Record<string, Json>[] = [
      { participants },
      { game_datetime: 1_766_000_000_000 },
      { game_datetime: 1_766_000_000_000, participants: [{ puuid: "a", placement: 9 }] },
    ];
    for (const info of broken) {
      await expect(read(info)).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    }
  });
});

describe("a failure", () => {
  it.each([
    [
      "rateLimitedApplication",
      {
        code: "RATE_LIMITED",
        rateLimitType: "application",
        retryAfterSeconds: 97,
        appRateLimitCount: [
          { count: 1, windowSeconds: 1 },
          { count: 101, windowSeconds: 120 },
        ],
      },
    ],
    [
      "rateLimitedMethod",
      {
        code: "RATE_LIMITED",
        rateLimitType: "method",
        retryAfterSeconds: 8,
        methodRateLimitCount: [{ count: 2001, windowSeconds: 10 }],
      },
    ],
    [
      "rateLimitedService",
      { code: "RATE_LIMITED", rateLimitType: "service", retryAfterSeconds: undefined },
    ],
    ["forbidden", { code: "UNAUTHORIZED", status: 403 }],
    ["serverError", { code: "SERVER_ERROR", status: 503 }],
    ["oversized", { code: "TOO_LARGE" }],
  ] as const)("of %s is typed, and holds neither key nor PUUID", async (name, expected) => {
    for (const asked of [
      riot.getActiveRegion("europe", "lol", ACCOUNTS[name]),
      riot.getLolLeagueEntries("euw1", ACCOUNTS[name]),
      riot.getTftMatchIds("europe", ACCOUNTS[name]),
    ]) {
      const error: unknown = await asked.catch((cause: unknown) => cause);
      expect(error).toMatchObject(expected);
      const everything = inspect(error, { depth: null, showHidden: true });
      expect(everything).not.toContain(API_KEY);
      expect(everything).not.toContain(ACCOUNTS[name]);
    }
  });

  it("of an unauthorized key is one too", async () => {
    const client = createRiotApiClient({ apiKey: "", baseUrl: mock.origin });
    await expect(client.getAccountByPuuid("europe", ACCOUNTS.both)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
    });
  });
});
