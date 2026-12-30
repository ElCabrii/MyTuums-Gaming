import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import type { GamingInternalProps } from "@mytuums-gaming/contract";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { fakeBindings } from "../tests/bindings.js";
import type { GamingEnv } from "./config.js";
import { runCron } from "./cron.js";
import { createInternalService } from "./internal-service.js";
import { createPublicService } from "./public-service.js";

/** Stands in for the database and every provider, and must hear nothing. */
let server: Server;
let connections = 0;
let env: GamingEnv;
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
    ...fakeBindings().bindings,
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: `postgres://user:hunter@${host}/gating_test`,
    STEAM_WEB_API_KEY: "key",
    STEAM_API_BASE_URL: `http://${host}`,
  };
});
afterAll(() => server.close());

const call = () => ({
  requestId: crypto.randomUUID(),
  deadline: new Date(Date.now() + 10_000).toISOString(),
});
const linkId = "a".repeat(16);
const accountId = "b".repeat(16);
const app: GamingInternalProps = { caller: "core-app", environment: "test" };
const statsWeb = { caller: "stats-web", environment: "test" } as const;
const preferences = { linkId, linkRevision: 2, publicProfile: false, syncLibrary: true };
const proof = {
  kind: "steam_openid",
  params: {},
  expectedReturnTo: "https://mytuums.com/link",
} as const;

test("maintenance refuses every write before the database or Steam is reached", async () => {
  const frozen: GamingEnv = { ...env, MAINTENANCE_MODE: "writes-blocked" };
  const service = createInternalService(frozen, app);
  const stats = createPublicService(frozen, statsWeb);
  const answers = [
    await service.linkAccount(call(), {
      provider: "steam",
      linkId,
      existingUserLinkIds: [],
      proof,
    }),
    await service.unlinkAccount(call(), { linkId }),
    await service.updateLinkPreferences(call(), { ...preferences, paused: false }),
    await service.requestRefresh(call(), { linkId }),
    await stats.requestPublicRefresh(call(), { accountId, game: "lol" }),
    await stats.beginOptOut(call(), { locale: "en" }),
    await stats.completeOptOut(call(), { code: "code", state: "s".repeat(32) }),
  ];
  for (const answer of answers) {
    expect(answer).toMatchObject({ ok: false, error: { code: "MAINTENANCE" } });
  }
  expect(connections).toBe(0);
});

test("the Cron does not even look at the journal while writes are blocked", async () => {
  const { bindings } = fakeBindings();
  const list = vi.spyOn(bindings.STATE_BUCKET, "list");
  const ready = { ...env, ...bindings, PRIVACY_HMAC_KEY: "k".repeat(32) };
  await runCron({ ...ready, MAINTENANCE_MODE: "writes-blocked" });
  expect(list).not.toHaveBeenCalled();
  await runCron({ ...ready, INGEST_MODE: "paused" });
  const { calls } = list.mock;
  expect(calls.map(([options]) => options?.prefix)).toEqual([
    "opt-out/riot/global/1/",
    "opt-out/faceit/global/1/",
  ]);
});

test("a refresh is refused, without using up its cooldown, while ingestion is paused", async () => {
  const paused: GamingEnv = { ...env, INGEST_MODE: "paused" };
  const unavailable = { ok: false, error: { code: "UNAVAILABLE" } };
  const refresh = createInternalService(paused, app).requestRefresh(call(), { linkId });
  expect(await refresh).toMatchObject(unavailable);
  const stats = createPublicService(paused, statsWeb);
  expect(await stats.requestPublicRefresh(call(), { accountId, game: "lol" })).toMatchObject(
    unavailable,
  );
  expect(connections).toBe(0);
});

test("a caller from another environment, or without the right, is refused", async () => {
  const wrongEnvironment = createInternalService(env, { ...app, environment: "production" });
  expect(await wrongEnvironment.unlinkAccount(call(), { linkId })).toMatchObject({
    error: { code: "UNAVAILABLE" },
  });
  expect(await createInternalService(env, app).reconcileLinks(call(), { limit: 10 })).toMatchObject(
    { error: { code: "INVALID_ARGUMENT" } },
  );
  // What a binding without props, or with another service's, would send.
  for (const props of ["{}", '{"caller":"stats-web","environment":"test"}']) {
    // SAFETY: deliberately wrong props; the service must check them itself.
    const service = createInternalService(env, JSON.parse(props) as GamingInternalProps);
    expect(await service.unlinkAccount(call(), { linkId })).toMatchObject({ ok: false });
  }
  expect(connections).toBe(0);
});

test("invalid arguments are refused", async () => {
  const service = createInternalService(env, app);
  const refused = { ok: false, error: { code: "INVALID_ARGUMENT" } };
  expect(await service.unlinkAccount(call(), { linkId: "short" })).toMatchObject(refused);
  expect(
    await service.unlinkAccount({ requestId: "no-uuid", deadline: "" }, { linkId }),
  ).toMatchObject(refused);
  expect(connections).toBe(0);
});

