import type { Environment } from "@mytuums-gaming/db";
import { assertLoopbackOrigin } from "@mytuums-gaming/providers";
import * as z from "zod";

const configSchema = z
  .object({
    ENVIRONMENT: z.enum(["development", "test", "preview", "production"]),
    MAINTENANCE_MODE: z.enum(["off", "writes-blocked"]),
    INGEST_MODE: z.enum(["on", "paused"]),
    DATABASE_URL: z.string().min(1),
    RIOT_API_KEY: z.string().min(1),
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
  });

/** The Worker's variables and secrets, before `readConfig` has checked them. */
export type IngestVariables = z.input<typeof configSchema>;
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
