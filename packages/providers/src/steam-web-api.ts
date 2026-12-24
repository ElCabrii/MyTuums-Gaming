import { z } from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedJson,
  ProviderError,
  stripNul,
  type FetchImpl,
} from "./http.js";
import type { Lookup, ProviderAdapter } from "./types.js";

export const steamAdapter = {
  provider: "steam",
  complianceTier: 1,
  // Steam would answer, but only linked accounts are ever synced (TRD.md).
  supportsPublicLookup: false,
  supportsLibrary: true,
  supportsMatches: false,
  supportsRanks: false,
} as const satisfies ProviderAdapter;

const STEAM_API_ORIGIN = "https://api.steampowered.com";
const TIMEOUT_MS = 10_000;
const SUMMARIES_PER_REQUEST = 100;
const SUMMARIES_MAX_BYTES = 1024 * 1024;
/** About 330 bytes a game, so this holds the largest known libraries. */
const GAMES_MAX_BYTES = 16 * 1024 * 1024;
/** Steam sends 0 or 86400 for "unknown"; it did not exist before this second (2001). */
const EARLIEST_LAST_PLAYED = 1e9;

const minutes = z.int().nonnegative();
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
          personaname: z.string(),
          avatarhash: imageHash,
          communityvisibilitystate: z.int(),
        })
        .transform((player) => ({
          steamId64: player.steamid,
          personaName: stripNul(player.personaname),
          /** Never a URL: the image is copied, not hotlinked. */
          avatarHash: player.avatarhash,
          /** 3 is public; 1 is anything this key cannot see. */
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

const ownedGamesSchema = z.object({
  response: z.object({ game_count: minutes.optional(), games: z.array(gameSchema).optional() }),
});
const recentGamesSchema = z.object({
  response: z.object({ total_count: minutes.optional(), games: z.array(gameSchema).optional() }),
});

export type SteamPlayerSummary = z.infer<typeof summariesSchema>["response"]["players"][number];
export type SteamGame = z.infer<typeof gameSchema>;

export interface SteamOwnedGames {
  games: SteamGame[];
  /**
   * Every game reports zero minutes: playtime is hidden, or nothing was ever played.
   * `detectHiddenPlaytime` tells the two apart once something is stored.
   */
  playtimeHidden: boolean;
}

export interface SteamWebApiClient {
  /** By SteamID64. An account Steam does not know is absent. */
  getPlayerSummaries(steamIds: string[]): Promise<Map<string, SteamPlayerSummary>>;
  getOwnedGames(steamId64: string): Promise<Lookup<SteamOwnedGames>>;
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

/** Steam marks a private library only by leaving the count out; an empty one says 0. */
function readGames(
  operation: string,
  count: number | undefined,
  games: SteamGame[] = [],
): Lookup<{ games: SteamGame[] }> {
  if (count === undefined && games.length === 0) return { status: "private" };
  // A count without its games would read as an emptied library.
  if (count === undefined || (count > 0 && games.length === 0)) {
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
  ): Promise<T> {
    const url = new URL(path, baseUrl ?? STEAM_API_ORIGIN);
    url.search = new URLSearchParams({ key: apiKey, ...query }).toString();
    return fetchCappedJson({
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
        const { response } = await call(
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
      const { response } = await call(
        "/IPlayerService/GetOwnedGames/v1/",
        operation,
        { steamid: steamId64, include_appinfo: "1", include_played_free_games: "1" },
        GAMES_MAX_BYTES,
        ownedGamesSchema,
      );
      const library = readGames(operation, response.game_count, response.games);
      if (library.status !== "found") return library;
      const { games } = library.value;
      // The full list proves which games are gone, so one cut short must not pass for it.
      if (games.length < (response.game_count ?? 0)) {
        throw new ProviderError({ provider: "steam", operation, code: "BAD_RESPONSE" });
      }
      return {
        status: "found",
        value: { games, playtimeHidden: detectHiddenPlaytime(games, true) },
      };
    },

    async getRecentlyPlayedGames(steamId64) {
      const operation = "GetRecentlyPlayedGames";
      const { response } = await call(
        "/IPlayerService/GetRecentlyPlayedGames/v1/",
        operation,
        { steamid: steamId64 },
        GAMES_MAX_BYTES,
        recentGamesSchema,
      );
      return readGames(operation, response.total_count, response.games);
    },
  };
}
