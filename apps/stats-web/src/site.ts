import type { Environment, Locale } from "@mytuums-gaming/contract";

export const SITE_NAME = "MyTuums Gaming Stats";
export const MYTUUMS_ORIGIN = "https://mytuums.com";
export const MYTUUMS_REGISTER = `${MYTUUMS_ORIGIN}/register`;
/** Its first tab has the gaming accounts. */
export const MYTUUMS_SETTINGS = `${MYTUUMS_ORIGIN}/settings/account`;
export const CONTACT_EMAIL = "contact@mytuums.com";
export const LEGAL_UPDATED = "2026-12-27T00:00:00.000Z";

/**
 * Riot's required notice, word for word from developer.riotgames.com/policies/general
 * (read 2026-12-24). It stays in English on French pages.
 */
export const RIOT_DISCLAIMER = `${SITE_NAME} isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.`;

/** What every page needs to render itself. The locale comes from the URL alone. */
export type PageContext = {
  locale: Locale;
  origin: string;
  environment: Environment;
  /** Whether MyTuums lets people link Steam yet. No page may claim it before. */
  isSteamLive: boolean;
  /** The same for Riot's sign-in, for links and opt-outs. */
  isRiotLive: boolean;
  /** The same for FACEIT's. */
  isFaceitLive: boolean;
};

/** Which accounts can be linked, for the texts that name them. Steam opens before the others. */
export function openSources({ isSteamLive, isRiotLive, isFaceitLive }: PageContext) {
  if (isRiotLive && isFaceitLive) return "all";
  if (isRiotLive) return "riot";
  if (isFaceitLive) return "faceit";
  return isSteamLive ? "steam" : "none";
}

/** English paths; `localizePath` adds `/fr`. */
export const PATHS = {
  home: "/",
  sampleLol: "/sample/lol/euw/exampleplayer-sample",
  sampleTft: "/sample/tft/euw/exampleplayer-sample",
  privacy: "/legal/privacy",
  terms: "/legal/terms",
  optOut: "/opt-out",
} as const;

/** What the sitemap lists. A sample is "noindex", so it must never be here. */
export const INDEXED_PATHS = [PATHS.home, PATHS.privacy, PATHS.terms, PATHS.optOut];
