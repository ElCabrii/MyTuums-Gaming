/**
 * Stands in for Steam, Riot, FACEIT, Twitch and IGDB on this machine, so no test or local run
 * reaches a live provider. `pnpm --filter @mytuums-gaming/providers mock` starts it.
 */
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { STEAM_OPENID_ENDPOINT } from "./steam-openid.js";

export const MOCK_PORT = 3019;

/** The scenario is chosen by SteamID64. Any other ID is unknown to the mock. */
export const MOCK_STEAM_IDS = {
  publicLibrary: "76561190000000001",
  emptyLibrary: "76561190000000002",
  privateLibrary: "76561190000000003",
  hiddenPlaytime: "76561190000000004",
  rateLimited: "76561190000000005",
  serverError: "76561190000000006",
  malformedJson: "76561190000000007",
  /** These three have a public library; only their sign-in differs. */
  openIdRejected: "76561190000000008",
  openIdServerError: "76561190000000009",
  openIdRedirect: "76561190000000010",
  /** These three have a public library; only their achievements differ. */
  achievementsPrivate: "76561190000000011",
  /** Answers with nothing in it, which is not Steam's answer for a private account. */
  achievementsEmpty: "76561190000000012",
  /** Over 4 MiB for more than about 90 games. */
  achievementsOversized: "76561190000000013",
  /** These three have a public library too, and IDs that Dota 2 has a number for. */
  dota2Player: "76561198000000021",
  dota2Friend: "76561198000000022",
  /** Shares no match. */
  dota2Private: "76561198000000023",
} as const;

/** IGDB misses every other App ID, and Steam says that 12 of its 50 achievements are unlocked. */
export const MOCK_STEAM_APPS = {
  matched: "570",
  alsoMatched: "730",
  ambiguous: "1000001",
  noneUnlocked: "1000002",
  /** Steam gives these two no achievements, in the two ways it has. */
  zeroAchievements: "1000003",
  unknown: "1000004",
  /** Left out of an answer that has the others. */
  omitted: "1000005",
  /** Makes every question about achievements that names it fail. */
  failing: "1000006",
} as const;

const mockPuuid = (name: string) => `mock-${name}-`.padEnd(78, "0");

/**
 * The scenario is chosen by PUUID. Any other one is unknown to the mock. All of them can sign in;
 * the last six then fail every call that uses the API key.
 */
export const MOCK_RIOT_ACCOUNTS = {
  lolOnly: mockPuuid("lol-only"),
  /** Plays in Oceania, whose matches and accounts are on different hosts. */
  tftOnly: mockPuuid("tft-only"),
  both: mockPuuid("both"),
  /** Shares a match of each game with `both`. */
  friend: mockPuuid("friend"),
  neither: mockPuuid("neither"),
  unranked: mockPuuid("unranked"),
  /** Master in League of Legends and Challenger in TFT. */
  master: mockPuuid("master"),
  /** Took another Riot ID after signing in: `accounts/me` still gives the old one. */
  renamed: mockPuuid("renamed"),
  /** Played 130 matches of League of Legends, more than one request lists. */
  veteran: mockPuuid("veteran"),
  rateLimitedApplication: mockPuuid("limited-application"),
  rateLimitedMethod: mockPuuid("limited-method"),
  rateLimitedService: mockPuuid("limited-service"),
  forbidden: mockPuuid("forbidden"),
  serverError: mockPuuid("server-error"),
  oversized: mockPuuid("oversized"),
} as const;

/** Every other match is missing. */
export const MOCK_RIOT_MATCHES = {
  /** `both` and `friend`, on opposite teams. */
  lolShared: "EUW1_7000000001",
  lolRemake: "EUW1_7000000002",
  lolCustom: "EUW1_7000000003",
  lolTournament: "EUW1_7000000004",
  /** `both` and `friend`, as a pair in Double Up. */
  tftShared: "EUW1_8000000001",
  tftCustom: "EUW1_8000000002",
  tftOceania: "OC1_8000000003",
} as const;

/** These fail, whoever signs in. `buildMockRiotCallback` makes the codes that work. */
export const MOCK_RIOT_CODES = {
  expired: "mock-expired-code",
  serverError: "mock-server-error-code",
  redirect: "mock-redirect-code",
  /** Gives a token that `accounts/me` refuses. */
  refusedToken: "mock-refused-token-code",
} as const;

const mockFaceitId = (number: number) =>
  `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

/** The scenario is chosen by player ID. All of them can sign in; only the last five fail after it. */
export const MOCK_FACEIT_PLAYERS = {
  player: mockFaceitId(1),
  /** Was in three maps of `player`: with them, against them, and in a draw. */
  friend: mockFaceitId(2),
  /** Played 340 maps, one a day: more than FACEIT lists. */
  veteran: mockFaceitId(3),
  /** Never played CS2. */
  unplayed: mockFaceitId(4),
  /** Took another nickname after signing in. */
  renamed: mockFaceitId(5),
  /** Closed since the sign-in. */
  closed: mockFaceitId(6),
  rateLimited: mockFaceitId(7),
  /** Our key is refused. */
  forbidden: mockFaceitId(8),
  serverError: mockFaceitId(9),
  malformedJson: mockFaceitId(10),
} as const;

/** What `player` was in, newest first, a day apart. */
export const MOCK_FACEIT_ROOMS = {
  withFriend: "1-mock-room-with-friend",
  againstFriend: "1-mock-room-against-friend",
  drawnWithFriend: "1-mock-room-drawn",
  /** Two maps. */
  series: "1-mock-room-series",
} as const;

/** What FACEIT also sends, and what must never be read. */
export const MOCK_FACEIT_PRIVATE = {
  team: "team_mock_captain",
  winner: "00000000-0000-4000-8000-00000000dead",
  email: "mock.person@example.test",
  birthdate: "2001-02-03",
} as const;

const EXTERNAL_GAMES = [
  { id: 1, uid: MOCK_STEAM_APPS.matched, game: 2963 },
  { id: 2, uid: MOCK_STEAM_APPS.alsoMatched, game: 1372 },
  { id: 3, uid: MOCK_STEAM_APPS.ambiguous, game: 9001 },
  { id: 4, uid: MOCK_STEAM_APPS.ambiguous, game: 9002 },
];
const QUERY =
  /^fields uid, game; where external_game_source = 1 & uid = \(("\d+"(?:,"\d+")*)\); limit 500;$/;
const ACCESS_TOKEN = "mock-access-token";
const SIGNED = "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle";

const steamIds: ReadonlySet<string> = new Set(Object.values(MOCK_STEAM_IDS));

interface MockReply {
  status: number;
  body: string;
  headers?: Record<string, string>;
}
const text = (status: number, body: string): MockReply => ({ status, body });
const refuse = (status: number, error: string) => text(status, JSON.stringify({ error }));

function sign(params: URLSearchParams): string {
  const signed = (params.get("openid.signed") ?? "").split(",");
  const message = signed.map((name) => `${name}:${params.get(`openid.${name}`)}\n`).join("");
  return createHmac("sha256", "mock").update(message).digest("base64");
}

/** The parameters Steam appends to `returnTo` after a sign-in, signed so the mock accepts them. */
export function buildMockSteamCallback({
  returnTo,
  steamId64,
  opEndpoint = STEAM_OPENID_ENDPOINT,
  now = new Date(),
}: {
  returnTo: string;
  steamId64: string;
  opEndpoint?: string;
  now?: Date;
}): URLSearchParams {
  const claimedId = `https://steamcommunity.com/openid/id/${steamId64}`;
  const params = new URLSearchParams({
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "id_res",
    "openid.op_endpoint": opEndpoint,
    "openid.claimed_id": claimedId,
    "openid.identity": claimedId,
    "openid.return_to": returnTo,
    "openid.response_nonce": `${now.toISOString().slice(0, 19)}Z${crypto.randomUUID()}`,
    "openid.assoc_handle": "1234567890",
    "openid.signed": SIGNED,
  });
  params.set("openid.sig", sign(params));
  return params;
}

