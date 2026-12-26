import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedJsonResponse,
  parseRiotRateLimitHeaders,
  ProviderError,
  stripNul,
  type FetchImpl,
  type RiotRateLimits,
} from "./http.js";
import { PUUID, riotAccountSchema, type RiotAccount } from "./riot-account.js";

/**
 * Riot's platforms: the region word of our URLs, and the regional host that serves each API.
 * The two hosts differ in Oceania and South-East Asia: match-v5 and tft-match-v1 have a `sea`
 * host, and account-v1 has none. Any account host knows every account; this is the nearest one.
 */
export const RIOT_PLATFORMS = {
  br1: { region: "br", accountRouting: "americas", matchRouting: "americas" },
  eun1: { region: "eune", accountRouting: "europe", matchRouting: "europe" },
  euw1: { region: "euw", accountRouting: "europe", matchRouting: "europe" },
  jp1: { region: "jp", accountRouting: "asia", matchRouting: "asia" },
  kr: { region: "kr", accountRouting: "asia", matchRouting: "asia" },
  la1: { region: "lan", accountRouting: "americas", matchRouting: "americas" },
  la2: { region: "las", accountRouting: "americas", matchRouting: "americas" },
  me1: { region: "me", accountRouting: "europe", matchRouting: "europe" },
  na1: { region: "na", accountRouting: "americas", matchRouting: "americas" },
  oc1: { region: "oce", accountRouting: "asia", matchRouting: "sea" },
  ru: { region: "ru", accountRouting: "europe", matchRouting: "europe" },
  sg2: { region: "sg", accountRouting: "asia", matchRouting: "sea" },
  tr1: { region: "tr", accountRouting: "europe", matchRouting: "europe" },
  tw2: { region: "tw", accountRouting: "asia", matchRouting: "sea" },
  vn2: { region: "vn", accountRouting: "asia", matchRouting: "sea" },
} as const;

export type RiotPlatform = keyof typeof RIOT_PLATFORMS;
export type RiotAccountRouting = (typeof RIOT_PLATFORMS)[RiotPlatform]["accountRouting"];
export type RiotMatchRouting = (typeof RIOT_PLATFORMS)[RiotPlatform]["matchRouting"];
export type RiotGameName = "lol" | "tft";

/** The only hosts that the key is sent to. */
const HOSTS: ReadonlySet<string> = new Set([
  ...Object.keys(RIOT_PLATFORMS),
  ...Object.values(RIOT_PLATFORMS).flatMap((it) => [it.accountRouting, it.matchRouting]),
]);

const TIMEOUT_MS = 10_000;
const SMALL_MAX_BYTES = 64 * 1024;
/** A match is a few hundred KiB at most. */
const MATCH_MAX_BYTES = 2 * 1024 * 1024;
/** The latest instant that a JavaScript date can hold. */
const MAX_DATE_MS = 8.64e15;

/** Riot leaves out a zero, an empty text and an empty list, so an absent one means just that. */
const count = z.int().nonnegative().default(0);
const flag = z.boolean().default(false);
const instant = z
  .int()
  .positive()
  .max(MAX_DATE_MS)
  .transform((ms) => new Date(ms));
const seconds = z.number().nonnegative().default(0).transform(Math.round);
/** "16.24" of "16.24.735.1420" and of "Linux Version 16.24.735.1420 (...)". */
const patch = z
  .string()
  .default("")
  .transform((version) => /\d+\.\d+/.exec(version)?.[0] ?? "");

const platformSchema = z
  .string()
  .toLowerCase()
  .refine((name): name is RiotPlatform => Object.hasOwn(RIOT_PLATFORMS, name));
const activeRegionSchema = z.object({ region: platformSchema }).transform(({ region }) => ({
  platform: region,
  region: RIOT_PLATFORMS[region].region,
}));

