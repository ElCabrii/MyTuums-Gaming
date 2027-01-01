import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as z from "zod";
import { hashContract } from "../scripts/contract-hash.js";
import {
  CONTRACT_VERSION,
  callSchema,
  gamingInternalContract,
  gamingInternalPhase1bContract,
  optOutStateLocale,
  statsPublicPhase1bContract,
  type GamingInternalService,
  type StatsPublicService,
} from "./index.js";

const LINK_ID = "aB3-dE5fG7hI9jK_";
const {
  beginLink,
  linkAccount,
  updateLinkPreferences,
  getSteamLibrary,
  getUserGamingSummary,
  reconcileLinks,
} = gamingInternalContract;

const steamProof = {
  kind: "steam_openid",
  params: { "openid.mode": "id_res" },
  expectedReturnTo: "https://mytuums.com/settings/gaming/callback/steam?state=x",
};
const steamLink = {
  linkId: LINK_ID,
  provider: "steam",
  existingUserLinkIds: [],
  proof: steamProof,
};

it("records the hash of the current sources; run `pnpm contract:hash` after a change", () => {
  const recorded = z
    .object({ version: z.string(), sha256: z.string() })
    .parse(
      JSON.parse(readFileSync(path.join(import.meta.dirname, "../contract-hash.json"), "utf8")),
    );
  expect(recorded).toEqual({
    version: CONTRACT_VERSION,
    sha256: hashContract(import.meta.dirname),
  });
});

it("requires a UUID and a UTC deadline on every call", () => {
  const call = {
    requestId: "5d0c2f7e-1b3a-4e6d-8c9f-2a4b6c8d0e1f",
    deadline: "2026-12-24T10:00:00.000Z",
  };
  expect(callSchema.parse(call)).toEqual(call);
  expect(callSchema.safeParse({ ...call, requestId: LINK_ID }).success).toBe(false);
  expect(callSchema.safeParse({ ...call, deadline: "2026-12-24T10:00:00" }).success).toBe(false);
});

describe("linkAccount", () => {
  it("accepts a Steam proof and refuses a proof from another provider", () => {
    expect(linkAccount.input.parse(steamLink)).toEqual(steamLink);
    expect(linkAccount.input.safeParse({ ...steamLink, provider: "riot" }).success).toBe(false);
  });

  it("bounds what a caller can send", () => {
    const params = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`openid.p${i}`, "x"]));
    for (const bad of [
      { linkId: "short" },
      { existingUserLinkIds: Array<string>(11).fill(LINK_ID) },
      { proof: { ...steamProof, params } },
      { proof: { ...steamProof, params: { "openid.sig": "x".repeat(2049) } } },
      { proof: { ...steamProof, expectedReturnTo: "javascript:alert(1)" } },
    ]) {
      expect(linkAccount.input.safeParse({ ...steamLink, ...bad }).success).toBe(false);
    }
  });

  it("returns ALREADY_LINKED as data and offers no transfer", () => {
    const refused = { ok: false, error: { code: "ALREADY_LINKED" } };
    expect(linkAccount.result.parse(refused)).toEqual(refused);
    const linked = { displayName: "Player", created: false, reusedLinkId: LINK_ID };
    expect(
      linkAccount.result.parse({ ok: true, data: { ...linked, supersededLinkId: LINK_ID } }),
    ).toEqual({ ok: true, data: linked });
  });
});

it("bounds a link revision to what the database can store", () => {
  const input = { linkId: LINK_ID, publicProfile: false, syncLibrary: true, paused: false };
  const accepts = (linkRevision: number) =>
    updateLinkPreferences.input.safeParse({ ...input, linkRevision }).success;
  expect([0, 1, 2 ** 31 - 1, 2 ** 31].map(accepts)).toEqual([false, true, true, false]);
});

it("accepts common errors everywhere and a method's own errors only there", () => {
  const failed = (code: string) => ({ ok: false, error: { code, retryAfterSeconds: 60 } });
  expect(getUserGamingSummary.result.safeParse(failed("MAINTENANCE")).success).toBe(true);
  expect(getUserGamingSummary.result.safeParse(failed("BAD_CURSOR")).success).toBe(false);
  expect(getSteamLibrary.result.safeParse(failed("BAD_CURSOR")).success).toBe(true);
});

it("strips a provider ID that Gaming adds to an account by mistake", () => {
  const account = {
    linkId: LINK_ID,
    provider: "steam",
    displayName: "Player",
    publicPath: null,
    steam: { gameCount: 0, totalPlaytimeMinutes: 0 },
    topRanks: [],
    sync: { status: "never", lastSyncedAt: null, nextRefreshAt: null },
  };
  const leaked = { ...account, steamId: "76561198012345678" };
  expect(getUserGamingSummary.result.parse({ ok: true, data: { accounts: [leaked] } })).toEqual({
    ok: true,
    data: { accounts: [account] },
  });
});