function checkAuthentication(form: URLSearchParams): MockReply {
  if (form.get("openid.mode") !== "check_authentication") {
    return refuse(501, "The mock only answers check_authentication.");
  }
  const steamId = (form.get("openid.claimed_id") ?? "").split("/").at(-1) ?? "";
  if (steamId === MOCK_STEAM_IDS.openIdServerError) return text(500, "mock failure");
  if (steamId === MOCK_STEAM_IDS.openIdRedirect) {
    return { status: 302, body: "", headers: { Location: "/openid/trap" } };
  }
  const valid =
    steamIds.has(steamId) &&
    steamId !== MOCK_STEAM_IDS.openIdRejected &&
    form.get("openid.sig") === sign(form);
  return text(200, `ns:http://specs.openid.net/auth/2.0\nis_valid:${valid}\n`);
}

function playerSummaries(query: URLSearchParams): MockReply {
  const ids = (query.get("steamids") ?? "").split(",");
  if (ids.length > 100) return refuse(400, "At most 100 steamids.");
  const players = ids
    .filter((id) => steamIds.has(id))
    .map((id) => ({
      steamid: id,
      communityvisibilitystate: id === MOCK_STEAM_IDS.privateLibrary ? 1 : 3,
      personaname: `Mock\0 Player ${Number(id.slice(-4))}`,
      avatar: "https://avatars.steamstatic.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb.jpg",
      avatarhash: "fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb",
    }));
  return text(200, JSON.stringify({ response: { players } }));
}

function games(query: URLSearchParams, countField: "game_count" | "total_count"): MockReply {
  const steamId = query.get("steamid") ?? "";
  if (!steamIds.has(steamId)) return refuse(501, "The mock has no such SteamID.");
  if (steamId === MOCK_STEAM_IDS.rateLimited) {
    return { status: 429, body: "", headers: { "Retry-After": "30" } };
  }
  if (steamId === MOCK_STEAM_IDS.serverError) return text(500, "mock failure");
  if (steamId === MOCK_STEAM_IDS.malformedJson) return text(200, '{"response":{');
  if (steamId === MOCK_STEAM_IDS.privateLibrary) {
    return { status: 200, body: '{"response":{}}', headers: { "x-eresult": "15" } };
  }
  // Live Steam answers {"response":{}} (x-eresult: 15) to GetRecentlyPlayedGames when
  // Game Details are public but total playtime is private.
  if (steamId === MOCK_STEAM_IDS.hiddenPlaytime && countField === "total_count") {
    return { status: 200, body: '{"response":{}}', headers: { "x-eresult": "15" } };
  }
  if (steamId === MOCK_STEAM_IDS.emptyLibrary) {
    return {
      status: 200,
      body: JSON.stringify({ response: { [countField]: 0 } }),
      headers: { "x-eresult": "1" },
    };
  }
  const played = steamId === MOCK_STEAM_IDS.hiddenPlaytime ? 0 : 1;
  const all = [
    {
      appid: Number(MOCK_STEAM_APPS.matched),
      name: "Dota\0 2",
      img_icon_url: "0bbb630d63262dd66d2fdd0f7d37e8661a410075",
      playtime_forever: 1200 * played,
      playtime_2weeks: 90 * played,
      rtime_last_played: 1_766_534_400 * played,
    },
    {
      appid: Number(MOCK_STEAM_APPS.alsoMatched),
      name: "Counter-Strike 2",
      playtime_forever: 0,
      rtime_last_played: 0,
    },
  ];
  const listed = countField === "game_count" ? all : all.slice(0, 1);
  return {
    status: 200,
    body: JSON.stringify({ response: { [countField]: listed.length, games: listed } }),
    headers: { "x-eresult": "1" },
  };
}

function externalGames(request: IncomingMessage, body: string): MockReply {
  if (request.headers.authorization !== `Bearer ${ACCESS_TOKEN}` || !request.headers["client-id"]) {
    return refuse(401, "Authorization Failure");
  }
  const uids = QUERY.exec(body)?.[1]?.replaceAll('"', "").split(",");
  if (uids === undefined || uids.length > 500) {
    return refuse(501, "The mock does not know this query.");
  }
  return text(200, JSON.stringify(EXTERNAL_GAMES.filter((row) => uids.includes(row.uid))));
}

const riotAccounts: ReadonlySet<string> = new Set(Object.values(MOCK_RIOT_ACCOUNTS));
/** Codes and assertions already used: Riot takes each of them once. */
const spent = new Set<string>();
const toBase64Url = (value: string) => Buffer.from(value).toString("base64url");
const fromBase64Url = (value: string) => Buffer.from(value, "base64url").toString();

