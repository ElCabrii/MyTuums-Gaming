import type { Locale, MatchCardDto, RiotGame } from "@mytuums-gaming/contract";
import { m } from "./paraglide/messages.js";

/** Built once per language when the Worker starts: an Intl formatter is slow to build. */
const perLocale = <T>(build: (language: string) => T) => ({
  en: build("en-GB"),
  fr: build("fr-FR"),
});
const dates = (options: Intl.DateTimeFormatOptions) =>
  perLocale((language) => new Intl.DateTimeFormat(language, { ...options, timeZone: "UTC" }));

const DATES = { medium: dates({ dateStyle: "medium" }), long: dates({ dateStyle: "long" }) };
const TIMES = dates({ dateStyle: "medium", timeStyle: "short" });
const DAYS = dates({ day: "numeric", month: "short" });
const PERCENTS = perLocale(
  (language) => new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 0 }),
);
const MINUTES = perLocale(
  (language) => new Intl.NumberFormat(language, { style: "unit", unit: "minute" }),
);

/** Plain text, because Riot does not allow its logos. */
export const GAME_NAMES = {
  lol: "League of Legends",
  tft: "Teamfight Tactics",
} satisfies Record<RiotGame, string>;

export const formatDate = (iso: string, locale: Locale, style: keyof typeof DATES = "medium") =>
  DATES[style][locale].format(new Date(iso));
/** Without the year, for a list of recent days. */
export const formatDay = (iso: string, locale: Locale) => DAYS[locale].format(new Date(iso));
/** A page can wait in a cache, so a moment is never "two hours ago". */
export const formatTime = (iso: string, locale: Locale) =>
  `${TIMES[locale].format(new Date(iso))} UTC`;
export const formatMinutes = (seconds: number, locale: Locale) =>
  MINUTES[locale].format(Math.round(seconds / 60));
export const formatPercent = (ratio: number, locale: Locale) => PERCENTS[locale].format(ratio);

/** From the lowest up. The last three have no division, and share one ladder of points. */
export const TIERS = [
  "IRON",
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
  "MASTER",
  "GRANDMASTER",
  "CHALLENGER",
] as const;
export type Tier = (typeof TIERS)[number];
export const DIVISIONS = ["IV", "III", "II", "I"] as const;
export type Division = (typeof DIVISIONS)[number];

type Message = (inputs: Record<string, never>, options: { locale: Locale }) => string;

const TIER_NAMES = new Map<string, Message>([
  ["IRON", m.tier_iron],
  ["BRONZE", m.tier_bronze],
  ["SILVER", m.tier_silver],
  ["GOLD", m.tier_gold],
  ["PLATINUM", m.tier_platinum],
  ["EMERALD", m.tier_emerald],
  ["DIAMOND", m.tier_diamond],
  ["MASTER", m.tier_master],
  ["GRANDMASTER", m.tier_grandmaster],
  ["CHALLENGER", m.tier_challenger],
  ["UNRANKED", m.tier_unranked],
]);
const WITH_DIVISIONS: readonly string[] = TIERS.slice(0, TIERS.indexOf("MASTER"));

/** Riot says "I" for the tiers that have no division. A tier we do not know keeps Riot's word. */
export function formatTier(tier: string, division: string | null, locale: Locale) {
  const name = TIER_NAMES.get(tier)?.({}, { locale }) ?? tier;
  return division && WITH_DIVISIONS.includes(tier) ? `${name} ${division}` : name;
}

/** Riot counts as wins the first places in TFT, and as losses all the others. */
export function formatRecord(
  { wins, losses }: { wins: number; losses: number },
  game: RiotGame,
  locale: Locale,
): string | null {
  const o = { locale };
  if (wins + losses === 0) return null;
  if (game === "lol")
    return m.sample_win_rate({ rate: formatPercent(wins / (wins + losses), locale) }, o);
  if (wins === 0) return null;
  return wins === 1 ? m.profile_first_place({}, o) : m.sample_first_places({ count: wins }, o);
}

/** The queue that a rank of the game is about, before any other. */
export const MAIN_QUEUE = {
  lol: "RANKED_SOLO_5x5",
  tft: "RANKED_TFT",
} satisfies Record<RiotGame, string>;

/** A rank names its queue in words, and a match by its number in Riot's queues.json. */
const QUEUE_NAMES = new Map<string, Message>(
  (
    [
      [["RANKED_SOLO_5x5", "420"], m.queue_solo],
      [["RANKED_FLEX_SR", "440"], m.queue_flex],
      [["400"], m.queue_draft],
      [["430"], m.queue_blind],
      [["480"], () => "Swiftplay"],
      [["490"], m.queue_quickplay],
      [["450"], () => "ARAM"],
      [["2400"], m.queue_aram_mayhem],
      [["700"], () => "Clash"],
      [["720"], () => "ARAM Clash"],
      [["870", "880", "890"], m.queue_bots],
      [["900"], () => "ARURF"],
      [["1900"], () => "URF"],
      [["1700", "1710"], m.queue_arena],
      [["RANKED_TFT", "1100"], m.queue_tft_ranked],
      [["1090"], m.queue_tft_normal],
      [["1130"], () => "Hyper Roll"],
      [["RANKED_TFT_DOUBLE_UP", "1160"], () => "Double Up"],
    ] satisfies [string[], Message][]
  ).flatMap(([queues, name]) => queues.map((queue) => [queue, name] as const)),
);
/** Riot opens event queues all year, so an unknown one is expected. */
export const formatQueue = (queue: string, locale: Locale) =>
  (QUEUE_NAMES.get(queue) ?? m.queue_other)({}, { locale });

/** The champions whose Riot ID is not their name with the spaces taken out. */
const UNIT_NAMES = new Map([
  ["Belveth", "Bel'Veth"],
  ["Chogath", "Cho'Gath"],
  ["DrMundo", "Dr. Mundo"],
  ["FiddleSticks", "Fiddlesticks"],
  ["Kaisa", "Kai'Sa"],
  ["Khazix", "Kha'Zix"],
  ["KogMaw", "Kog'Maw"],
  ["KSante", "K'Sante"],
  ["Leblanc", "LeBlanc"],
  ["MonkeyKing", "Wukong"],
  ["Nunu", "Nunu & Willump"],
  ["RekSai", "Rek'Sai"],
  ["Renata", "Renata Glasc"],
  ["Velkoz", "Vel'Koz"],
]);
/** The name of a champion or a trait, or one made from its ID, such as "AurelionSol", "TFT19_Bruiser" or "DA_Mosher19". */
export function formatName({ id, name }: { id: string; name: string }) {
  if (name && name !== id) return name;
  const word = id.replace(/^(?:TFT\d*|DA)_|\d+$/g, "");
  return UNIT_NAMES.get(id) ?? word.replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " ");
}

/** Highest first. Tier 0 is a trait that was on the board without taking effect. */
export const activeTraits = ({ traits }: Pick<MatchCardDto, "traits">) =>
  traits.filter(({ tier }) => tier > 0).sort((a, b) => b.tier - a.tier);