it("caps a library page at 100 games", () => {
  const input = { linkId: LINK_ID, sort: "playtime" };
  expect(getSteamLibrary.input.safeParse({ ...input, limit: 100 }).success).toBe(true);
  expect(getSteamLibrary.input.safeParse({ ...input, limit: 101 }).success).toBe(false);
  expect(getSteamLibrary.input.safeParse({ ...input, limit: 0 }).success).toBe(false);
});

const ACCOUNT_ID = "Zz9-yX8wV7uT6sR_";
const MATCH_ID = "EUW1_7012345678";
const AT = "2026-12-24T10:00:00.000Z";
const PROFILE = { game: "lol", region: "euw", gameName: "Player", tagLine: "EUW" };
const CACHE_KEY = { rev: 1, privacyEpoch: 0 };
const sync = { status: "ok", lastSyncedAt: AT, nextRefreshAt: null };
const card = {
  v: 1,
  matchId: MATCH_ID,
  game: "lol",
  queue: "RANKED_SOLO_5x5",
  patch: "26.24",
  startedAt: AT,
  durationSeconds: 1812,
  result: "win",
  placement: null,
  unit: { id: "61", name: "Orianna", iconKey: null },
  stats: { kills: 6, deaths: 2, assists: 14, cs: 251 },
  traits: [],
};
const ok = <T>(data: T) => ({ ok: true, data });

describe("since 1.1.0", () => {
  // Gaming deploys first, and either side can be rolled back alone.
  it("still accepts what a 1.0.0 service answers", () => {
    const account = {
      linkId: LINK_ID,
      provider: "steam",
      displayName: "Player",
      publicPath: null,
      steam: null,
      topRanks: [],
      sync,
    };
    const summary = ok({ accounts: [account] });
    expect(getUserGamingSummary.result.parse(summary)).toEqual(summary);
    const listing = ok({ linkIds: [LINK_ID], nextCursor: null });
    expect(reconcileLinks.result.parse(listing)).toEqual(listing);
  });

  it("gives each game of a Riot account its own page and sync", () => {
    const account = {
      linkId: LINK_ID,
      provider: "riot",
      displayName: "Player#EUW",
      publicPath: "/lol/euw/Player-EUW",
      steam: null,
      topRanks: [],
      sync,
      games: [
        { game: "lol", region: "euw", publicPath: "/lol/euw/Player-EUW", sync },
        { game: "tft", region: null, publicPath: null, sync: { ...sync, status: "queued" } },
      ],
    };
    const summary = ok({ accounts: [account] });
    expect(getUserGamingSummary.result.parse(summary)).toEqual(summary);
  });

  it("tells a link that an opt-out ended from one that is lost", () => {
    const listing = ok({ linkIds: [], endedLinkIds: [LINK_ID], nextCursor: null });
    expect(reconcileLinks.result.parse(listing)).toEqual(listing);
  });
});

describe("since 1.2.0", () => {
  const account = {
    linkId: LINK_ID,
    provider: "steam",
    displayName: "Player",
    publicPath: null,
    steam: { gameCount: 2, totalPlaytimeMinutes: 60 },
    topRanks: [],
    sync,
  };
  const game = {
    appId: 570,
    name: "Dota 2",
    igdbId: null,
    playtimeMinutes: 60,
    playtime2wMinutes: 0,
    lastPlayedAt: null,
  };
  type Counts = { unlocked: number; total: number } | null;
  const library = (item: { achievements?: Counts }) =>
    ok({ items: [{ ...game, ...item }], nextCursor: null, sync });

  it("still accepts what a 1.1.0 caller sends and a 1.1.0 service answers", () => {
    const input = { linkId: LINK_ID, linkRevision: 1, publicProfile: false, syncLibrary: true };
    const older = { ...input, paused: false };
    // Absent must stay absent: false would erase the counts.
    expect(updateLinkPreferences.input.parse(older)).toEqual(older);
    const summary = ok({ accounts: [account] });
    expect(getUserGamingSummary.result.parse(summary)).toEqual(summary);
    expect(getSteamLibrary.result.parse(library({}))).toEqual(library({}));
  });

  it("carries two counts of a game, or null for one without achievements", () => {
    for (const achievements of [{ unlocked: 0, total: 80 }, null]) {
      expect(getSteamLibrary.result.parse(library({ achievements }))).toEqual(
        library({ achievements }),
      );
    }
    const none = library({ achievements: { unlocked: 0, total: 0 } });
    expect(getSteamLibrary.result.safeParse(none).success).toBe(false);
  });
});

