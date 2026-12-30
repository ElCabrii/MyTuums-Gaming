import {
  cs2MatchPageDtoSchema,
  cs2ProfilePageDtoSchema,
  type Cs2MatchCardDto,
  type Cs2ProfilePageDto,
} from "@mytuums-gaming/contract";
import { NOW } from "./riot-fixtures.js";

// Invented answers of `loadCs2ProfilePage` and `loadCs2MatchPage`, parsed as stats-web will parse them.

const DAY_MS = 86_400_000;
export const NICKNAME = "Mock-Player_1";

export const cs2Match = (change: Partial<Cs2MatchCardDto> = {}): Cs2MatchCardDto => ({
  v: 1,
  matchId: "1-synthetic-room",
  roomId: "1-synthetic-room",
  map: "de_mirage",
  finishedAt: "2026-12-24T20:15:00.000Z",
  result: "win",
  roundsWon: 13,
  roundsLost: 7,
  kills: 21,
  deaths: 15,
  assists: 4,
  headshotPercent: 48,
  mvps: 3,
  adr: 88.4,
  ...change,
});

/** One point a day, up to the Elo of today. */
export const eloHistory = (days: number, elo = 1688) =>
  Array.from({ length: days }, (_, index) => {
    const ago = days - 1 - index;
    return {
      elo: elo - ago * 3 + Math.round(40 * Math.sin(ago / 4)),
      level: 8,
      capturedAt: new Date(NOW.getTime() - ago * DAY_MS).toISOString(),
    };
  });

export const cs2Profile = (change: Partial<Cs2ProfilePageDto> = {}) =>
  cs2ProfilePageDtoSchema.parse({
    nickname: NICKNAME,
    account: {
      level: 8,
      elo: 1688,
      region: "EU",
      lifetime: { matches: 394, winRatePercent: 52, headshotPercent: 47, kdRatio: 1.34 },
    },
    eloHistory: eloHistory(90),
    recentMatches: [
      cs2Match(),
      cs2Match({ matchId: "1-synthetic-room.2", map: "de_dust2", result: "loss", roundsWon: 5 }),
      cs2Match({ matchId: "1-another-room", map: "cs_office", result: "draw", adr: null }),
    ],
    nextCursor: "b2xkZXI",
    sync: { status: "ok", lastSyncedAt: "2026-12-26T12:00:00.000Z", nextRefreshAt: null },
    ...change,
  });

export const cs2MatchPage = (match: Cs2MatchCardDto) =>
  cs2MatchPageDtoSchema.parse({ nickname: NICKNAME, match });