const APEX_TIERS = ["MASTER", "GRANDMASTER", "CHALLENGER"] as const;
const DIVISION_TIERS = [
  "IRON",
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
] as const;
const leaguePointsAndGames = {
  queueType: z.string(),
  leaguePoints: count,
  wins: count,
  losses: count,
};
const leagueEntrySchema = z
  .union([
    z.object({
      ...leaguePointsAndGames,
      tier: z.enum(DIVISION_TIERS),
      rank: z.enum(["I", "II", "III", "IV"]),
    }),
    // Riot says "I" for these, which have no divisions.
    z.object({
      ...leaguePointsAndGames,
      tier: z.enum(APEX_TIERS),
      rank: z
        .string()
        .nullish()
        .transform(() => null),
    }),
  ])
  .transform(({ queueType, tier, rank, leaguePoints, wins, losses }) => ({
    queue: queueType,
    tier,
    division: rank,
    leaguePoints,
    wins,
    losses,
  }));

/**
 * Reads the queues we show and skips the others before looking at them: Hyper Roll and Arena
 * have no tier. An entry of ours that is broken stays an error, or it would pass for unranked.
 */
const leagueSchema = (queues: readonly string[]) =>
  z
    .array(z.looseObject({ queueType: z.string() }))
    .transform((entries) => entries.filter(({ queueType }) => queues.includes(queueType)))
    .pipe(z.array(leagueEntrySchema));
const lolLeagueSchema = leagueSchema(["RANKED_SOLO_5x5", "RANKED_FLEX_SR"]);
const tftLeagueSchema = leagueSchema(["RANKED_TFT", "RANKED_TFT_DOUBLE_UP"]);

