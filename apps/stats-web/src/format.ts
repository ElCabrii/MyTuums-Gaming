import type { Locale, MatchCardDto, RiotGame } from "@mytuums-gaming/contract";
import { m } from "./paraglide/messages.js";
import { riotName } from "./riot-names.js";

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
const DECIMALS = perLocale(
  (language) => new Intl.NumberFormat(language, { maximumFractionDigits: 2 }),
);
const PLURALS = perLocale((language) => new Intl.PluralRules(language));

/** Plain text, because Riot does not allow its logos. */
export const GAME_NAMES = {
  lol: "League of Legends",
  tft: "Teamfight Tactics",
} satisfies Record<RiotGame, string>;

export const CS2_NAME = "Counter-Strike 2";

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
/** Such as an average: "1.34", and "1,34" in French. */
export const formatDecimal = (value: number, locale: Locale) => DECIMALS[locale].format(value);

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

const KDA = [
  ["kills", m.match_kill, m.match_kills],
  ["deaths", m.match_death, m.match_deaths],
  ["assists", m.match_assist, m.match_assists],
] as const;

/** In words, for a screen reader. French has "0 mort" where English has "0 deaths". */
export const formatKda = (stats: Record<"kills" | "deaths" | "assists", number>, locale: Locale) =>
  KDA.map(([stat, one, other]) => {
    const count = stats[stat];
    return (PLURALS[locale].select(count) === "one" ? one : other)({ count }, { locale });
  }).join(", ");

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
      [["1700", "1710", "1750"], m.queue_arena],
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

/** The name of a champion or a trait. Gaming can send the ID in its place. */
export const formatName = ({ id, name }: { id: string; name: string }, locale: Locale) =>
  name && name !== id ? name : riotName(id, locale);

/** Highest first. Tier 0 is a trait that was on the board without taking effect. */
export const activeTraits = ({ traits }: Pick<MatchCardDto, "traits">) =>
  traits.filter(({ tier }) => tier > 0).sort((a, b) => b.tier - a.tier);

/** "de_mirage" is Mirage. FACEIT can add a map at any time, so its name is made from the ID. */
export function formatMap(id: string) {
  // A map of the workshop has its folder in front.
  const name = id
    .replace(/^.*\//, "")
    .replace(/^(?:de|cs|ar)_/, "")
    .replaceAll("_", " ");
  if (name === "dust2") return "Dust II";
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : id;
}
