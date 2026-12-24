import { fileURLToPath } from "node:url";
import { gamingInternalContract, healthResultSchema } from "@mytuums-gaming/contract";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { buildMockSteamCallback, MOCK_STEAM_IDS } from "@mytuums-gaming/providers/mock-server";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestHarness } from "wrangler";
import { startProviders } from "./providers.js";

const API = "mytuums-gaming-build-api";
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

let database: TestDatabase;
let providers: Awaited<ReturnType<typeof startProviders>>;
let harness: ReturnType<typeof createTestHarness>;
beforeAll(async () => {
  [database, providers] = await Promise.all([createTestDatabase(), startProviders()]);
  const binding = (name: string, entrypoint: string, caller: string) => ({
    binding: name,
    service: API,
    entrypoint,
    props: { caller, environment: "test" },
  });
  harness = createTestHarness({
    workers: [
      {
        config: {
          name: "caller",
          main: path("caller.ts"),
          compatibility_date: "2026-12-08",
          services: [
            binding("APP", "GamingInternalService", "core-app"),
            binding("STATS", "StatsPublicService", "stats-web"),
            binding("STATS_AS_CORE", "GamingInternalService", "stats-web"),
          ],
        },
      },
      {
        configPath: path("../wrangler.jsonc"),
        prebuiltWorkerDir: path("../.wrangler/dist"),
        vars: { ENVIRONMENT: "test", ...providers.env },
        secrets: {
          DATABASE_URL: database.pooledUrl,
          STEAM_WEB_API_KEY: "mock-key",
          IGDB_CLIENT_ID: "mock-id",
          IGDB_CLIENT_SECRET: "mock-secret",
        },
      },
    ],
  });
  await harness.listen();
}, 60_000);
afterAll(async () => {
  await harness.close();
  await providers.close();
  await database.drop();
});

async function rpc(binding: string, method: string, ...input: object[]) {
  const call = {
    requestId: crypto.randomUUID(),
    deadline: new Date(Date.now() + 10_000).toISOString(),
  };
  const response = await harness.fetch("/", {
    method: "POST",
    body: JSON.stringify({ binding, method, args: [call, ...input] }),
  });
  return response.json();
}

test("the built Worker links and syncs a library over RPC, inside workerd", async () => {
  expect(healthResultSchema.parse(await rpc("STATS", "health"))).toMatchObject({ ok: true });

  const linkId = "worker-link-0001";
  const expectedReturnTo = "https://mytuums.com/link/steam";
  const params = buildMockSteamCallback({
    returnTo: expectedReturnTo,
    steamId64: MOCK_STEAM_IDS.publicLibrary,
    opEndpoint: providers.env.STEAM_OPENID_ENDPOINT,
  });
  const linked = await rpc("APP", "linkAccount", {
    provider: "steam",
    linkId,
    existingUserLinkIds: [],
    proof: { kind: "steam_openid", params: Object.fromEntries(params), expectedReturnTo },
  });
  expect(gamingInternalContract.linkAccount.result.parse(linked)).toMatchObject({
    ok: true,
    data: { created: true },
  });

  await harness.getWorker(API).scheduled({ cron: "* * * * *" });
  const library = await rpc("APP", "getSteamLibrary", { linkId, sort: "playtime", limit: 1 });
  expect(gamingInternalContract.getSteamLibrary.result.parse(library)).toMatchObject({
    ok: true,
    data: { items: [{ appId: 570, igdbId: 2963 }], sync: { status: "ok" } },
  });
});

test("the binding's props decide who may call, and HTTP answers 404", async () => {
  const refused = { ok: false, error: { code: "INVALID_ARGUMENT" } };
  expect(await rpc("APP", "reconcileLinks", { limit: 1 })).toMatchObject(refused);
  expect(await rpc("STATS_AS_CORE", "unlinkAccount", { linkId: "worker-link-0001" })).toMatchObject(
    refused,
  );
  expect((await harness.getWorker(API).fetch("/")).status).toBe(404);
});
