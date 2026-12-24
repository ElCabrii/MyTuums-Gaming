import * as z from "zod";
import { assertLoopbackOrigin, fetchCappedJson, ProviderError, type FetchImpl } from "./http.js";

const TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token";
const IGDB_API_ORIGIN = "https://api.igdb.com";
const TIMEOUT_MS = 10_000;
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60_000;
/** IGDB's maximum for `limit`, so also the most rows one answer can hold. */
const MAX_ROWS = 500;
/** Half of it: an app can have several rows, and a full answer has to be asked again in halves. */
const APPS_PER_REQUEST = MAX_ROWS / 2;
/** IGDB allows four requests a second. */
const REQUEST_INTERVAL_MS = 260;
/** App IDs are written into the query text, so nothing but digits may pass. */
const APP_ID = /^\d{1,10}$/;

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number() });
const externalGamesSchema = z.array(
  z.object({ uid: z.string(), game: z.int().positive().optional() }),
);
type ExternalGames = z.infer<typeof externalGamesSchema>;

/** "ambiguous": IGDB ties the app to several games, and choosing one would be a guess. */
export type IgdbSteamMatch =
  { status: "matched"; igdbId: number } | { status: "miss" } | { status: "ambiguous" };

export interface IgdbExternalClient {
  /** One entry for every App ID asked for. */
  lookupSteamApps(appIds: string[]): Promise<Map<string, IgdbSteamMatch>>;
}

function classify(games: ReadonlySet<number>): IgdbSteamMatch {
  const [igdbId] = games;
  if (igdbId === undefined) return { status: "miss" };
  return games.size === 1 ? { status: "matched", igdbId } : { status: "ambiguous" };
}

/** `tokenUrl` and `apiBaseUrl` are for the loopback mock only; production leaves them out. */
export function createIgdbExternalClient({
  clientId,
  clientSecret,
  tokenUrl,
  apiBaseUrl,
  fetchImpl,
}: {
  clientId: string;
  clientSecret: string;
  tokenUrl?: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchImpl;
}): IgdbExternalClient {
  for (const override of [tokenUrl, apiBaseUrl]) {
    if (override !== undefined) assertLoopbackOrigin(override);
  }

  let token: { value: string; expiresAt: number } | null = null;
  async function accessToken(): Promise<string> {
    if (token !== null && token.expiresAt > Date.now()) return token.value;
    const issued = await fetchCappedJson({
      provider: "igdb",
      operation: "token",
      url: tokenUrl ?? TWITCH_TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
      }).toString(),
      timeoutMs: TIMEOUT_MS,
      maxBytes: 16 * 1024,
      fetchImpl,
      schema: tokenSchema,
    });
    token = {
      value: issued.access_token,
      expiresAt: Date.now() + issued.expires_in * 1000 - TOKEN_EXPIRY_MARGIN_MS,
    };
    return token.value;
  }

  // shortcut: paces this client only; share a limiter once two callers can overlap.
  let nextRequestAt = 0;
  async function waitForTurn(): Promise<void> {
    const now = Date.now();
    const turn = Math.max(now, nextRequestAt);
    nextRequestAt = turn + REQUEST_INTERVAL_MS;
    if (turn > now) await new Promise((resolve) => setTimeout(resolve, turn - now));
  }

  async function queryExternalGames(appIds: string[]): Promise<ExternalGames> {
    const bearer = await accessToken();
    await waitForTurn();
    const uids = appIds.map((appId) => `"${appId}"`).join(",");
    try {
      return await fetchCappedJson({
        provider: "igdb",
        operation: "external_games",
        url: new URL("/v4/external_games", apiBaseUrl ?? IGDB_API_ORIGIN).href,
        method: "POST",
        headers: {
          "Client-ID": clientId,
          Authorization: `Bearer ${bearer}`,
          Accept: "application/json",
        },
        body: `fields uid, game; where external_game_source = 1 & uid = (${uids}); limit ${MAX_ROWS};`,
        timeoutMs: TIMEOUT_MS,
        maxBytes: 1024 * 1024,
        fetchImpl,
        schema: externalGamesSchema,
      });
    } catch (error) {
      // A revoked token must not be reused until it would have expired.
      if (error instanceof ProviderError && error.code === "UNAUTHORIZED") token = null;
      throw error;
    }
  }

  /**
   * An app can have several rows, so a full answer may be cut short, and a row that
   * is missing turns "ambiguous" into "matched". Ask again in halves until it is not.
   */
  async function completeRows(appIds: string[]): Promise<ExternalGames> {
    const rows = await queryExternalGames(appIds);
    if (rows.length < MAX_ROWS || appIds.length === 1) return rows;
    const middle = Math.ceil(appIds.length / 2);
    const first = await completeRows(appIds.slice(0, middle));
    return [...first, ...(await completeRows(appIds.slice(middle)))];
  }

  return {
    async lookupSteamApps(appIds) {
      if (!appIds.every((appId) => APP_ID.test(appId))) {
        throw new TypeError("A Steam App ID must be made of digits.");
      }
      const gamesByApp = new Map(appIds.map((appId) => [appId, new Set<number>()]));
      const uniqueIds = [...gamesByApp.keys()];
      for (let start = 0; start < uniqueIds.length; start += APPS_PER_REQUEST) {
        const batch = uniqueIds.slice(start, start + APPS_PER_REQUEST);
        for (const { uid, game } of await completeRows(batch)) {
          if (game !== undefined) gamesByApp.get(uid)?.add(game);
        }
      }
      return new Map([...gamesByApp].map(([appId, games]) => [appId, classify(games)]));
    },
  };
}