describe("since 1.3.0", () => {
  const { getGameData } = gamingInternalPhase1bContract;
  const steam = {
    linkId: LINK_ID,
    playtimeMinutes: 8550,
    achievements: { unlocked: 12, total: 50 },
    ranks: [],
  };

  it("still accepts a service that has no getGameData yet", () => {
    // Gaming deploys first, but either side can be rolled back alone.
    expectTypeOf<Omit<GamingInternalService, "getGameData">>().toExtend<GamingInternalService>();
  });

  it("asks for one game of at least one link", () => {
    const input = { linkIds: [LINK_ID], igdbId: 2 ** 31 - 1 };
    expect(getGameData.input.parse(input)).toEqual(input);
    for (const bad of [
      { linkIds: [] },
      { linkIds: ["short"] },
      { igdbId: 0 },
      { igdbId: 2 ** 31 },
    ]) {
      expect(getGameData.input.safeParse({ ...input, ...bad }).success).toBe(false);
    }
  });

  it("carries what Steam and Riot have of a game, and no ID of a provider", () => {
    const rank = {
      game: "lol",
      region: "euw",
      queue: "RANKED_SOLO_5x5",
      tier: "MASTER",
      division: null,
      leaguePoints: 120,
      wins: 60,
      losses: 40,
      capturedAt: AT,
    };
    const riot = { linkId: LINK_ID, playtimeMinutes: null, achievements: null, ranks: [rank] };
    const answer = ok({ items: [steam, riot] });
    expect(getGameData.result.parse(answer)).toEqual(answer);
    const leaked = { ...steam, steamId: "76561198012345678" };
    expect(getGameData.result.parse(ok({ items: [leaked] }))).toEqual(ok({ items: [steam] }));
    const none = { ...steam, achievements: { unlocked: 0, total: 0 } };
    expect(getGameData.result.safeParse(ok({ items: [none] })).success).toBe(false);
  });
});

it("since 1.4.0, takes 200 links for one game, and still ten for every other method", () => {
  const { getGameData, getSharedMatches, listRecentMatches } = gamingInternalPhase1bContract;
  const links = (count: number) => Array<string>(count).fill(LINK_ID);
  const game = (count: number) => ({ linkIds: links(count), igdbId: 2963 });
  expect(getGameData.input.safeParse(game(200)).success).toBe(true);
  expect(getGameData.input.safeParse(game(201)).success).toBe(false);

  const page = { limit: 20 };
  const shared = { ...page, viewerLinkIds: links(10), targetLinkIds: links(10) };
  for (const [method, accepted, refused] of [
    [getUserGamingSummary, { linkIds: links(10) }, { linkIds: links(11) }],
    [listRecentMatches, { ...page, linkIds: links(10) }, { ...page, linkIds: links(11) }],
    [getSharedMatches, shared, { ...shared, viewerLinkIds: links(11) }],
    [getSharedMatches, shared, { ...shared, targetLinkIds: links(11) }],
  ] as const) {
    expect(method.input.safeParse(accepted).success).toBe(true);
    expect(method.input.safeParse(refused).success).toBe(false);
  }
});

describe("a Riot link", () => {
  const redirectUri = "https://mytuums.com/settings/gaming/callback/riot";
  const proof = {
    kind: "riot_rso",
    code: "riot.code/with+any=characters",
    codeVerifier: "v".repeat(43),
    nonce: "n".repeat(32),
    redirectUri,
  };
  const link = { linkId: LINK_ID, provider: "riot", existingUserLinkIds: [], proof };

  it("starts and ends with PKCE, a state and a nonce", () => {
    const start = {
      provider: "riot",
      state: "s".repeat(32),
      nonce: proof.nonce,
      codeChallenge: "c".repeat(43),
      returnTo: redirectUri,
    };
    expect(beginLink.input.parse(start)).toEqual(start);
    expect(beginLink.input.safeParse({ ...start, codeChallenge: "short" }).success).toBe(false);
    expect(linkAccount.input.parse(link)).toEqual(link);
  });

  it("refuses a proof that is incomplete or Steam's", () => {
    for (const bad of [
      steamProof,
      { ...proof, code: "" },
      { ...proof, code: "x".repeat(4097) },
      { ...proof, codeVerifier: "v".repeat(42) },
      { ...proof, nonce: undefined },
      { ...proof, redirectUri: "javascript:alert(1)" },
    ]) {
      expect(linkAccount.input.safeParse({ ...link, proof: bad }).success).toBe(false);
    }
  });
});