/** What Riot adds to the return address after a sign-in that began at `authorizeUrl`. */
export function buildMockRiotCallback({
  authorizeUrl,
  puuid = MOCK_RIOT_ACCOUNTS.both,
}: {
  authorizeUrl: string;
  puuid?: string;
}): URLSearchParams {
  const query = new URL(authorizeUrl).searchParams;
  const code = new URLSearchParams({ puuid, id: crypto.randomUUID() });
  for (const name of ["client_id", "redirect_uri", "code_challenge", "nonce"]) {
    code.set(name, query.get(name) ?? "");
  }
  return new URLSearchParams({
    code: toBase64Url(code.toString()),
    state: query.get("state") ?? "",
  });
}

function riotAuthorize(url: URL): MockReply {
  const query = url.searchParams;
  const redirectUri = query.get("redirect_uri") ?? "";
  if (
    query.get("response_type") !== "code" ||
    query.get("scope") !== "openid" ||
    !URL.canParse(redirectUri)
  ) {
    return refuse(400, "invalid_request");
  }
  const target = new URL(redirectUri);
  for (const [name, value] of buildMockRiotCallback({ authorizeUrl: url.href })) {
    target.searchParams.set(name, value);
  }
  return { status: 302, body: "", headers: { Location: target.href } };
}

/** The client that this request proves to be, or null. The signature itself is not checked. */
function riotClient(request: IncomingMessage, form: URLSearchParams): string | null {
  const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  if (basic !== undefined) {
    const [id, secret] = Buffer.from(basic, "base64").toString().split(":");
    return secret ? id : null;
  }
  const assertion = form.get("client_assertion") ?? "";
  const [, payload, signature] = assertion.split(".");
  if (
    form.get("client_assertion_type") !==
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" ||
    !signature ||
    spent.has(assertion)
  ) {
    return null;
  }
  spent.add(assertion);
  // SAFETY: only `signClientAssertion` writes these; a wrong claim fails the check below.
  const claims = JSON.parse(fromBase64Url(payload)) as Record<
    "iss" | "sub" | "aud" | "jti",
    string
  > & { exp: number };
  const lifetime = claims.exp - Date.now() / 1000;
  const isGood =
    claims.aud === "https://auth.riotgames.com" &&
    claims.iss === claims.sub &&
    claims.jti !== "" &&
    lifetime > 0 &&
    lifetime <= 300;
  return isGood ? claims.iss : null;
}

function riotToken(request: IncomingMessage, form: URLSearchParams): MockReply {
  const clientId = riotClient(request, form);
  if (clientId === null) return refuse(401, "invalid_client");
  if (form.get("grant_type") !== "authorization_code") return refuse(400, "unsupported_grant_type");
  const code = form.get("code") ?? "";
  if (code === MOCK_RIOT_CODES.serverError) return text(500, "mock failure");
  if (code === MOCK_RIOT_CODES.redirect) {
    return { status: 302, body: "", headers: { Location: "/token" } };
  }
  const issued = new URLSearchParams(fromBase64Url(code));
  const challenge = issued.get("code_challenge");
  const verifier = form.get("code_verifier") ?? "";
  if (code !== MOCK_RIOT_CODES.refusedToken) {
    if (
      spent.has(code) ||
      !riotAccounts.has(issued.get("puuid") ?? "") ||
      issued.get("client_id") !== clientId ||
      issued.get("redirect_uri") !== form.get("redirect_uri") ||
      (challenge && createHash("sha256").update(verifier).digest("base64url") !== challenge)
    ) {
      return refuse(400, "invalid_grant");
    }
    spent.add(code);
  }
  const claims = {
    iss: "https://auth.riotgames.com",
    aud: clientId,
    sub: "mock-subject",
    nonce: issued.get("nonce") ?? "",
    exp: Math.floor(Date.now() / 1000) + 600,
  };
  return text(
    200,
    JSON.stringify({
      scope: "openid",
      expires_in: 600,
      token_type: "Bearer",
      // Riot documents one even for `scope=openid`.
      refresh_token: "mock-riot-refresh-token",
      id_token: `${toBase64Url('{"alg":"RS256"}')}.${toBase64Url(JSON.stringify(claims))}.mock`,
      sub_sid: "mock-session",
      access_token: `mock-riot-access-token.${issued.get("puuid") ?? ""}`,
    }),
  );
}

type Json = string | number | boolean | Json[] | { [key: string]: Json };
/** As Riot writes JSON: without zeros, empty texts and empty lists. */
const riotJson = (value: Json) =>
  JSON.stringify(value, (key, field: Json) =>
    key !== "" && (field === 0 || field === "" || (Array.isArray(field) && field.length === 0))
      ? undefined
      : field,
  );

const riotName = (puuid: string) =>
  `Mock\0 ${puuid.slice("mock-".length).replace(/-0*$/, "").slice(0, 11)}`;

function riotAccount(puuid: string, gameName = riotName(puuid)): MockReply {
  return text(200, riotJson({ puuid, gameName, tagLine: "MOCK" }));
}

function riotAccountMe(request: IncomingMessage): MockReply {
  const puuid = /^Bearer mock-riot-access-token\.(.+)$/.exec(
    request.headers.authorization ?? "",
  )?.[1];
  return puuid === undefined ? refuse(403, "Forbidden") : riotAccount(puuid);
}

/** The limits of a Development or Personal key. */
const RIOT_LIMITS = {
  "X-App-Rate-Limit": "20:1,100:120",
  "X-App-Rate-Limit-Count": "1:1,7:120",
  "X-Method-Rate-Limit": "2000:10",
  "X-Method-Rate-Limit-Count": "1:10",
};
const riotLimited = (headers: Record<string, string>): MockReply => ({
  ...refuse(429, "Rate limit exceeded"),
  headers,
});

function riotFailure(puuid: string): MockReply | null {
  switch (puuid) {
    case MOCK_RIOT_ACCOUNTS.rateLimitedApplication:
      return riotLimited({
        "Retry-After": "97",
        "X-Rate-Limit-Type": "application",
        "X-App-Rate-Limit-Count": "1:1,101:120",
      });
    case MOCK_RIOT_ACCOUNTS.rateLimitedMethod:
      return riotLimited({
        "Retry-After": "8",
        "X-Rate-Limit-Type": "method",
        "X-Method-Rate-Limit-Count": "2001:10",
      });
    // The service behind the API refuses, and Riot's edge does not say so.
    case MOCK_RIOT_ACCOUNTS.rateLimitedService:
      return riotLimited({});
    case MOCK_RIOT_ACCOUNTS.forbidden:
      return refuse(403, "Forbidden");
    case MOCK_RIOT_ACCOUNTS.serverError:
      return text(503, "mock failure");
    case MOCK_RIOT_ACCOUNTS.oversized:
      return text(200, " ".repeat(3 * 1024 * 1024));
    default:
      return null;
  }
}

