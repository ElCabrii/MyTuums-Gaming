import type { Environment } from "@mytuums-gaming/db";
import { assertLoopbackOrigin } from "@mytuums-gaming/providers";
import * as z from "zod";

/** Trimmed, because the same key with a space behind it would pass for another one. */
const riotKey = z.string().trim().min(1);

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
    /** Only for the loopback mock: refused in preview and production, and for any other host. */
    RIOT_API_BASE_URL: z.string().optional(),
  })
  .superRefine((env, context) => {
    if (env.RIOT_API_BASE_URL === undefined) return;
    try {
      if (!isLocal(env.ENVIRONMENT)) throw new Error("Hosted environments take no override.");
      assertLoopbackOrigin(env.RIOT_API_BASE_URL);
    } catch {
      context.addIssue({ code: "custom", path: ["RIOT_API_BASE_URL"] });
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
