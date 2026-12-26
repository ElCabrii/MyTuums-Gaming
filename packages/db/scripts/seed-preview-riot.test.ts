import { expect, test, vi } from "vitest";
import type { FetchImpl } from "@mytuums-gaming/providers";
import { EnvironmentMismatchError } from "../src/database-url.js";
import { readOptions, run, SeedError } from "./seed-preview-riot.js";

const PREVIEW_URL =
  "postgres://gaming_app.5cvdpl88im3b:hunter2@aws-eu-central-1-2.pg.psdb.cloud:6432/mytuums_gaming?sslmode=verify-full";
const PRODUCTION_URL = PREVIEW_URL.replace("5cvdpl88im3b", "8turrfs1kds0");
const LOCAL_URL = "postgres://gaming_app:hunter2@127.0.0.1:55444/mytuums_gaming_development";
const RIOT_API_KEY = "RGAPI-secret";
const PLAYER = ["--riot-id", "Some Name#EUW"];

test("the options are checked, and an account is hidden unless it is asked to be public", () => {
  expect(readOptions(["--", "--environment=preview", ...PLAYER])).toEqual({
    environment: "preview",
    "riot-id": "Some Name#EUW",
    routing: "europe",
    public: false,
    remove: false,
  });
  for (const args of [
    PLAYER,
    ["--environment=preview"],
    ["--environment=preview", "--riot-id", "NoTag"],
    ["--environment=preview", "--riot-id", "Name#EUW#1"],
    ["--environment=preview", "--riot-id", "..#EUW"],
    ["--environment=preview", ...PLAYER, "--routing=sea"],
    ["--environment=preview", ...PLAYER, "--public", "--remove"],
    ["--environment=preview", ...PLAYER, "--force"],
  ]) {
    expect(() => readOptions(args), args.join(" ")).toThrow();
  }
});

test("only preview is accepted, by its name and by its database, before Riot is asked", async () => {
  const fetchImpl = vi.fn<FetchImpl>();
  const refusal = async (environment: string, DATABASE_URL?: string, key?: string) => {
    const args = [`--environment=${environment}`, ...PLAYER];
    const error = await run(args, { DATABASE_URL, RIOT_API_KEY: key }, fetchImpl).then(
      () => new Error("It was accepted."),
      (reason: Error) => reason,
    );
    expect(error.message).not.toMatch(/hunter2|RGAPI|Some Name/);
    return error;
  };
  for (const environment of ["production", "local", "development", "test", "Preview"]) {
    // Even with the database of preview.
    const error = await refusal(environment, PREVIEW_URL, RIOT_API_KEY);
    expect(error, environment).toBeInstanceOf(SeedError);
    expect(error.message).toContain("never runs on another environment");
  }
  for (const [url, check] of [
    [PRODUCTION_URL, "branch"],
    [LOCAL_URL, "host"],
    [PREVIEW_URL.replace("/mytuums_gaming", "/postgres"), "database_name"],
    [undefined, "database_url"],
  ] as const) {
    const error = await refusal("preview", url, RIOT_API_KEY);
    expect(error).toBeInstanceOf(EnvironmentMismatchError);
    expect(error).toMatchObject({ check });
  }
  expect((await refusal("preview", PREVIEW_URL)).message).toBe("RIOT_API_KEY is not set.");
  expect(fetchImpl).not.toHaveBeenCalled();
});
