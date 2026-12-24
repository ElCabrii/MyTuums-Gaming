import type { Locale, RankDto } from "@mytuums-gaming/contract";
import { m } from "./paraglide/messages.js";

export const formatDate = (iso: string, locale: Locale, dateStyle: "medium" | "long" = "medium") =>
  new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "fr-FR", {
    dateStyle,
    timeZone: "UTC",
  }).format(new Date(iso));

export const formatNumber = (value: number, locale: Locale, digits = 0) =>
  new Intl.NumberFormat(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);

export const formatPercent = (ratio: number, locale: Locale) =>
  new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(ratio);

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