describe("matches for MyTuums", () => {
  const { listRecentMatches, getMatchCard, getSharedMatches } = gamingInternalPhase1bContract;

  it("says whose match it is in a list, when Gaming knows", () => {
    const page = ok({ items: [{ ...card, linkId: LINK_ID }, card], nextCursor: null });
    expect(listRecentMatches.result.parse(page)).toEqual(page);
  });

  it("refuses a card to post that lacks the date its retention counts from", () => {
    const answer = ok({ ...card, matchStartedAt: AT });
    expect(getMatchCard.result.parse(answer)).toEqual(answer);
    expect(getMatchCard.result.safeParse(ok(card)).success).toBe(false);
  });

  it("keeps the two sides of a shared match apart, with a total that may be capped", () => {
    const match = {
      matchId: MATCH_ID,
      game: "lol",
      startedAt: AT,
      sameTeam: false,
      viewerCard: card,
      targetCard: { ...card, result: "loss" },
    };
    const page = ok({ items: [match], nextCursor: "next", total: 100, totalIsCapped: true });
    expect(getSharedMatches.result.parse(page)).toEqual(page);
  });
});

describe("StatsPublicService", () => {
  const {
    resolveProfile,
    loadProfilePage,
    loadMatchPage,
    requestPublicRefresh,
    beginOptOut,
    completeOptOut,
  } = statsPublicPhase1bContract;
  const lookup = { accountId: ACCOUNT_ID, game: "lol" };
  const rank = { queue: "RANKED_SOLO_5x5", tier: "MASTER", division: null, leaguePoints: 120 };
  const profilePage = { ...PROFILE, ranks: [], recentMatches: [card], nextCursor: "next", sync };

  it("never says why a profile is not there", () => {
    for (const [method, field] of [
      [resolveProfile, "decision"],
      [loadProfilePage, "status"],
      [loadMatchPage, "status"],
      [requestPublicRefresh, "status"],
    ] as const) {
      const answer = ok({ [field]: "not_found" });
      const leaked = ok({ [field]: "not_found", reason: "opted_out", accountId: ACCOUNT_ID });
      expect(method.result.parse(leaked)).toEqual(answer);
      expect(method.result.safeParse(ok({ [field]: "opted_out" })).success).toBe(false);
    }
  });

  it("pages through a profile, with the rank history on the first page only", () => {
    expect(loadProfilePage.input.parse(lookup)).toEqual(lookup);
    expect(loadProfilePage.input.parse({ ...lookup, cursor: "next" }).cursor).toBe("next");
    const rankHistory = [{ ...rank, capturedAt: AT }];
    const first = ok({ status: "ok", ...CACHE_KEY, data: { ...profilePage, rankHistory } });
    const second = ok({ status: "ok", ...CACHE_KEY, data: { ...profilePage, nextCursor: null } });
    expect(loadProfilePage.result.parse(first)).toEqual(first);
    expect(loadProfilePage.result.parse(second)).toEqual(second);
  });

  it("requires the cache key fields with every page", () => {
    const page = { status: "ok", ...CACHE_KEY, data: { ...PROFILE, match: card } };
    expect(loadMatchPage.result.parse(ok(page))).toEqual(ok(page));
    for (const missing of ["rev", "privacyEpoch"]) {
      const partial = Object.fromEntries(Object.entries(page).filter(([key]) => key !== missing));
      expect(loadMatchPage.result.safeParse(ok(partial)).success).toBe(false);
    }
  });

  it("strips a link ID and the other players from a public page", () => {
    const page = (match: typeof card, extra = {}) =>
      ok({ status: "ok", ...CACHE_KEY, data: { ...PROFILE, match, ...extra } });
    const leaked = { ...card, linkId: LINK_ID, participants: ["Someone#EUW"] };
    expect(loadMatchPage.result.parse(page(leaked, { linkId: LINK_ID }))).toEqual(page(card));
  });

  it("bounds the match ID that comes from the address", () => {
    const accepts = (matchId: string) =>
      loadMatchPage.input.safeParse({ ...lookup, matchId }).success;
    expect([MATCH_ID, "", "x".repeat(129)].map(accepts)).toEqual([true, false, false]);
  });

  it("dates a cooldown", () => {
    const cooldown = ok({ status: "cooldown", retryAt: AT });
    expect(requestPublicRefresh.result.parse(cooldown)).toEqual(cooldown);
    expect(requestPublicRefresh.result.safeParse(ok({ status: "cooldown" })).success).toBe(false);
    expect(requestPublicRefresh.result.safeParse(ok({ status: "queued" })).success).toBe(true);
  });

  it("starts an opt-out at a web address only, or says that Riot's sign-in is off", () => {
    const state = `${"p".repeat(60)}.${"s".repeat(43)}`;
    const begun = (authorizeUrl: string) => ok({ authorizeUrl, state });
    expect(beginOptOut.input.safeParse({ locale: "de" }).success).toBe(false);
    expect(
      beginOptOut.result.safeParse(begun(`https://auth.riotgames.com/authorize?state=${state}`))
        .success,
    ).toBe(true);
    expect(beginOptOut.result.safeParse(begun("javascript:alert(1)")).success).toBe(false);
    const disabled = { ok: false, error: { code: "PROVIDER_DISABLED" } };
    expect(beginOptOut.result.parse(disabled)).toEqual(disabled);
  });

  it("answers an opt-out alike for a known and an unknown account", () => {
    const input = { code: "riot-code", state: "s".repeat(32) };
    expect(completeOptOut.input.parse(input)).toEqual(input);
    expect(completeOptOut.input.safeParse({ ...input, state: "short" }).success).toBe(false);
    expect(completeOptOut.result.parse(ok({ status: "done", known: false }))).toEqual(
      ok({ status: "done" }),
    );
    for (const status of ["expired", "unavailable"])
      expect(completeOptOut.result.safeParse(ok({ status })).success).toBe(true);
    expect(completeOptOut.result.safeParse(ok({ status: "unknown_account" })).success).toBe(false);
  });
});

