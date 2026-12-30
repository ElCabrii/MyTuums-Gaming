import { expect, test, vi } from "vitest";
import { readOptions, realSystem } from "./purge-faceit.js";

const PREVIEW_URL =
  "postgres://gaming_app.5cvdpl88im3b:hunter2@aws-eu-central-1-2.pg.psdb.cloud:6432/mytuums_gaming?sslmode=verify-full";
const LOCAL_URL = "postgres://gaming_app:hunter2@127.0.0.1:55444/mytuums_gaming_development";

test("it only counts, and keeps the opt-outs, unless it is asked for more", () => {
  expect(readOptions(["--", "--environment=production"])).toEqual({
    environment: "production",
    apply: false,
    "forget-opt-outs": false,
  });
  for (const args of [[], ["--environment=development"], ["--environment=preview", "--force"]]) {
    expect(() => readOptions(args), args.join(" ")).toThrow();
  }
});

test("the database must be the one that is named", () => {
  try {
    for (const [environment, url, check] of [
      ["production", PREVIEW_URL, "branch"],
      ["preview", LOCAL_URL, "host"],
      ["preview", undefined, "database_url"],
    ] as const) {
      vi.stubEnv("DATABASE_URL", url);
      expect(() => realSystem.databaseUrl(environment)).toThrow(expect.objectContaining({ check }));
    }
    vi.stubEnv("DATABASE_URL", PREVIEW_URL);
    expect(realSystem.databaseUrl("preview")).toBe(PREVIEW_URL);
  } finally {
    vi.unstubAllEnvs();
  }
});
