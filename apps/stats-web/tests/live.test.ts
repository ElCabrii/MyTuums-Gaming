import {
  canonicalMatchPath,
  canonicalStatsPath,
  localizePath,
  optOutPath,
  type Locale,
  type ProfilePageDto,
  type StatsPublicService,
} from "@mytuums-gaming/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StatsEnv } from "../src/env.js";
import { createHandler } from "../src/handler.js";
import { lolMatch, lolProfile, matchPage, NOW, PLAYER } from "./riot-fixtures.js";
import { PRODUCTION } from "./support.js";

// The pages that ask gaming-api, against one that answers as the real one does.

const ORIGIN = PRODUCTION.STATS_ORIGIN;
const LOCALES = ["en", "fr"] as const;
const player = { ...PLAYER, game: "lol" } as const;
const profilePath = (locale: Locale = "en") => canonicalStatsPath(player, locale);
const MATCH_ID = lolMatch().matchId;
const matchPath = (locale: Locale = "en") => canonicalMatchPath(player, MATCH_ID, locale);
const RIOT = "https://auth.riotgames.com/authorize?state=synthetic";
const STATE = "s".repeat(40);
const unavailable = { ok: false, error: { code: "UNAVAILABLE" } } as const;

/** In the contract since 1.7.0, and no page asks for them yet. */
type Cs2PublicMethod =
  "resolveCs2Profile" | "loadCs2ProfilePage" | "loadCs2MatchPage" | "requestCs2Refresh";
type Gaming = Required<Omit<StatsPublicService, Cs2PublicMethod>>;
let isPublic: boolean;
type Version = { rev: number; privacyEpoch: number };
let version: Version;
let sync: ProfilePageDto["sync"];
/** Every call that reached gaming-api. */
let calls: string[];
/** Answers of one test. */
let change: Partial<Gaming>;
type Kept = { copy: Response; until: number };
let cache: Map<string, Kept>;
let isWithinLimit: boolean;
let isWithinPageLimit: boolean;
let work: Promise<unknown>[];

const gaming: Gaming = {
  health: () => Promise.resolve({ ok: true, data: { status: "ok" } }),
  resolveProfile: (_, { name }) => {
    if (!isPublic) return Promise.resolve({ ok: true, data: { decision: "not_found" } });
    const canonicalPath = profilePath();
    if (name !== PLAYER.gameName)
      return Promise.resolve({ ok: true, data: { decision: "redirect_case", canonicalPath } });
    const canonicalSlug = `${PLAYER.gameName}-${PLAYER.tagLine}`;
    const ok = { decision: "ok", accountId: "a".repeat(16), canonicalSlug, ...version } as const;
    return Promise.resolve({ ok: true, data: ok });
  },
  loadProfilePage: (_, { cursor }) =>
    Promise.resolve(
      cursor === "forged"
        ? { ok: false, error: { code: "BAD_CURSOR" } }
        : { ok: true, data: { status: "ok", ...version, data: lolProfile({ sync }) } },
    ),
  loadMatchPage: (_, { matchId }) =>
    Promise.resolve({
      ok: true,
      data:
        matchId === MATCH_ID
          ? { status: "ok", ...version, data: matchPage(lolMatch()) }
          : { status: "not_found" },
    }),
  requestPublicRefresh: () => Promise.resolve({ ok: true, data: { status: "queued" } }),
  beginOptOut: () => Promise.resolve({ ok: true, data: { authorizeUrl: RIOT, state: STATE } }),
  completeOptOut: () => {
    isPublic = false;
    return Promise.resolve({ ok: true, data: { status: "done" } });
  },
};
const recorded = new Proxy(gaming, {
  get: (target, name: keyof Gaming) => {
    calls.push(name);
    return change[name] ?? target[name];
  },
});
const LIVE: StatsEnv = {
  ...PRODUCTION,
  PUBLIC_PROFILE_SCOPE: "opted-in",
  STEAM_LINKING_STATUS: "live",
  RIOT_LINKING_STATUS: "live",
  GAMING_PUBLIC: recorded,
  REFRESH_LIMIT: { limit: () => Promise.resolve({ success: isWithinLimit }) },
  PAGE_LIMIT: { limit: () => Promise.resolve({ success: isWithinPageLimit }) },
};

