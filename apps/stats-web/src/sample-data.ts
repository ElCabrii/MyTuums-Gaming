import type { MatchCardDto, RiotGame } from "@mytuums-gaming/contract";
import type { Division, Tier } from "./format.js";

/** Invented from start to end: no provider was called and no player is described. */
export type RankPoint = {
  capturedAt: string;
  tier: Tier;
  division: Division;
  leaguePoints: number;
};
export type SampleProfile = {
  game: RiotGame;
  gameName: string;
  tagLine: string;
  rank: RankPoint & { wins: number; losses: number };
  history: RankPoint[];
  matches: MatchCardDto[];
};

type Position = [Tier, Division, number];

const WEEK_MS = 7 * 86_400_000;
const LAST_SNAPSHOT = Date.UTC(2026, 11, 21, 18);

/** The snapshot taken this many weeks before the last one. */
const snapshot = ([tier, division, leaguePoints]: Position, weeksBefore: number): RankPoint => ({
  capturedAt: new Date(LAST_SNAPSHOT - weeksBefore * WEEK_MS).toISOString(),
  tier,
  division,
  leaguePoints,
});

const lolMatch = (
  day: number,
  result: "win" | "loss",
  champion: string,
  [kills, deaths, assists, cs]: [number, number, number, number],
  durationSeconds: number,
): MatchCardDto => ({
  v: 1,
  matchId: `SAMPLE_LOL_${day}`,
  game: "lol",
  queue: "RANKED_SOLO_5x5",
  patch: "26.24",
  startedAt: new Date(Date.UTC(2026, 11, day, 20)).toISOString(),
  durationSeconds,
  result,
  placement: null,
  unit: { id: champion, name: champion, iconKey: null },
  stats: { kills, deaths, assists, cs },
  traits: [],
});

const tftMatch = (
  day: number,
  placement: number,
  traits: [string, number][],
  durationSeconds: number,
): MatchCardDto => ({
  v: 1,
  matchId: `SAMPLE_TFT_${day}`,
  game: "tft",
  queue: "RANKED_TFT",
  patch: "26.24",
  startedAt: new Date(Date.UTC(2026, 11, day, 21)).toISOString(),
  durationSeconds,
  result: null,
  placement,
  unit: null,
  stats: null,
  traits: traits.map(([name, tier]) => ({ id: name, name, tier })),
});

function sample(
  game: RiotGame,
  [wins, losses]: [number, number],
  current: Position,
  earlier: Position[],
  matches: MatchCardDto[],
): SampleProfile {
  const rank = snapshot(current, 0);
  return {
    game,
    // No player can have this Riot ID: a tag line has 3 to 5 characters.
    gameName: "ExamplePlayer",
    tagLine: "SAMPLE",
    rank: { ...rank, wins, losses },
    history: [
      ...earlier.map((position, index) => snapshot(position, earlier.length - index)),
      rank,
    ],
    matches,
  };
}

export const SAMPLES = {
  lol: sample(
    "lol",
    [87, 74],
    ["EMERALD", "II", 64],
    [
      ["PLATINUM", "III", 22],
      ["PLATINUM", "III", 71],
      ["PLATINUM", "II", 38],
      ["PLATINUM", "II", 12],
      ["PLATINUM", "I", 45],
      ["PLATINUM", "I", 88],
      ["EMERALD", "IV", 19],
      ["EMERALD", "IV", 63],
      ["EMERALD", "III", 40],
      ["EMERALD", "IV", 91],
      ["EMERALD", "III", 57],
    ],
    [
      lolMatch(21, "win", "Heimerdinger", [19, 13, 21, 214], 1812),
      lolMatch(20, "win", "Orianna", [6, 2, 14, 251], 2034),
      lolMatch(19, "loss", "Ahri", [4, 7, 6, 188], 1745),
      lolMatch(18, "win", "Viktor", [11, 4, 8, 267], 2190),
      lolMatch(17, "loss", "Syndra", [5, 6, 3, 203], 1620),
      lolMatch(16, "win", "Orianna", [3, 1, 17, 239], 1958),
      lolMatch(15, "loss", "Azir", [2, 5, 7, 231], 1884),
      lolMatch(13, "win", "Ahri", [9, 3, 11, 226], 1902),
      lolMatch(12, "loss", "Viktor", [6, 8, 5, 219], 2011),
      lolMatch(11, "win", "Syndra", [8, 2, 9, 244], 1693),
    ],
  ),
  tft: sample(
    "tft",
    [18, 78],
    ["DIAMOND", "IV", 31],
    [
      ["EMERALD", "III", 15],
      ["EMERALD", "III", 82],
      ["EMERALD", "II", 34],
      ["EMERALD", "II", 77],
      ["EMERALD", "I", 20],
      ["EMERALD", "II", 90],
      ["EMERALD", "I", 66],
    ],
    [
      tftMatch(
        21,
        1,
        [
          ["Bruiser", 3],
          ["Sorcerer", 2],
        ],
        2240,
      ),
      tftMatch(
        20,
        4,
        [
          ["Sniper", 2],
          ["Bastion", 2],
        ],
        2010,
      ),
      tftMatch(
        19,
        3,
        [
          ["Sorcerer", 3],
          ["Bastion", 1],
        ],
        2105,
      ),
      tftMatch(
        18,
        6,
        [
          ["Bruiser", 1],
          ["Sniper", 2],
        ],
        1730,
      ),
      tftMatch(
        17,
        2,
        [
          ["Bastion", 3],
          ["Sorcerer", 2],
        ],
        2198,
      ),
      tftMatch(
        16,
        7,
        [
          ["Sniper", 1],
          ["Bruiser", 1],
        ],
        1584,
      ),
      tftMatch(
        15,
        3,
        [
          ["Sorcerer", 2],
          ["Sniper", 2],
        ],
        2087,
      ),
      tftMatch(
        13,
        5,
        [
          ["Bastion", 2],
          ["Bruiser", 1],
        ],
        1842,
      ),
      tftMatch(
        12,
        2,
        [
          ["Sorcerer", 3],
          ["Bruiser", 2],
        ],
        2176,
      ),
      tftMatch(
        11,
        4,
        [
          ["Sniper", 3],
          ["Bastion", 1],
        ],
        1995,
      ),
    ],
  ),
} satisfies Record<RiotGame, SampleProfile>;
