import { readFile } from "node:fs/promises";
import type { StatsEnv } from "../src/env.js";

const DIST = new URL("../dist", import.meta.url);

/** The built files, served as Cloudflare's asset binding serves them. */
const ASSETS: StatsEnv["ASSETS"] = {
  async fetch(input) {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    const file = await readFile(`${DIST.pathname}${pathname}`).catch(() => null);
    return file ? new Response(file) : new Response(null, { status: 404 });
  },
};

export const PRODUCTION: StatsEnv = {
  ASSETS,
  ENVIRONMENT: "production",
  STATS_ORIGIN: "https://stats.mytuums.com",
  ACCESS_MODE: "public",
  PUBLIC_PROFILE_SCOPE: "sample",
  STEAM_LINKING_STATUS: "coming-soon",
  RIOT_LINKING_STATUS: "coming-soon",
  FACEIT_LINKING_STATUS: "coming-soon",
};

export const TEAM = "https://synthetic-team.cloudflareaccess.com";
export const AUDIENCE = "a".repeat(64);
export const PREVIEW: StatsEnv = {
  ASSETS,
  ENVIRONMENT: "preview",
  STATS_ORIGIN: "https://preview-stats.mytuums.com",
  ACCESS_MODE: "access",
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUDIENCE: AUDIENCE,
  PAGE_LIMIT: { limit: () => Promise.resolve({ success: true }) },
  PUBLIC_PROFILE_SCOPE: "opted-in",
  STEAM_LINKING_STATUS: "live",
  RIOT_LINKING_STATUS: "coming-soon",
  FACEIT_LINKING_STATUS: "coming-soon",
};

/** The texts, and the attributes a person or a search engine reads, that join words with a sign. */
export const joinedWords = (page: string) =>
  [
    ...page
      .replace(/<script.*?<\/script>/g, "")
      .matchAll(/>([^<]+)<|(?:content|aria-label)="([^"]+)"/g),
  ]
    .map(([, text, attribute]) => text ?? attribute ?? "")
    .filter((text) => /[\p{L}] ?[|·•–—] ?[\p{L}]| [|·•] /u.test(text));

/** "Skip to content" is filled too, and only keyboard focus shows it. */
export const filledButtons = (page: string) =>
  [...page.matchAll(/<(?:a|button) [^>]*class="[^"]*bg-primary/g)].length - 1;