test("a call whose deadline has passed opens no connection", async () => {
  const late = { ...call(), deadline: new Date(Date.now() - 1).toISOString() };
  const service = createInternalService(env, app);
  const stats = createPublicService(env, statsWeb);
  const answers = [
    await service.getSteamLibrary(late, { linkId, sort: "recent", limit: 1 }),
    await service.getUserGamingSummary(late, { linkIds: [linkId] }),
    await service.unlinkAccount(late, { linkId }),
    await stats.health(late),
  ];
  for (const answer of answers) {
    expect(answer).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  }
  expect(connections).toBe(0);
});

test("a database that never answers is given up at the deadline, with no connection left", async () => {
  const open = new Set<Socket>();
  const silent = createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket)).resume();
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const address = silent.address();
  if (!(address instanceof Object)) throw new Error("No port.");
  const DATABASE_URL = `postgres://user:hunter@127.0.0.1:${address.port}/gating_test`;
  const service = createInternalService({ ...env, DATABASE_URL }, app);

  // The clock stands still until the server has the connection, however busy this machine is.
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const accepted = once(silent, "connection");
    const late = { ...call(), deadline: new Date(Date.now() + 200).toISOString() };
    const answer = service.getUserGamingSummary(late, { linkIds: [linkId] });
    // An answer before that is a failure, and must not leave the test waiting.
    await Promise.race([accepted, answer]);
    expect(open.size).toBe(1);
    // Node fires about one timer in ten a millisecond early: here the timers run one ahead.
    vi.setSystemTime(Date.now() - 1);
    vi.advanceTimersToNextTimer();
    expect(Date.now()).toBe(Date.parse(late.deadline));
    expect(await answer).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  } finally {
    vi.useRealTimers();
    log.mockRestore();
    silent.close();
  }
  await expect.poll(() => open.size).toBe(0);
});

test("beginLink sends Steam the exact return address and its origin as the realm", async () => {
  const input = {
    state: "s".repeat(32),
    nonce: "n".repeat(32),
    codeChallenge: "c".repeat(43),
    returnTo: "https://mytuums.com/settings/link?state=abc",
  };
  const service = createInternalService(env, app);
  const answer = await service.beginLink(call(), { ...input, provider: "steam" });
  if (!answer.ok) throw new Error(answer.error.code);
  const url = new URL(answer.data.authorizeUrl);
  expect(url.origin + url.pathname).toBe("https://steamcommunity.com/openid/login");
  expect(url.searchParams.get("openid.return_to")).toBe(input.returnTo);
  expect(url.searchParams.get("openid.realm")).toBe("https://mytuums.com");
});

test("while FACEIT is closed nothing of it is read, for MyTuums or for stats-web", async () => {
  const service = createInternalService(env, app);
  const page = { items: [], nextCursor: null };
  const links = { viewerLinkIds: [linkId], targetLinkIds: [linkId] };
  expect(await service.listCs2Matches(call(), { linkIds: [linkId], limit: 5 })).toEqual({
    ok: true,
    data: page,
  });
  expect(await service.getSharedCs2Matches(call(), { ...links, limit: 5 })).toEqual({
    ok: true,
    data: { ...page, total: 0, totalIsCapped: false },
  });
  expect(await service.getCs2MatchCard(call(), { linkId, matchId: "1-room" })).toMatchObject({
    error: { code: "NOT_FOUND" },
  });
  expect(connections).toBe(0);
});

test("nobody is sent to Riot while its sign-in is closed", async () => {
  const input = {
    provider: "riot" as const,
    state: "s".repeat(32),
    nonce: "n".repeat(32),
    codeChallenge: "c".repeat(43),
    returnTo: "https://mytuums.com/link/riot",
  };
  const disabled = { ok: false, error: { code: "PROVIDER_DISABLED" } };
  expect(await createInternalService(env, app).beginLink(call(), input)).toMatchObject(disabled);
  const stats = createPublicService(env, statsWeb);
  expect(await stats.beginOptOut(call(), { locale: "fr" })).toMatchObject(disabled);
  expect(await stats.completeOptOut(call(), { code: "code", state: "s".repeat(32) })).toEqual({
    ok: true,
    data: { status: "unavailable" },
  });
  expect(connections).toBe(0);
});

test.each(["chesscom", "faceit"] as const)(
  "nobody who asks for %s is sent to Steam, or anywhere else",
  async (provider) => {
    const input = {
      provider,
      state: "s".repeat(32),
      nonce: "n".repeat(32),
      codeChallenge: "c".repeat(43),
      returnTo: `https://mytuums.com/settings/gaming/callback/${provider}`,
    };
    expect(await createInternalService(env, app).beginLink(call(), input)).toEqual({
      ok: false,
      error: { code: "PROVIDER_DISABLED" },
    });
    expect(connections).toBe(0);
  },
);

test("a dead database throws without details, and health reports UNAVAILABLE", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(createInternalService(env, app).unlinkAccount(call(), { linkId })).rejects.toThrow(
    /^gaming-api failed to answer unlinkAccount\.$/,
  );
  const stats = createPublicService(env, statsWeb);
  expect(await stats.health(call())).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(JSON.stringify(log.mock.calls)).not.toContain("hunter");
  log.mockRestore();
});
