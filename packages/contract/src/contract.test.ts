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
  statsPublicPhase1bContract,
  type GamingInternalService,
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
