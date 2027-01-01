import { expect, test } from "vitest";
import { faceitSignInOf, readConfig, riotSignInOf, type GamingVariables } from "./config.js";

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

const faceit: Partial<GamingVariables> = {
  FACEIT_LINKING_STATUS: "live",
  FACEIT_CLIENT_ID: "link-client",
  FACEIT_CLIENT_SECRET: "secret-of-link",
  FACEIT_OPT_OUT_CLIENT_ID: "opt-out-client",
  FACEIT_OPT_OUT_CLIENT_SECRET: "secret-of-opt-out",
  PRIVACY_HMAC_KEY: "secret-hmac-key-of-32-characters",
  STATS_ORIGIN: "https://stats.mytuums.com",
};

test("Riot, FACEIT and Dota 2 are closed unless they are opened", () => {
  expect(readConfig(env)).toEqual({
    ...env,
    RIOT_LINKING_STATUS: "coming-soon",
    FACEIT_LINKING_STATUS: "coming-soon",
    DOTA2_STATUS: "coming-soon",
  });
  expect(riotSignInOf(readConfig({ ...env, ...riot, RIOT_LINKING_STATUS: undefined }))).toBeNull();
  expect(riotSignInOf(readConfig({ ...env, ...riot }))).toMatchObject({ clientId: "client" });
});

test("FACEIT's sign-in opens on its own, with one client for links and one for opt-outs", () => {
  const live = readConfig({ ...env, ...faceit });
  expect(faceitSignInOf(live, "link")).toMatchObject({ clientId: "link-client" });
  expect(faceitSignInOf(live, "opt-out")).toMatchObject({ clientId: "opt-out-client" });
  expect(riotSignInOf(live)).toBeNull();
  const closed = readConfig({ ...env, ...faceit, FACEIT_LINKING_STATUS: undefined });
  expect(faceitSignInOf(closed, "link")).toBeNull();
});

test.each<[string, Partial<GamingVariables>]>([
  ["STEAM_OPENID_ENDPOINT", { STEAM_OPENID_ENDPOINT: "http://127.0.0.1:3019/openid/login" }],
  ["STEAM_API_BASE_URL", { ENVIRONMENT: "preview", STEAM_API_BASE_URL: "http://127.0.0.1:3019" }],
  ["RIOT_TOKEN_URL", { ENVIRONMENT: "test", RIOT_TOKEN_URL: "https://evil.example/token" }],
  ["RIOT_TOKEN_URL", { RIOT_TOKEN_URL: "http://127.0.0.1:3019/token" }],
  ["DATABASE_URL", { DATABASE_URL: "" }],
  ["RSO_PRIVATE_KEY", { ...riot, RSO_PRIVATE_KEY: undefined }],
  ["PRIVACY_HMAC_KEY", { ...riot, PRIVACY_HMAC_KEY: "short" }],
  ["FACEIT_TOKEN_URL", { FACEIT_TOKEN_URL: "http://127.0.0.1:3019/faceit/token" }],
  ["FACEIT_CLIENT_SECRET", { ...faceit, FACEIT_CLIENT_SECRET: undefined }],
  ["FACEIT_OPT_OUT_CLIENT_ID", { ...faceit, FACEIT_OPT_OUT_CLIENT_ID: undefined }],
  ["PRIVACY_HMAC_KEY", { ...faceit, PRIVACY_HMAC_KEY: undefined }],
  ["STATS_ORIGIN", { ...riot, STATS_ORIGIN: "https://stats.mytuums.com/" }],
])("%s is refused, by name only", (name, change) => {
  expect(() => readConfig({ ...env, ...change })).toThrow(
    expect.objectContaining({ message: `Missing or invalid: ${name}.` }),
  );
});
