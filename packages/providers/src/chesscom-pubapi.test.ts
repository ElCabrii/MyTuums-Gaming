import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createChesscomApiClient, type ChesscomApiClient, type FetchImpl } from "./index.js";
import {
  MOCK_CHESS_PLAYERS as PLAYERS,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

let mock: MockProviderServer;
let chess: ChesscomApiClient;
beforeAll(async () => {
  mock = await startMockProviderServer({ port: 0 });
  chess = createChesscomApiClient({ baseUrl: mock.origin });
});
afterAll(() => mock.close());

const says = (answer: Response) => vi.fn<FetchImpl>(() => Promise.resolve(answer));
const player = { player_id: 7, status: "basic" };

it("keeps the number, the title and the league, and nothing else of a profile", async () => {
  const answer = await chess.getPlayer(PLAYERS.titled, null);
  if (answer.status !== "found") throw new Error(answer.status);
  expect(answer.value).toEqual({ playerId: "900001", title: "GM", league: "Legend" });
  expect(answer.etag).toMatch(/^W\//);
});

it("reads each way of playing, and leaves out one that was never played", async () => {
  const played = { wins: 30, losses: 20, draws: 5 };
  expect(await chess.getStats(PLAYERS.titled, null)).toMatchObject({
    status: "found",
    value: {
      ratings: [
        { mode: "rapid", current: 1512, best: 1572, ...played },
        { mode: "blitz", current: 1430, best: 1490, ...played },
        { mode: "daily", current: 1201, best: null, wins: 0, losses: 0, draws: 0 },
      ],
      puzzleHighest: 2450,
      puzzleRushBest: 37,
    },
  });
});

it("reads PHP's empty list as an empty object", async () => {
  expect(await chess.getStats(PLAYERS.newcomer, null)).toMatchObject({
    status: "found",
    value: { ratings: [], puzzleHighest: null, puzzleRushBest: null },
  });
  for (const empty of [{ chess_rapid: [], chess_daily: [], tactics: [] }, []]) {
    const client = createChesscomApiClient({ fetchImpl: says(Response.json(empty)) });
    expect(await client.getStats("x", null)).toMatchObject({
      status: "found",
      value: { ratings: [], puzzleHighest: null, puzzleRushBest: null },
    });
  }
});

it("answers unchanged for the ETag of the last answer", async () => {
  for (const method of ["getPlayer", "getStats"] as const) {
    const first = await chess[method](PLAYERS.titled, null);
    if (first.status !== "found") throw new Error(first.status);
    expect(await chess[method](PLAYERS.titled, first.etag)).toEqual({ status: "unchanged" });
  }
});

it("asks in lower case and says who asks, with an ETag and never a date", async () => {
  const fetchImpl = says(Response.json(player));
  await createChesscomApiClient({ fetchImpl }).getPlayer("Planted_Name", '"tag"');
  const [url, init] = fetchImpl.mock.calls[0] ?? [];
  expect(url).toBe("https://api.chess.com/pub/player/planted_name");
  expect(init).toMatchObject({ method: "GET", redirect: "manual" });
  expect(init?.headers).toEqual({
    "User-Agent": "MyTuums-Gaming/1.0 (+https://mytuums.com; contact: contact@mytuums.com)",
    "If-None-Match": '"tag"',
  });
});

it.each([
  ["404", new Response("{}", { status: 404 })],
  ["410", new Response("{}", { status: 410 })],
  ["closed", Response.json({ ...player, status: "closed" })],
  ["closed for a reason", Response.json({ ...player, status: "closed:fair_play_violations" })],
])("says no more than missing for a player who is gone: %s", async (_name, answer) => {
  const client = createChesscomApiClient({ fetchImpl: says(answer) });
  // toEqual: the reason may not come along.
  expect(await client.getPlayer("x", null)).toEqual({ status: "missing" });
});

it("throws a typed error for a limit, a failure and an answer it cannot read", async () => {
  await expect(chess.getPlayer(PLAYERS.rateLimited, null)).rejects.toMatchObject({
    provider: "chesscom",
    operation: "player",
    code: "RATE_LIMITED",
    retryAfterSeconds: 120,
  });
  await expect(chess.getStats(PLAYERS.serverError, null)).rejects.toMatchObject({
    code: "SERVER_ERROR",
  });
  for (const answer of [
    new Response("<html>"),
    Response.json({ ...player, player_id: "Planted" }),
    // Nobody sent an ETag, so this answers nothing.
    new Response(null, { status: 304 }),
  ]) {
    const client = createChesscomApiClient({ fetchImpl: says(answer) });
    const error: unknown = await client.getPlayer("Planted", null).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ name: "ProviderError", provider: "chesscom" });
    expect(String(error)).not.toContain("lanted");
  }
});

it("refuses a base URL off this machine", () => {
  expect(() => createChesscomApiClient({ baseUrl: "https://evil.example" })).toThrow("loopback");
});
