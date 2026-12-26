import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedJson,
  fetchCappedText,
  parseRiotRateLimitHeaders,
  ProviderError,
  stripNul,
  type FetchImpl,
  type ProviderRequest,
} from "./http.js";

const API_KEY = "0123456789ABCDEF0123456789ABCDEF";
const STEAM_ID = "76561198012345678";
const url = `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${API_KEY}&steamid=${STEAM_ID}`;

const request = (fetchImpl: FetchImpl): ProviderRequest => ({
  provider: "steam",
  operation: "GetOwnedGames",
  url,
  timeoutMs: 20,
  maxBytes: 64,
  fetchImpl,
});
const answers =
  (body: string | ReadableStream<Uint8Array> | null, init?: ResponseInit): FetchImpl =>
  () =>
    Promise.resolve(new Response(body, init));
/** Never answers, but honors the abort signal as `fetch` does. */
const hangs: FetchImpl = (_url, { signal }) =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error(`aborted ${url}`)));
  });

describe("a failed provider call", () => {
  it.each<[string, FetchImpl, object]>([
    ["a network error", () => Promise.reject(new Error(`fetch ${url}`)), { code: "NETWORK" }],
    ["a timeout", hangs, { code: "TIMEOUT" }],
    [
      "a rate limit",
      answers(url, { status: 429, headers: { "Retry-After": "30" } }),
      { code: "RATE_LIMITED", status: 429, retryAfterSeconds: 30 },
    ],
    [
      "a rate limit of eleven days, and waits one,",
      answers(url, { status: 429, headers: { "Retry-After": "999999" } }),
      { code: "RATE_LIMITED", status: 429, retryAfterSeconds: 86_400 },
    ],
    ["a refused key", answers(url, { status: 403 }), { code: "UNAUTHORIZED", status: 403 }],
    ["a server error", answers(url, { status: 503 }), { code: "SERVER_ERROR", status: 503 }],
    [
      "a redirect",
      answers(null, { status: 302, headers: { Location: url } }),
      { code: "REDIRECTED", status: 302 },
    ],
    ["malformed JSON", answers(API_KEY), { code: "BAD_RESPONSE" }],
    ["an unexpected shape", answers(`{"a":"${API_KEY}"}`), { code: "BAD_RESPONSE" }],
  ])("reports %s without the URL, the key or the SteamID", async (_name, fetchImpl, expected) => {
    const schema = z.object({ a: z.number() });
    const error: unknown = await fetchCappedJson({ ...request(fetchImpl), schema }).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject(expected);
    const everything = inspect(error, { depth: null, showHidden: true });
    expect(everything).not.toContain(API_KEY);
    expect(everything).not.toContain(STEAM_ID);
  });
});

describe("Riot's rate limits", () => {
  const limits = {
    "X-App-Rate-Limit": "20:1,100:120",
    "X-App-Rate-Limit-Count": "1:1, 101:120",
    "X-Method-Rate-Limit": "2000:10",
    "X-Method-Rate-Limit-Count": "3:10",
  };
  const parsed = {
    appRateLimit: [
      { count: 20, windowSeconds: 1 },
      { count: 100, windowSeconds: 120 },
    ],
    appRateLimitCount: [
      { count: 1, windowSeconds: 1 },
      { count: 101, windowSeconds: 120 },
    ],
    methodRateLimit: [{ count: 2000, windowSeconds: 10 }],
    methodRateLimitCount: [{ count: 3, windowSeconds: 10 }],
  };
  const failWith = (provider: "riot" | "steam", body: string, init?: ResponseInit) =>
    fetchCappedJson({
      ...request(answers(body, init)),
      provider,
      schema: z.object({ a: z.number() }),
    }).catch((cause: unknown) => cause);

  it("reads the four headers, and leaves out one that is absent or malformed", () => {
    expect(parseRiotRateLimitHeaders(new Headers(limits))).toEqual(parsed);
    for (const bad of ["", "20", "20:", "20:1,", "20:1;100:120", "-1:1", "a:b"]) {
      const headers = new Headers({ "X-App-Rate-Limit": bad });
      expect(parseRiotRateLimitHeaders(headers).appRateLimit).toBeUndefined();
    }
  });

  it.each([
    ["application", "application"],
    ["method", "method"],
    ["service", "service"],
    // The service behind the API refused: only this method must wait.
    [null, "service"],
  ])("a 429 with the type %s is about the %s", async (type, rateLimitType) => {
    const headers = new Headers({ ...limits, "Retry-After": "7" });
    if (type !== null) headers.set("X-Rate-Limit-Type", type);
    expect(await failWith("riot", "", { status: 429, headers })).toMatchObject({
      code: "RATE_LIMITED",
      retryAfterSeconds: 7,
      rateLimitType,
      ...parsed,
    });
  });

  it("are on every other failure that has an answer too, because Riot counted the call", async () => {
    for (const [body, status, code] of [
      ["", 503, "SERVER_ERROR"],
      ["{}", 200, "BAD_RESPONSE"],
      ["x".repeat(65), 200, "TOO_LARGE"],
    ] as const) {
      const error = await failWith("riot", body, { status, headers: limits });
      expect(error).toMatchObject({ code, rateLimitType: undefined, ...parsed });
    }
  });

  it("are not read from another provider", async () => {
    const error = await failWith("steam", "", { status: 429, headers: limits });
    expect(error).toMatchObject({ rateLimitType: undefined, appRateLimit: undefined });
  });
});

it("counts the bytes itself and stops reading, whatever Content-Length says", async () => {
  let chunksSent = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksSent += 1;
      controller.enqueue(new Uint8Array(32));
    },
  });
  await expect(
    fetchCappedText(request(answers(endless, { headers: { "Content-Length": "1" } }))),
  ).rejects.toMatchObject({ code: "TOO_LARGE" });
  expect(chunksSent).toBeLessThan(6);

  await expect(fetchCappedText(request(answers("x".repeat(64))))).resolves.toHaveLength(64);
});

it("accepts only plain HTTP on this machine as an override", () => {
  for (const good of ["http://127.0.0.1:3019", "http://localhost:3019/x", "http://[::1]:1"]) {
    expect(() => assertLoopbackOrigin(good)).not.toThrow();
  }
  for (const bad of [
    "https://api.steampowered.com",
    "http://127.0.0.1.evil.example",
    "http://127.0.0.1@evil.example",
    "http://0.0.0.0:3019",
    "file:///etc/passwd",
    "",
  ]) {
    expect(() => assertLoopbackOrigin(bad)).toThrow("loopback");
  }
});

it("removes NUL and changes nothing else", () => {
  expect(stripNul("\0Half\0-Life 2\0\0")).toBe("Half-Life 2");
  expect(stripNul("é 日本 \n\t 🎮")).toBe("é 日本 \n\t 🎮");
});
