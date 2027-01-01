import { environmentSchema } from "@mytuums-gaming/contract";
import type { RiotSyncMessage } from "@mytuums-gaming/gaming-ingest/messages";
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
    /** "live" once Dota 2 may be read and shown. It needs no secret of its own. */
    DOTA2_STATUS: z.enum(["coming-soon", "live"]).default("coming-soon"),
    /** "live" once Riot has approved its sign-in. It then needs the four below. */
    RIOT_LINKING_STATUS: z.enum(["coming-soon", "live"]).default("coming-soon"),
    RSO_CLIENT_ID: z.string().min(1).optional(),
    RSO_PRIVATE_KEY: z.string().min(1).optional(),
    /** Signs the opt-outs. Never change it: what the old one signed would no longer be found. */
    PRIVACY_HMAC_KEY: z.string().min(32).optional(),
    /** "live" once FACEIT has given us its clients. It needs what Riot's does, but its own clients. */
    FACEIT_LINKING_STATUS: z.enum(["coming-soon", "live"]).default("coming-soon"),
    FACEIT_CLIENT_ID: z.string().min(1).optional(),
    FACEIT_CLIENT_SECRET: z.string().min(1).optional(),
    /** A client of FACEIT has one return address, so opting out has a client of its own. */
    FACEIT_OPT_OUT_CLIENT_ID: z.string().min(1).optional(),
    FACEIT_OPT_OUT_CLIENT_SECRET: z.string().min(1).optional(),
    /** Where Riot and FACEIT send people back after an opt-out. */
    STATS_ORIGIN: z
      .url({ protocol: /^https?$/ })
      .refine((url) => new URL(url).origin === url)
      .optional(),
    STEAM_API_BASE_URL: mockUrl,
    STEAM_OPENID_ENDPOINT: mockUrl,
    RIOT_AUTHORIZE_URL: mockUrl,
    RIOT_TOKEN_URL: mockUrl,
    RIOT_ACCOUNT_BASE_URL: mockUrl,
    FACEIT_AUTHORIZE_URL: mockUrl,
    FACEIT_TOKEN_URL: mockUrl,
    FACEIT_USERINFO_URL: mockUrl,
  })
  .superRefine((env, context) => {
    const { RIOT_LINKING_STATUS, FACEIT_LINKING_STATUS, PRIVACY_HMAC_KEY, STATS_ORIGIN } = env;
    const { RSO_CLIENT_ID, RSO_PRIVATE_KEY, FACEIT_CLIENT_ID, FACEIT_CLIENT_SECRET } = env;
    const { FACEIT_OPT_OUT_CLIENT_ID, FACEIT_OPT_OUT_CLIENT_SECRET } = env;
    const riot = { RSO_CLIENT_ID, RSO_PRIVATE_KEY, PRIVACY_HMAC_KEY, STATS_ORIGIN };
    const faceit = {
      FACEIT_CLIENT_ID,
      FACEIT_CLIENT_SECRET,
      FACEIT_OPT_OUT_CLIENT_ID,
      FACEIT_OPT_OUT_CLIENT_SECRET,
      PRIVACY_HMAC_KEY,
      STATS_ORIGIN,
    };
    const needed = {
      ...(RIOT_LINKING_STATUS === "live" && riot),
      ...(FACEIT_LINKING_STATUS === "live" && faceit),
    };
    for (const [name, value] of Object.entries(needed)) {
      if (!value) context.addIssue({ code: "custom", path: [name] });
    }
    const local = env.ENVIRONMENT === "development" || env.ENVIRONMENT === "test";
    const overrides = {
      STEAM_API_BASE_URL: env.STEAM_API_BASE_URL,
      STEAM_OPENID_ENDPOINT: env.STEAM_OPENID_ENDPOINT,
      RIOT_AUTHORIZE_URL: env.RIOT_AUTHORIZE_URL,
      RIOT_TOKEN_URL: env.RIOT_TOKEN_URL,
      RIOT_ACCOUNT_BASE_URL: env.RIOT_ACCOUNT_BASE_URL,
      FACEIT_AUTHORIZE_URL: env.FACEIT_AUTHORIZE_URL,
      FACEIT_TOKEN_URL: env.FACEIT_TOKEN_URL,
      FACEIT_USERINFO_URL: env.FACEIT_USERINFO_URL,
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
export type GamingVariables = z.input<typeof configSchema>;
export type GamingConfig = z.output<typeof configSchema>;

/** What this Worker is bound to, as far as it is used, so that a test can stand in for it. */
export interface GamingBindings {
  /** gaming-ingest reads it. `account_sync` is the truth, so a lost message only costs time. */
  INTERACTIVE_QUEUE: {
    sendBatch(messages: { body: RiotSyncMessage }[]): Promise<object | void>;
  };
  /** The journal of opt-outs. The bucket itself deletes what is older than 90 days. */
  STATE_BUCKET: {
    put(key: string, value: string): Promise<object | null>;
    list(options: {
      prefix: string;
      cursor?: string;
    }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
    delete(keys: string[]): Promise<void>;
  };
}
export type GamingEnv = GamingVariables & GamingBindings;

/** Names the wrong variables, never their values. */
export class ConfigError extends Error {
  constructor(names: string[]) {
    super(`Missing or invalid: ${names.join(", ")}.`);
    this.name = "ConfigError";
  }
}

export function readConfig(env: GamingVariables): GamingConfig {
  const parsed = configSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw new ConfigError([...new Set(parsed.error.issues.map(({ path }) => String(path[0])))]);
}

/** What Riot's sign-in needs, or null while it is closed. */
export function riotSignInOf(config: GamingConfig) {
  const { RSO_CLIENT_ID, RSO_PRIVATE_KEY, PRIVACY_HMAC_KEY, STATS_ORIGIN } = config;
  if (config.RIOT_LINKING_STATUS !== "live") return null;
  // `readConfig` has refused a live one without them.
  if (!RSO_CLIENT_ID || !RSO_PRIVATE_KEY || !PRIVACY_HMAC_KEY || !STATS_ORIGIN) return null;
  return {
    clientId: RSO_CLIENT_ID,
    privateKey: RSO_PRIVATE_KEY,
    privacyKey: PRIVACY_HMAC_KEY,
    statsOrigin: STATS_ORIGIN,
  };
}

/** What FACEIT's sign-in needs, for a link or for an opt-out, or null while it is closed. */
export function faceitSignInOf(config: GamingConfig, use: "link" | "opt-out") {
  const isLink = use === "link";
  const clientId = isLink ? config.FACEIT_CLIENT_ID : config.FACEIT_OPT_OUT_CLIENT_ID;
  const clientSecret = isLink ? config.FACEIT_CLIENT_SECRET : config.FACEIT_OPT_OUT_CLIENT_SECRET;
  const { PRIVACY_HMAC_KEY: privacyKey, STATS_ORIGIN: statsOrigin } = config;
  if (config.FACEIT_LINKING_STATUS !== "live") return null;
  // `readConfig` has refused a live one without them.
  if (!clientId || !clientSecret || !privacyKey || !statsOrigin) return null;
  return { clientId, clientSecret, privacyKey, statsOrigin };
}