it("since 1.5.0, asks a library for one game by its App ID, or for all without one", () => {
  const input = { linkId: LINK_ID, sort: "playtime", limit: 1 };
  expect(getSteamLibrary.input.parse(input)).toEqual(input);
  expect(getSteamLibrary.input.parse({ ...input, appId: 70 })).toEqual({ ...input, appId: 70 });
  for (const appId of [0, 1.5, "70"]) {
    expect(getSteamLibrary.input.safeParse({ ...input, appId }).success).toBe(false);
  }
});

describe("since 1.6.0", () => {
  const rating = { current: 1500, best: 1612, wins: 40, losses: 38, draws: 5 };
  const chess = {
    title: null,
    league: "Legend",
    rapid: rating,
    blitz: { ...rating, best: null },
    bullet: null,
    daily: null,
    puzzleHighest: 2400,
    puzzleRushBest: null,
  };
  const account = {
    linkId: LINK_ID,
    provider: "chesscom",
    displayName: "Player",
    publicPath: null,
    steam: null,
    topRanks: [],
    sync,
  };
  const summary = <T>(chess: T) => ok({ accounts: [{ ...account, chess }] });

  it("carries the numbers of a Chess.com account, or none before its first sync", () => {
    for (const answer of [summary(chess), summary(null), ok({ accounts: [account] })]) {
      expect(getUserGamingSummary.result.parse(answer)).toEqual(answer);
    }
  });

  it("strips what else Chess.com says of a player", () => {
    const leaked = { ...chess, status: "closed:fair_play_violations", country: "FR" };
    expect(getUserGamingSummary.result.parse(summary(leaked))).toEqual(summary(chess));
  });

  it("bounds a title, a league and a rating", () => {
    for (const bad of [
      { title: "x".repeat(9) },
      { league: "x".repeat(33) },
      { rapid: { ...rating, current: -1 } },
      { rapid: { ...rating, wins: 1.5 } },
      { daily: undefined },
    ]) {
      const answer = summary({ ...chess, ...bad });
      expect(getUserGamingSummary.result.safeParse(answer).success).toBe(false);
    }
  });

  it("starts and ends a Chess.com link, and takes no other provider's proof", () => {
    const redirectUri = "https://mytuums.com/settings/gaming/callback/chesscom";
    const proof = {
      kind: "chesscom_oauth",
      code: "chesscom-code",
      codeVerifier: "v".repeat(43),
      nonce: "n".repeat(32),
      redirectUri,
    };
    const start = {
      provider: "chesscom",
      state: "s".repeat(32),
      nonce: proof.nonce,
      codeChallenge: "c".repeat(43),
      returnTo: redirectUri,
    };
    const link = { linkId: LINK_ID, provider: "chesscom", existingUserLinkIds: [], proof };
    expect(beginLink.input.parse(start)).toEqual(start);
    expect(linkAccount.input.parse(link)).toEqual(link);
    for (const bad of [
      steamProof,
      { ...proof, kind: "riot_rso" },
      { ...proof, code: "" },
      { ...proof, codeVerifier: "v".repeat(42) },
      { ...proof, nonce: undefined },
      { ...proof, redirectUri: "javascript:alert(1)" },
    ]) {
      expect(linkAccount.input.safeParse({ ...link, proof: bad }).success).toBe(false);
    }
    expect(linkAccount.input.safeParse({ ...link, provider: "riot" }).success).toBe(false);
  });
});

