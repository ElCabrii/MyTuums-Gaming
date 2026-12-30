import { createServer, type Server } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { IngestVariables } from "./config.js";
import { runSteamCron } from "./steam-cron.js";

// What a run does over Postgres is tested in gaming-api, whose RPC links and reads the accounts:
// apps/gaming-api/tests/service.int.test.ts.

/** Stands in for the database and every provider, and must hear nothing. */
let server: Server;
let connections = 0;
let env: IngestVariables;
beforeAll(async () => {
  server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!(address instanceof Object)) throw new Error("No port.");
  const host = `127.0.0.1:${address.port}`;
  env = {
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: `postgres://user:hunter@${host}/gating_test`,
    STEAM_WEB_API_KEY: "key",
    IGDB_CLIENT_ID: "id",
    IGDB_CLIENT_SECRET: "secret",
    RIOT_API_KEY: "key",
    STEAM_API_BASE_URL: `http://${host}`,
    IGDB_API_BASE_URL: `http://${host}`,
    IGDB_TOKEN_URL: `http://${host}/token`,
  };
});
afterAll(() => server.close());

test.each(["on", "paused"] as const)(
  "Steam's Cron reaches nothing while writes are blocked and ingestion is %s",
  async (INGEST_MODE) => {
    await runSteamCron({ ...env, INGEST_MODE, MAINTENANCE_MODE: "writes-blocked" });
    expect(connections).toBe(0);
  },
);
