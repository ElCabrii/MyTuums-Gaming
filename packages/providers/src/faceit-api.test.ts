import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createFaceitApiClient,
  ProviderError,
  type FaceitApiClient,
  type FetchImpl,
} from "./index.js";
import {
  MOCK_FACEIT_PLAYERS as PLAYERS,
  MOCK_FACEIT_PRIVATE as PRIVATE,
  MOCK_FACEIT_ROOMS as ROOMS,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

let mock: MockProviderServer;
let faceit: FaceitApiClient;
beforeAll(async () => {
  mock = await startMockProviderServer({ port: 0 });
  faceit = createFaceitApiClient({ apiKey: "mock-key", baseUrl: mock.origin });
});
afterAll(() => mock.close());

const LONG_AGO = new Date("2025-01-01T00:00:00Z");
type Json = string | number | null | undefined | Json[] | { [key: string]: Json };
const clientThatReads = (body: Json) =>
  createFaceitApiClient({
    apiKey: "mock-key",
    fetchImpl: () => Promise.resolve(Response.json(body)),
  });
/** One map as FACEIT writes it. */
const stats = {
  "Match Id": "1-room",
  "Match Round": "1",
  "Match Finished At": 1_798_000_000_000,
  Map: "de_nuke",
  Result: "0",
  "Final Score": "12",
  Rounds: "24",
  Kills: "21",
  Deaths: "15",
  Assists: "4",
  "Headshots %": "47.5",
  MVPs: "3",
  ADR: "88.4",
};
const page = (...changes: Record<string, Json>[]) =>
  clientThatReads({ items: changes.map((change) => ({ stats: { ...stats, ...change } })) });

it("sends the key in its header, and counts from a moment in milliseconds", async () => {
  const fetchImpl = vi.fn<FetchImpl>(() => Promise.resolve(Response.json({ items: [] })));
  const client = createFaceitApiClient({ apiKey: "secret-key", fetchImpl });
  await client.getMatches(PLAYERS.player, { from: LONG_AGO, offset: 200 });
  expect(fetchImpl.mock.calls[0]).toEqual([
    `https://open.faceit.com/data/v4/players/${PLAYERS.player}/games/cs2/stats?from=1735689600000&limit=100&offset=200`,
    expect.objectContaining({
      headers: { Accept: "application/json", Authorization: "Bearer secret-key" },
      redirect: "manual",
    }),
  ]);
  expect(() =>
    createFaceitApiClient({ apiKey: "secret-key", baseUrl: "https://evil.example" }),
  ).toThrow("loopback");
});

it("keeps a player's own numbers, and nothing that names or finds anyone else", async () => {
  const player = await faceit.getPlayer(PLAYERS.player);
  expect(player).toEqual({ nickname: "mock_player", level: 8, elo: 1688, region: "EU" });
  const { matches, isLast } = await faceit.getMatches(PLAYERS.player, {
    from: LONG_AGO,
    offset: 0,
  });
  expect(isLast).toBe(true);
  expect(matches.map(({ roomId, mapNumber, result }) => [roomId, mapNumber, result])).toEqual([
    [ROOMS.withFriend, 1, "win"],
    [ROOMS.againstFriend, 1, "win"],
    [ROOMS.drawnWithFriend, 1, "draw"],
    [ROOMS.series, 2, "loss"],
    [ROOMS.series, 1, "win"],
  ]);
  expect(matches[0]).toEqual({
    roomId: ROOMS.withFriend,
    mapNumber: 1,
    finishedAt: matches[0]?.finishedAt,
    map: "de_mirage",
    result: "win",
    roundsWon: 13,
    roundsLost: 7,
    kills: 21,
    deaths: 15,
    assists: 4,
    headshotPercent: 48,
    mvps: 3,
    adr: 88.4,
  });
  const kept = JSON.stringify([player, matches]);
  for (const secret of [PRIVATE.team, PRIVATE.winner, "Mock Steam name", "7656119"]) {
    expect(kept).not.toContain(secret);
  }
});

it("takes the lifetime averages, not the sums beside them, as whole percentages", async () => {
  expect(await faceit.getLifetime(PLAYERS.player)).toEqual({
    matches: 394,
    winRatePercent: 52,
    headshotPercent: 47,
    kdRatio: 1.34,
  });
});

it("skips a line that FACEIT garbled, and keeps the others of its page", async () => {
  const client = page(
    { "Match Id": "1-first" },
    { Kills: "many" },
    { Kills: "" },
    { "Match Finished At": 1_798_000_000 },
    { "Match Id": "../../me" },
    { "Match Id": "1-absent", ADR: undefined },
    { "Match Id": "1-null", ADR: null },
    { "Match Id": "1-empty", ADR: "" },
  );
  const { matches } = await client.getMatches(PLAYERS.player, { from: LONG_AGO, offset: 0 });
  expect(matches.map(({ roomId, adr }) => [roomId, adr])).toEqual([
    ["1-first", 88.4],
    ["1-absent", null],
    ["1-null", null],
    ["1-empty", null],
  ]);
});

it("refuses a page of which no line can be read, unlike an empty one", async () => {
  const read = (client: FaceitApiClient) =>
    client.getMatches(PLAYERS.player, { from: LONG_AGO, offset: 0 });
  await expect(read(page({ Kills: "many" }, { Rounds: null }))).rejects.toMatchObject({
    message: "faceit matches failed: BAD_RESPONSE",
  });
  expect(await read(page())).toEqual({ matches: [], isLast: true });
});

it("goes without lifetime numbers that FACEIT garbled", async () => {
  const lifetime = { Matches: "394", "Win Rate %": "52", "Average Headshots %": "47" };
  expect(await clientThatReads({ lifetime }).getLifetime(PLAYERS.player)).toBeNull();
});

it("takes a 404 for a missing player only when it is JSON, as FACEIT's own are", async () => {
  const clientOf = (body: string) =>
    createFaceitApiClient({
      apiKey: "mock-key",
      fetchImpl: () => Promise.resolve(new Response(body, { status: 404 })),
    });
  expect(await clientOf('{"errors":[]}').getPlayer(PLAYERS.player)).toBeNull();
  for (const body of ["<html>no route</html>", ""]) {
    await expect(clientOf(body).getPlayer(PLAYERS.player)).rejects.toMatchObject({
      message: "faceit player failed: BAD_RESPONSE (404)",
    });
  }
});

it("counts the rounds of the other side, and never fewer than none", async () => {
  const client = page(
    { "Final Score": "19", Rounds: "36", Result: "1" },
    { "Final Score": "13", Rounds: "12", Result: "1" },
    { "Final Score": "16", Rounds: "35" },
  );
  const { matches } = await client.getMatches(PLAYERS.player, { from: LONG_AGO, offset: 0 });
  expect(matches.map((it) => [it.roundsWon, it.roundsLost, it.result])).toEqual([
    [19, 17, "win"],
    [13, 0, "win"],
    [16, 19, "loss"],
  ]);
});

it("knows a closed account from one that never played CS2", async () => {
  expect(await faceit.getPlayer(PLAYERS.closed)).toBeNull();
  expect(await faceit.getPlayer(PLAYERS.unplayed)).toEqual({
    nickname: "mock_unplayed",
    level: null,
    elo: null,
    region: null,
  });
  expect(await faceit.getLifetime(PLAYERS.unplayed)).toBeNull();
  const none = await faceit.getMatches(PLAYERS.unplayed, { from: LONG_AGO, offset: 0 });
  expect(none).toEqual({ matches: [], isLast: true });
});

it("refuses the answer about another player", async () => {
  const other = clientThatReads({ player_id: PLAYERS.friend, nickname: "other" });
  const failure = other.getPlayer(PLAYERS.player);
  await expect(failure).rejects.toThrow(ProviderError);
  await expect(failure).rejects.toMatchObject({ message: "faceit player failed: BAD_RESPONSE" });
});
