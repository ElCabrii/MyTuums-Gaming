import { describe, expect, test } from "vitest";
import {
  assertDisposableDatabase,
  EnvironmentMismatchError,
  readDatabaseUrl,
  type Environment,
} from "./database-url.js";

const HOST = "aws-eu-central-1-2.pg.psdb.cloud";
const PREVIEW = `postgres://gaming_app.5cvdpl88im3b:secret@${HOST}:6432/mytuums_gaming?sslmode=verify-full`;
const PRODUCTION = PREVIEW.replace("5cvdpl88im3b", "8turrfs1kds0");
const LOCAL = "postgres://gaming_app:secret@127.0.0.1:55444/mytuums_gaming_development";

function refusal(run: () => void): EnvironmentMismatchError {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvironmentMismatchError) return error;
    throw error;
  }
  throw new Error("The URL was accepted.");
}

test("the exact database of each environment is accepted unchanged", () => {
  expect(readDatabaseUrl(PREVIEW, "preview")).toBe(PREVIEW);
  expect(readDatabaseUrl(PRODUCTION, "production")).toBe(PRODUCTION);
  const direct = (url: string) =>
    url.replace("gaming_app", "gaming_migrator").replace(":6432", ":5432");
  expect(readDatabaseUrl(direct(PREVIEW), "preview", "direct")).toBe(direct(PREVIEW));
  expect(readDatabaseUrl(direct(PRODUCTION), "production", "direct")).toBe(direct(PRODUCTION));
  expect(readDatabaseUrl(LOCAL, "development")).toBe(LOCAL);
});

describe("a hosted URL that differs in one part is refused", () => {
  const login = "gaming_app.5cvdpl88im3b";
  test.each([
    ["another host", "host", PREVIEW.replace(HOST, "db.example.test")],
    ["a local host", "host", PREVIEW.replace(HOST, "127.0.0.1")],
    ["MyTuums's production branch", "branch", PREVIEW.replace("5cvdpl88im3b", "eab22b4uq5d1")],
    ["no branch", "branch", PREVIEW.replace(login, "gaming_app")],
    ["a branch that only ends alike", "branch", PREVIEW.replace(login, "gaming_app.x5cvdpl88im3b")],
    ["the migration login", "role", PREVIEW.replace("gaming_app", "gaming_migrator")],
    [
      "MyTuums's database on the same branch",
      "database_name",
      PREVIEW.replace("/mytuums_gaming", "/postgres"),
    ],
    [
      "a longer database name",
      "database_name",
      PREVIEW.replace("/mytuums_gaming", "/mytuums_gaming_test"),
    ],
    ["no database", "database_name", PREVIEW.replace("/mytuums_gaming", "/")],
    ["the direct port", "port", PREVIEW.replace(":6432", ":5432")],
    ["the default port", "port", PREVIEW.replace(":6432", "")],
    ["no TLS", "tls", PREVIEW.replace("?sslmode=verify-full", "")],
    ["TLS turned off by a second value", "tls", `${PREVIEW}&sslmode=disable`],
    ["a second host in the query", "database_url", `${PREVIEW}&host=db.example.test`],
    ["a second login in the query", "database_url", `${PREVIEW}&user=postgres`],
    ["another protocol", "database_url", PREVIEW.replace("postgres:", "mysql:")],
    ["no URL", "database_url", undefined],
    ["text that is not a URL", "database_url", "secret"],
  ])("%s", (_name, check, url) => {
    const error = refusal(() => readDatabaseUrl(url, "preview"));
    expect(error.check).toBe(check);
    expect(error.message).not.toContain("secret");
  });
});

// Both environments share a host, a database name and role names: only the branch tells them apart.
test.each<[string, string, Environment, string]>([
  ["preview's database", "branch", "production", PREVIEW],
  ["another host", "host", "production", PRODUCTION.replace(HOST, "db.example.test")],
  [
    "the migration login",
    "role",
    "production",
    PRODUCTION.replace("gaming_app", "gaming_migrator"),
  ],
  [
    "another database",
    "database_name",
    "production",
    PRODUCTION.replace("/mytuums_gaming", "/postgres"),
  ],
  ["production's database", "branch", "preview", PRODUCTION],
])("%s is refused by its %s in %s", (_name, check, environment, url) => {
  expect(refusal(() => readDatabaseUrl(url, environment)).check).toBe(check);
});

test.each<[Environment, string]>([
  ["development", PREVIEW],
  ["test", PREVIEW],
  ["development", LOCAL.replace("_development", "_test")],
  ["test", LOCAL],
])("%s refuses a database that is not its own", (environment, url) => {
  expect(() => readDatabaseUrl(url, environment)).toThrow(EnvironmentMismatchError);
});

test("only a local database whose name ends in _test may be destroyed", () => {
  const disposable = "postgres://gaming:secret@127.0.0.1:55442/gaming_test_1_test";
  expect(() => assertDisposableDatabase(disposable)).not.toThrow();
  for (const url of [
    LOCAL,
    PREVIEW,
    disposable.replace("_1_test", "_1_testing"),
    disposable.replace("gaming_test_1_test", "postgres"),
    disposable.replace("127.0.0.1", HOST),
    `${disposable}?host=${HOST}`,
    `${disposable}?dbname=mytuums_gaming`,
    disposable.replace("gaming_test_1_test", "mytuums_gaming%3F_test"),
  ]) {
    expect(() => assertDisposableDatabase(url), url).toThrow(EnvironmentMismatchError);
  }
});
