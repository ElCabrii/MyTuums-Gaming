import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedJsonResponse,
  ProviderError,
  stripNul,
  type FetchImpl,
} from "./http.js";
import type { Lookup } from "./types.js";

const STEAM_API_ORIGIN = "https://api.steampowered.com";
const TIMEOUT_MS = 10_000;
const SUMMARIES_PER_REQUEST = 100;
const SUMMARIES_MAX_BYTES = 1024 * 1024;
/** About 330 bytes a game, so this holds the largest known libraries. */
const GAMES_MAX_BYTES = 16 * 1024 * 1024;
/** Steam sends 0 or 86400 for "unknown"; it did not exist before this second (2001). */
const EARLIEST_LAST_PLAYED = 1e9;

const gameCount = z.int().nonnegative();
/** Steam's own type is a signed 32-bit number, so a broken counter can be below zero. */
const minutes = z.int32().transform((value) => Math.max(value, 0));
/** Null when Steam sent none. It becomes part of an image URL, so any other text is dropped. */
const imageHash = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .nullable()
  .catch(null);

const summariesSchema = z.object({
  response: z.object({
    players: z.array(
      z
        .object({
          steamid: z.string(),
          // One account without these must not fail the 99 others of its request.
          personaname: z.string().catch(""),
          communityvisibilitystate: z.int().catch(0),
        })
        .transform((player) => ({
          steamId64: player.steamid,
          personaName: stripNul(player.personaname),
          /** 3 is public; anything else is what this key cannot see. */
          communityVisibilityState: player.communityvisibilitystate,
        })),
    ),
  }),
});

const gameSchema = z
  .object({
    appid: z.int().positive(),
    name: z.string().optional(),
    /** Despite its name, a hash. */
    img_icon_url: imageHash,
    playtime_forever: minutes,
    playtime_2weeks: minutes.default(0),
    rtime_last_played: z.int().optional(),
  })
  .transform((game) => ({
    appId: game.appid,
    /** Null when Steam names no such app, as it does for some removed games. */
    name: game.name === undefined ? null : stripNul(game.name),
    iconHash: game.img_icon_url,
    playtimeMinutes: game.playtime_forever,
    playtime2wMinutes: game.playtime_2weeks,
    lastPlayedAt:
      game.rtime_last_played !== undefined && game.rtime_last_played > EARLIEST_LAST_PLAYED
        ? new Date(game.rtime_last_played * 1000)
        : null,
  }));

/**
 * Steam marks a private library only by an answer with nothing in it; an empty one has a count
 * of 0. Anything else without a count is an error: read as private, it would hide the library
 * and, a week later, delete it.
 */
const privateSchema = z.strictObject({}).transform(() => null);
const gameList = z.array(gameSchema).default([]);
const ownedGamesSchema = z.object({
  response: z.union([privateSchema, z.object({ game_count: gameCount, games: gameList })]),
});
const recentGamesSchema = z.object({
  response: z.union([privateSchema, z.object({ total_count: gameCount, games: gameList })]),
});

export type SteamPlayerSummary = z.infer<typeof summariesSchema>["response"]["players"][number];
export type SteamGame = z.infer<typeof gameSchema>;

export interface SteamWebApiClient {
  /** By SteamID64. An account Steam does not know is absent. */
  getPlayerSummaries(steamIds: string[]): Promise<Map<string, SteamPlayerSummary>>;
  getOwnedGames(steamId64: string): Promise<Lookup<{ games: SteamGame[] }>>;
  /** Games of the last two weeks: the light poll between full syncs. */
  getRecentlyPlayedGames(steamId64: string): Promise<Lookup<{ games: SteamGame[] }>>;
}

/** True when these zeros would erase known playtime, so the caller must keep what it has. */
export function detectHiddenPlaytime(
  incomingGames: readonly Pick<SteamGame, "playtimeMinutes">[],
  existingHadNonZeroPlaytime: boolean,
): boolean {
  return (
    existingHadNonZeroPlaytime &&
    incomingGames.length > 0 &&
    incomingGames.every((game) => game.playtimeMinutes === 0)
  );
}

