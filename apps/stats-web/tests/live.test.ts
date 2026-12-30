import {
  canonicalCs2MatchPath,
  canonicalCs2Path,
  canonicalMatchPath,
  canonicalStatsPath,
  faceitOptOutPath,
  localizePath,
  optOutPath,
  type Locale,
  type ProfilePageDto,
  type StatsPublicService,
} from "@mytuums-gaming/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StatsEnv } from "../src/env.js";
import { createHandler } from "../src/handler.js";
import { cs2Match, cs2MatchPage, cs2Profile, NICKNAME } from "./cs2-fixtures.js";
import { lolMatch, lolProfile, matchPage, NOW, PLAYER } from "./riot-fixtures.js";
import { PRODUCTION } from "./support.js";

// The pages that ask gaming-api, against one that answers as the real one does.

const ORIGIN = PRODUCTION.STATS_ORIGIN;
const LOCALES = ["en", "fr"] as const;
const player = { ...PLAYER, game: "lol" } as const;
const profilePath = (locale: Locale = "en") => canonicalStatsPath(player, locale);
const MATCH_ID = lolMatch().matchId;
const matchPath = (locale: Locale = "en") => canonicalMatchPath(player, MATCH_ID, locale);
const cs2Path = (locale: Locale = "en") => canonicalCs2Path(NICKNAME, locale);
const CS2_MATCH_ID = cs2Match().matchId;
const cs2MatchPath = (locale: Locale = "en") =>
  canonicalCs2MatchPath(NICKNAME, CS2_MATCH_ID, locale);
const RIOT = "https://auth.riotgames.com/authorize?state=synthetic";
const STATE = "s".repeat(40);
const unavailable = { ok: false, error: { code: "UNAVAILABLE" } } as const;

type Gaming = Required<StatsPublicService>;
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
  resolveCs2Profile: (_, { nickname }) =>
    Promise.resolve({
      ok: true,
      data:
        isPublic && nickname === NICKNAME
          ? { decision: "ok", accountId: "c".repeat(16), ...version }
          : { decision: "not_found" },
    }),
  loadCs2ProfilePage: (_, { cursor }) =>
    Promise.resolve(
      cursor === "forged"
        ? { ok: false, error: { code: "BAD_CURSOR" } }
        : { ok: true, data: { status: "ok", ...version, data: cs2Profile({ sync }) } },
    ),
  loadCs2MatchPage: (_, { matchId }) =>
    Promise.resolve({
      ok: true,
      data:
        matchId === CS2_MATCH_ID
          ? { status: "ok", ...version, data: cs2MatchPage(cs2Match()) }
          : { status: "not_found" },
    }),
  requestCs2Refresh: () => Promise.resolve({ ok: true, data: { status: "queued" } }),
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
  FACEIT_LINKING_STATUS: "live",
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

const riotPages = { profile: profilePath, match: matchPath };
const cs2Pages = { profile: cs2Path, match: cs2MatchPath };
describe.each([
  { why: "the scope is sample", change: { PUBLIC_PROFILE_SCOPE: "sample" }, game: riotPages },
  { why: "the scope is sample", change: { PUBLIC_PROFILE_SCOPE: "sample" }, game: cs2Pages },
  // Production after FACEIT has opened, and before Riot does.
  { why: "Riot is closed", change: { RIOT_LINKING_STATUS: "coming-soon" }, game: riotPages },
  { why: "FACEIT is closed", change: { FACEIT_LINKING_STATUS: "coming-soon" }, game: cs2Pages },
])("while $why in production", ({ change: closing, game }) => {
  const closed = createHandler({ ...LIVE, ...closing });
  it.each(LOCALES)("answers 404 in %s and never asks gaming-api", async (locale) => {
    const init = { method: "POST", headers: { origin: ORIGIN } };
    const unknown = await (await visit(localizePath("/nobody", locale), undefined, closed)).text();
    for (const [path, options] of [
      [game.profile(locale), undefined],
      [game.match(locale), undefined],
      [game.profile(locale), init],
    ] as const) {
      const response = await visit(path, options, closed);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(unknown);
      expect(calls).toEqual([]);
    }
  });
});

it("closes one provider and leaves the other open", async () => {
  const status = async (path: string, change: Partial<StatsEnv>) =>
    (await visit(path, undefined, createHandler({ ...LIVE, ...change }))).status;
  expect(await status(cs2Path(), { RIOT_LINKING_STATUS: "coming-soon" })).toBe(200);
  expect(await status(profilePath(), { FACEIT_LINKING_STATUS: "coming-soon" })).toBe(200);
  // Outside production, the accounts of the seed script are shown before Riot has approved.
  const test = { ENVIRONMENT: "test", RIOT_LINKING_STATUS: "coming-soon" };
  expect(await status(profilePath(), test)).toBe(200);
});

