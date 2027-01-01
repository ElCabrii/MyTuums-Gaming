import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createDota2ApiClient,
  type Dota2ApiClient,
  type Dota2HistoryEntry,
  type FetchImpl,
} from "./index.js";
import {
  MOCK_DOTA2_MATCHES as MATCHES,
  MOCK_STEAM_IDS,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

const { dota2Player, dota2Friend, dota2Private } = MOCK_STEAM_IDS;
/** A pair that OpenDota shows in public. */
const STEAM_ID = "76561198047011640";
const ACCOUNT_ID = 86_745_912;

let mock: MockProviderServer;
let valve: Dota2ApiClient;
beforeAll(async () => {
  mock = await startMockProviderServer({ port: 0 });
  valve = createDota2ApiClient({ apiKey: "mock-key", baseUrl: mock.origin });
});
afterAll(() => mock.close());

type Json = string | number | boolean | null | undefined | Json[] | { [key: string]: Json };
const clientThatReads = (result: Json) =>
  createDota2ApiClient({
    apiKey: "mock-key",
    fetchImpl: () => Promise.resolve(Response.json({ result })),
  });
const entry: Dota2HistoryEntry = {
  matchId: 500,
  sequence: 50,
  startedAt: new Date(1_798_000_000_000),
  lobbyType: 7,
};
const own = {
  account_id: ACCOUNT_ID,
  player_slot: 129,
  hero_id: 1,
  kills: 1,
  deaths: 2,
  assists: 3,
  last_hits: 4,
  denies: 5,
  gold_per_min: 6,
  xp_per_min: 7,
};
const match = (change: Record<string, Json> = {}): Json => ({
  match_id: 500,
  start_time: 1_798_000_000,
  duration: 1800,
  radiant_win: false,
  lobby_type: 7,
  game_mode: 22,
  players: [{ ...own, account_id: 1, player_slot: 0 }, own],
  ...change,
});
const read = (...matches: Json[]) =>
  clientThatReads({ status: 1, matches }).getDota2Match(STEAM_ID, entry);
const badResponse = { code: "BAD_RESPONSE" };

it("asks Valve by the account number of a SteamID64, and for one match by its sequence", async () => {
  const fetchImpl = vi.fn<FetchImpl>(() =>
    Promise.resolve(Response.json({ result: { status: 1, matches: [] } })),
  );
  const client = createDota2ApiClient({ apiKey: "secret-key", fetchImpl });
  await client.getDota2History(STEAM_ID);
  await client.getDota2History(STEAM_ID, 499);
  await client.getDota2Match(STEAM_ID, entry);
  const asked = fetchImpl.mock.calls.map(([href]) => {
    const url = new URL(href);
    url.searchParams.delete("key");
    return url.pathname + url.search;
  });
  const history = `/IDOTA2Match_570/GetMatchHistory/v1/?account_id=${ACCOUNT_ID}&matches_requested=100`;
  expect(asked).toEqual([
    history,
    `${history}&start_at_match_id=499`,
    "/IDOTA2Match_570/GetMatchHistoryBySequenceNum/v1/?start_at_match_seq_num=50&matches_requested=1",
  ]);
});

it("reads a history, the own line of a match and the names of the heroes", async () => {
  const history = await valve.getDota2History(dota2Player);
  expect(history?.isLast).toBe(true);
  expect(history?.matches.map(({ matchId, lobbyType }) => [matchId, lobbyType])).toEqual([
    [MATCHES.rankedWithFriend, 7],
    [MATCHES.event, 12],
    [MATCHES.missing, 7],
    [MATCHES.neverPlayed, 0],
    [MATCHES.turboAgainstFriend, 0],
  ]);
  const turbo = history?.matches.at(-1) ?? entry;
  const mine = await valve.getDota2Match(dota2Player, turbo);
  expect(mine).toEqual({
    matchId: MATCHES.turboAgainstFriend,
    startedAt: turbo.startedAt,
    durationSeconds: 1500,
    heroId: 1,
    gameMode: 23,
    isRanked: false,
    isRadiant: true,
    isWin: true,
    kills: 12,
    deaths: 3,
    assists: 8,
    lastHits: 210,
    denies: 14,
    goldPerMinute: 612,
    experiencePerMinute: 701,
  });
  expect(await valve.getDota2Match(dota2Friend, turbo)).toMatchObject({
    heroId: 2,
    isRadiant: false,
    isWin: false,
  });
  expect((await valve.getDota2Heroes()).get(1)).toBe("Anti-Mage");
});

it("tells a player who shares no match from one who has none, and from a strange answer", async () => {
  expect(await valve.getDota2History(dota2Private)).toBeNull();
  const none = clientThatReads({ status: 1, results_remaining: 0, matches: [] });
  expect(await none.getDota2History(STEAM_ID)).toEqual({ matches: [], isLast: true });
  // Read as private, these would delete what is stored.
  for (const result of [{ status: 8 }, { status: 1 }, {}]) {
    await expect(clientThatReads(result).getDota2History(STEAM_ID)).rejects.toMatchObject(
      badResponse,
    );
  }
});

it("refuses the match that a sequence number gives when it is another one", async () => {
  // The same player, who can be in the next match too.
  expect(await read(match({ match_id: 501 }))).toBe("missing");
  expect(await read()).toBe("missing");
  const history = await valve.getDota2History(dota2Player);
  const missing = history?.matches.find(({ matchId }) => matchId === MATCHES.missing) ?? entry;
  expect(await valve.getDota2Match(dota2Player, missing)).toBe("missing");
});

it("leaves out a hero that it cannot read, and refuses a list without any", async () => {
  const odd: Json[] = [
    null,
    { id: 2 },
    { id: 3, localized_name: "" },
    { id: 4, localized_name: "\0" },
    { id: "5", localized_name: "Crystal Maiden" },
  ];
  const some = clientThatReads({ heroes: [...odd, { id: 1, localized_name: "Anti-\0Mage" }] });
  expect([...(await some.getDota2Heroes())]).toEqual([[1, "Anti-Mage"]]);
  for (const result of [{ heroes: odd }, { heroes: [] }, {}]) {
    await expect(clientThatReads(result).getDota2Heroes()).rejects.toMatchObject(badResponse);
  }
});

it("finds no line in a match without the player, or that lasted 0 seconds", async () => {
  expect(await read(match({ players: [{ ...own, account_id: 4_294_967_295 }] }))).toBeNull();
  expect(await read(match({ duration: 0 }))).toBeNull();
});

it("looks past the odd line of a stranger, and fails on an odd one of the player", async () => {
  const strangers: Json[] = [{}, { account_id: null }, { account_id: "1", kills: "many" }];
  expect(await read(match({ players: [...strangers, own] }))).toMatchObject({
    isRadiant: false,
    isWin: true,
    isRanked: true,
    kills: 1,
  });
  for (const bad of [{ kills: undefined }, { kills: -1 }, { xp_per_min: 40_000 }]) {
    const odd = match({ players: [...strangers, { ...own, ...bad }] });
    await expect(read(odd)).rejects.toMatchObject(badResponse);
  }
});