const PLAYERS = {
  lol: ["lolOnly", "both", "friend", "unranked", "master", "renamed", "veteran"],
  tft: ["tftOnly", "both", "friend", "unranked", "master"],
} as const;
const plays = (game: "lol" | "tft", puuid: string) =>
  PLAYERS[game].some((name) => MOCK_RIOT_ACCOUNTS[name] === puuid);

function riotLeague(game: "lol" | "tft", puuid: string): MockReply {
  if (!plays(game, puuid) || puuid === MOCK_RIOT_ACCOUNTS.unranked) return text(200, "[]");
  const isMaster = puuid === MOCK_RIOT_ACCOUNTS.master;
  if (game === "tft") {
    return text(
      200,
      riotJson([
        {
          queueType: "RANKED_TFT",
          tier: isMaster ? "CHALLENGER" : "PLATINUM",
          rank: isMaster ? "I" : "III",
          leaguePoints: isMaster ? 1204 : 41,
          wins: 12,
          losses: 80,
        },
        // Hyper Roll has points of its own, and no tier.
        { queueType: "RANKED_TFT_TURBO", ratedTier: "BLUE", ratedRating: 3100, wins: 4, losses: 9 },
      ]),
    );
  }
  return text(
    200,
    riotJson([
      {
        queueType: "RANKED_SOLO_5x5",
        tier: isMaster ? "MASTER" : "GOLD",
        rank: isMaster ? "I" : "II",
        leaguePoints: isMaster ? 312 : 0,
        wins: 51,
        losses: 47,
      },
      { queueType: "CHERRY", leaguePoints: 0, wins: 3, losses: 5 },
    ]),
  );
}

const RIOT_VERSION = "16.24.735.1420";
/** Two a day, newest first. */
const VETERAN_MATCHES = Array.from({ length: 130 }, (_, index) => ({
  id: `EUW1_${6_999_999_999 - index}`,
  at: Date.UTC(2026, 11, 16) - index * 12 * 60 * 60_000,
  linked: ["veteran"] as const,
}));
/** Each match with who played it, newest first. `at` is when it was created. */
const RIOT_MATCHES = {
  lol: [
    { id: MOCK_RIOT_MATCHES.lolShared, at: Date.UTC(2026, 11, 20, 20), linked: ["both", "friend"] },
    {
      id: MOCK_RIOT_MATCHES.lolRemake,
      at: Date.UTC(2026, 11, 19, 20),
      linked: ["both", "lolOnly"],
    },
    {
      id: MOCK_RIOT_MATCHES.lolCustom,
      at: Date.UTC(2026, 11, 18, 20),
      linked: ["both", "lolOnly"],
    },
    { id: MOCK_RIOT_MATCHES.lolTournament, at: Date.UTC(2026, 11, 17, 20), linked: ["both"] },
    ...VETERAN_MATCHES,
  ],
  tft: [
    { id: MOCK_RIOT_MATCHES.tftShared, at: Date.UTC(2026, 11, 20, 21), linked: ["both", "friend"] },
    { id: MOCK_RIOT_MATCHES.tftCustom, at: Date.UTC(2026, 11, 19, 21), linked: ["both"] },
    { id: MOCK_RIOT_MATCHES.tftOceania, at: Date.UTC(2026, 11, 18, 21), linked: ["tftOnly"] },
  ],
} as const;

function riotMatchIds(game: "lol" | "tft", puuid: string, query: URLSearchParams): MockReply {
  const since = Number(query.get("startTime") ?? 0) * 1000;
  const start = Number(query.get("start") ?? 0);
  const count = Number(query.get("count") ?? 20);
  if (count > 100) return refuse(400, "At most 100 matches.");
  const ids = RIOT_MATCHES[game]
    .filter(
      ({ at, linked }) => at >= since && linked.some((it) => MOCK_RIOT_ACCOUNTS[it] === puuid),
    )
    .map(({ id }) => id);
  return text(200, JSON.stringify(ids.slice(start, start + count)));
}

/** The linked players first, then strangers, who must never be stored. */
function riotPlayers(linked: readonly (keyof typeof MOCK_RIOT_ACCOUNTS)[], size: number) {
  return Array.from({ length: size }, (_, index) => {
    const known = linked[index];
    const puuid = known === undefined ? mockPuuid(`stranger-${index}`) : MOCK_RIOT_ACCOUNTS[known];
    return { puuid, riotIdGameName: riotName(puuid), riotIdTagline: "MOCK" };
  });
}

function riotLolMatch(matchId: string): MockReply {
  const match = RIOT_MATCHES.lol.find(({ id }) => id === matchId);
  if (match === undefined) return refuse(404, "Data not found");
  const isRemake = matchId === MOCK_RIOT_MATCHES.lolRemake;
  const isCustom = matchId === MOCK_RIOT_MATCHES.lolCustom;
  const participants = riotPlayers(match.linked, 10).map((player, index) => ({
    ...player,
    championId: 266,
    championName: "Aatrox",
    teamId: index % 2 === 0 ? 100 : 200,
    // The first player has a full line, and everyone else only zeros, which Riot leaves out.
    kills: index === 0 ? 7 : 0,
    deaths: index === 0 ? 2 : 0,
    assists: index === 0 ? 9 : 0,
    totalMinionsKilled: index === 0 ? 180 : 0,
    neutralMinionsKilled: index === 0 ? 12 : 0,
    win: index % 2 === 0,
    gameEndedInEarlySurrender: isRemake,
  }));
  const info = {
    gameCreation: match.at,
    gameStartTimestamp: match.at + 90_000,
    gameEndTimestamp: match.at + 90_000 + (isRemake ? 195_000 : 1_894_000),
    gameDuration: isRemake ? 195 : 1894,
    gameMode: "CLASSIC",
    gameType: isCustom ? "CUSTOM_GAME" : "MATCHED_GAME",
    gameVersion: RIOT_VERSION,
    mapId: 11,
    platformId: "EUW1",
    queueId: isCustom ? 0 : 420,
    tournamentCode: matchId === MOCK_RIOT_MATCHES.lolTournament ? "EUW1-MOCK-CODE" : "",
    participants,
  };
  const metadata = { dataVersion: "2", matchId, participants: participants.map((it) => it.puuid) };
  return text(200, riotJson({ metadata, info }));
}