describe.each(LOCALES)("a public profile in %s", (locale) => {
  it.each([
    { gate: "resolveProfile", path: profilePath(locale), load: "loadProfilePage" },
    { gate: "resolveProfile", path: matchPath(locale), load: "loadMatchPage" },
    { gate: "resolveCs2Profile", path: cs2Path(locale), load: "loadCs2ProfilePage" },
    { gate: "resolveCs2Profile", path: cs2MatchPath(locale), load: "loadCs2MatchPage" },
  ])("asks $gate before it reads what $load gave", async ({ gate, path, load }) => {
    const first = await visit(path);
    expect(first.status).toBe(200);
    expect(calls).toEqual([gate, load]);
    const page = await first.text();
    expect(page).toContain(`<html lang="${locale}">`);
    expect(page).toContain('<meta name="robots" content="noindex, nofollow"/>');

    const second = await visit(path);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(page);
    expect(calls).toEqual([gate]);

    // An opt-out, a pause and an unlink all look like this. The cache is still warm.
    isPublic = false;
    const gone = await visit(path);
    expect(gone.status).toBe(404);
    expect(calls).toEqual([gate]);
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

  // A redirect or a 410 would tell that the player was renamed, and to what.
  it("answers the one 404 for a FACEIT nickname in another case, and for its matches", async () => {
    const other = NICKNAME.toLowerCase();
    const unknown = await (await visit(localizePath("/nobody", locale))).text();
    for (const path of [
      canonicalCs2Path(other, locale),
      canonicalCs2MatchPath(other, CS2_MATCH_ID, locale),
    ]) {
      const response = await visit(path);
      expect(response.status).toBe(404);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.text()).toBe(unknown);
      expect(calls).toEqual(["resolveCs2Profile"]);
    }
  });
});

describe("the cache", () => {
  it.each([
    { path: profilePath(), load: "loadProfilePage" },
    { path: cs2Path(), load: "loadCs2ProfilePage" },
  ])("serves nothing of $path from before a sync or an opt-out", async ({ path, load }) => {
    await visit(path);
    for (const change of [{ rev: 2 }, { privacyEpoch: 1 }]) {
      version = { ...version, ...change };
      await visit(path);
      expect(calls).toContain(load);
      await visit(path);
      expect(calls).not.toContain(load);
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
    { page: "CS2 profile", path: cs2Path() },
    { page: "CS2 match", path: cs2MatchPath() },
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

  it.each([profilePath(), cs2Path()])("refuses a refresh of %s too", async (path) => {
    isWithinPageLimit = false;
    expect((await post(path)).status).toBe(429);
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
    { what: "a map of somebody else", path: `${cs2Path()}/match/1-other`, asked: 2 },
    { what: "a CS2 cursor that is refused", path: `${cs2Path()}?cursor=forged`, asked: 2 },
    { what: "a CS2 cursor of another form", path: `${cs2Path()}?cursor=%3Cb%3E`, asked: 0 },
    { what: "no FACEIT nickname", path: "/cs2/%3Cb%3E", asked: 0 },
    { what: "no FACEIT map", path: `${cs2Path()}/match/1-room.12`, asked: 0 },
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
    change = { resolveProfile, resolveCs2Profile: resolveProfile };
    for (const path of [profilePath("fr"), cs2Path("fr")]) {
      const response = await visit(path);
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("Réessayez dans une minute");
    }
  }
});

it("lists no player, match or opt-out step in the sitemap", async () => {
  const sitemap = await (await site(new Request(`${ORIGIN}/sitemap.xml`))).text();
  expect(sitemap.match(/<loc>/g)).toHaveLength(8);
  expect(sitemap).not.toMatch(/\/(lol|tft|cs2)\/|\/opt-out\//);
});

describe("the public refresh of CS2", () => {
  it.each(LOCALES)("asks for a sync, and opens the profile again in %s", async (locale) => {
    const response = await post(cs2Path(locale));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(cs2Path(locale));
    expect(calls).toEqual(["resolveCs2Profile", "requestCs2Refresh"]);
  });

  it("refuses another site, and an address that asks too often", async () => {
    for (const origin of ["https://evil.example", "null", null])
      expect((await post(cs2Path(), {}, origin)).status).toBe(403);
    isWithinLimit = false;
    const response = await post(cs2Path());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(calls).toEqual([]);
  });

  it("is a 404 for a hidden profile, and says so when nothing was asked for", async () => {
    change.requestCs2Refresh = () => Promise.resolve(unavailable);
    expect((await post(cs2Path())).status).toBe(503);
    change.requestCs2Refresh = () => Promise.resolve({ ok: true, data: { status: "not_found" } });
    expect((await post(cs2Path())).status).toBe(404);
    isPublic = false;
    expect((await post(cs2Path())).status).toBe(404);
  });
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
    expect(beginOptOut.mock.lastCall?.[1]).toEqual({ locale, provider: "riot" });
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
    expect(completeOptOut.mock.lastCall?.[1]).toEqual({ ...proof, provider: "riot" });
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

// FACEIT has one return address, so only the state says which language the person came from.
describe.each(LOCALES)("the opt-out through FACEIT that began in %s", (locale) => {
  const start = faceitOptOutPath("start", locale);
  const callback = faceitOptOutPath("callback");
  const iss = "https://api.faceit.com/auth";
  const proof = { code: "synthetic code+/=", state: `${locale}.${STATE}`, iss };
  const redeemed = { provider: "faceit", code: proof.code, state: proof.state, issuer: iss };
  const lang = `<html lang="${locale}">`;

  it("starts at FACEIT", async () => {
    const beginOptOut = vi.fn(gaming.beginOptOut);
    change = { beginOptOut };
    expect((await visit(start)).status).toBe(302);
    expect(beginOptOut.mock.lastCall?.[1]).toEqual({ locale, provider: "faceit" });
    change.beginOptOut = () =>
      Promise.resolve({ ok: false, error: { code: "PROVIDER_DISABLED" } } as const);
    const closed = await visit(start);
    expect(closed.status).toBe(503);
    expect(await closed.text()).toMatch(/FACEIT sign-in is unavailable|connexion FACEIT est indis/);
  });

  it("asks before it removes anything, in the language of the state", async () => {
    const response = await visit(`${callback}?${new URLSearchParams(proof).toString()}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(calls).toEqual([]);
    const page = await response.text();
    expect(page).toContain(lang);
    expect(page).toMatch(/Remove your FACEIT data\?|Retirer vos données FACEIT\u202f\?/);
    expect(page).toContain(`<form method="post" action="${callback}"`);
    expect(page).toContain(`name="iss" value="${iss}"`);
    expect(page).toContain(`href="${optOutPath("info", locale)}"`);
  });

  it("removes the profile at once, although its page is cached", async () => {
    const completeOptOut = vi.fn(gaming.completeOptOut);
    change = { completeOptOut };
    expect((await visit(cs2Path(locale))).status).toBe(200);
    const response = await post(callback, proof);
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain(lang);
    expect(page).toContain("Counter-Strike 2");
    expect(completeOptOut.mock.lastCall?.[1]).toEqual(redeemed);
    expect((await visit(cs2Path(locale))).status).toBe(404);
  });

  it("answers in the same language when it did not work", async () => {
    const cancelled = await visit(`${callback}?error=access_denied&state=${proof.state}`);
    expect(await cancelled.text()).toContain(lang);
    expect(calls).toEqual([]);
    change.completeOptOut = () => Promise.resolve({ ok: true, data: { status: "expired" } });
    expect(await (await post(callback, proof)).text()).toContain(lang);
    change.completeOptOut = () => Promise.resolve(unavailable);
    const failed = await post(callback, proof);
    expect(failed.status).toBe(503);
    expect(await failed.text()).toContain(lang);
  });

  it("refuses the form of another site, and an address that asks too often", async () => {
    for (const origin of ["https://evil.example", "null", null])
      expect((await post(callback, proof, origin)).status).toBe(403);
    const limit = vi.fn(() => Promise.resolve({ success: false }));
    const counted = createHandler({ ...LIVE, REFRESH_LIMIT: { limit } });
    const headers = { origin: ORIGIN, "cf-connecting-ip": "2001:db8:abcd:12::1" };
    const init = { method: "POST", headers, body: new URLSearchParams(proof) };
    const response = await visit(callback, init, counted);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.text()).toContain(lang);
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: "opt-out:2001:db8:abcd:12::/64" });
    expect(calls).toEqual([]);
  });

  it("has no address while FACEIT is not open, whatever Riot is", async () => {
    const closed = createHandler({ ...LIVE, FACEIT_LINKING_STATUS: "coming-soon" });
    const init = { method: "POST", headers: { origin: ORIGIN } };
    for (const path of [start, callback]) {
      expect((await visit(path, undefined, closed)).status).toBe(404);
      expect((await visit(path, init, closed)).status).toBe(405);
    }
    expect(calls).toEqual([]);
  });
});
