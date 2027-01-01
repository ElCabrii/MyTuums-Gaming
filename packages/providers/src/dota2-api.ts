import * as z from "zod";
import { ProviderError, stripNul } from "./http.js";
import { createSteamCall, type SteamApiOptions } from "./steam-web-api.js";

// Dota 2 in Steam's Web API. `GetMatchDetails` has answered 500 since 2024, so one match is asked for by
// its sequence number, which the history gives.

const ACCOUNT_ID_OFFSET = 76_561_197_960_265_728n;
/** Dota 2's number of an account. As a bigint, because a SteamID64 does not fit a number. */
const accountIdOf = (steamId64: string) => String(BigInt(steamId64) - ACCOUNT_ID_OFFSET);

const count = z.int().nonnegative();
/** What a `smallint` of Postgres holds. No match comes near it. */
const small = count.max(32_767);
const DOTA2_PAGE = 100;
const DOTA2_MAX_BYTES = 1024 * 1024;
/** "Expose Public Match Data" is off in the settings of Dota 2. */
const DOTA2_PRIVATE = 15;
const seconds = z.int().positive();
const dota2HistorySchema = z.object({
  result: z.object({
    status: z.int(),
    results_remaining: count.optional(),
    matches: z
      .array(
        z.object({
          match_id: z.int().positive(),
          match_seq_num: z.int().positive(),
          start_time: seconds,
          lobby_type: z.int(),
        }),
      )
      .optional(),
  }),
});
const dota2DetailsSchema = z.object({
  result: z.object({
    status: z.literal(1),
    matches: z.array(
      z.object({
        match_id: z.int().positive(),
        start_time: seconds,
        duration: count,
        radiant_win: z.boolean(),
        lobby_type: z.int(),
        game_mode: small,
        // The other nine are only looked through: an odd row of a stranger must not fail this one.
        players: z.array(z.looseObject({ account_id: z.unknown().optional() })),
      }),
    ),
  }),
});
const dota2PlayerSchema = z.object({
  /** 0 to 4 are Radiant, 128 to 132 are Dire. */
  player_slot: z.int().nonnegative(),
  hero_id: small,
  kills: small,
  deaths: small,
  assists: small,
  last_hits: small,
  denies: small,
  gold_per_min: small,
  xp_per_min: small,
});
const heroesSchema = z.object({ result: z.object({ heroes: z.array(z.unknown()) }) });
const heroSchema = z.object({
  id: z.int().positive(),
  localized_name: z.string().max(64).transform(stripNul).pipe(z.string().min(1)),
});

export interface Dota2HistoryEntry {
  matchId: number;
  /** Valve's `match_seq_num`. */
  sequence: number;
  startedAt: Date;
  lobbyType: number;
}
export interface Dota2Match {
  matchId: number;
  startedAt: Date;
  durationSeconds: number;
  heroId: number;
  gameMode: number;
  isRanked: boolean;
  isRadiant: boolean;
  isWin: boolean;
  kills: number;
  deaths: number;
  assists: number;
  lastHits: number;
  denies: number;
  goldPerMinute: number;
  experiencePerMinute: number;
}

/** Ranked matchmaking, among Valve's lobby types. */
export const DOTA2_RANKED_LOBBY = 7;

export interface Dota2ApiClient {
  /** Newest first, at most 100 a page and 500 in all. Null when the player shares none. */
  getDota2History(
    steamId64: string,
    startAtMatchId?: number,
  ): Promise<{ matches: Dota2HistoryEntry[]; isLast: boolean } | null>;
  /**
   * The player's own line. "missing" when Valve does not give that match, or not yet. Null when it lasted
   * 0 seconds or has no line of this player.
   */
  getDota2Match(
    steamId64: string,
    entry: Dota2HistoryEntry,
  ): Promise<Dota2Match | "missing" | null>;
  /** English name by hero ID, without the heroes that cannot be read. Never empty. */
  getDota2Heroes(): Promise<Map<number, string>>;
}

/** Apart from Steam's other client, so that gaming-api does not carry it. */
export function createDota2ApiClient(options: SteamApiOptions): Dota2ApiClient {
  const call = createSteamCall(options);
  return {
    async getDota2History(steamId64, startAtMatchId) {
      const operation = "GetMatchHistory";
      const { data } = await call(
        "/IDOTA2Match_570/GetMatchHistory/v1/",
        operation,
        {
          account_id: accountIdOf(steamId64),
          matches_requested: String(DOTA2_PAGE),
          ...(startAtMatchId && { start_at_match_id: String(startAtMatchId) }),
        },
        DOTA2_MAX_BYTES,
        dota2HistorySchema,
      );
      const { status, matches, results_remaining: remaining } = data.result;
      if (status === DOTA2_PRIVATE) return null;
      if (status !== 1 || !matches) {
        throw new ProviderError({ provider: "steam", operation, code: "BAD_RESPONSE" });
      }
      const entries = matches.map((match) => ({
        matchId: match.match_id,
        sequence: match.match_seq_num,
        startedAt: new Date(match.start_time * 1000),
        lobbyType: match.lobby_type,
      }));
      return { matches: entries, isLast: !remaining };
    },

    async getDota2Match(steamId64, { matchId, sequence }) {
      const operation = "GetMatchHistoryBySequenceNum";
      const { data } = await call(
        "/IDOTA2Match_570/GetMatchHistoryBySequenceNum/v1/",
        operation,
        { start_at_match_seq_num: String(sequence), matches_requested: "1" },
        DOTA2_MAX_BYTES,
        dota2DetailsSchema,
      );
      // It answers with the first match from that number on, which can be one of strangers.
      const match = data.result.matches.find((it) => it.match_id === matchId);
      if (!match) return "missing";
      const accountId = Number(accountIdOf(steamId64));
      const line = match.players.find((player) => player.account_id === accountId);
      if (!line || match.duration === 0) return null;
      const { data: own } = dota2PlayerSchema.safeParse(line);
      // Loudly: skipping it would lose every match from the day that Valve changes its answer.
      if (!own) throw new ProviderError({ provider: "steam", operation, code: "BAD_RESPONSE" });
      const isRadiant = own.player_slot < 128;
      return {
        matchId,
        startedAt: new Date(match.start_time * 1000),
        durationSeconds: match.duration,
        heroId: own.hero_id,
        gameMode: match.game_mode,
        isRanked: match.lobby_type === DOTA2_RANKED_LOBBY,
        isRadiant,
        isWin: match.radiant_win === isRadiant,
        kills: own.kills,
        deaths: own.deaths,
        assists: own.assists,
        lastHits: own.last_hits,
        denies: own.denies,
        goldPerMinute: own.gold_per_min,
        experiencePerMinute: own.xp_per_min,
      };
    },

    async getDota2Heroes() {
      const operation = "GetHeroes";
      const { data } = await call(
        "/IEconDOTA2_570/GetHeroes/v1/",
        operation,
        { language: "en_us" },
        DOTA2_MAX_BYTES,
        heroesSchema,
      );
      const names = new Map<number, string>();
      for (const entry of data.result.heroes) {
        const { data: hero } = heroSchema.safeParse(entry);
        if (hero) names.set(hero.id, hero.localized_name);
      }
      if (names.size === 0) {
        throw new ProviderError({ provider: "steam", operation, code: "BAD_RESPONSE" });
      }
      return names;
    },
  };
}