function riotTftMatch(matchId: string): MockReply {
  const match = RIOT_MATCHES.tft.find(({ id }) => id === matchId);
  if (match === undefined) return refuse(404, "Data not found");
  const isDoubleUp = matchId === MOCK_RIOT_MATCHES.tftShared;
  const participants = riotPlayers(match.linked, 8).map((player, index) => ({
    ...player,
    placement: index + 1,
    level: 9,
    partner_group_id: isDoubleUp ? Math.floor(index / 2) + 1 : 0,
    traits: [
      { name: "DA_Mosher19", num_units: 4, style: 2, tier_current: 2, tier_total: 4 },
      { name: "DA_Jazz19", num_units: 1, style: 0, tier_current: 0, tier_total: 3 },
    ],
    units: [{ character_id: "DA_Gnar19", tier: 2 }],
    win: index === 0,
  }));
  const queueId = matchId === MOCK_RIOT_MATCHES.tftCustom ? 0 : isDoubleUp ? 1160 : 1100;
  const info = {
    gameCreation: match.at,
    game_datetime: match.at + 2_160_000,
    game_length: 2103.5,
    game_version: `Linux Version ${RIOT_VERSION} (Dec 09 2026/12:00:00) [PUBLIC] <Releases/16.24>`,
    queue_id: queueId,
    queueId,
    tft_set_core_name: "TFTSet19",
    tft_set_number: 19,
    participants,
  };
  const metadata = {
    data_version: "6",
    match_id: matchId,
    participants: participants.map((it) => it.puuid),
  };
  return text(200, riotJson({ metadata, info }));
}

function riotRegion(game: "lol" | "tft", puuid: string): MockReply {
  if (!plays(game, puuid)) return refuse(404, "Data not found");
  const region = puuid === MOCK_RIOT_ACCOUNTS.tftOnly ? "oc1" : "euw1";
  return text(200, riotJson({ puuid, game, region }));
}

/** As Riot does, whatever the case. The NUL is what the client takes out. */
function riotAccountByName(gameName: string, tagLine: string): MockReply {
  const puuid = Object.values(MOCK_RIOT_ACCOUNTS).find(
    (it) => riotName(it).replaceAll("\0", "").toLowerCase() === gameName.toLowerCase(),
  );
  if (puuid === undefined || tagLine.toLowerCase() !== "mock") {
    return refuse(404, "Data not found");
  }
  return riotFailure(puuid) ?? riotAccount(puuid);
}

/** Every call that needs the API key. Null when the path is none of them. */
function riotApi(request: IncomingMessage, url: URL): MockReply | null {
  const name = /^\/riot\/account\/v1\/accounts\/by-riot-id\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (name !== null && request.method === "GET") {
    if (!request.headers["x-riot-token"]) return refuse(401, "Unauthorized");
    return riotAccountByName(decodeURIComponent(name[1]), decodeURIComponent(name[2]));
  }
  const id = /\/(?:by-puuid|matches)\/([\w-]{10,})(?:\/ids)?$/.exec(url.pathname)?.[1];
  if (id === undefined || request.method !== "GET") return null;
  if (!request.headers["x-riot-token"]) return refuse(401, "Unauthorized");
  const failure = riotFailure(id);
  if (failure !== null) return failure;

  switch (url.pathname.replace(id, "*")) {
    case "/riot/account/v1/accounts/by-puuid/*":
      if (!riotAccounts.has(id)) return refuse(404, "Data not found");
      return riotAccount(id, id === MOCK_RIOT_ACCOUNTS.renamed ? "Mock new name" : undefined);
    case "/riot/account/v1/region/by-game/lol/by-puuid/*":
      return riotRegion("lol", id);
    case "/riot/account/v1/region/by-game/tft/by-puuid/*":
      return riotRegion("tft", id);
    case "/lol/league/v4/entries/by-puuid/*":
      return riotLeague("lol", id);
    case "/tft/league/v1/by-puuid/*":
      return riotLeague("tft", id);
    case "/lol/match/v5/matches/by-puuid/*/ids":
      return riotMatchIds("lol", id, url.searchParams);
    case "/tft/match/v1/matches/by-puuid/*/ids":
      return riotMatchIds("tft", id, url.searchParams);
    case "/lol/match/v5/matches/*":
      return riotLolMatch(id);
    case "/tft/match/v1/matches/*":
      return riotTftMatch(id);
    default:
      return null;
  }
}

const FACEIT_ISSUER = "https://api.faceit.com/auth";
const FACEIT_TOKEN = "mock-faceit-access-token.";
const faceitPlayers = new Map<string, string>(
  Object.entries(MOCK_FACEIT_PLAYERS).map(([name, id]) => [id, `mock_${name}`]),
);

/** What FACEIT adds to the return address after a sign-in that began at `authorizeUrl`. */
export function buildMockFaceitCallback({
  authorizeUrl,
  playerId = MOCK_FACEIT_PLAYERS.player,
}: {
  authorizeUrl: string;
  playerId?: string;
}): URLSearchParams {
  const query = new URL(authorizeUrl).searchParams;
  const code = new URLSearchParams({ playerId, id: crypto.randomUUID() });
  for (const name of ["client_id", "redirect_uri", "code_challenge"]) {
    code.set(name, query.get(name) ?? "");
  }
  return new URLSearchParams({
    code: toBase64Url(code.toString()),
    state: query.get("state") ?? "",
    iss: FACEIT_ISSUER,
  });
}

function faceitAuthorize(url: URL): MockReply {
  const query = url.searchParams;
  const redirectUri = query.get("redirect_uri") ?? "";
  if (
    query.get("response_type") !== "code" ||
    query.get("scope") !== "openid" ||
    query.get("redirect_popup") !== "true" ||
    query.get("code_challenge_method") !== "S256" ||
    !URL.canParse(redirectUri)
  ) {
    return refuse(400, "invalid_request");
  }
  const target = new URL(redirectUri);
  for (const [name, value] of buildMockFaceitCallback({ authorizeUrl: url.href })) {
    target.searchParams.set(name, value);
  }
  return { status: 302, body: "", headers: { Location: target.href } };
}

