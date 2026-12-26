import type { RateLimitBucket } from "@mytuums-gaming/providers";
import { afterEach, expect, test, vi } from "vitest";
import { RateLimiter, type LimitReport, type Priority } from "./limiter.js";

afterEach(() => vi.useRealTimers());

/** The start of a slot of every window used here, so that the arithmetic below is exact. */
const START = 1_800_000_000_000;

/** A limiter with a clock that only the test moves, and that can lose its memory. */
function setUp() {
  let now = START;
  let saved: string | undefined;
  let saves = 0;
  const create = () =>
    new RateLimiter(
      (state) => {
        saved = state;
        saves += 1;
      },
      saved,
      now,
    );
  let limiter = create();
  const ask = (priority: Priority = "interactive", method = "lol_match") =>
    limiter.acquire({ method, priority }, now);
  return {
    ask,
    report: (report: Partial<LimitReport>) =>
      limiter.report({ method: "lol_match", ...report }, now),
    /** How many calls in a row are granted right now. */
    drain(priority?: Priority, method?: string) {
      let granted = 0;
      while (ask(priority, method).granted) granted += 1;
      return granted;
    },
    wait: (ms: number) => (now += ms),
    restart: () => (limiter = create()),
    now: () => now,
    saves: () => saves,
  };
}
const per = (count: number, windowSeconds: number): RateLimitBucket => ({ count, windowSeconds });
const wide = [per(1000, 10)];

test("a call counts until the end of its slot has left the window", () => {
  const it = setUp();
  it.report({ appRateLimit: [per(10, 50)], methodRateLimit: wide });
  // Slots of one second. This one lasts until 1,000, so its calls count until 51,000.
  it.wait(300);
  expect(it.drain()).toBe(10);
  expect(it.ask()).toEqual({ granted: false, retryAfterMs: 50_700 });
  it.wait(50_699);
  expect(it.ask().granted).toBe(false);
  it.wait(1);
  expect(it.drain()).toBe(10);
});

test("the key's limit holds for all methods together, and a method's own for it alone", () => {
  const it = setUp();
  it.report({ appRateLimit: [per(20, 1), per(30, 120)], methodRateLimit: [per(8, 10)] });
  it.report({ method: "lol_league", methodRateLimit: wide });
  expect(it.drain("interactive", "lol_match")).toBe(8);
  // The rest of the 20 in one second, then the rest of the 30 in two minutes.
  expect(it.drain("interactive", "lol_league")).toBe(12);
  it.wait(2_000);
  expect(it.drain("interactive", "lol_match")).toBe(0);
  expect(it.drain("interactive", "lol_league")).toBe(10);
});

test("background work never enters the last fifth of a bucket", () => {
  const it = setUp();
  it.report({ appRateLimit: [per(100, 120)], methodRateLimit: [per(50, 10)] });
  expect(it.drain("background")).toBe(40);
  expect(it.drain("interactive")).toBe(10);
  it.wait(20_000);
  // The key has 50 left of its 100, and 20 of them are not for background work.
  expect(it.drain("background")).toBe(30);
  expect(it.drain("interactive")).toBe(20);
});

test("before Riot has named its limits, those of the smallest key hold", () => {
  const it = setUp();
  expect(it.drain("interactive")).toBe(20);
  it.report({ appRateLimit: [per(500, 10)], methodRateLimit: [per(200, 10)] });
  // What was already asked still counts under the new limits.
  expect(it.drain("interactive")).toBe(180);
});

test("calls that only Riot has counted are taken in", () => {
  const it = setUp();
  it.report({
    appRateLimit: [per(100, 120)],
    appRateLimitCount: [per(95, 120)],
    methodRateLimit: wide,
  });
  expect(it.drain()).toBe(5);
});