/** Steam's `x-eresult` for a genuinely private library (`k_EResultAccessDenied`). */
const ERESULT_ACCESS_DENIED = "15";

/**
 * Without a count the library is private: the schemas refuse any other answer that has none.
 * When Steam sends an `x-eresult` header, only `15` (AccessDenied) confirms a private library;
 * any other code on an empty response indicates a provider failure and must not hide data.
 */
function readGames(
  operation: string,
  count: number | undefined,
  games: SteamGame[] = [],
  xEresult: string | null = null,
): Lookup<{ games: SteamGame[] }> {
  if (count === undefined) {
    if (xEresult !== null && xEresult !== ERESULT_ACCESS_DENIED) {
      throw new ProviderError({ provider: "steam", operation, code: "BAD_RESPONSE" });
    }
    return { status: "private" };
  }
  // A count without its games would read as an emptied library.
  if (count > 0 && games.length === 0) {
    throw new ProviderError({ provider: "steam", operation, code: "BAD_RESPONSE" });
  }
  return { status: "found", value: { games } };
}

/** `baseUrl` is for the loopback mock only; production leaves it out. */
export function createSteamWebApiClient({
  apiKey,
  baseUrl,
  fetchImpl,
}: {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: FetchImpl;
}): SteamWebApiClient {
  if (baseUrl !== undefined) assertLoopbackOrigin(baseUrl);

  function call<T>(
    path: string,
    operation: string,
    query: Record<string, string>,
    maxBytes: number,
    schema: z.ZodType<T>,
  ): Promise<{ data: T; headers: Headers }> {
    const url = new URL(path, baseUrl ?? STEAM_API_ORIGIN);
    url.search = new URLSearchParams({ key: apiKey, ...query }).toString();
    return fetchCappedJsonResponse({
      provider: "steam",
      operation,
      url: url.href,
      timeoutMs: TIMEOUT_MS,
      maxBytes,
      fetchImpl,
      schema,
    });
  }

  return {
    async getPlayerSummaries(steamIds) {
      const ids = [...new Set(steamIds)];
      const summaries = new Map<string, SteamPlayerSummary>();
      for (let start = 0; start < ids.length; start += SUMMARIES_PER_REQUEST) {
        const {
          data: { response },
        } = await call(
          "/ISteamUser/GetPlayerSummaries/v2/",
          "GetPlayerSummaries",
          { steamids: ids.slice(start, start + SUMMARIES_PER_REQUEST).join(",") },
          SUMMARIES_MAX_BYTES,
          summariesSchema,
        );
        for (const player of response.players) summaries.set(player.steamId64, player);
      }
      return summaries;
    },

    async getOwnedGames(steamId64) {
      const operation = "GetOwnedGames";
      const {
        data: { response },
        headers,
      } = await call(
        "/IPlayerService/GetOwnedGames/v1/",
        operation,
        { steamid: steamId64, include_appinfo: "1", include_played_free_games: "1" },
        GAMES_MAX_BYTES,
        ownedGamesSchema,
      );
      const library = readGames(
        operation,
        response?.game_count,
        response?.games,
        headers.get("x-eresult"),
      );
      // The full list proves which games are gone, so one cut short must not pass for it.
      if (library.status === "found" && library.value.games.length < (response?.game_count ?? 0)) {
        throw new ProviderError({ provider: "steam", operation, code: "BAD_RESPONSE" });
      }
      return library;
    },

    async getRecentlyPlayedGames(steamId64) {
      const operation = "GetRecentlyPlayedGames";
      const {
        data: { response },
        headers,
      } = await call(
        "/IPlayerService/GetRecentlyPlayedGames/v1/",
        operation,
        { steamid: steamId64 },
        GAMES_MAX_BYTES,
        recentGamesSchema,
      );
      return readGames(operation, response?.total_count, response?.games, headers.get("x-eresult"));
    },
  };
}