describe("since 1.7.0", () => {
  const { getGameData, listCs2Matches, getCs2MatchCard, getSharedCs2Matches } =
    gamingInternalPhase1bContract;
  const {
    beginOptOut,
    completeOptOut,
    resolveCs2Profile,
    loadCs2ProfilePage,
    loadCs2MatchPage,
    requestCs2Refresh,
  } = statsPublicPhase1bContract;
  const ROOM_ID = "1-8e0f2c1a-5b6d-4c3e-9f70-1a2b3c4d5e6f";
  const faceit = {
    level: 8,
    elo: 1634,
    region: "EU",
    lifetime: { matches: 412, winRatePercent: 51, headshotPercent: 47, kdRatio: 1.34 },
  };
  const unplayed = { level: null, elo: null, region: null, lifetime: null };
  const account = {
    linkId: LINK_ID,
    provider: "faceit",
    displayName: "Player_1",
    publicPath: null,
    steam: null,
    topRanks: [],
    sync,
  };
  const card = {
    v: 1,
    matchId: ROOM_ID,
    roomId: ROOM_ID,
    map: "de_mirage",
    finishedAt: AT,
    result: "loss",
    roundsWon: 11,
    roundsLost: 13,
    kills: 18,
    deaths: 17,
    assists: 4,
    headshotPercent: 44,
    mvps: 2,
    adr: 81.6,
  };
  const summary = <T>(faceit: T) => ok({ accounts: [{ ...account, faceit }] });

  it("carries the numbers of a FACEIT account, or none before its first sync", () => {
    const answers = [faceit, { ...faceit, level: 11 }, unplayed, null].map(summary);
    for (const answer of [...answers, ok({ accounts: [account] })]) {
      expect(getUserGamingSummary.result.parse(answer)).toEqual(answer);
    }
    const item = { linkId: LINK_ID, playtimeMinutes: null, achievements: null, ranks: [], faceit };
    expect(getGameData.result.parse(ok({ items: [item] }))).toEqual(ok({ items: [item] }));
  });

  it("strips what else FACEIT says of a player, and refuses numbers that cannot be", () => {
    const leaked = { ...faceit, player_id: "a-guid", steam_id_64: "76561198012345678" };
    expect(getUserGamingSummary.result.parse(summary(leaked))).toEqual(summary(faceit));
    for (const bad of [
      { elo: -1 },
      { level: 1.5 },
      { region: "x".repeat(17) },
      { lifetime: undefined },
      { lifetime: { ...faceit.lifetime, kdRatio: -0.1 } },
    ]) {
      const answer = summary({ ...faceit, ...bad });
      expect(getUserGamingSummary.result.safeParse(answer).success).toBe(false);
    }
  });

  it("still accepts what a 1.6.0 service answers and a 1.6.0 caller sends", () => {
    const older = ok({ accounts: [{ ...account, provider: "chesscom", chess: null }] });
    expect(getUserGamingSummary.result.parse(older)).toEqual(older);
    const item = { linkId: LINK_ID, playtimeMinutes: 60, achievements: null, ranks: [] };
    expect(getGameData.result.parse(ok({ items: [item] }))).toEqual(ok({ items: [item] }));
    const optOut = { code: "riot-code", state: "s".repeat(32) };
    expect(beginOptOut.input.parse({ locale: "fr" })).toEqual({ locale: "fr" });
    expect(completeOptOut.input.parse(optOut)).toEqual(optOut);
    type Cs2Method = "listCs2Matches" | "getCs2MatchCard" | "getSharedCs2Matches";
    expectTypeOf<Omit<GamingInternalService, Cs2Method>>().toExtend<GamingInternalService>();
    type Cs2Page =
      "resolveCs2Profile" | "loadCs2ProfilePage" | "loadCs2MatchPage" | "requestCs2Refresh";
    expectTypeOf<Omit<StatsPublicService, Cs2Page>>().toExtend<StatsPublicService>();
  });

  it("starts and ends a FACEIT link, with its issuer or without, and no other proof", () => {
    const redirectUri = "https://mytuums.com/settings/gaming/callback/faceit";
    const proof = {
      kind: "faceit_oauth",
      code: "faceit-code",
      codeVerifier: "v".repeat(43),
      nonce: "n".repeat(32),
      redirectUri,
    };
    const start = {
      provider: "faceit",
      state: "s".repeat(32),
      nonce: proof.nonce,
      codeChallenge: "c".repeat(43),
      returnTo: redirectUri,
    };
    const link = { linkId: LINK_ID, provider: "faceit", existingUserLinkIds: [], proof };
    const issued = { ...link, proof: { ...proof, issuer: "https://api.faceit.com/auth" } };
    expect(beginLink.input.parse(start)).toEqual(start);
    expect(linkAccount.input.parse(link)).toEqual(link);
    expect(linkAccount.input.parse(issued)).toEqual(issued);
    for (const bad of [
      steamProof,
      { ...proof, kind: "chesscom_oauth" },
      { ...proof, codeVerifier: "v".repeat(42) },
      { ...proof, issuer: "x".repeat(257) },
    ]) {
      expect(linkAccount.input.safeParse({ ...link, proof: bad }).success).toBe(false);
    }
    expect(linkAccount.input.safeParse({ ...link, provider: "chesscom" }).success).toBe(false);
  });

  it("carries one map from the player's side, and strips the others in it", () => {
    for (const change of [{}, { result: "draw" }, { matchId: `${ROOM_ID}.2` }, { adr: null }]) {
      const answer = ok({ ...card, ...change });
      expect(getCs2MatchCard.result.parse(answer)).toEqual(answer);
    }
    const leaked = ok({ ...card, players: ["Someone"], team: "Someone's team" });
    expect(getCs2MatchCard.result.parse(leaked)).toEqual(ok(card));
    for (const bad of [
      { v: 2 },
      { result: "remake" },
      { roomId: "" },
      { roomId: "../x" },
      { roomId: "x".repeat(65) },
      { finishedAt: "2026-12-24" },
      { roundsLost: -1 },
      { adr: undefined },
    ]) {
      expect(getCs2MatchCard.result.safeParse(ok({ ...card, ...bad })).success).toBe(false);
    }
  });

  it("bounds the match ID and the nickname that come from an address", () => {
    const matchIds = [ROOM_ID, `${ROOM_ID}.2`, `${ROOM_ID}.1`, `${ROOM_ID}.22`, "", "../x"];
    const acceptsMatch = (matchId: string) =>
      loadCs2MatchPage.input.safeParse({ accountId: ACCOUNT_ID, matchId }).success;
    expect(matchIds.map(acceptsMatch)).toEqual([true, true, false, false, false, false]);

    const nicknames = ["Player_1-x", "x".repeat(32), "", "x".repeat(33), "Two Words", "Fée", "a/b"];
    const acceptsName = (nickname: string) =>
      resolveCs2Profile.input.safeParse({ nickname }).success;
    expect(nicknames.map(acceptsName)).toEqual([true, true, false, false, false, false, false]);
  });

  it("lists maps by link, and shared ones with both sides", () => {
    const own = ok({ items: [{ ...card, linkId: LINK_ID }], nextCursor: null });
    expect(listCs2Matches.result.parse(own)).toEqual(own);
    expect(listCs2Matches.result.safeParse(ok({ items: [card], nextCursor: null })).success).toBe(
      false,
    );
    const page = <T>(match: T) =>
      ok({ items: [match], nextCursor: null, total: 1, totalIsCapped: false });
    const shared = { matchId: ROOM_ID, finishedAt: AT, viewerCard: card, targetCard: card };
    for (const sameTeam of [true, false, null]) {
      const answer = page({ ...shared, sameTeam });
      expect(getSharedCs2Matches.result.parse(answer)).toEqual(answer);
    }
    expect(getSharedCs2Matches.result.safeParse(page(shared)).success).toBe(false);
  });

  it("answers a public CS2 page with its cache key and no link ID, or not at all", () => {
    const profile = {
      nickname: "Player_1",
      account: faceit,
      eloHistory: [{ elo: 1634, level: 8, capturedAt: AT }],
      recentMatches: [card],
      nextCursor: null,
      sync,
    };
    const found = ok({ decision: "ok", accountId: ACCOUNT_ID, ...CACHE_KEY });
    expect(resolveCs2Profile.result.parse(found)).toEqual(found);
    const page = <T>(data: T) => ok({ status: "ok", ...CACHE_KEY, data });
    for (const data of [profile, { ...profile, account: null, eloHistory: undefined }]) {
      expect(loadCs2ProfilePage.result.parse(page(data))).toEqual(page(data));
    }
    const badPoint = { ...profile, eloHistory: [{ elo: 1634, capturedAt: AT }] };
    expect(loadCs2ProfilePage.result.safeParse(page(badPoint)).success).toBe(false);
    const match = page({ nickname: "Player_1", match: card });
    const leaked = page({ nickname: "Player_1", match: { ...card, linkId: LINK_ID } });
    expect(loadCs2MatchPage.result.parse(leaked)).toEqual(match);

    for (const [method, field] of [
      [resolveCs2Profile, "decision"],
      [loadCs2ProfilePage, "status"],
      [loadCs2MatchPage, "status"],
      [requestCs2Refresh, "status"],
    ] as const) {
      const hidden = ok({ [field]: "not_found", reason: "opted_out" });
      expect(method.result.parse(hidden)).toEqual(ok({ [field]: "not_found" }));
      expect(method.result.safeParse(ok({ [field]: "ok" })).success).toBe(false);
    }
  });

  it("reads the language of an opt-out from its state, and English from any other text", () => {
    const states = ["fr.abc", "en.abc", "", undefined, "de.abc", "fr", "french.abc", "FR.abc"];
    expect(states.map(optOutStateLocale)).toEqual([
      "fr",
      ...Array<string>(states.length - 1).fill("en"),
    ]);
  });

  it("names the provider of an opt-out, which only Riot and FACEIT have", () => {
    const begin = { locale: "en", provider: "faceit" };
    expect(beginOptOut.input.parse(begin)).toEqual(begin);
    expect(beginOptOut.input.safeParse({ ...begin, provider: "steam" }).success).toBe(false);
    const complete = {
      provider: "faceit",
      code: "faceit-code",
      state: "s".repeat(32),
      issuer: "https://api.faceit.com/auth",
    };
    expect(completeOptOut.input.parse(complete)).toEqual(complete);
    const bad = { ...complete, issuer: "x".repeat(257) };
    expect(completeOptOut.input.safeParse(bad).success).toBe(false);
  });
});