const site = createHandler(LIVE);
async function visit(path: string, init?: RequestInit, handle = site) {
  calls = [];
  const response = await handle(new Request(new URL(path, ORIGIN), init), {
    waitUntil: (promise) => void work.push(promise),
  });
  await Promise.all(work);
  // Of every answer in this file.
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response;
}
const post = (path: string, body?: Record<string, string>, origin: string | null = ORIGIN) =>
  visit(path, {
    method: "POST",
    headers: origin === null ? {} : { origin },
    body: new URLSearchParams(body),
  });

beforeEach(() => {
  isPublic = true;
  version = { rev: 1, privacyEpoch: 0 };
  sync = lolProfile().sync;
  calls = [];
  change = {};
  work = [];
  cache = new Map();
  isWithinLimit = true;
  isWithinPageLimit = true;
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.stubGlobal("caches", {
    default: {
      match: (key: string) => {
        const entry = cache.get(key);
        return Promise.resolve(entry && entry.until > Date.now() ? entry.copy.clone() : undefined);
      },
      put: (key: string, copy: Response) => {
        const seconds = /^max-age=(\d+)$/.exec(copy.headers.get("cache-control") ?? "")?.[1];
        cache.set(key, { copy, until: Date.now() + Number(seconds) * 1000 });
        return Promise.resolve();
      },
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("while the scope is sample", () => {
  const closed = createHandler({ ...LIVE, PUBLIC_PROFILE_SCOPE: "sample" });
  it.each(LOCALES)("answers 404 in %s and never asks gaming-api", async (locale) => {
    const init = { method: "POST", headers: { origin: ORIGIN } };
    for (const response of [
      await visit(profilePath(locale), undefined, closed),
      await visit(matchPath(locale), undefined, closed),
      await visit(profilePath(locale), init, closed),
    ]) {
      expect(response.status).toBe(404);
      expect(calls).toEqual([]);
    }
  });
});

describe.each(LOCALES)("a public profile in %s", (locale) => {
  it.each([
    { page: "profile", path: profilePath(locale), load: "loadProfilePage" },
    { page: "match", path: matchPath(locale), load: "loadMatchPage" },
  ])("asks the gate before it reads the cached $page", async ({ path, load }) => {
    const first = await visit(path);
    expect(first.status).toBe(200);
    expect(calls).toEqual(["resolveProfile", load]);
    const page = await first.text();
    expect(page).toContain(`<html lang="${locale}">`);
    expect(page).toContain('<meta name="robots" content="noindex, nofollow"/>');

    const second = await visit(path);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(page);
    expect(calls).toEqual(["resolveProfile"]);

    // An opt-out, a pause and an unlink all look like this. The cache is still warm.
    isPublic = false;
    const gone = await visit(path);
    expect(gone.status).toBe(404);
    expect(calls).toEqual(["resolveProfile"]);
    const unknown = await visit(localizePath("/lol/euw/nobody-EUW", locale));
    expect(await gone.text()).toBe(await unknown.text());
  });

  it("moves another spelling to the one address, and keeps what follows it", async () => {
    for (const [below, query] of [
      ["", "?cursor=b2xkZXI"],
      [`/match/${MATCH_ID}`, ""],
    ]) {
      const path = localizePath(`/lol/euw/other-${PLAYER.tagLine}${below}${query}`, locale);
      const response = await visit(path);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(`${profilePath(locale)}${below}${query}`);
      expect(calls).toEqual(["resolveProfile"]);
    }
  });
});

describe("the cache", () => {
  it("serves nothing from before a sync or an opt-out", async () => {
    await visit(profilePath());
    for (const change of [{ rev: 2 }, { privacyEpoch: 1 }]) {
      version = { ...version, ...change };
      await visit(profilePath());
      expect(calls).toContain("loadProfilePage");
      await visit(profilePath());
      expect(calls).not.toContain("loadProfilePage");
    }
  });

  it("keeps the pages of the older matches, the languages and the versions apart", async () => {
    const next = createHandler({
      ...LIVE,
      CF_VERSION_METADATA: { id: "next", tag: "", timestamp: "" },
    });
    await visit(profilePath());
    await visit(`${profilePath()}?cursor=b2xkZXI`);
    expect(calls).toContain("loadProfilePage");
    await visit(profilePath("fr"));
    expect(calls).toContain("loadProfilePage");
    await visit(profilePath(), undefined, next);
    expect(calls).toContain("loadProfilePage");
    expect(cache.size).toBe(4);
  });

  it("does not keep a page that is newer than what the gate saw", async () => {
    change.loadProfilePage = () =>
      Promise.resolve({
        ok: true,
        data: { status: "ok", rev: 2, privacyEpoch: 0, data: lolProfile() },
      });
    expect((await visit(profilePath())).status).toBe(200);
    expect(cache.size).toBe(0);
  });

  it.each([
    { state: "a finished sync", sync: { status: "ok", nextRefreshAt: null }, seconds: 300 },
    // A sync that fails does not raise `rev`.
    { state: "a queued sync", sync: { status: "queued", nextRefreshAt: null }, seconds: 30 },
    { state: "a running sync", sync: { status: "running", nextRefreshAt: null }, seconds: 30 },
    // Or the refresh button would stay closed.
    {
      state: "a refresh that opens soon",
      sync: { status: "ok", nextRefreshAt: "2026-12-26T14:31:15.900Z" },
      seconds: 75,
    },
    {
      state: "a refresh that opens at once",
      sync: { status: "ok", nextRefreshAt: "2026-12-26T14:30:00.500Z" },
      seconds: 0,
    },
  ] as const)("keeps a profile with $state for $seconds s", async (run) => {
    sync = { ...sync, ...run.sync };
    await visit(profilePath());
    expect([...cache.values()].map(({ until }) => (until - NOW.getTime()) / 1000)).toEqual(
      run.seconds ? [run.seconds] : [],
    );
  });

  it("is not needed to answer", async () => {
    const broken = () => Promise.reject(new Error("synthetic"));
    vi.stubGlobal("caches", { default: { match: broken, put: broken } });
    expect((await visit(profilePath())).status).toBe(200);
  });
});

describe("the limit of the look-ups", () => {
  it.each([
    { page: "profile", path: profilePath() },
    { page: "match", path: matchPath() },
  ])("refuses a $page before gaming-api is asked, cached or not", async ({ path }) => {
    isWithinPageLimit = false;
    const response = await visit(path);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(calls).toEqual([]);
    expect(cache.size).toBe(0);

    isWithinPageLimit = true;
    expect((await visit(path)).status).toBe(200);
    isWithinPageLimit = false;
    expect((await visit(path)).status).toBe(429);
    expect(calls).toEqual([]);

    const uncounted = createHandler({ ...LIVE, PAGE_LIMIT: undefined });
    expect((await visit(path, undefined, uncounted)).status).toBe(429);
    expect(calls).toEqual([]);
  });

  it("refuses a refresh too, which looks the player up", async () => {
    isWithinPageLimit = false;
    expect((await post(profilePath())).status).toBe(429);
    expect(calls).toEqual([]);
  });

  it("counts every address of one IPv6 /64 as one visitor", async () => {
    const limit = vi.fn(() => Promise.resolve({ success: true }));
    const counted = createHandler({ ...LIVE, PAGE_LIMIT: { limit } });
    for (const ip of ["2001:db8:abcd:12::1", "2001:db8:abcd:12:ffff::2"])
      await visit(profilePath(), { headers: { "cf-connecting-ip": ip } }, counted);
    const key = "page:2001:db8:abcd:12::/64";
    expect(limit.mock.calls).toEqual([[{ key }], [{ key }]]);
  });
});

describe("an address that leads nowhere", () => {
  it.each([
    { what: "a match of somebody else", path: `${profilePath()}/match/EUW1_9`, asked: 2 },
    { what: "a cursor that gaming-api refuses", path: `${profilePath()}?cursor=forged`, asked: 2 },
    { what: "a cursor of another form", path: `${profilePath()}?cursor=%3Cb%3E`, asked: 0 },
    { what: "an unknown region", path: "/lol/moon/Name-TAG", asked: 0 },
    { what: "no Riot ID", path: "/tft/euw/%E0%A4%A", asked: 0 },
    { what: "a slash at the end", path: `${profilePath()}/`, asked: 0 },
  ])("$what is a 404", async ({ path, asked }) => {
    expect((await visit(path)).status).toBe(404);
    expect(calls).toHaveLength(asked);
  });
});

it("says that it cannot answer, and never 404, when gaming-api does not", async () => {
  for (const resolveProfile of [
    () => Promise.resolve(unavailable),
    () => Promise.reject(new Error("synthetic secret")),
  ]) {
    change = { resolveProfile };
    const response = await visit(profilePath("fr"));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Réessayez dans une minute");
  }
});

it("lists no player, match or opt-out step in the sitemap", async () => {
  const sitemap = await (await site(new Request(`${ORIGIN}/sitemap.xml`))).text();
  expect(sitemap.match(/<loc>/g)).toHaveLength(8);
  expect(sitemap).not.toMatch(/\/(lol|tft)\/|\/opt-out\//);
});

describe("the public refresh", () => {
  it.each(LOCALES)("asks for a sync, and opens the profile again in %s", async (locale) => {
    for (const data of [
      { status: "queued" },
      { status: "cooldown", retryAt: NOW.toISOString() },
    ] as const) {
      change.requestPublicRefresh = () => Promise.resolve({ ok: true, data });
      const response = await post(profilePath(locale));
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(profilePath(locale));
      expect(calls).toEqual(["resolveProfile", "requestPublicRefresh"]);
    }
  });

  it.each(["https://evil.example", "https://mytuums.com", "null", null])(
    "refuses a form of %s",
    async (origin) => {
      expect((await post(profilePath(), {}, origin)).status).toBe(403);
      expect(calls).toEqual([]);
    },
  );

  it("refuses an address that asks too often, and everyone when it cannot count", async () => {
    isWithinLimit = false;
    const response = await post(profilePath());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(calls).toEqual([]);

    const init = { method: "POST", headers: { origin: ORIGIN } };
    const uncounted = createHandler({ ...LIVE, REFRESH_LIMIT: undefined });
    expect((await visit(profilePath(), init, uncounted)).status).toBe(429);
  });

  it("counts by the address that Cloudflare saw", async () => {
    const limit = vi.fn(() => Promise.resolve({ success: true }));
    const headers = { origin: ORIGIN, "cf-connecting-ip": "192.0.2.1" };
    const counted = createHandler({ ...LIVE, REFRESH_LIMIT: { limit } });
    await visit(profilePath(), { method: "POST", headers }, counted);
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: "192.0.2.1" });
  });

  it("is a 404 for a hidden profile, and says so when nothing was asked for", async () => {
    for (const code of ["UNAVAILABLE", "MAINTENANCE"] as const) {
      change.requestPublicRefresh = () => Promise.resolve({ ok: false, error: { code } });
      expect((await post(profilePath())).status).toBe(503);
    }
    change.requestPublicRefresh = () =>
      Promise.resolve({ ok: true, data: { status: "not_found" } });
    expect((await post(profilePath())).status).toBe(404);
    isPublic = false;
    expect((await post(profilePath())).status).toBe(404);
  });
});

describe.each(LOCALES)("the opt-out in %s", (locale) => {
  const [start, callback] = [optOutPath("start", locale), optOutPath("callback", locale)];
  const proof = { code: "synthetic code+/=", state: STATE };

  it("starts at Riot, in this language", async () => {
    const beginOptOut = vi.fn(gaming.beginOptOut);
    change = { beginOptOut };
    const response = await visit(start);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(RIOT);
    expect(beginOptOut.mock.lastCall?.[1]).toEqual({ locale });
    for (const code of ["PROVIDER_DISABLED", "MAINTENANCE"] as const) {
      change.beginOptOut = () => Promise.resolve({ ok: false, error: { code } });
      expect((await visit(start)).status).toBe(503);
    }
  });

  it("changes nothing on the way back, and lets the form name its origin", async () => {
    const response = await visit(`${callback}?${new URLSearchParams(proof).toString()}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(calls).toEqual([]);
    const page = await response.text();
    expect(page).toContain(`<form method="post" action="${callback}"`);
    expect(page).toContain('name="code" value="synthetic code+/="');
  });

  it("asks for nothing when Riot sent no code, or no state of ours", async () => {
    for (const query of [`error=access_denied&state=${STATE}`, "code=x", "code=x&state=short"]) {
      const response = await visit(`${callback}?${query}`);
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
      const page = await response.text();
      expect(page).toMatch(/was not completed|pas abouti|pas été/);
      expect(page).not.toContain("<form");
    }
    expect((await post(callback, { state: STATE })).status).toBe(200);
    expect(calls).toEqual([]);
  });

  it("removes the profile at once, although its page is cached", async () => {
    const completeOptOut = vi.fn(gaming.completeOptOut);
    change = { completeOptOut };
    expect((await visit(profilePath(locale))).status).toBe(200);
    const response = await post(callback, proof);
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/request is complete|demande est/);
    expect(completeOptOut.mock.lastCall?.[1]).toEqual(proof);
    expect(cache.size).toBe(1);
    expect((await visit(profilePath(locale))).status).toBe(404);
  });

  it("says when it expired, and when it may not have worked", async () => {
    change.completeOptOut = () => Promise.resolve({ ok: true, data: { status: "expired" } });
    const expired = await post(callback, proof);
    expect(expired.status).toBe(200);
    expect(await expired.text()).toMatch(/has expired|a expiré/);
    for (const completeOptOut of [
      () => Promise.resolve({ ok: true, data: { status: "unavailable" } } as const),
      () => Promise.resolve({ ok: false, error: { code: "MAINTENANCE" } } as const),
      () => Promise.reject(new Error("synthetic secret")),
    ]) {
      change = { completeOptOut };
      const response = await post(callback, proof);
      expect(response.status).toBe(503);
      const page = await response.text();
      expect(page).toMatch(/may not have been removed|n’ont peut-être pas été/);
      expect(page).not.toContain("synthetic secret");
    }
  });

  it("refuses the form of another site, and one that is too large", async () => {
    for (const origin of ["https://evil.example", "null", null])
      expect((await post(callback, proof, origin)).status).toBe(403);
    expect((await post(callback, { ...proof, code: "x".repeat(20_000) })).status).toBe(413);
    expect(calls).toEqual([]);
  });

  it("refuses an address that asks too often, before Riot is asked", async () => {
    isWithinLimit = false;
    const response = await post(callback, proof);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.text()).toMatch(/may not have been removed|n’ont peut-être pas été/);
    expect(calls).toEqual([]);

    // Its own key, so that it takes nothing from the public refresh.
    const limit = vi.fn(() => Promise.resolve({ success: true }));
    const counted = createHandler({ ...LIVE, REFRESH_LIMIT: { limit } });
    const headers = { origin: ORIGIN, "cf-connecting-ip": "2001:db8:abcd:12::1" };
    const init = { method: "POST", headers, body: new URLSearchParams(proof) };
    expect((await visit(callback, init, counted)).status).toBe(200);
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: "opt-out:2001:db8:abcd:12::/64" });
  });

  it("has no address while Riot linking is not open", async () => {
    const closed = createHandler({ ...LIVE, RIOT_LINKING_STATUS: "coming-soon" });
    for (const path of [start, callback]) {
      expect((await visit(path, undefined, closed)).status).toBe(404);
      const init = { method: "POST", headers: { origin: ORIGIN } };
      expect((await visit(path, init, closed)).status).toBe(405);
    }
    expect(calls).toEqual([]);
  });
});
