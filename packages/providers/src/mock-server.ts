/**
 * Stands in for Steam, Twitch and IGDB on this machine, so no test or local run
 * reaches a live provider. `pnpm --filter @mytuums-gaming/providers mock` starts it.
 */
import { createHmac } from "node:crypto";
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
} as const;

/** Every other App ID is a miss. */
export const MOCK_STEAM_APPS = {
  matched: "570",
  alsoMatched: "730",
  ambiguous: "1000001",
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

async function route(request: IncomingMessage): Promise<MockReply> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  request.setEncoding("utf8");
  let body = "";
  for await (const chunk of request) body += String(chunk);

  const isSteamApi = /^\/(?:ISteamUser|IPlayerService)\//.test(url.pathname);
  if (isSteamApi && !url.searchParams.get("key")) return refuse(401, "A key is required.");

  switch (`${request.method} ${url.pathname}`) {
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
  /** `http://127.0.0.1:<port>`: the `baseUrl` and `apiBaseUrl` of the clients. */
  origin: string;
  openIdEndpoint: string;
  tokenUrl: string;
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
