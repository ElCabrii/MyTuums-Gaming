import type { Locale, RankDto } from "@mytuums-gaming/contract";
import { m } from "./paraglide/messages.js";

/** Built once per language when the Worker starts: an Intl formatter is slow to build. */
const perLocale = <T>(build: (language: string) => T) => ({
  en: build("en-GB"),
  fr: build("fr-FR"),
});
const dates = (dateStyle: "medium" | "long") =>
  perLocale((language) => new Intl.DateTimeFormat(language, { dateStyle, timeZone: "UTC" }));

const DATES = { medium: dates("medium"), long: dates("long") };
const RATIOS = perLocale(
  (language) =>
    new Intl.NumberFormat(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
);
const PERCENTS = perLocale(
  (language) => new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 0 }),
);

export const formatDate = (iso: string, locale: Locale, style: keyof typeof DATES = "medium") =>
  DATES[style][locale].format(new Date(iso));
/** With one decimal. */
export const formatRatio = (value: number, locale: Locale) => RATIOS[locale].format(value);
export const formatPercent = (ratio: number, locale: Locale) => PERCENTS[locale].format(ratio);

export const formatDuration = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/**
 * shortcut: the tiers and queues of the samples only; add the others, and Master and
 * above, which have no division, with the first real profile in Phase 1B.
 */
export const TIERS = ["PLATINUM", "EMERALD", "DIAMOND"] as const;
export type Tier = (typeof TIERS)[number];
export const DIVISIONS = ["IV", "III", "II", "I"] as const;
export type Division = (typeof DIVISIONS)[number];

const TIER_NAMES = {
  PLATINUM: m.tier_platinum,
  EMERALD: m.tier_emerald,
  DIAMOND: m.tier_diamond,
};
export const formatTier = (tier: Tier, division: Division, locale: Locale) =>
  `${TIER_NAMES[tier]({}, { locale })} ${division}`;

const QUEUE_NAMES = { lol: m.queue_lol_ranked, tft: m.queue_tft_ranked };
export const formatQueue = (game: RankDto["game"], locale: Locale) =>
  QUEUE_NAMES[game]({}, { locale });
