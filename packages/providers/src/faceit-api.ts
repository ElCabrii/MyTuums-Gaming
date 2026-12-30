import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedResponse,
  ProviderError,
  stripNul,
  type FetchImpl,
} from "./http.js";

const FACEIT_API_ORIGIN = "https://open.faceit.com/data/v4";
const TIMEOUT_MS = 8000;
/** A full page of matches is about 120 KB. */
const MAX_BYTES = 512 * 1024;
/** The most that FACEIT gives at once. */
const PAGE_SIZE = 100;

/** FACEIT sends its statistics as texts, such as "104.2". */
const number = z.union([
  z.number().nonnegative(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/)
    .transform(Number),
]);
const whole = number.pipe(z.int().max(32_767));
/** MyTuums refuses a percentage that is not whole. */
const percent = number.transform(Math.round).pipe(z.int().max(32_767));

/** Only what is kept: friends, SteamID, country, avatar and memberships are dropped here. */
const playerSchema = z.object({
  player_id: z.string(),
  nickname: z.string().min(1).max(64).transform(stripNul),
  games: z
    .object({
      cs2: z
        .object({
          skill_level: whole,
          faceit_elo: number.pipe(z.int32()),
          region: z.string().max(16).transform(stripNul),
        })
        .optional(),
    })
    .optional(),
});
/** Null when FACEIT garbled it: the level, the Elo and the maps are worth storing without it. */
const lifetimeSchema = z
  .object({
    lifetime: z.object({
      // Not "Total Matches", which leaves out those without extended statistics.
      Matches: number.pipe(z.int32()),
      "Win Rate %": percent,
      "Average Headshots %": percent,
      // Not "K/D Ratio", which is the sum of every match's.
      "Average K/D Ratio": number,
    }),
  })
  .nullable()
  .catch(null);
/**
 * One map from the player's own side. `Team` holds the nickname of its captain, and `Winner` can be
 * the ID of a player: neither may be read, here or anywhere.
 */
const matchSchema = z
  .object({
    stats: z.object({
      "Match Id": z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
      "Match Round": number.pipe(z.int().min(1).max(9)),
      /** In milliseconds. */
      "Match Finished At": number.pipe(z.int().min(1e12).max(4e12)),
      Map: z.string().min(1).max(64).transform(stripNul),
      Result: z.enum(["0", "1"]),
      /** The player's own rounds, overtime included. */
      "Final Score": whole,
      Rounds: whole,
      Kills: whole,
      Deaths: whole,
      Assists: whole,
      "Headshots %": percent,
      MVPs: whole,
      ADR: number.nullish().catch(null),
    }),
  })
  .transform(({ stats }) => {
    const roundsWon = stats["Final Score"];
    const roundsLost = Math.max(stats.Rounds - roundsWon, 0);
    const notWon = roundsWon === roundsLost ? ("draw" as const) : ("loss" as const);
    return {
      roomId: stats["Match Id"],
      mapNumber: stats["Match Round"],
      finishedAt: new Date(stats["Match Finished At"]),
      map: stats.Map,
      result: stats.Result === "1" ? ("win" as const) : notWon,
      roundsWon,
      roundsLost,
      kills: stats.Kills,
      deaths: stats.Deaths,
      assists: stats.Assists,
      headshotPercent: stats["Headshots %"],
      mvps: stats.MVPs,
      adr: stats.ADR ?? null,
    };
  });
/** A line that FACEIT garbled must not lose the others. */
const matchesSchema = z.object({ items: z.array(matchSchema.nullable().catch(null)) });

export type FaceitMatch = z.output<typeof matchSchema>;
/** The three are null for a player who has never played CS2. */
export interface FaceitPlayer {
  nickname: string;
  level: number | null;
  elo: number | null;
  region: string | null;
}
export interface FaceitLifetime {
  matches: number;
  winRatePercent: number;
  headshotPercent: number;
  kdRatio: number;
}

/**
 * FACEIT's Data API, for one linked player at a time. Never add `/players/{id}/history`,
 * `/matches/{id}` or `/matches/{id}/stats`: they name all ten players of a match.
 */
export function createFaceitApiClient({
  apiKey,
  baseUrl,
  fetchImpl,
}: {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: FetchImpl;
}) {
  if (baseUrl !== undefined) assertLoopbackOrigin(baseUrl);

  /** Null when FACEIT has no such player, or none that plays CS2. */
  async function read<T>(
    operation: string,
    playerId: string,
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T | null> {
    const { text, status } = await fetchCappedResponse({
      provider: "faceit",
      operation,
      url: `${baseUrl ?? FACEIT_API_ORIGIN}/players/${encodeURIComponent(playerId)}${path}`,
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      acceptStatus: 404,
      fetchImpl,
    });
    try {
      // A 404 that is no JSON comes from a gateway in front of FACEIT, and says nothing of the player.
      const body: unknown = JSON.parse(text);
      return status === 404 ? null : schema.parse(body);
    } catch {
      throw new ProviderError({ provider: "faceit", operation, code: "BAD_RESPONSE", status });
    }
  }

  return {
    async getPlayer(playerId: string): Promise<FaceitPlayer | null> {
      const operation = "player";
      const player = await read(operation, playerId, "", playerSchema);
      if (!player) return null;
      if (player.player_id !== playerId) {
        throw new ProviderError({ provider: "faceit", operation, code: "BAD_RESPONSE" });
      }
      const cs2 = player.games?.cs2;
      return {
        nickname: player.nickname,
        level: cs2?.skill_level ?? null,
        elo: cs2?.faceit_elo ?? null,
        region: cs2?.region ?? null,
      };
    },

    async getLifetime(playerId: string): Promise<FaceitLifetime | null> {
      const answer = await read("lifetime", playerId, "/stats/cs2", lifetimeSchema);
      return (
        answer && {
          matches: answer.lifetime.Matches,
          winRatePercent: answer.lifetime["Win Rate %"],
          headshotPercent: answer.lifetime["Average Headshots %"],
          kdRatio: answer.lifetime["Average K/D Ratio"],
        }
      );
    },

    /**
     * The player's own lines that ended since `from`, newest first, 100 at most. FACEIT refuses an
     * `offset` above 200.
     */
    async getMatches(
      playerId: string,
      { from, offset }: { from: Date; offset: number },
    ): Promise<{ matches: FaceitMatch[]; isLast: boolean }> {
      const query = new URLSearchParams({
        // In milliseconds. Seconds give an empty page and no error.
        from: String(from.getTime()),
        limit: String(PAGE_SIZE),
        offset: String(offset),
      });
      const operation = "matches";
      const path = `/games/cs2/stats?${query.toString()}`;
      const items = (await read(operation, playerId, path, matchesSchema))?.items ?? [];
      const matches = items.filter((item) => item !== null);
      // FACEIT has changed its lines, which must not pass for a player without new maps.
      if (items.length > 0 && matches.length === 0) {
        throw new ProviderError({ provider: "faceit", operation, code: "BAD_RESPONSE" });
      }
      return { matches, isLast: items.length < PAGE_SIZE };
    },
  };
}
export type FaceitApiClient = ReturnType<typeof createFaceitApiClient>;