/** What Riot allows in "gameName#tagLine". At least three characters, so neither can be "..". */
const GAME_NAME = /^[^#\p{C}]{3,16}$/u;
const TAG_LINE = /^[^#\p{C}]{3,5}$/u;
const MATCH_ID = /^[A-Z0-9]{2,8}_\d{1,20}$/;
const matchIdsSchema = z.array(z.string().regex(MATCH_ID));

/** One side of a match, as `match_participant` stores it. It never says who played it. */
export interface RiotMatchParticipant {
  /** Two players with the same number were on the same team. Null when the game has no teams. */
  teamNo: number | null;
  /** Null in TFT, which has a placement instead. */
  result: "win" | "loss" | "remake" | null;
  placement: number | null;
  /** Riot's `championName`. Null in TFT. */
  unitId: string | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  cs: number | null;
  /** TFT only. Tier 0 is a trait that was on the board but not active. */
  traits: { id: string; tier: number }[];
}

export interface RiotMatch {
  matchId: string;
  game: RiotGameName;
  /** Riot's platform in lower case, from the match ID. An old match can name a closed one. */
  platform: string;
  queueId: number;
  patch: string;
  startedAt: Date;
  durationSeconds: number;
  /** TFT only. */
  setNumber: number | null;
  isRemake: boolean;
  /** Ordered by PUUID, so that every reading of a match numbers its players alike. */
  participants: RiotMatchParticipant[];
}

export type RiotMatchResult =
  | {
      status: "found";
      /** Holds no PUUID and no name, so it can be stored as it is. */
      match: RiotMatch;
      /**
       * Whose side each of `match.participants` is, by the same index. Most of them never agreed
       * to anything: look up the linked players, then drop it. Never store, log or queue it.
       */
      participantPuuids: string[];
    }
  /** A custom or tournament game, which Riot forbids showing. Nothing of it is returned. */
  | { status: "skipped_custom" }
  | { status: "missing" };

interface Player {
  puuid: string;
  side: RiotMatchParticipant;
}
/** Splits who played from what they did. */
function splitPlayers(players: Player[]) {
  // Not localeCompare: the order must not depend on the machine.
  const ordered = [...players].sort((a, b) => (a.puuid < b.puuid ? -1 : a.puuid > b.puuid ? 1 : 0));
  return {
    participants: ordered.map(({ side }) => side),
    participantPuuids: ordered.map(({ puuid }) => puuid),
  };
}

const lolPlayerSchema = z
  .object({
    /** A bot's is "BOT". */
    puuid: z.string().min(1),
    championName: z.string().default("").transform(stripNul),
    teamId: count,
    playerSubteamId: count,
    kills: count,
    deaths: count,
    assists: count,
    totalMinionsKilled: count,
    neutralMinionsKilled: count,
    win: flag,
    gameEndedInEarlySurrender: flag,
  })
  .transform((player) => ({
    puuid: player.puuid,
    isRemake: player.gameEndedInEarlySurrender,
    side: {
      // Arena seats its teams of two or three in one of two `teamId`s.
      teamNo: player.playerSubteamId || player.teamId || null,
      result: player.win ? "win" : "loss",
      placement: null,
      unitId: player.championName || null,
      kills: player.kills,
      deaths: player.deaths,
      assists: player.assists,
      cs: player.totalMinionsKilled + player.neutralMinionsKilled,
      traits: [],
    } satisfies RiotMatchParticipant,
  }));

/** Tried first, and reads nothing but why it is one. */
const lolCustomSchema = z
  .object({
    info: z
      .object({
        queueId: count,
        tournamentCode: z.string().nullish(),
        gameType: z.string().nullish(),
      })
      .refine(
        (info) => info.queueId === 0 || info.tournamentCode || info.gameType === "CUSTOM_GAME",
      ),
  })
  .transform(() => null);
const lolMatchSchema = z.union([
  lolCustomSchema,
  z
    .object({
      info: z.object({
        queueId: count,
        gameVersion: patch,
        gameCreation: instant,
        gameDuration: seconds,
        participants: z.array(lolPlayerSchema).min(1),
      }),
    })
    .transform(({ info }) => {
      const isRemake = info.participants.some((player) => player.isRemake);
      const players = info.participants.map(({ puuid, side }): Player => ({
        puuid,
        side: isRemake ? { ...side, result: "remake" } : side,
      }));
      return {
        queueId: info.queueId,
        patch: info.gameVersion,
        startedAt: info.gameCreation,
        durationSeconds: info.gameDuration,
        setNumber: null,
        isRemake,
        ...splitPlayers(players),
      };
    }),
]);

const tftPlayerSchema = z
  .object({
    puuid: z.string().min(1),
    placement: z.int().min(1).max(8),
    /** The pair in Double Up. Riot sends it and does not document it. */
    partner_group_id: count,
    traits: z
      .array(
        z
          .object({ name: z.string().transform(stripNul), tier_current: count })
          .transform((trait) => ({ id: trait.name, tier: trait.tier_current })),
      )
      .default([]),
  })
  .transform((player): Player => ({
    puuid: player.puuid,
    side: {
      teamNo: player.partner_group_id || null,
      result: null,
      placement: player.placement,
      unitId: null,
      kills: null,
      deaths: null,
      assists: null,
      cs: null,
      traits: player.traits,
    },
  }));

/** `queueId` is the older name of `queue_id`. */
const tftQueue = { queue_id: count, queueId: count };
const tftCustomSchema = z
  .object({ info: z.object(tftQueue).refine((info) => (info.queue_id || info.queueId) === 0) })
  .transform(() => null);
const tftMatchSchema = z.union([
  tftCustomSchema,
  z
    .object({
      info: z
        .object({
          ...tftQueue,
          game_version: patch,
          gameCreation: instant.optional(),
          game_datetime: instant.optional(),
          game_length: seconds,
          tft_set_number: count,
          participants: z.array(tftPlayerSchema).min(1),
        })
        .transform((info, context) => {
          const startedAt = info.gameCreation ?? info.game_datetime;
          if (startedAt !== undefined) return { ...info, startedAt };
          context.addIssue("A match needs its date.");
          return z.NEVER;
        }),
    })
    .transform(({ info }) => ({
      queueId: info.queue_id || info.queueId,
      patch: info.game_version,
      startedAt: info.startedAt,
      durationSeconds: info.game_length,
      setNumber: info.tft_set_number || null,
      isRemake: false,
      ...splitPlayers(info.participants),
    })),
]);
type ParsedMatch = z.infer<typeof lolMatchSchema> | z.infer<typeof tftMatchSchema>;

export type RiotLeagueEntry = z.infer<typeof leagueEntrySchema>;
export type RiotActiveRegion = z.infer<typeof activeRegionSchema>;

export interface RiotMatchIdsQuery {
  /** Only matches from this moment on. */
  startTime?: Date;
  /** Riot's default is 20, and its maximum 100. */
  count?: number;
  start?: number;
}

/** An answer, with the limits it reported. A failure throws a `ProviderError` that has them too. */
export interface RiotAnswer<T> {
  data: T;
  rateLimits: RiotRateLimits;
}

export interface RiotApiClient {
  /** Null when Riot no longer knows the account. */
  getAccountByPuuid(
    routing: RiotAccountRouting,
    puuid: string,
  ): Promise<RiotAnswer<RiotAccount | null>>;
  /** Null when nobody has this Riot ID. Only the seed script of preview asks: people sign in. */
  getAccountByRiotId(
    routing: RiotAccountRouting,
    gameName: string,
    tagLine: string,
  ): Promise<RiotAnswer<RiotAccount | null>>;
  /** Null when the player has no active region for this game. */
  getActiveRegion(
    routing: RiotAccountRouting,
    game: RiotGameName,
    puuid: string,
  ): Promise<RiotAnswer<RiotActiveRegion | null>>;
  /** Solo/duo and flex. An unranked player has none. */
  getLolLeagueEntries(
    platform: RiotPlatform,
    puuid: string,
  ): Promise<RiotAnswer<RiotLeagueEntry[]>>;
  /** Newest first. */
  getLolMatchIds(
    routing: RiotMatchRouting,
    puuid: string,
    query?: RiotMatchIdsQuery,
  ): Promise<RiotAnswer<string[]>>;
  getLolMatch(routing: RiotMatchRouting, matchId: string): Promise<RiotAnswer<RiotMatchResult>>;
  /** Ranked and Double Up. An unranked player has none. */
  getTftLeagueEntries(
    platform: RiotPlatform,
    puuid: string,
  ): Promise<RiotAnswer<RiotLeagueEntry[]>>;
  /** Newest first. */
  getTftMatchIds(
    routing: RiotMatchRouting,
    puuid: string,
    query?: RiotMatchIdsQuery,
  ): Promise<RiotAnswer<string[]>>;
  getTftMatch(routing: RiotMatchRouting, matchId: string): Promise<RiotAnswer<RiotMatchResult>>;
}

/** Turns a 404 into null, for the questions where it is an answer. */
async function nullWhenMissing<T>(asked: Promise<RiotAnswer<T>>): Promise<RiotAnswer<T | null>> {
  try {
    return await asked;
  } catch (error) {
    if (!(error instanceof ProviderError) || error.status !== 404) throw error;
    const { appRateLimit, appRateLimitCount, methodRateLimit, methodRateLimitCount } = error;
    return {
      data: null,
      rateLimits: { appRateLimit, appRateLimitCount, methodRateLimit, methodRateLimitCount },
    };
  }
}

/** `baseUrl` is for the loopback mock only; production leaves it out. */
export function createRiotApiClient({
  apiKey,
  baseUrl,
  fetchImpl,
}: {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: FetchImpl;
}): RiotApiClient {
  if (baseUrl !== undefined) assertLoopbackOrigin(baseUrl);

  async function call<T>(
    host: RiotPlatform | RiotMatchRouting,
    /** In words that `isCodeWord` of observability lets into the logs: "getLolMatchIds" is not one. */
    operation: string,
    path: string,
    schema: z.ZodType<T>,
    maxBytes = SMALL_MAX_BYTES,
  ): Promise<RiotAnswer<T>> {
    // The types say so already, but the host decides who receives the key.
    if (!HOSTS.has(host)) throw new TypeError("Unknown Riot host.");
    const { data, headers } = await fetchCappedJsonResponse({
      provider: "riot",
      operation,
      url: new URL(path, baseUrl ?? `https://${host}.api.riotgames.com`).href,
      headers: { "X-Riot-Token": apiKey },
      timeoutMs: TIMEOUT_MS,
      maxBytes,
      fetchImpl,
      schema,
    });
    return { data, rateLimits: parseRiotRateLimitHeaders(headers) };
  }

  /** Checked, because ".." in a path would ask for something else. */
  function checked(id: string, form: RegExp): string {
    if (!form.test(id)) throw new TypeError("Not a Riot ID of the expected form.");
    return id;
  }

  function matchIdsPath(prefix: string, puuid: string, query: RiotMatchIdsQuery): string {
    const search = new URLSearchParams();
    if (query.startTime !== undefined) {
      search.set("startTime", String(Math.floor(query.startTime.getTime() / 1000)));
    }
    if (query.count !== undefined) search.set("count", String(query.count));
    if (query.start !== undefined) search.set("start", String(query.start));
    return `${prefix}/by-puuid/${checked(puuid, PUUID)}/ids${search.size > 0 ? `?${search.toString()}` : ""}`;
  }

  async function readMatch(
    game: RiotGameName,
    matchId: string,
    asked: Promise<RiotAnswer<ParsedMatch>>,
  ): Promise<RiotAnswer<RiotMatchResult>> {
    // Two nulls would look alike: a match that is gone, and one that is skipped.
    const { data, rateLimits } = await nullWhenMissing(
      asked.then((answer) => ({ ...answer, data: { parsed: answer.data } })),
    );
    if (data === null) return { data: { status: "missing" }, rateLimits };
    if (data.parsed === null) return { data: { status: "skipped_custom" }, rateLimits };
    const { participantPuuids, ...match } = data.parsed;
    const platform = matchId.slice(0, matchId.indexOf("_")).toLowerCase();
    return {
      data: { status: "found", match: { matchId, game, platform, ...match }, participantPuuids },
      rateLimits,
    };
  }

  return {
    async getAccountByPuuid(routing, puuid) {
      const path = `/riot/account/v1/accounts/by-puuid/${checked(puuid, PUUID)}`;
      return nullWhenMissing(call(routing, "account", path, riotAccountSchema));
    },
    async getAccountByRiotId(routing, gameName, tagLine) {
      const [name, tag] = [checked(gameName, GAME_NAME), checked(tagLine, TAG_LINE)];
      const path = `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`;
      return nullWhenMissing(call(routing, "account", path, riotAccountSchema));
    },
    async getActiveRegion(routing, game, puuid) {
      const path = `/riot/account/v1/region/by-game/${game}/by-puuid/${checked(puuid, PUUID)}`;
      return nullWhenMissing(call(routing, "active_region", path, activeRegionSchema));
    },
    async getLolLeagueEntries(platform, puuid) {
      const path = `/lol/league/v4/entries/by-puuid/${checked(puuid, PUUID)}`;
      return call(platform, "lol_league", path, lolLeagueSchema);
    },
    async getLolMatchIds(routing, puuid, query = {}) {
      const path = matchIdsPath("/lol/match/v5/matches", puuid, query);
      return call(routing, "lol_match_ids", path, matchIdsSchema);
    },
    async getLolMatch(routing, matchId) {
      const path = `/lol/match/v5/matches/${checked(matchId, MATCH_ID)}`;
      const asked = call(routing, "lol_match", path, lolMatchSchema, MATCH_MAX_BYTES);
      return readMatch("lol", matchId, asked);
    },
    async getTftLeagueEntries(platform, puuid) {
      const path = `/tft/league/v1/by-puuid/${checked(puuid, PUUID)}`;
      return call(platform, "tft_league", path, tftLeagueSchema);
    },
    async getTftMatchIds(routing, puuid, query = {}) {
      const path = matchIdsPath("/tft/match/v1/matches", puuid, query);
      return call(routing, "tft_match_ids", path, matchIdsSchema);
    },
    async getTftMatch(routing, matchId) {
      const path = `/tft/match/v1/matches/${checked(matchId, MATCH_ID)}`;
      const asked = call(routing, "tft_match", path, tftMatchSchema, MATCH_MAX_BYTES);
      return readMatch("tft", matchId, asked);
    },
  };
}