describe("since 1.8.0", () => {
  const { listDota2Matches, getDota2MatchCard, getSharedDota2Matches } =
    gamingInternalPhase1bContract;
  const card = {
    v: 1,
    matchId: "9100000000",
    startedAt: AT,
    durationSeconds: 2040,
    hero: { id: 1, name: "Anti-Mage" },
    gameMode: 22,
    isRanked: true,
    side: "radiant",
    result: "win",
    kills: 12,
    deaths: 3,
    assists: 8,
    lastHits: 210,
    denies: 14,
    goldPerMinute: 612,
    experiencePerMinute: 701,
  };
  const account = {
    linkId: LINK_ID,
    provider: "steam",
    displayName: "Player",
    publicPath: null,
    steam: null,
    topRanks: [],
    sync,
  };
  const topHero = { ...card.hero, matches: 2, wins: 1 };
  const recent = { matches: 2, wins: 1, kills: 20, deaths: 9, assists: 11, topHeroes: [topHero] };

  it("tells a closed Dota 2 from one that is off, and one without a match yet", () => {
    for (const change of [{}, { dota2: null }, { dota2: { sync, recent: null } }]) {
      const answer = ok({ accounts: [{ ...account, ...change }] });
      expect(getUserGamingSummary.result.parse(answer)).toEqual(answer);
    }
    const summary = <T>(recent: T) => ok({ accounts: [{ ...account, dota2: { sync, recent } }] });
    expect(getUserGamingSummary.result.parse(summary(recent))).toEqual(summary(recent));
    for (const bad of [{ matches: 0 }, { matches: 51 }, { topHeroes: Array(4).fill(topHero) }]) {
      const answer = summary({ ...recent, ...bad });
      expect(getUserGamingSummary.result.safeParse(answer).success).toBe(false);
    }
  });

  it("carries one match from the player's side, in any mode, and strips the others in it", () => {
    for (const change of [{}, { gameMode: 4_000 }, { side: "dire", result: "loss" }]) {
      const answer = ok({ ...card, ...change });
      expect(getDota2MatchCard.result.parse(answer)).toEqual(answer);
    }
    const leaked = ok({ ...card, players: [{ account_id: 1 }], accountId: 86_745_912 });
    expect(getDota2MatchCard.result.parse(leaked)).toEqual(ok(card));
    for (const bad of [
      { v: 2 },
      { matchId: 9_100_000_000 },
      { hero: { id: 0, name: "Nobody" } },
      { result: "draw" },
      { kills: -1 },
    ]) {
      expect(getDota2MatchCard.result.safeParse(ok({ ...card, ...bad })).success).toBe(false);
    }
  });

  it("takes only a match ID that fits a number, and lists by link", () => {
    const accepts = (matchId: string) =>
      getDota2MatchCard.input.safeParse({ linkId: LINK_ID, matchId }).success;
    const matchIds = ["9100000000", "9".repeat(15), "", "0", "01", "-1", "1e9", "9".repeat(17)];
    expect(matchIds.map(accepts)).toEqual([true, true, ...Array<boolean>(6).fill(false)]);

    const own = ok({ items: [{ ...card, linkId: LINK_ID }], nextCursor: null });
    expect(listDota2Matches.result.parse(own)).toEqual(own);
    const { matchId, startedAt } = card;
    const pair = { matchId, startedAt, sameTeam: true, viewerCard: card, targetCard: card };
    const shared = ok({ items: [pair], nextCursor: null, total: 1, totalIsCapped: false });
    expect(getSharedDota2Matches.result.parse(shared)).toEqual(shared);
  });

  it("still accepts what a 1.7.0 service answers and a 1.7.0 caller sends", () => {
    const preferences = {
      linkId: LINK_ID,
      linkRevision: 2,
      publicProfile: false,
      syncLibrary: true,
      paused: false,
    };
    for (const input of [preferences, { ...preferences, syncDota2: false }]) {
      expect(updateLinkPreferences.input.parse(input)).toEqual(input);
    }
    type Dota2Method = "listDota2Matches" | "getDota2MatchCard" | "getSharedDota2Matches";
    expectTypeOf<Omit<GamingInternalService, Dota2Method>>().toExtend<GamingInternalService>();
  });
});
