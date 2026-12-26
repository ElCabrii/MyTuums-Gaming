import type { Locale } from "@mytuums-gaming/contract";
import { m } from "./paraglide/messages.js";

/** Built once per language when the Worker starts: an Intl formatter is slow to build. */
const perLocale = <T>(build: (language: string) => T) => ({
  en: build("en-GB"),
  fr: build("fr-FR"),
});
const dates = (options: Intl.DateTimeFormatOptions) =>
  perLocale((language) => new Intl.DateTimeFormat(language, { ...options, timeZone: "UTC" }));

const DATES = { medium: dates({ dateStyle: "medium" }), long: dates({ dateStyle: "long" }) };
const DAYS = dates({ day: "numeric", month: "short" });
const PERCENTS = perLocale(
  (language) => new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 0 }),
);

export const formatDate = (iso: string, locale: Locale, style: keyof typeof DATES = "medium") =>
  DATES[style][locale].format(new Date(iso));
/** Without the year, for a list of recent days. */
export const formatDay = (iso: string, locale: Locale) => DAYS[locale].format(new Date(iso));
export const formatPercent = (ratio: number, locale: Locale) => PERCENTS[locale].format(ratio);

/**
 * shortcut: the tiers of the samples only; add the others, and Master and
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
