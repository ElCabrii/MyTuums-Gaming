import { readdir } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { gamingInternalContract, type GamingInternalService } from "@mytuums-gaming/contract";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import {
  buildMockSteamCallback,
  MOCK_STEAM_IDS,
  startMockProviderServer,
  type MockProviderServer,
} from "@mytuums-gaming/providers/mock-server";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestHarness, unstable_readConfig } from "wrangler";

// Both built Workers in one workerd, wired as they are deployed: stats-web reaches gaming-api
// only through its Service Binding and props. Postgres 18 and PgBouncer are real, and the
// loopback mock stands in for Steam and IGDB.

const API = "mytuums-gaming-build-api";
const STATS = "mytuums-gaming-build-stats";
const PREVIEW_STATS = "mytuums-gaming-preview-stats";
/** Plain HTTP, because that is what the harness hands to the first Worker. */
const ORIGIN = "http://stats.example.test";
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const statsConfig = unstable_readConfig({ config: path("../apps/stats-web/wrangler.jsonc") });

/** The built stats-web, bound to gaming-api with the props of `environment`. */
const statsWeb = (name: string, environment: string) => ({
  config: {
    name,
    main: path("../apps/stats-web/.wrangler/dist/index.js"),
    no_bundle: true,
    compatibility_date: statsConfig.compatibility_date,
    compatibility_flags: statsConfig.compatibility_flags,
    version_metadata: statsConfig.version_metadata,
    assets: { ...statsConfig.assets, directory: path("../apps/stats-web/dist") },
    vars: { ...statsConfig.vars, ENVIRONMENT: "test", STATS_ORIGIN: ORIGIN },
    services: statsConfig.services?.map((service) => ({
      ...service,
      props: { ...service.props, environment },
    })),
  },
});

/** PgBouncer behind a port that only these Workers use, so a test can take it away. */
async function startDatabaseLine(target: URL) {
  const server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    client.on("error", () => upstream.destroy()).pipe(upstream);
    upstream.on("error", () => client.destroy()).pipe(client);
  });
  const listen = (port: number) =>
    new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  await listen(0);
  const address = server.address();
  if (!(address instanceof Object)) throw new Error("The database line has no port.");
  const url = new URL(target);
  url.port = String(address.port);
  return { url: url.href, cut: () => server.close(), restore: () => listen(address.port) };
}

let database: TestDatabase;
let line: Awaited<ReturnType<typeof startDatabaseLine>>;
let providers: MockProviderServer;
let harness: ReturnType<typeof createTestHarness>;
beforeAll(async () => {
  [database, providers] = await Promise.all([
    createTestDatabase(),
    startMockProviderServer({ port: 0 }),
  ]);
  line = await startDatabaseLine(new URL(database.pooledUrl));
  const binding = (name: string, caller: string) => ({
    binding: name,
    service: API,
    entrypoint: "GamingInternalService",
    props: { caller, environment: "test" },
  });
  harness = createTestHarness({
    workers: [
      // First, because only the first Worker gets its static files served in front of it.
      statsWeb(STATS, "test"),
      statsWeb(PREVIEW_STATS, "preview"),
      {
        configPath: path("../apps/gaming-api/wrangler.jsonc"),
        prebuiltWorkerDir: path("../apps/gaming-api/.wrangler/dist"),
        vars: {
          ENVIRONMENT: "test",
          STEAM_API_BASE_URL: providers.origin,
          STEAM_OPENID_ENDPOINT: providers.openIdEndpoint,
          IGDB_API_BASE_URL: providers.origin,
          IGDB_TOKEN_URL: providers.tokenUrl,
        },
        secrets: {
          DATABASE_URL: line.url,
          STEAM_WEB_API_KEY: "mock-key",
          IGDB_CLIENT_ID: "mock-id",
          IGDB_CLIENT_SECRET: "mock-secret",
        },
      },
      {
        config: {
          name: "caller",
          main: path("caller.ts"),
          compatibility_date: statsConfig.compatibility_date,
          services: [binding("APP", "core-app"), binding("STATS_AS_CORE", "stats-web")],
        },
      },
    ],
  });
  await harness.listen();
}, 60_000);
afterAll(async () => {
  await harness.close();
  line.cut();
  await providers.close();
  await database.drop();
});

/** As a visitor: static files first, then the Worker. */
const visit = (pathname: string) => harness.fetch(ORIGIN + pathname);
const askWorker = (worker: string, pathname: string) =>
  harness.getWorker(worker).fetch(ORIGIN + pathname);

/** Calls gaming-api as MyTuums does. The method and its input come from the contract. */
async function rpc<Method extends keyof typeof gamingInternalContract>(
  binding: string,
  method: Method,
  input: Parameters<GamingInternalService[Method]>[1],
) {
  const call = {
    requestId: crypto.randomUUID(),
    deadline: new Date(Date.now() + 10_000).toISOString(),
  };
  const response = await harness.getWorker("caller").fetch("/", {
    method: "POST",
    body: JSON.stringify({ binding, method, args: [call, input] }),
  });
  return response.json();
}

test("/live names the version that answers", async () => {
  const response = await visit("/live");
  expect(response.status).toBe(200);
  // Without a tag, which only a deploy gives, the version is known by its ID.
  expect(await response.text()).toMatch(/^\{"status":"ok","version":"[0-9a-f-]{36}"\}$/);
});

test("files skip the Worker and carry the same headers, from public/_headers", async () => {
  const [styles = ""] = await readdir(path("../apps/stats-web/dist/assets"));
  for (const file of [`/assets/${styles}`, "/favicon.ico"]) {
    const [served, fromWorker] = [await visit(file), await askWorker(STATS, file)];
    expect(served.status, file).toBe(200);
    // Only the Worker adds these: its request ID, and "noindex" outside production.
    for (const name of ["x-request-id", "x-robots-tag"]) {
      expect(served.headers.has(name), `${file} ${name}`).toBe(false);
      fromWorker.headers.delete(name);
    }
    expect(Object.fromEntries(served.headers), file).toEqual(
      Object.fromEntries(fromWorker.headers),
    );
    expect(served.headers.get("content-security-policy"), file).toContain("default-src 'none'");
  }
  // The build writes this file next to the others, and .assetsignore keeps it in.
  expect((await visit("/manifest.json")).status).toBe(404);
});

test("/health follows the database, through both Workers", async () => {
  const health = async () => {
    const response = await visit("/health");
    return `${response.status} ${await response.text()}`;
  };
  expect(await health()).toBe('200 {"status":"ok"}');
  line.cut();
  // A success is remembered for five seconds, and a failure never.
  await expect
    .poll(health, { timeout: 10_000, interval: 200 })
    .toBe('503 {"status":"unavailable"}');
  await line.restore();
  expect(await health()).toBe('200 {"status":"ok"}');
}, 15_000);

test("gaming-api refuses the stats-web of another environment", async () => {
  harness.clearLogs();
  expect((await askWorker(PREVIEW_STATS, "/health")).status).toBe(503);
  const logs = harness.getLogs().map(({ message }) => message);
  expect(logs.join("\n")).toContain("check: 'caller_environment'");
});

test("a Steam account is linked, synced by the Cron and read back over RPC", async () => {
  const linkId = "worker-link-0001";
  const expectedReturnTo = "https://mytuums.com/link/steam";
  const params = buildMockSteamCallback({
    returnTo: expectedReturnTo,
    steamId64: MOCK_STEAM_IDS.publicLibrary,
    opEndpoint: providers.openIdEndpoint,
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
  expect((await askWorker(API, "/")).status).toBe(404);
});