test("an application 429 stops every method, any other only its own", () => {
  for (const [type, others] of [
    ["application", false],
    ["method", true],
    ["service", true],
  ] as const) {
    const it = setUp();
    const appRateLimitCount = [per(101, 120)];
    it.report({ refused: { type, retryAfterSeconds: 97 }, appRateLimitCount });
    expect(it.ask(), type).toEqual({ granted: false, retryAfterMs: 97_000 });
    expect(it.ask("interactive", "lol_league").granted, type).toBe(others);
    // It is saved at once, so forgetting everything does not end the wait.
    it.restart();
    it.wait(96_999);
    expect(it.ask().granted, type).toBe(false);
    it.wait(1);
    expect(it.ask().granted, type).toBe(true);
  }
});

test("a 429 of the service without a wait takes ten seconds, and a shorter one cannot end it", () => {
  const it = setUp();
  it.report({ refused: { type: "service" } });
  it.report({ refused: { type: "service", retryAfterSeconds: 1 } });
  expect(it.ask()).toEqual({ granted: false, retryAfterMs: 10_000 });
});

test("it saves after a tenth of the smallest bucket, or with the first call after a second", () => {
  const it = setUp();
  it.report({ appRateLimit: [per(1000, 10)], methodRateLimit: [per(200, 10)] });
  let before = it.saves();
  for (let call = 1; call <= 19; call += 1) it.ask();
  expect(it.saves()).toBe(before);
  it.ask();
  expect(it.saves()).toBe(before + 1);

  before = it.saves();
  it.wait(999);
  it.ask();
  expect(it.saves()).toBe(before);
  it.wait(1);
  it.ask();
  expect(it.saves()).toBe(before + 1);
});

test("a restart allows for the calls that were not saved", () => {
  const it = setUp();
  it.report({ appRateLimit: [per(100, 120)], methodRateLimit: wide });
  // The last nine are fewer than a tenth, so nothing has written them down.
  for (let call = 1; call <= 59; call += 1) it.ask();
  it.restart();
  expect(it.drain()).toBe(41);
  it.restart();
  expect(it.drain()).toBe(0);
});

/** Always the same numbers, so that a failure can be repeated. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

test.each([1, 2, 3, 4, 5])("no window is ever overfilled, whenever it restarts (%i)", (seed) => {
  const next = random(seed);
  const it = setUp();
  const limits = { appRateLimit: [per(20, 1), per(100, 120)], methodRateLimit: [per(30, 10)] };
  const methods = ["lol_match", "tft_match", "lol_league"];
  for (const method of methods) it.report({ method, ...limits });
  const granted: { at: number; method: string }[] = [];
  for (let step = 0; step < 20_000; step += 1) {
    it.wait(next() < 0.01 ? Math.floor(next() * 30_000) : Math.floor(next() * 60));
    if (next() < 0.05) it.restart();
    const method = methods[Math.floor(next() * methods.length)] ?? "";
    if (it.ask(next() < 0.5 ? "interactive" : "background", method).granted) {
      granted.push({ at: it.now(), method });
    }
  }

  const fullest = (calls: { at: number }[], windowMs: number) => {
    let most = 0;
    let first = 0;
    for (const [last, { at }] of calls.entries()) {
      while ((calls[first]?.at ?? at) <= at - windowMs) first += 1;
      most = Math.max(most, last - first + 1);
    }
    return most;
  };
  expect(fullest(granted, 1_000)).toBeLessThanOrEqual(20);
  expect(fullest(granted, 120_000)).toBeLessThanOrEqual(100);
  for (const method of methods) {
    const own = granted.filter((call) => call.method === method);
    expect(fullest(own, 10_000), method).toBeLessThanOrEqual(30);
  }
  // Nor does it get there by refusing everything.
  expect(fullest(granted, 120_000)).toBeGreaterThan(80);
});

test("it starts no timer, whatever it waits for", () => {
  vi.useFakeTimers();
  const it = setUp();
  it.drain();
  it.report({ refused: { type: "application", retryAfterSeconds: 60 } });
  it.ask();
  it.restart();
  expect(vi.getTimerCount()).toBe(0);
});
