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
  PUBLIC_PROFILE_SCOPE: "opted-in",
  STEAM_LINKING_STATUS: "live",
};
