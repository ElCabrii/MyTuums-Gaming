import type { Environment } from "@mytuums-gaming/db";
import { assertLoopbackOrigin } from "@mytuums-gaming/providers";
import * as z from "zod";

/** Trimmed, because the same key with a space behind it would pass for another one. */
const riotKey = z.string().trim().min(1);

/** Only for the loopback mock: refused in preview and production, and for any other host. */
const mockUrl = z.string().optional();

const configSchema = z
  .object({
    ENVIRONMENT: z.enum(["development", "test", "preview", "production"]),
    MAINTENANCE_MODE: z.enum(["off", "writes-blocked"]),
    INGEST_MODE: z.enum(["on", "paused"]),
    DATABASE_URL: z.string().min(1),
    /** Riot gives each game a key of its own. */
    RIOT_LOL_API_KEY: riotKey.optional(),
    RIOT_TFT_API_KEY: riotKey.optional(),
    /** One key for both, such as the Development key of preview: used where a game has none. */
    RIOT_API_KEY: riotKey.optional(),
    STEAM_WEB_API_KEY: z.string().min(1),
    /** "live" once Dota 2 may be read and shown. It needs no secret of its own. */
    DOTA2_STATUS: z.enum(["coming-soon", "live"]).default("coming-soon"),
    /** Without both, games keep waiting for their IGDB match and everything else works. */
    IGDB_CLIENT_ID: z.string().optional(),
    IGDB_CLIENT_SECRET: z.string().optional(),
    /** "live" once FACEIT can be linked, as in gaming-api. Until then nothing asks FACEIT anything. */
    FACEIT_LINKING_STATUS: z.enum(["coming-soon", "live"]).default("coming-soon"),
    FACEIT_API_KEY: z.string().trim().min(1).optional(),
    RIOT_API_BASE_URL: mockUrl,
    STEAM_API_BASE_URL: mockUrl,
    IGDB_API_BASE_URL: mockUrl,
    IGDB_TOKEN_URL: mockUrl,
    FACEIT_API_BASE_URL: mockUrl,
  })
  .superRefine((env, context) => {
    if (env.FACEIT_LINKING_STATUS === "live" && !env.FACEIT_API_KEY) {
      context.addIssue({ code: "custom", path: ["FACEIT_API_KEY"] });
    }
    const overrides = {
      RIOT_API_BASE_URL: env.RIOT_API_BASE_URL,
      STEAM_API_BASE_URL: env.STEAM_API_BASE_URL,
      IGDB_API_BASE_URL: env.IGDB_API_BASE_URL,
      IGDB_TOKEN_URL: env.IGDB_TOKEN_URL,
      FACEIT_API_BASE_URL: env.FACEIT_API_BASE_URL,
    };
    for (const [name, url] of Object.entries(overrides)) {
      if (url === undefined) continue;
      try {
        if (!isLocal(env.ENVIRONMENT)) throw new Error("Hosted environments take no override.");
        assertLoopbackOrigin(url);
      } catch {
        context.addIssue({ code: "custom", path: [name] });
      }
    }
  })
  .transform((env, context) => {
    const lol = env.RIOT_LOL_API_KEY ?? env.RIOT_API_KEY;
    const tft = env.RIOT_TFT_API_KEY ?? env.RIOT_API_KEY;
    if (lol && tft) return { ...env, RIOT_LOL_API_KEY: lol, RIOT_TFT_API_KEY: tft };
    if (!lol) context.addIssue({ code: "custom", path: ["RIOT_LOL_API_KEY"] });
    if (!tft) context.addIssue({ code: "custom", path: ["RIOT_TFT_API_KEY"] });
    return z.NEVER;
  });

/** The Worker's variables and secrets, before `readConfig` has checked them. */
export type IngestVariables = z.input<typeof configSchema>;
/** With the key of each game, whichever secret it came from. */
export type IngestConfig = z.output<typeof configSchema>;

export const isLocal = (environment: Environment) =>
  environment === "development" || environment === "test";

/** Names the wrong variables, never their values. */
export class ConfigError extends Error {
  constructor(names: string[]) {
    super(`Missing or invalid: ${names.join(", ")}.`);
    this.name = "ConfigError";
  }
}

export function readConfig(env: IngestVariables): IngestConfig {
  const parsed = configSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw new ConfigError([...new Set(parsed.error.issues.map(({ path }) => String(path[0])))]);
}
