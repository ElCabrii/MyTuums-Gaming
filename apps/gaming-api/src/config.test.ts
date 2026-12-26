import { expect, test } from "vitest";
import { readConfig, riotSignInOf, type GamingVariables } from "./config.js";

const env: GamingVariables = {
  ENVIRONMENT: "production",
  MAINTENANCE_MODE: "off",
  INGEST_MODE: "on",
  DATABASE_URL: "postgres://secret-login",
  STEAM_WEB_API_KEY: "secret-key",
};

const riot: Partial<GamingVariables> = {
  RIOT_LINKING_STATUS: "live",
  RSO_CLIENT_ID: "client",
  RSO_PRIVATE_KEY: "secret-pem",
  PRIVACY_HMAC_KEY: "secret-hmac-key-of-32-characters",
  STATS_ORIGIN: "https://stats.mytuums.com",
};

test("the IGDB credentials are optional, and Riot's sign-in is closed unless it is opened", () => {
  expect(readConfig(env)).toEqual({ ...env, RIOT_LINKING_STATUS: "coming-soon" });
  expect(riotSignInOf(readConfig({ ...env, ...riot, RIOT_LINKING_STATUS: undefined }))).toBeNull();
  expect(riotSignInOf(readConfig({ ...env, ...riot }))).toMatchObject({ clientId: "client" });
});

test.each<[string, Partial<GamingVariables>]>([
  ["STEAM_OPENID_ENDPOINT", { STEAM_OPENID_ENDPOINT: "http://127.0.0.1:3019/openid/login" }],
  ["STEAM_API_BASE_URL", { ENVIRONMENT: "preview", STEAM_API_BASE_URL: "http://127.0.0.1:3019" }],
  ["IGDB_TOKEN_URL", { ENVIRONMENT: "test", IGDB_TOKEN_URL: "https://evil.example/token" }],
  ["RIOT_TOKEN_URL", { RIOT_TOKEN_URL: "http://127.0.0.1:3019/token" }],
  ["DATABASE_URL", { DATABASE_URL: "" }],
  ["RSO_PRIVATE_KEY", { ...riot, RSO_PRIVATE_KEY: undefined }],
  ["PRIVACY_HMAC_KEY", { ...riot, PRIVACY_HMAC_KEY: "short" }],
  ["STATS_ORIGIN", { ...riot, STATS_ORIGIN: "https://stats.mytuums.com/" }],
])("%s is refused, by name only", (name, change) => {
  expect(() => readConfig({ ...env, ...change })).toThrow(
    expect.objectContaining({ message: `Missing or invalid: ${name}.` }),
  );
});
