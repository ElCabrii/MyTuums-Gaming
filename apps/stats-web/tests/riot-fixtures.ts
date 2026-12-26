import {
  matchPageDtoSchema,
  profilePageDtoSchema,
  type MatchCardDto,
  type MatchPageDto,
  type ProfilePageDto,
  type RankDto,
} from "@mytuums-gaming/contract";

// Invented answers of `loadProfilePage` and `loadMatchPage`, parsed as stats-web will parse them.

const DAY_MS = 86_400_000;
export const NOW = new Date("2026-12-26T14:30:00.000Z");
/** Written from right to left. */
export const PLAYER = { region: "euw", gameName: "لاعب تجريبي", tagLine: "TEST1" } as const;

export const lolMatch = (change: Partial<MatchCardDto> = {}): MatchCardDto => ({
  v: 1,
  matchId: "EUW1_1000000001",
  game: "lol",
  queue: "420",
  patch: "26.24",
  startedAt: "2026-12-24T20:15:00.000Z",
  durationSeconds: 1812,
  result: "win",
  placement: null,
  unit: { id: "AurelionSol", name: "AurelionSol", iconKey: null },
  stats: { kills: 11, deaths: 4, assists: 18, cs: 267 },
  traits: [],
  ...change,
});

export const tftMatch = (change: Partial<MatchCardDto> = {}): MatchCardDto => ({
  ...lolMatch(),
  matchId: "EUW1_2000000001",
  game: "tft",
  queue: "1100",
  durationSeconds: 2240,
  result: null,
  placement: 1,
  unit: null,
  stats: null,
  traits: [
    { id: "TFT19_Sniper", name: "TFT19_Sniper", tier: 0 },
    { id: "TFT19_Bruiser", name: "TFT19_Bruiser", tier: 1 },
    { id: "TFT19_DragonGuard", name: "TFT19_DragonGuard", tier: 3 },
    { id: "TFT19_Mage", name: "Sorcerer", tier: 2 },
    { id: "TFT19_Bastion", name: "TFT19_Bastion", tier: 1 },
  ],
  ...change,
});

export const rank = (change: Partial<RankDto> = {}): RankDto => ({
  game: "lol",
  region: "euw",
  queue: "RANKED_SOLO_5x5",
  tier: "GRANDMASTER",
  division: null,
  leaguePoints: 642,
  wins: 87,
  losses: 74,
  capturedAt: "2026-12-26T12:00:00.000Z",
  ...change,
});

/** One rank a day up to the current one, from Diamond II, as `rank_snapshot` keeps them. */
const climb = (current: RankDto, days: number) =>
  Array.from({ length: days }, (_, index) => {
    const ago = days - 1 - index;
    const points = current.leaguePoints - ago * 12;
    const point = { ...current, capturedAt: new Date(NOW.getTime() - ago * DAY_MS).toISOString() };
    if (points >= 500) return { ...point, leaguePoints: points };
    if (points >= 0) return { ...point, tier: "MASTER", leaguePoints: points };
    const division = points >= -100 ? "I" : "II";
    return { ...point, tier: "DIAMOND", division, leaguePoints: ((points % 100) + 100) % 100 };
  });

const lolRank = rank();
const tftRank = rank({
  game: "tft",
  queue: "RANKED_TFT",
  tier: "CHALLENGER",
  leaguePoints: 1243,
  wins: 1,
  losses: 95,
});
const synced = {
  status: "ok",
  lastSyncedAt: "2026-12-26T12:00:00.000Z",
  nextRefreshAt: null,
} as const;

export const lolProfile = (change: Partial<ProfilePageDto> = {}) =>
  profilePageDtoSchema.parse({
    ...PLAYER,
    game: "lol",
    ranks: [
      rank({ queue: "RANKED_FLEX_SR", tier: "GOLD", division: "II", leaguePoints: 45 }),
      lolRank,
    ],
    rankHistory: climb(lolRank, 70),
    recentMatches: [
      lolMatch(),
      lolMatch({ matchId: "EUW1_1000000002", queue: "450", result: "loss" }),
      lolMatch({ matchId: "EUW1_1000000003", queue: "440", result: "remake" }),
      lolMatch({
        matchId: "EUW1_1000000004",
        queue: "1700",
        unit: { id: "MonkeyKing", name: "MonkeyKing", iconKey: null },
      }),
      lolMatch({ matchId: "EUW1_1000000005", queue: "99999", startedAt: "2025-12-27T09:00:00Z" }),
    ],
    nextCursor: "b2xkZXI",
    sync: synced,
    ...change,
  });

export const tftProfile = (change: Partial<ProfilePageDto> = {}) =>
  profilePageDtoSchema.parse({
    ...PLAYER,
    game: "tft",
    ranks: [tftRank],
    rankHistory: climb(tftRank, 30),
    recentMatches: [
      tftMatch(),
      tftMatch({ matchId: "EUW1_2000000002", queue: "1160", placement: 6 }),
      tftMatch({ matchId: "EUW1_2000000003", queue: "1090", placement: 4, traits: [] }),
    ],
    nextCursor: null,
    sync: synced,
    ...change,
  });

export const matchPage = (match: MatchCardDto): MatchPageDto =>
  matchPageDtoSchema.parse({ ...PLAYER, game: match.game, match });