/** The same in the ID token and in the answer about the user (seen 2026-12-30): no `nonce`. */
const faceitClaims = (playerId: string, clientId: string) => ({
  iss: FACEIT_ISSUER,
  sub: playerId,
  aud: [clientId],
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600,
  guid: playerId,
  // Another name than the statistics give: the one from before.
  nickname:
    playerId === MOCK_FACEIT_PLAYERS.renamed ? "mock_before" : (faceitPlayers.get(playerId) ?? ""),
});

function faceitToken(request: IncomingMessage, form: URLSearchParams): MockReply {
  const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
  const [clientId, secret] = Buffer.from(basic, "base64").toString().split(":");
  if (!clientId || !secret) return refuse(401, "invalid_client");
  if (form.get("grant_type") !== "authorization_code") return refuse(400, "unsupported_grant_type");
  const code = form.get("code") ?? "";
  const issued = new URLSearchParams(fromBase64Url(code));
  const playerId = issued.get("playerId") ?? "";
  const verifier = form.get("code_verifier") ?? "";
  if (
    spent.has(code) ||
    !faceitPlayers.has(playerId) ||
    issued.get("client_id") !== clientId ||
    issued.get("redirect_uri") !== form.get("redirect_uri") ||
    createHash("sha256").update(verifier).digest("base64url") !== issued.get("code_challenge")
  ) {
    return refuse(400, "invalid_grant");
  }
  spent.add(code);
  const claims = toBase64Url(JSON.stringify(faceitClaims(playerId, clientId)));
  return text(
    200,
    JSON.stringify({
      access_token: `${FACEIT_TOKEN}${playerId}`,
      refresh_token: "mock-faceit-refresh-token",
      id_token: `${toBase64Url('{"alg":"RS256"}')}.${claims}.mock`,
      token_type: "Bearer",
      expires_in: 86_400,
      scope: "openid",
    }),
  );
}

function faceitUserinfo(request: IncomingMessage): MockReply {
  const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
  const playerId = token.startsWith(FACEIT_TOKEN) ? token.slice(FACEIT_TOKEN.length) : "";
  if (!faceitPlayers.has(playerId)) return refuse(401, "invalid_token");
  const { email, birthdate } = MOCK_FACEIT_PRIVATE;
  // The last two did not come with `openid` alone. They stand for what FACEIT could add.
  return text(200, JSON.stringify({ ...faceitClaims(playerId, "mock"), email, birthdate }));
}

const DAY_MS = 86_400_000;
/** So that every map stays within the 13 months, and two players of one end at the same moment. */
const STARTED = Date.now();

interface FaceitMap {
  room: string;
  round?: number;
  won: number;
  lost: number;
}
const { withFriend, againstFriend, drawnWithFriend, series } = MOCK_FACEIT_ROOMS;
const FACEIT_MAPS = new Map<string, FaceitMap[]>([
  [
    MOCK_FACEIT_PLAYERS.player,
    [
      { room: withFriend, won: 13, lost: 7 },
      { room: againstFriend, won: 16, lost: 14 },
      { room: drawnWithFriend, won: 12, lost: 12 },
      { room: series, round: 2, won: 5, lost: 13 },
      { room: series, won: 13, lost: 11 },
    ],
  ],
  [
    MOCK_FACEIT_PLAYERS.friend,
    [
      { room: withFriend, won: 13, lost: 7 },
      { room: againstFriend, won: 14, lost: 16 },
      { room: drawnWithFriend, won: 12, lost: 12 },
    ],
  ],
  [MOCK_FACEIT_PLAYERS.renamed, [{ room: "1-mock-room-renamed", won: 13, lost: 3 }]],
  [
    MOCK_FACEIT_PLAYERS.veteran,
    Array.from({ length: 340 }, (_, index) => ({
      room: `1-mock-room-veteran-${index}`,
      won: 13,
      lost: index % 12,
    })),
  ],
]);

/** Statistics are texts, except for the end of the map. */
const faceitLine = ({ room, round = 1, won, lost }: FaceitMap, index: number) => ({
  stats: {
    "Match Id": room,
    "Match Round": String(round),
    "Match Finished At": STARTED - (index + 1) * DAY_MS,
    "Competition Id": "mock-competition",
    "Best Of": "1",
    Game: "cs2",
    Region: "EU",
    Map: "de_mirage",
    Score: `${won} / ${lost}`,
    Result: won > lost ? "1" : "0",
    "Final Score": String(won),
    Rounds: String(won + lost),
    Kills: "21",
    Deaths: "15",
    Assists: "4",
    "Headshots %": "47.6",
    MVPs: "3",
    ADR: "88.4",
    Team: MOCK_FACEIT_PRIVATE.team,
    Winner: MOCK_FACEIT_PRIVATE.winner,
  },
});

