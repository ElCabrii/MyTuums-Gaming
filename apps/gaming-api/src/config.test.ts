import { expect, test } from "vitest";
import { readConfig, type GamingEnv } from "./config.js";

const env: GamingEnv = {
  ENVIRONMENT: "production",
  MAINTENANCE_MODE: "off",
  INGEST_MODE: "on",
  DATABASE_URL: "postgres://secret-login",
  STEAM_WEB_API_KEY: "secret-key",
};

test("the IGDB credentials are optional", () => {
  expect(readConfig(env)).toEqual(env);
});

test.each<[string, Partial<GamingEnv>]>([
  ["STEAM_OPENID_ENDPOINT", { STEAM_OPENID_ENDPOINT: "http://127.0.0.1:3019/openid/login" }],
  ["STEAM_API_BASE_URL", { ENVIRONMENT: "preview", STEAM_API_BASE_URL: "http://127.0.0.1:3019" }],
  ["IGDB_TOKEN_URL", { ENVIRONMENT: "test", IGDB_TOKEN_URL: "https://evil.example/token" }],
  ["DATABASE_URL", { DATABASE_URL: "" }],
])("%s is refused, by name only", (name, change) => {
  expect(() => readConfig({ ...env, ...change })).toThrow(
    expect.objectContaining({ message: `Missing or invalid: ${name}.` }),
  );
});
