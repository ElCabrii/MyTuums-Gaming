import { environmentSchema } from "@mytuums-gaming/contract";
import { assertLoopbackOrigin } from "@mytuums-gaming/providers";
import * as z from "zod";

/** Only for the loopback mock: refused in preview and production, and for any other host. */
const mockUrl = z.string().optional();

const configSchema = z
  .object({
    ENVIRONMENT: environmentSchema,
    MAINTENANCE_MODE: z.enum(["off", "writes-blocked"]),
    INGEST_MODE: z.enum(["on", "paused"]),
    DATABASE_URL: z.string().min(1),
    STEAM_WEB_API_KEY: z.string().min(1),
    /** Without both, games keep waiting for their IGDB match and everything else works. */
    IGDB_CLIENT_ID: z.string().optional(),
    IGDB_CLIENT_SECRET: z.string().optional(),
    STEAM_API_BASE_URL: mockUrl,
    STEAM_OPENID_ENDPOINT: mockUrl,
    IGDB_API_BASE_URL: mockUrl,
    IGDB_TOKEN_URL: mockUrl,
  })
  .superRefine((env, context) => {
    const local = env.ENVIRONMENT === "development" || env.ENVIRONMENT === "test";
    const overrides = {
      STEAM_API_BASE_URL: env.STEAM_API_BASE_URL,
      STEAM_OPENID_ENDPOINT: env.STEAM_OPENID_ENDPOINT,
      IGDB_API_BASE_URL: env.IGDB_API_BASE_URL,
      IGDB_TOKEN_URL: env.IGDB_TOKEN_URL,
    };
    for (const [name, url] of Object.entries(overrides)) {
      if (url === undefined) continue;
      try {
        if (!local) throw new Error("Hosted environments take no override.");
        assertLoopbackOrigin(url);
      } catch {
        context.addIssue({ code: "custom", path: [name] });
      }
    }
  });

/** The Worker's variables and secrets, before `readConfig` has checked them. */
export type GamingEnv = z.input<typeof configSchema>;
export type GamingConfig = z.output<typeof configSchema>;

/** Names the wrong variables, never their values. */
export class ConfigError extends Error {
  constructor(names: string[]) {
    super(`Missing or invalid: ${names.join(", ")}.`);
    this.name = "ConfigError";
  }
}

export function readConfig(env: GamingEnv): GamingConfig {
  const parsed = configSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw new ConfigError([...new Set(parsed.error.issues.map(({ path }) => String(path[0])))]);
}