/** Every call of the Data API. Null when the path is none of them. */
function faceitApi(request: IncomingMessage, url: URL): MockReply | null {
  const path = /^\/players\/([0-9a-f-]{36})(\/stats\/cs2|\/games\/cs2\/stats)?$/.exec(url.pathname);
  if (path === null || request.method !== "GET") return null;
  if (!/^Bearer .+/.test(request.headers.authorization ?? "")) return refuse(401, "Unauthorized");
  const [, playerId, part] = path;
  const { closed, rateLimited, forbidden, serverError, malformedJson } = MOCK_FACEIT_PLAYERS;
  switch (playerId) {
    case rateLimited:
      return { ...refuse(429, "Too many requests"), headers: { "Retry-After": "97" } };
    case forbidden:
      return refuse(403, "Forbidden");
    case serverError:
      return text(500, "mock failure");
    case malformedJson:
      return text(200, '{"player_id":');
    case closed:
      return refuse(404, "Not found");
  }
  const nickname = faceitPlayers.get(playerId);
  if (nickname === undefined) return refuse(404, "Not found");
  const isUnplayed = playerId === MOCK_FACEIT_PLAYERS.unplayed;

  if (part === undefined) {
    const cs2 = {
      region: "EU",
      game_player_id: MOCK_STEAM_IDS.publicLibrary,
      skill_level: 8,
      faceit_elo: 1688,
      game_player_name: "Mock Steam name",
    };
    const player = {
      player_id: playerId,
      nickname,
      avatar: "https://assets.faceit-cdn.net/avatars/mock.jpg",
      country: "fr",
      steam_id_64: MOCK_STEAM_IDS.publicLibrary,
      friends_ids: [MOCK_FACEIT_PRIVATE.winner],
      memberships: ["free"],
      games: isUnplayed ? {} : { cs2 },
    };
    return text(200, JSON.stringify(player));
  }
  if (part === "/stats/cs2") {
    if (isUnplayed) return refuse(404, "Not found");
    const lifetime = {
      Matches: "394",
      "Total Matches": "210",
      "Win Rate %": "52.4",
      "Average Headshots %": "46.5",
      "K/D Ratio": "528.13",
      "Average K/D Ratio": "1.34",
      "Recent Results": ["1", "0", "1", "1", "0"],
    };
    return text(200, JSON.stringify({ player_id: playerId, game_id: "cs2", lifetime }));
  }
  const [from, limit, offset] = ["from", "limit", "offset"].map((name) =>
    Number(url.searchParams.get(name)),
  );
  if (limit > 100 || offset > 200) return refuse(400, "At most 100 matches, from the 200th.");
  const items = (FACEIT_MAPS.get(playerId) ?? [])
    .map(faceitLine)
    .filter(({ stats }) => stats["Match Finished At"] >= from)
    .slice(offset, offset + limit);
  return text(200, JSON.stringify({ items, start: offset, end: offset + items.length }));
}

function achievements(query: URLSearchParams): MockReply {
  const steamId = query.get("steamid") ?? "";
  if (!steamIds.has(steamId)) return refuse(501, "The mock has no such SteamID.");
  if (query.get("max_achievements") !== "10000") {
    return refuse(501, "The mock expects max_achievements=10000.");
  }
  if (steamId === MOCK_STEAM_IDS.serverError) return text(500, "mock failure");
  if (steamId === MOCK_STEAM_IDS.rateLimited) return text(429, "");
  const { privateLibrary, achievementsPrivate, achievementsEmpty } = MOCK_STEAM_IDS;
  const isPrivate = steamId === privateLibrary || steamId === achievementsPrivate;
  if (isPrivate || steamId === achievementsEmpty) {
    const headers = { "x-eresult": isPrivate ? "15" : "2" };
    return { status: 200, body: '{"response":{}}', headers };
  }
  const appIds = [...query].filter(([name]) => /^appids\[\d+\]$/.test(name)).map(([, id]) => id);
  if (appIds.length === 0 || appIds.length > 100) return refuse(400, "1 to 100 appids.");
  if (appIds.includes(MOCK_STEAM_APPS.failing)) return text(500, "mock failure");

  const isOversized = steamId === MOCK_STEAM_IDS.achievementsOversized;
  const unlocked = Array.from({ length: 12 }, (_, index) => ({
    name: `Mock achievement ${index}`,
    desc: "x".repeat(isOversized ? 4_000 : 20),
  }));
  const listed = appIds
    .filter((id) => id !== MOCK_STEAM_APPS.omitted)
    .map((id) => {
      const appid = Number(id);
      switch (id) {
        case MOCK_STEAM_APPS.unknown:
          return { appid };
        case MOCK_STEAM_APPS.zeroAchievements:
          return { appid, total_achievements: 0 };
        case MOCK_STEAM_APPS.noneUnlocked:
          return { appid, total_achievements: 80 };
        default:
          return { appid, total_achievements: 50, achievements: unlocked };
      }
    });
  const body = JSON.stringify({ response: { games: listed } });
  return { status: 200, body, headers: { "x-eresult": "1" } };
}

/** In the order in which Valve numbers them. Those of `dota2Player` unless it says otherwise. */
export const MOCK_DOTA2_MATCHES = {
  turboAgainstFriend: 8_000_000_001,
  /** It lasted 0 seconds. */
  neverPlayed: 8_000_000_002,
  /** In the history, but its sequence number gives the match of strangers after it. */
  missing: 8_000_000_003,
  ofStrangers: 8_000_000_004,
  event: 8_000_000_005,
  rankedWithFriend: 8_000_000_006,
} as const;
/** Someone that the mock puts in every match, and that nobody may store. */
export const MOCK_DOTA2_STRANGER = 4_000_000_021;

const dota2Number = (steamId: string) => Number(BigInt(steamId) - 76_561_197_960_265_728n);
const dota2Line = (accountId: number | undefined, slot: number, heroId: number) => ({
  account_id: accountId,
  player_slot: slot,
  hero_id: heroId,
  kills: 12,
  deaths: 3,
  assists: 8,
  last_hits: 210,
  denies: 14,
  gold_per_min: 612,
  xp_per_min: 701,
});

function dota2Matches() {
  const { turboAgainstFriend, neverPlayed, missing, ofStrangers, event, rankedWithFriend } =
    MOCK_DOTA2_MATCHES;
  const me = dota2Line(dota2Number(MOCK_STEAM_IDS.dota2Player), 1, 1);
  const friend = (slot: number) => dota2Line(dota2Number(MOCK_STEAM_IDS.dota2Friend), slot, 2);
  const now = Math.floor(Date.now() / 1000);
  return [
    { id: turboAgainstFriend, lobby: 0, mode: 23, seconds: 1500, players: [me, friend(130)] },
    { id: neverPlayed, lobby: 0, mode: 22, seconds: 0, players: [me] },
    { id: missing, lobby: 7, mode: 22, seconds: 1800, players: [me] },
    { id: ofStrangers, lobby: 7, mode: 22, seconds: 1800, players: [] },
    { id: event, lobby: 12, mode: 15, seconds: 900, players: [me] },
    { id: rankedWithFriend, lobby: 7, mode: 22, seconds: 2040, players: [me, friend(2)] },
  ].map(({ id, lobby, mode, seconds, players }) => ({
    match_id: id,
    match_seq_num: id - 1_000_000_000,
    start_time: now - (MOCK_DOTA2_MATCHES.rankedWithFriend - id + 1) * 86_400,
    lobby_type: lobby,
    game_mode: mode,
    duration: seconds,
    radiant_win: true,
    // The other two are an anonymous player, and a bot, which has no number at all.
    players: [
      dota2Line(MOCK_DOTA2_STRANGER, 0, 3),
      dota2Line(4_294_967_295, 129, 3),
      dota2Line(undefined, 131, 3),
      ...players,
    ],
  }));
}

