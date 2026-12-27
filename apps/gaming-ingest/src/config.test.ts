import { expect, test } from "vitest";
import { readConfig, type IngestVariables } from "./config.js";

const env: IngestVariables = {
  ENVIRONMENT: "production",
  MAINTENANCE_MODE: "off",
  INGEST_MODE: "on",
  DATABASE_URL: "postgres://secret-login",
  RIOT_API_KEY: "secret-key",
};
const mock = "http://127.0.0.1:3019";

test("only a local environment may ask another host, and only one on this machine", () => {
  expect(readConfig(env)).toMatchObject(env);
  expect(readConfig({ ...env, ENVIRONMENT: "test", RIOT_API_BASE_URL: mock })).toBeTruthy();
});

test.each<[string, Partial<IngestVariables>]>([
  ["RIOT_API_BASE_URL", { ENVIRONMENT: "preview", RIOT_API_BASE_URL: mock }],
  ["RIOT_API_BASE_URL", { ENVIRONMENT: "test", RIOT_API_BASE_URL: "https://evil.example" }],
  ["RIOT_API_KEY", { RIOT_API_KEY: "" }],
  ["RIOT_API_KEY", { RIOT_API_KEY: " \n" }],
  ["RIOT_LOL_API_KEY, RIOT_TFT_API_KEY", { RIOT_API_KEY: undefined }],
  ["RIOT_TFT_API_KEY", { RIOT_API_KEY: undefined, RIOT_LOL_API_KEY: "secret-key" }],
])("%s is refused, by name only", (name, change) => {
  expect(() => readConfig({ ...env, ...change })).toThrow(
    expect.objectContaining({ message: `Missing or invalid: ${name}.` }),
  );
});
