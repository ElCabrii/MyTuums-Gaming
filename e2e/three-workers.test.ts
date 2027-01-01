import { createHash, generateKeyPairSync } from "node:crypto";
import { readdir } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { gamingInternalContract, type GamingInternalService } from "@mytuums-gaming/contract";
import { asAdmin, createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import {
  buildMockFaceitCallback,
  buildMockRiotCallback,
  buildMockSteamCallback,
  MOCK_DOTA2_MATCHES,
  MOCK_DOTA2_STRANGER,
  MOCK_FACEIT_PLAYERS,
  MOCK_FACEIT_PRIVATE,
  MOCK_FACEIT_ROOMS,
  MOCK_RIOT_ACCOUNTS,
  MOCK_RIOT_MATCHES,
  MOCK_STEAM_IDS,
  startMockProviderServer,
  type MockProviderServer,
} from "@mytuums-gaming/providers/mock-server";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestHarness, unstable_readConfig } from "wrangler";

// The three built Workers in one workerd, wired as they are deployed: stats-web reaches gaming-api
// only through its Service Binding and props, and gaming-api reaches gaming-ingest only through the
// queue and the database. Postgres 18 and PgBouncer are real, and the loopback mock stands in for
// Steam, Riot, FACEIT and IGDB.

const API = "mytuums-gaming-build-api";
const INGEST = "mytuums-gaming-build-ingest";
const STUCK_API = "mytuums-gaming-stuck-api";
const STATS = "mytuums-gaming-build-stats";
const PREVIEW_STATS = "mytuums-gaming-preview-stats";
/** Plain HTTP, because that is what the harness hands to the first Worker. */
const ORIGIN = "http://stats.example.test";
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const statsConfig = unstable_readConfig({ config: path("../apps/stats-web/wrangler.jsonc") });
const apiConfig = unstable_readConfig({ config: path("../apps/gaming-api/wrangler.jsonc") });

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
    ratelimits: statsConfig.ratelimits,
    vars: {
      ...statsConfig.vars,
      ENVIRONMENT: "test",
      STATS_ORIGIN: ORIGIN,
      RIOT_LINKING_STATUS: "live",
    },
    services: statsConfig.services?.map((service) => ({
      ...service,
      props: { ...service.props, environment },
    })),
  },
});

