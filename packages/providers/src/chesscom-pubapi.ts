import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedResponse,
  ProviderError,
  stripNul,
  type FetchImpl,
} from "./http.js";

const API_ORIGIN = "https://api.chess.com";
const USER_AGENT = "MyTuums-Gaming/1.0 (+https://mytuums.com; contact: contact@mytuums.com)";
const TIMEOUT_MS = 8000;
const MAX_BYTES = 64 * 1024;

const count = z.int().nonnegative();
/** The API is written in PHP, which can send an empty object as `[]`. */
const section = <T extends z.ZodType>(schema: T) =>
  z.union([schema, z.tuple([]).transform(() => undefined)]).optional();

/** Only what is kept: `name`, `location`, `country`, `last_online`, `followers` and streams are dropped here. */
const profileSchema = z.object({
  player_id: count,
  status: z.string(),
  title: z.string().max(8).transform(stripNul).optional(),
  league: z.string().max(32).transform(stripNul).optional(),
});
const modeSchema = section(
  z.object({
    last: z.object({ rating: count }).optional(),
    best: z.object({ rating: count }).optional(),
    record: z.object({ win: count, loss: count, draw: count }).optional(),
  }),
);
const statsSchema = section(
  z.object({
    chess_rapid: modeSchema,
    chess_blitz: modeSchema,
    chess_bullet: modeSchema,
    chess_daily: modeSchema,
    tactics: section(z.object({ highest: z.object({ rating: count }).optional() })),
    puzzle_rush: section(z.object({ best: z.object({ score: count }).optional() })),
  }),
);

export const CHESS_MODES = ["rapid", "blitz", "bullet", "daily"] as const;
export type ChessMode = (typeof CHESS_MODES)[number];

export interface ChesscomPlayer {
  playerId: string;
  title: string | null;
  league: string | null;
}
export interface ChesscomRating {
  mode: ChessMode;
  current: number;
  best: number | null;
  wins: number;
  losses: number;
  draws: number;
}
export interface ChesscomStats {
  ratings: ChesscomRating[];
  puzzleHighest: number | null;
  puzzleRushBest: number | null;
}

export type Conditional<T> =
  | { status: "found"; value: T; etag: string | null }
  | { status: "unchanged" }
  | { status: "missing" };

/** Never call two of its methods at once, here or in another run: Chess.com only allows serial access. */
export function createChesscomApiClient({
  baseUrl,
  fetchImpl,
}: { baseUrl?: string; fetchImpl?: FetchImpl } = {}) {
  if (baseUrl !== undefined) assertLoopbackOrigin(baseUrl);

  async function read<T>(
    operation: string,
    path: string,
    etag: string | null,
    schema: z.ZodType<T>,
  ): Promise<Conditional<T>> {
    const provider = "chesscom";
    try {
      // `If-Modified-Since` is left out: the API's `Last-Modified` is not a valid HTTP date.
      const { text, headers, status } = await fetchCappedResponse({
        provider,
        operation,
        url: `${baseUrl ?? API_ORIGIN}/pub/player/${path}`,
        headers: { "User-Agent": USER_AGENT, ...(etag && { "If-None-Match": etag }) },
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
        acceptStatus: etag ? 304 : undefined,
        fetchImpl,
      });
      if (status === 304) return { status: "unchanged" };
      const parsed = schema.safeParse(JSON.parse(text));
      if (!parsed.success) throw new ProviderError({ provider, operation, code: "BAD_RESPONSE" });
      return { status: "found", value: parsed.data, etag: headers.get("etag") };
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new ProviderError({ provider, operation, code: "BAD_RESPONSE" });
      }
      if (error instanceof ProviderError && (error.status === 404 || error.status === 410)) {
        return { status: "missing" };
      }
      throw error;
    }
  }

  return {
    async getPlayer(username: string, etag: string | null): Promise<Conditional<ChesscomPlayer>> {
      const path = encodeURIComponent(username.toLowerCase());
      const answer = await read("player", path, etag, profileSchema);
      if (answer.status !== "found") return answer;
      const { player_id, status, title, league } = answer.value;
      // Why an account was closed is nobody's business here: it is only gone.
      if (status.startsWith("closed")) return { status: "missing" };
      const value = {
        playerId: String(player_id),
        title: title ?? null,
        league: league ?? null,
      };
      return { ...answer, value };
    },
    async getStats(username: string, etag: string | null): Promise<Conditional<ChesscomStats>> {
      const path = `${encodeURIComponent(username.toLowerCase())}/stats`;
      const answer = await read("stats", path, etag, statsSchema);
      if (answer.status !== "found") return answer;
      const { tactics, puzzle_rush, ...modes } = answer.value ?? {};
      const ratings = CHESS_MODES.flatMap((mode): ChesscomRating[] => {
        const { last, best, record } = modes[`chess_${mode}`] ?? {};
        if (!last) return [];
        return [
          {
            mode,
            current: last.rating,
            best: best?.rating ?? null,
            wins: record?.win ?? 0,
            losses: record?.loss ?? 0,
            draws: record?.draw ?? 0,
          },
        ];
      });
      const puzzleHighest = tactics?.highest?.rating ?? null;
      const puzzleRushBest = puzzle_rush?.best?.score ?? null;
      return { ...answer, value: { ratings, puzzleHighest, puzzleRushBest } };
    },
  };
}
export type ChesscomApiClient = ReturnType<typeof createChesscomApiClient>;
