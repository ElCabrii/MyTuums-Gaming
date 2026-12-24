import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createIgdbExternalClient, type FetchImpl } from "./index.js";
import { MOCK_STEAM_APPS, startMockProviderServer } from "./mock-server.js";

const credentials = { clientId: "client", clientSecret: "planted-secret" };
const requestedIds = async (init: RequestInit) =>
  (await new Response(init.body).text()).match(/(?<=")\d+(?=")/g) ?? [];

/** Answers the token, then `rowsFor` the App IDs of each query. */
function fakeIgdb(rowsFor: (ids: string[]) => { uid: string; game?: number }[]) {
  const batches: string[][] = [];
  const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
    if (url.startsWith("https://id.twitch.tv/")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    const ids = await requestedIds(init);
    batches.push(ids);
    return Response.json(rowsFor(ids));
  });
  return { batches, fetchImpl };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
});
afterEach(() => {
  vi.useRealTimers();
});

it("classifies every app against the mock server", async () => {
  const mock = await startMockProviderServer({ port: 0 });
  try {
    const igdb = createIgdbExternalClient({
      ...credentials,
      tokenUrl: mock.tokenUrl,
      apiBaseUrl: mock.origin,
    });
    const { matched, alsoMatched, ambiguous } = MOCK_STEAM_APPS;
    expect(await igdb.lookupSteamApps([matched, alsoMatched, ambiguous, "42", matched])).toEqual(
      new Map([
        [matched, { status: "matched", igdbId: 2963 }],
        [alsoMatched, { status: "matched", igdbId: 1372 }],
        [ambiguous, { status: "ambiguous" }],
        ["42", { status: "miss" }],
      ]),
    );
  } finally {
    await mock.close();
  }
});

it("sends the exact query, and keeps the secret out of every URL", async () => {
  const { fetchImpl } = fakeIgdb(() => []);
  const igdb = createIgdbExternalClient({ ...credentials, fetchImpl });
  expect(await igdb.lookupSteamApps([])).toEqual(new Map());
  expect(fetchImpl).not.toHaveBeenCalled();

  await igdb.lookupSteamApps(["570", "730"]);
  expect(fetchImpl.mock.calls[1]?.[1].body).toBe(
    'fields uid, game; where external_game_source = 1 & uid = ("570","730"); limit 500;',
  );
  expect(fetchImpl.mock.calls.map(([url]) => url).join()).not.toContain("planted-secret");
});

it("counts repeated rows of one game as one match, and a row without a game as none", async () => {
  const { fetchImpl } = fakeIgdb(() => [
    { uid: "1", game: 7 },
    { uid: "1", game: 7 },
    { uid: "2" },
  ]);
  const igdb = createIgdbExternalClient({ ...credentials, fetchImpl });
  expect(await igdb.lookupSteamApps(["1", "2"])).toEqual(
    new Map([
      ["1", { status: "matched", igdbId: 7 }],
      ["2", { status: "miss" }],
    ]),
  );
});

it("asks for 500 apps in two calls, though some have several rows, and keeps its token", async () => {
  // 600 rows: asked for in one call, IGDB would cut them at 500.
  const { batches, fetchImpl } = fakeIgdb((ids) =>
    ids.flatMap((uid) => {
      const row = { uid, game: Number(uid) + 1 };
      return Number(uid) % 5 === 0 ? [row, row] : [row];
    }),
  );
  const igdb = createIgdbExternalClient({ ...credentials, fetchImpl });
  const result = await igdb.lookupSteamApps(Array.from({ length: 500 }, (_, id) => String(id)));
  expect([...result.values()].filter(({ status }) => status === "matched")).toHaveLength(500);
  expect(batches.map((ids) => ids.length)).toEqual([250, 250]);

  await igdb.lookupSteamApps(["1"]);
  const tokens = fetchImpl.mock.calls.filter(([url]) => url.startsWith("https://id.twitch.tv/"));
  expect(tokens).toHaveLength(1);
});

it("does not call an app matched when the row limit cut its second game off", async () => {
  // 750 rows for 250 apps, the first game of each twice: every second game is cut off.
  const { fetchImpl } = fakeIgdb((ids) =>
    ids
      .flatMap((uid) => {
        const first = { uid, game: Number(uid) + 1 };
        return [first, first, { uid, game: Number(uid) + 5000 }];
      })
      .sort((a, b) => a.game - b.game)
      .slice(0, 500),
  );
  const igdb = createIgdbExternalClient({ ...credentials, fetchImpl });
  const result = await igdb.lookupSteamApps(Array.from({ length: 250 }, (_, id) => String(id)));
  expect([...result.values()].every(({ status }) => status === "ambiguous")).toBe(true);
});

it("fetches a new token when the old one is about to expire or was refused", async () => {
  let status = 200;
  let tokens = 0;
  const igdb = createIgdbExternalClient({
    ...credentials,
    fetchImpl: (url) => {
      if (url.startsWith("https://api.igdb.com/")) {
        return Promise.resolve(Response.json([], { status }));
      }
      tokens += 1;
      return Promise.resolve(Response.json({ access_token: "token", expires_in: 3600 }));
    },
  });
  await igdb.lookupSteamApps(["1"]);
  vi.setSystemTime(Date.now() + 56 * 60_000);
  await igdb.lookupSteamApps(["1"]);
  expect(tokens).toBe(2);

  status = 401;
  await expect(igdb.lookupSteamApps(["1"])).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  status = 200;
  await igdb.lookupSteamApps(["1"]);
  expect(tokens).toBe(3);
});

it("refuses an App ID that could change the query, and an override off this machine", async () => {
  const { fetchImpl } = fakeIgdb(() => []);
  const igdb = createIgdbExternalClient({ ...credentials, fetchImpl });
  await expect(igdb.lookupSteamApps(['1"); limit 1;'])).rejects.toThrow(TypeError);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(() =>
    createIgdbExternalClient({ ...credentials, tokenUrl: "https://evil.example/token" }),
  ).toThrow("loopback");
});