/** The database of `target` behind a port that only these Workers use. `answer` serves it. */
async function startDatabaseLine(target: URL, answer: (client: Socket) => void) {
  const server = createServer(answer);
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
let stuckLine: typeof line;
let providers: MockProviderServer;
let harness: ReturnType<typeof createTestHarness>;
beforeAll(async () => {
  [database, providers] = await Promise.all([
    createTestDatabase(),
    startMockProviderServer({ port: 0 }),
  ]);
  const pooled = new URL(database.pooledUrl);
  // A test can take PgBouncer away.
  line = await startDatabaseLine(pooled, (client) => {
    const upstream = connect(Number(pooled.port), pooled.hostname);
    client.on("error", () => upstream.destroy()).pipe(upstream);
    upstream.on("error", () => client.destroy()).pipe(client);
  });
  // Agrees to TLS and then says nothing, so a connection never opens.
  stuckLine = await startDatabaseLine(pooled, (client) => {
    client.on("error", () => {}).once("data", () => client.write("S"));
  });
  const binding = (name: string, caller: string, service = API) => ({
    binding: name,
    service,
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
          STATS_ORIGIN: ORIGIN,
          STEAM_API_BASE_URL: providers.origin,
          STEAM_OPENID_ENDPOINT: providers.openIdEndpoint,
          RIOT_AUTHORIZE_URL: providers.riotAuthorizeUrl,
          RIOT_TOKEN_URL: providers.riotTokenUrl,
          RIOT_ACCOUNT_BASE_URL: providers.origin,
          FACEIT_AUTHORIZE_URL: `${providers.origin}/faceit/authorize`,
          FACEIT_TOKEN_URL: `${providers.origin}/faceit/token`,
          FACEIT_USERINFO_URL: `${providers.origin}/faceit/userinfo`,
        },
        secrets: {
          DATABASE_URL: line.url,
          STEAM_WEB_API_KEY: "mock-key",
          RSO_CLIENT_ID: "mock-client",
          RSO_PRIVATE_KEY: generateKeyPairSync("ec", {
            namedCurve: "P-256",
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
          }).privateKey,
          PRIVACY_HMAC_KEY: "a-local-key-of-at-least-32-characters",
          FACEIT_CLIENT_ID: "mock-link-client",
          FACEIT_CLIENT_SECRET: "mock-secret",
          FACEIT_OPT_OUT_CLIENT_ID: "mock-opt-out-client",
          FACEIT_OPT_OUT_CLIENT_SECRET: "mock-secret",
        },
      },
      {
        configPath: path("../apps/gaming-ingest/wrangler.jsonc"),
        prebuiltWorkerDir: path("../apps/gaming-ingest/.wrangler/dist"),
        vars: {
          ENVIRONMENT: "test",
          RIOT_API_BASE_URL: providers.origin,
          STEAM_API_BASE_URL: providers.origin,
          IGDB_API_BASE_URL: providers.origin,
          IGDB_TOKEN_URL: providers.tokenUrl,
          FACEIT_API_BASE_URL: providers.origin,
        },
        secrets: {
          DATABASE_URL: database.pooledUrl,
          STEAM_WEB_API_KEY: "mock-key",
          IGDB_CLIENT_ID: "mock-id",
          IGDB_CLIENT_SECRET: "mock-secret",
          RIOT_API_KEY: "mock-key",
          FACEIT_API_KEY: "mock-key",
        },
      },
      {
        config: {
          name: STUCK_API,
          main: path("../apps/gaming-api/.wrangler/dist/index.js"),
          no_bundle: true,
          compatibility_date: apiConfig.compatibility_date,
          compatibility_flags: apiConfig.compatibility_flags,
          vars: {
            ...apiConfig.vars,
            ENVIRONMENT: "test",
            RIOT_LINKING_STATUS: "coming-soon",
            FACEIT_LINKING_STATUS: "coming-soon",
            DATABASE_URL: `${stuckLine.url}?sslmode=require`,
            STEAM_WEB_API_KEY: "mock-key",
          },
        },
      },
      {
        config: {
          name: "caller",
          main: path("caller.ts"),
          compatibility_date: statsConfig.compatibility_date,
          services: [
            binding("APP", "core-app"),
            binding("JOBS", "core-jobs"),
            binding("STUCK_APP", "core-app", STUCK_API),
            binding("STATS_AS_CORE", "stats-web"),
          ],
        },
      },
    ],
  });
  await harness.listen();
}, 60_000);
afterAll(async () => {
  await harness.close();
  line.cut();
  stuckLine.cut();
  await providers.close();
  await database.drop();
});

