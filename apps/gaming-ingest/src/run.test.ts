import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readConfig, type IngestVariables } from "./config.js";
import { RateLimiter } from "./limiter.js";
import { askRiot, RiotLimited, startRun } from "./run.js";

/** What Riot allows one key on one host, in an hour. */
const LIMIT = 10;
const PUUID = "p".repeat(78);

/** The key of each call that reached Riot. */
const sent: (string | null)[] = [];
beforeEach(() => {
  sent.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
    sent.push(new Headers(init?.headers).get("x-riot-token"));
    return Promise.resolve(Response.json([], { headers: { "X-App-Rate-Limit": `${LIMIT}:3600` } }));
  });
});
afterEach(() => vi.restoreAllMocks());

function setUp(keys: Partial<IngestVariables>) {
  const limiters = new Map<string, RateLimiter>();
  const config = readConfig({
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: "unused",
    STEAM_WEB_API_KEY: "unused",
    ...keys,
  });
  const queue = { sendBatch: () => Promise.resolve() };
  const run = startRun(
    config,
    {
      limiterOf(name) {
        const limiter = limiters.get(name) ?? new RateLimiter(() => {}, undefined, Date.now());
        limiters.set(name, limiter);
        return {
          acquire: (request) => limiter.acquire(request, Date.now()),
          report: (report) => limiter.report(report, Date.now()),
        };
      },
      queues: { interactive: queue, background: queue },
      backfills: { createBatch: () => Promise.resolve({ errors: [] }) },
    },
    "interactive",
  );
  return {
    names: () => [...limiters.keys()],
    ask: {
      lol: () =>
        askRiot(run, "lol", "europe", "lol_match_ids", (riot) =>
          riot.getLolMatchIds("europe", PUUID),
        ),
      tft: () =>
        askRiot(run, "tft", "europe", "tft_match_ids", (riot) =>
          riot.getTftMatchIds("europe", PUUID),
        ),
    },
  };
}

describe("two keys", () => {
  test.each<[string, Partial<IngestVariables>, string[]]>([
    ["one for each game", { RIOT_LOL_API_KEY: "a", RIOT_TFT_API_KEY: "b" }, ["a", "b"]],
    [
      "the key of a game before the one for both",
      { RIOT_LOL_API_KEY: "a", RIOT_API_KEY: "b" },
      ["a", "b"],
    ],
  ])("%s: each is sent for its game, and counted alone", async (_name, keys, expected) => {
    const { ask, names } = setUp(keys);
    await ask.lol();
    await ask.tft();
    expect(sent).toEqual(expected);
    expect(names()).toEqual(["lol:europe", "tft:europe"]);

    for (let call = 2; call <= LIMIT; call += 1) await ask.lol();
    await expect(ask.lol()).rejects.toThrow(RiotLimited);
    await ask.tft();
  });
});

describe("one key", () => {
  test.each<[string, Partial<IngestVariables>]>([
    ["for both games", { RIOT_API_KEY: "a" }],
    ["stored once for each game", { RIOT_LOL_API_KEY: "a", RIOT_TFT_API_KEY: "a" }],
    ["stored with a space behind it", { RIOT_LOL_API_KEY: "a", RIOT_TFT_API_KEY: " a\n" }],
    ["stored for one game and for both", { RIOT_TFT_API_KEY: "a", RIOT_API_KEY: "a" }],
  ])("%s has one count, so the two games never take more than it allows", async (_name, keys) => {
    const { ask, names } = setUp(keys);
    for (let call = 1; call <= LIMIT; call += 1) await (call % 2 ? ask.lol() : ask.tft());
    await expect(ask.lol()).rejects.toThrow(RiotLimited);
    await expect(ask.tft()).rejects.toThrow(RiotLimited);
    expect(sent).toEqual(Array(LIMIT).fill("a"));
    expect(names()).toEqual(["shared:europe"]);
  });
});
