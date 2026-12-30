import { expect, test } from "vitest";
import { readConfig, type IngestVariables } from "./config.js";

const env: IngestVariables = {
  ENVIRONMENT: "production",
  MAINTENANCE_MODE: "off",
  INGEST_MODE: "on",
  DATABASE_URL: "postgres://secret-login",
  STEAM_WEB_API_KEY: "secret-key",
  RIOT_API_KEY: "secret-key",
};
const mock = "http://127.0.0.1:3019";

test("the IGDB credentials are optional, and only a local environment may ask another host, and only one on this machine", () => {
  expect(readConfig(env)).toMatchObject(env);
  expect(readConfig({ ...env, ENVIRONMENT: "test", RIOT_API_BASE_URL: mock })).toBeTruthy();
});

test.each<[string, Partial<IngestVariables>]>([
  ["RIOT_API_BASE_URL", { ENVIRONMENT: "preview", RIOT_API_BASE_URL: mock }],
  ["RIOT_API_BASE_URL", { ENVIRONMENT: "test", RIOT_API_BASE_URL: "https://evil.example" }],
  ["STEAM_API_BASE_URL", { ENVIRONMENT: "preview", STEAM_API_BASE_URL: mock }],
  ["IGDB_API_BASE_URL", { IGDB_API_BASE_URL: mock }],
  ["IGDB_TOKEN_URL", { ENVIRONMENT: "test", IGDB_TOKEN_URL: "https://evil.example/token" }],
  ["FACEIT_API_BASE_URL", { ENVIRONMENT: "preview", FACEIT_API_BASE_URL: mock }],
  ["FACEIT_API_KEY", { FACEIT_LINKING_STATUS: "live" }],
  ["STEAM_WEB_API_KEY", { STEAM_WEB_API_KEY: "" }],
  ["RIOT_API_KEY", { RIOT_API_KEY: "" }],
  ["RIOT_API_KEY", { RIOT_API_KEY: " \n" }],
  ["RIOT_LOL_API_KEY, RIOT_TFT_API_KEY", { RIOT_API_KEY: undefined }],
  ["RIOT_TFT_API_KEY", { RIOT_API_KEY: undefined, RIOT_LOL_API_KEY: "secret-key" }],
])("%s is refused, by name only", (name, change) => {
  expect(() => readConfig({ ...env, ...change })).toThrow(
    expect.objectContaining({ message: `Missing or invalid: ${name}.` }),
  );
});