/** As a visitor: static files first, then the Worker. */
const visit = (pathname: string) => harness.fetch(ORIGIN + pathname, { redirect: "manual" });
/** Sends a form, as a page of `origin` would. */
const post = (pathname: string, origin: string, form?: Record<string, string>) =>
  harness.fetch(ORIGIN + pathname, {
    method: "POST",
    redirect: "manual",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
const askWorker = (worker: string, pathname: string) =>
  harness.getWorker(worker).fetch(ORIGIN + pathname);

/** Calls gaming-api as MyTuums does. The method and its input come from the contract. */
const rpc = <Method extends keyof typeof gamingInternalContract>(
  binding: string,
  method: Method,
  input: Parameters<GamingInternalService[Method]>[1],
  deadlineInMs = 10_000,
) => send(binding, method, input, deadlineInMs);
/** The same for the methods of later contracts. */
async function send<Input>(binding: string, method: string, input: Input, deadlineInMs = 10_000) {
  const call = {
    requestId: crypto.randomUUID(),
    deadline: new Date(Date.now() + deadlineInMs).toISOString(),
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

async function linkSteam(linkId: string, steamId64: string) {
  const expectedReturnTo = "https://mytuums.com/link/steam";
  const params = buildMockSteamCallback({
    returnTo: expectedReturnTo,
    steamId64,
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
}

test("a Steam account is linked, synced by the Cron and read back over RPC", async () => {
  const linkId = "worker-link-0001";
  await linkSteam(linkId, MOCK_STEAM_IDS.publicLibrary);

  await harness.getWorker(INGEST).scheduled({ cron: "* * * * *" });
  const library = await rpc("APP", "getSteamLibrary", { linkId, sort: "playtime", limit: 1 });
  expect(gamingInternalContract.getSteamLibrary.result.parse(library)).toMatchObject({
    ok: true,
    data: { items: [{ appId: 570, igdbId: 2963 }], sync: { status: "ok" } },
  });
});

const query = (text: string, values: string[] = []) =>
  asAdmin(
    async (admin) => (await admin.query<Record<string, string | number | null>>(text, values)).rows,
    database.migratorUrl,
  );

/** Every row of every table, as text. */
async function everythingStored(): Promise<string> {
  const tables = await query(
    `select quote_ident(tablename) as name from pg_tables where schemaname = 'public'`,
  );
  const rows = [];
  for (const { name } of tables)
    rows.push(...(await query(`select t::text as row from ${name} t`)));
  return rows.map(({ row }) => row).join("\n");
}
/** The PUUID or the name of anyone that the mock puts in a match of `both`. */
const SOMEBODY_ELSE = /mock[- ](?:friend|lol-only|stranger)/i;

test("the binding's props decide who may call, and HTTP answers 404", async () => {
  const refused = { ok: false, error: { code: "INVALID_ARGUMENT" } };
  expect(await rpc("APP", "reconcileLinks", { limit: 1 })).toMatchObject(refused);
  expect(await rpc("STATS_AS_CORE", "unlinkAccount", { linkId: "worker-link-0001" })).toMatchObject(
    refused,
  );
  expect((await askWorker(API, "/")).status).toBe(404);
});

test("a Riot player is linked, synced, public, refreshed and opted out, whatever is cached", async () => {
  const slow = { timeout: 20_000, interval: 200 };
  const linkId = "worker-link-0002";
  const codeVerifier = "v".repeat(43);
  const redirectUri = "https://mytuums.com/link/riot";
  const nonce = "n".repeat(32);
  const puuid = MOCK_RIOT_ACCOUNTS.both;
  const begun = gamingInternalContract.beginLink.result.parse(
    await rpc("APP", "beginLink", {
      provider: "riot",
      state: "s".repeat(32),
      nonce,
      codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      returnTo: redirectUri,
    }),
  );
  if (!begun.ok) throw new Error(begun.error.code);
  const signedIn = buildMockRiotCallback({ authorizeUrl: begun.data.authorizeUrl, puuid });
  const code = signedIn.get("code") ?? "";
  const proof = { kind: "riot_rso" as const, code, codeVerifier, nonce, redirectUri };
  const link = { provider: "riot" as const, linkId, existingUserLinkIds: [], proof };
  expect(await rpc("APP", "linkAccount", link)).toMatchObject({
    ok: true,
    data: { displayName: "Mock both#MOCK", created: true },
  });
  /** Every scope that a sync has read since the last refresh, and nobody is reading now. */
  const synced = () =>
    query(
      `select scope, region, platform_routing as platform
       from account_sync join platform_account on id = platform_account_id
       where link_id = $1 and lease_id is null
         and last_success_at > coalesce(last_manual_refresh_at, linked_at)
       order by scope`,
      [linkId],
    );
  // The link has queued the account, and reading that has found and queued both games.
  const whole = [
    { scope: "lol", region: "euw", platform: "euw1" },
    { scope: "riot_account", region: null, platform: null },
    { scope: "tft", region: "euw", platform: "euw1" },
  ];
  await expect.poll(synced, slow).toEqual(whole);
  for (const table of ["current_rank", "rank_snapshot"]) {
    expect(await query(`select game, tier, division from ${table} order by game`), table).toEqual([
      { game: "lol", tier: "GOLD", division: "II" },
      { game: "tft", tier: "PLATINUM", division: "III" },
    ]);
  }
  const matches = await query(
    `select provider_match_id as id, participant_no as no
     from match join match_participant on match_id = id order by 1`,
  );
  const { lolShared, lolRemake, tftShared } = MOCK_RIOT_MATCHES;
  // One side each, although eight or ten people played.
  expect(matches).toEqual([
    { id: lolShared, no: 0 },
    { id: lolRemake, no: 0 },
    { id: tftShared, no: 0 },
  ]);
  const stored = await everythingStored();
  expect(stored).toContain(puuid);
  expect(stored).not.toMatch(SOMEBODY_ELSE);
  // Every call to Riot was granted by the object of its host: one, because both games share a key.
  const granted = async (name: string) => {
    const object = await harness.getWorker(INGEST).getDurableObjectStorage("RATE_LIMITS", { name });
    const [saved] = await object.exec<{ state: string }>("select state from checkpoint");
    return saved?.state;
  };
  const europe = await granted("shared:europe");
  for (const method of ["app", "account", "lol_match", "tft_match"]) {
    expect(europe).toContain(`["${method}",`);
  }
  expect(await granted("shared:euw1")).toContain('["lol_league",');

  const profile = "/lol/euw/Mock%20both-MOCK";
  const pages = [
    profile,
    `${profile}/match/${lolShared}`,
    `/fr${profile}`,
    `/fr${profile}/match/${lolShared}`,
    `/tft/euw/Mock%20both-MOCK/match/${tftShared}`,
  ];
  const statuses = async (paths = pages) => {
    const answers = [];
    for (const page of paths) answers.push((await visit(page)).status);
    return answers;
  };
  const all = (status: number) => pages.map(() => status);
  // Hidden until its owner asks for a public page.
  expect(await statuses()).toEqual(all(404));
  await rpc("APP", "updateLinkPreferences", {
    linkId,
    linkRevision: 2,
    publicProfile: true,
    syncLibrary: true,
    paused: false,
  });

  for (const page of pages) {
    const response = await visit(page);
    expect(response.status, page).toBe(200);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("set-cookie")).toBeNull();
    const html = await response.text();
    expect(html).toContain(`lang="${page.startsWith("/fr/") ? "fr" : "en"}"`);
    expect(html).toContain("Mock both");
    expect(html).not.toMatch(SOMEBODY_ELSE);
  }
  /** Which pages the cache of the Worker served. */
  const cacheHits = async () => {
    harness.clearLogs();
    expect(await statuses()).toEqual(all(200));
    const logs = harness.getLogs().map(({ message }) => message);
    return logs.join("\n").match(/cacheHit: \w+/g);
  };
  const warm = pages.map(() => "cacheHit: true");
  await expect.poll(cacheHits, slow).toEqual(warm);
  const moved = await visit("/lol/euw/mock%20BOTH-mock");
  expect([moved.status, moved.headers.get("location")]).toEqual([302, profile]);

  expect((await post(profile, "https://evil.example")).status).toBe(403);
  const refreshed = await post(profile, ORIGIN);
  expect([refreshed.status, refreshed.headers.get("location")]).toEqual([303, profile]);
  await expect.poll(synced, slow).toEqual(whole);
  // The page from before the refresh is cached too, and would still offer it.
  expect(await (await visit(profile)).text()).toContain('aria-disabled="true"');
  await expect.poll(cacheHits, slow).toEqual(warm);

  const start = await visit("/opt-out/start");
  expect(start.status).toBe(302);
  const authorizeUrl = start.headers.get("location") ?? "";
  const callback = buildMockRiotCallback({ authorizeUrl, puuid });
  const asked = await visit(`/opt-out/callback?${callback.toString()}`);
  expect([asked.status, asked.headers.get("referrer-policy")]).toEqual([200, "same-origin"]);
  // Opening the address of the callback has changed nothing.
  expect(await cacheHits()).toEqual(warm);

  /** Both lists that MyTuums reads once a day. */
  const reconciled = async () => {
    const answer = gamingInternalContract.reconcileLinks.result.parse(
      await rpc("JOBS", "reconcileLinks", { limit: 100 }),
    );
    if (!answer.ok) throw new Error(answer.error.code);
    const { linkIds, endedLinkIds = [] } = answer.data;
    return { isLinked: linkIds.includes(linkId), hasEnded: endedLinkIds.includes(linkId) };
  };
  expect(await reconciled()).toEqual({ isLinked: true, hasEnded: false });

  const form = Object.fromEntries(callback);
  expect((await post("/opt-out/callback", "null", form)).status).toBe(403);
  const done = await post("/opt-out/callback", ORIGIN, form);
  expect(done.status).toBe(200);
  expect(await done.text()).toContain("Your request is complete");
  expect(await statuses()).toEqual(all(404));
  expect(await reconciled()).toEqual({ isLinked: false, hasEnded: true });
  // Nothing says who it was, and the matches, which nobody else linked has played, are gone.
  expect(await everythingStored()).not.toMatch(/mock[- ]both/i);
  expect(await query("select id from match")).toEqual([]);

  // Reads the journal that was just written.
  await harness.getWorker(API).scheduled({ cron: "* * * * *" });
  expect(await rpc("APP", "getUserGamingSummary", { linkIds: [linkId] })).toMatchObject({
    data: { accounts: [] },
  });
}, 60_000);

test("a FACEIT player is linked, synced, public, refreshed and opted out, whatever is cached", async () => {
  const linkId = "worker-link-0003";
  const codeVerifier = "v".repeat(43);
  const redirectUri = "https://mytuums.com/settings/gaming/callback/faceit";
  const nonce = "n".repeat(32);
  const playerId = MOCK_FACEIT_PLAYERS.player;
  const begun = gamingInternalContract.beginLink.result.parse(
    await rpc("APP", "beginLink", {
      provider: "faceit",
      state: "s".repeat(32),
      nonce,
      codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      returnTo: redirectUri,
    }),
  );
  if (!begun.ok) throw new Error(begun.error.code);
  const signedIn = buildMockFaceitCallback({ ...begun.data, playerId });
  const proof = {
    kind: "faceit_oauth" as const,
    code: signedIn.get("code") ?? "",
    issuer: signedIn.get("iss") ?? "",
    codeVerifier,
    nonce,
    redirectUri,
  };
  const link = { provider: "faceit" as const, linkId, existingUserLinkIds: [], proof };
  expect(await rpc("APP", "linkAccount", link)).toMatchObject({
    ok: true,
    data: { displayName: "mock_player", created: true },
  });
  await rpc("APP", "updateLinkPreferences", {
    linkId,
    linkRevision: 2,
    publicProfile: true,
    syncLibrary: true,
    paused: false,
  });
  await harness.getWorker(INGEST).scheduled({ cron: "* * * * *" });
  expect(await rpc("APP", "getUserGamingSummary", { linkIds: [linkId] })).toMatchObject({
    data: { accounts: [{ publicPath: "/cs2/mock_player", sync: { status: "ok" } }] },
  });
  const card = { linkId, matchId: MOCK_FACEIT_ROOMS.withFriend };
  expect(await send("APP", "getCs2MatchCard", card)).toMatchObject({
    ok: true,
    data: { result: "win", roundsWon: 13 },
  });
  const stored = await everythingStored();
  expect(stored).toContain(playerId);
  for (const secret of [...Object.values(MOCK_FACEIT_PRIVATE), "mock_friend"]) {
    expect(stored).not.toContain(secret);
  }

  const profile = "/cs2/mock_player";
  const room = MOCK_FACEIT_ROOMS.withFriend;
  const pages = [profile, `${profile}/match/${room}`].flatMap((page) => [page, `/fr${page}`]);
  for (const page of pages) {
    const response = await visit(page);
    expect(response.status, page).toBe(200);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    const html = await response.text();
    const isFrench = page.startsWith("/fr/");
    expect(html).toContain(`<html lang="${isFrench ? "fr" : "en"}">`);
    expect(html).toContain(isFrench ? "Données provenant de FACEIT." : "Data from FACEIT.");
    expect(html).toContain("mock_player");
    expect(html).toContain("Mirage");
    expect(html).toContain("13–7");
    for (const secret of [...Object.values(MOCK_FACEIT_PRIVATE), "mock_friend", playerId]) {
      expect(html, page).not.toContain(secret);
    }
  }
  expect(await (await visit(profile)).text()).toMatch(/Level 8.*1688 Elo.*Elo of 1688 on/s);
  expect((await visit("/cs2/Mock_Player")).status).toBe(404);

  expect((await post(profile, "https://evil.example")).status).toBe(403);
  const refreshed = await post(profile, ORIGIN);
  expect([refreshed.status, refreshed.headers.get("location")]).toEqual([303, profile]);
  // Queued for the Cron, and the page from before the refresh is not shown any more.
  expect(await (await visit(profile)).text()).toContain("Updating");
  await harness.getWorker(INGEST).scheduled({ cron: "* * * * *" });
  expect(await (await visit(profile)).text()).toContain("You can refresh again from");
  for (const page of pages) expect((await visit(page)).status, page).toBe(200);

  const start = await visit("/fr/opt-out/faceit/start");
  expect(start.status).toBe(302);
  const authorizeUrl = start.headers.get("location") ?? "";
  const returned = buildMockFaceitCallback({ authorizeUrl, playerId });
  // FACEIT knows this one address, so the language comes back in the state.
  const callback = "/opt-out/faceit/callback";
  expect(new URL(authorizeUrl).searchParams.get("redirect_uri")).toBe(ORIGIN + callback);
  const asked = await visit(`${callback}?${returned.toString()}`);
  expect([asked.status, asked.headers.get("referrer-policy")]).toEqual([200, "same-origin"]);
  expect(await asked.text()).toContain("Retirer vos données FACEIT");
  expect((await visit(profile)).status).toBe(200);
  const form = Object.fromEntries(returned);
  expect((await post(callback, "null", form)).status).toBe(403);
  const done = await post(callback, ORIGIN, form);
  expect([done.status, done.headers.get("set-cookie")]).toEqual([200, null]);
  expect(await done.text()).toContain("Votre demande est traitée");
  for (const page of pages) expect((await visit(page)).status, page).toBe(404);
  expect(await everythingStored()).not.toContain(playerId);
  expect(await query("select room_id from cs2_match")).toEqual([]);
}, 30_000);

test("Dota 2 of a Steam account is read once its owner asks, and deleted when they stop", async () => {
  const { dota2Player, dota2Friend } = MOCK_STEAM_IDS;
  const linkId = "worker-link-0004";
  const friendId = "worker-link-0005";
  await linkSteam(linkId, dota2Player);
  await linkSteam(friendId, dota2Friend);
  const summary = async () =>
    gamingInternalContract.getUserGamingSummary.result.parse(
      await rpc("APP", "getUserGamingSummary", { linkIds: [linkId] }),
    );
  const turn = (id: string, linkRevision: number, syncDota2: boolean) =>
    rpc("APP", "updateLinkPreferences", {
      linkId: id,
      linkRevision,
      publicProfile: false,
      syncLibrary: true,
      syncDota2,
      paused: false,
    });
  const list = () => send("APP", "listDota2Matches", { linkIds: [linkId], limit: 10 });

  // Linking Steam alone reads no match.
  await harness.getWorker(INGEST).scheduled({ cron: "* * * * *" });
  expect(await summary()).toMatchObject({
    data: { accounts: [{ dota2: null, sync: { status: "ok" } }] },
  });
  expect(await query("select match_id from dota2_match")).toEqual([]);

  for (const id of [linkId, friendId]) {
    expect(await turn(id, 2, true)).toMatchObject({ ok: true });
  }
  await harness.getWorker(INGEST).scheduled({ cron: "* * * * *" });
  const [ranked, turbo] = [
    MOCK_DOTA2_MATCHES.rankedWithFriend,
    MOCK_DOTA2_MATCHES.turboAgainstFriend,
  ].map(String);
  expect(await list()).toMatchObject({
    ok: true,
    data: {
      items: [
        { linkId, matchId: ranked, isRanked: true, hero: { name: "Anti-Mage" }, result: "win" },
        { linkId, matchId: turbo, isRanked: false, gameMode: 23, side: "radiant" },
      ],
      nextCursor: null,
    },
  });
  expect(await summary()).toMatchObject({
    data: {
      accounts: [
        { publicPath: null, dota2: { sync: { status: "ok" }, recent: { matches: 2, wins: 2 } } },
      ],
    },
  });
  expect(await send("APP", "getDota2MatchCard", { linkId, matchId: ranked })).toMatchObject({
    ok: true,
    data: { kills: 12, goldPerMinute: 612 },
  });
  const both = { viewerLinkIds: [friendId], targetLinkIds: [linkId], limit: 10 };
  expect(await send("APP", "getSharedDota2Matches", both)).toMatchObject({
    data: {
      items: [
        { matchId: ranked, sameTeam: true, viewerCard: { hero: { name: "Axe" } } },
        { matchId: turbo, sameTeam: false, viewerCard: { side: "dire", result: "loss" } },
      ],
      total: 2,
    },
  });
  const stored = await everythingStored();
  expect(stored).toContain(ranked);
  expect(stored).not.toContain(String(MOCK_DOTA2_STRANGER));
  expect(stored).not.toContain(String(MOCK_DOTA2_MATCHES.ofStrangers));

  expect(await turn(linkId, 3, false)).toMatchObject({ ok: true });
  expect(await list()).toMatchObject({ data: { items: [] } });
  expect(await summary()).toMatchObject({ data: { accounts: [{ dota2: null }] } });
  expect(
    await query(
      `select link_id as link, count(*)::int as matches
       from dota2_match join platform_account on id = platform_account_id group by link_id`,
    ),
  ).toEqual([{ link: friendId, matches: 2 }]);
  await rpc("APP", "unlinkAccount", { linkId: friendId });
  expect(await query("select match_id from dota2_match")).toEqual([]);
}, 60_000);

test("a call ends at its deadline while the database leaves a TLS handshake unanswered", async () => {
  const started = Date.now();
  const linkIds = ["worker-link-0001"];
  const answer = await rpc("STUCK_APP", "getUserGamingSummary", { linkIds }, 500);
  const took = Date.now() - started;
  expect(answer).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  // A wrong setting would answer the same, but at once.
  expect(took).toBeGreaterThanOrEqual(500);
  expect(took).toBeLessThan(3_000);
});