function dota2History(query: URLSearchParams): MockReply {
  const accountId = Number(query.get("account_id"));
  const limit = Number(query.get("matches_requested"));
  if (!accountId || !limit || limit > 100) return refuse(400, "An account, and 1 to 100 matches.");
  const reply = <Result>(result: Result) => text(200, JSON.stringify({ result }));
  if (accountId === dota2Number(MOCK_STEAM_IDS.dota2Private)) {
    const statusDetail = "Cannot get match history for a user that hasn't allowed it";
    return reply({ status: 15, statusDetail });
  }
  const from = Number(query.get("start_at_match_id") ?? Infinity);
  const played = dota2Matches()
    .filter(({ players }) => players.some((player) => player.account_id === accountId))
    .filter((match) => match.match_id <= from)
    .reverse();
  const matches = played.slice(0, limit).map((match) => ({
    match_id: match.match_id,
    match_seq_num: match.match_seq_num,
    start_time: match.start_time,
    lobby_type: match.lobby_type,
  }));
  return reply({
    status: 1,
    num_results: matches.length,
    total_results: played.length,
    results_remaining: played.length - matches.length,
    matches,
  });
}

/** The first matches from a number on, whoever played them. */
function dota2BySequence(query: URLSearchParams): MockReply {
  const from = Number(query.get("start_at_match_seq_num"));
  const limit = Number(query.get("matches_requested"));
  if (!from || !limit) return refuse(400, "A sequence number, and how many matches.");
  const matches = dota2Matches()
    .filter((match) => match.match_id !== MOCK_DOTA2_MATCHES.missing && match.match_seq_num >= from)
    .slice(0, limit);
  return text(200, JSON.stringify({ result: { status: 1, matches } }));
}

const DOTA2_HEROES = [
  { name: "npc_dota_hero_antimage", id: 1, localized_name: "Anti-Mage" },
  { name: "npc_dota_hero_axe", id: 2, localized_name: "Axe" },
];

async function route(request: IncomingMessage): Promise<MockReply> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  request.setEncoding("utf8");
  let body = "";
  for await (const chunk of request) body += String(chunk);

  const isSteamApi = /^\/(?:ISteamUser|IPlayerService|IDOTA2Match_570|IEconDOTA2_570)\//.test(
    url.pathname,
  );
  if (isSteamApi && !url.searchParams.get("key")) return refuse(401, "A key is required.");

  const riot = riotApi(request, url);
  if (riot !== null) return { ...riot, headers: { ...RIOT_LIMITS, ...riot.headers } };
  const faceit = faceitApi(request, url);
  if (faceit !== null) return faceit;

  switch (`${request.method} ${url.pathname}`) {
    case "GET /authorize":
      return riotAuthorize(url);
    case "POST /token":
      return riotToken(request, new URLSearchParams(body));
    case "GET /riot/account/v1/accounts/me":
      return riotAccountMe(request);
    case "GET /faceit/authorize":
      return faceitAuthorize(url);
    case "POST /faceit/token":
      return faceitToken(request, new URLSearchParams(body));
    case "GET /faceit/userinfo":
      return faceitUserinfo(request);
    case "POST /openid/login":
      return checkAuthentication(new URLSearchParams(body));
    // Only a client that follows redirects gets here, and it would believe this answer.
    case "GET /openid/trap":
    case "POST /openid/trap":
      return text(200, "is_valid:true\n");
    case "GET /ISteamUser/GetPlayerSummaries/v2/":
      return playerSummaries(url.searchParams);
    case "GET /IPlayerService/GetOwnedGames/v1/":
      if (
        url.searchParams.get("include_appinfo") !== "1" ||
        url.searchParams.get("include_played_free_games") !== "1"
      ) {
        return refuse(501, "The mock expects include_appinfo and include_played_free_games.");
      }
      return games(url.searchParams, "game_count");
    case "GET /IPlayerService/GetRecentlyPlayedGames/v1/":
      return games(url.searchParams, "total_count");
    case "GET /IPlayerService/GetTopAchievementsForGames/v1/":
      return achievements(url.searchParams);
    case "GET /IDOTA2Match_570/GetMatchHistory/v1/":
      return dota2History(url.searchParams);
    case "GET /IDOTA2Match_570/GetMatchHistoryBySequenceNum/v1/":
      return dota2BySequence(url.searchParams);
    case "GET /IEconDOTA2_570/GetHeroes/v1/":
      return text(200, JSON.stringify({ result: { heroes: DOTA2_HEROES, status: 200 } }));
    case "POST /oauth2/token": {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") !== "client_credentials" || !form.get("client_secret")) {
        return refuse(400, "Expected a client_credentials grant.");
      }
      return text(
        200,
        JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 5_000_000, token_type: "bearer" }),
      );
    }
    case "POST /v4/external_games":
      return externalGames(request, body);
    default:
      return refuse(501, `The provider mock has no route ${request.method} ${url.pathname}.`);
  }
}

export interface MockProviderServer {
  /** `http://127.0.0.1:<port>`: the `baseUrl`, `apiBaseUrl` and `accountOriginOverride`. */
  origin: string;
  openIdEndpoint: string;
  tokenUrl: string;
  riotAuthorizeUrl: string;
  riotTokenUrl: string;
  close(): Promise<void>;
}

/** Listens on 127.0.0.1 only. Port 0 takes any free port. */
export async function startMockProviderServer({
  port = MOCK_PORT,
}: { port?: number } = {}): Promise<MockProviderServer> {
  const server = createServer((request, response) => {
    route(request)
      .catch(() => refuse(500, "The provider mock failed."))
      .then(({ status, body, headers }) => response.writeHead(status, headers).end(body))
      .catch(() => response.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!(address instanceof Object)) throw new Error("The mock has no port.");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    openIdEndpoint: `${origin}/openid/login`,
    tokenUrl: `${origin}/oauth2/token`,
    riotAuthorizeUrl: `${origin}/authorize`,
    riotTokenUrl: `${origin}/token`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

if (import.meta.main) {
  const { origin } = await startMockProviderServer();
  console.log(`Provider mock listening on ${origin}`);
}
