import { createHash } from "node:crypto";
import {
  gamingInternalContract,
  type Call,
  type GamingInternalProps,
} from "@mytuums-gaming/contract";
import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { buildMockChesscomCallback, MOCK_CHESS_CODES } from "@mytuums-gaming/providers/mock-server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBindings } from "./bindings.js";
import { startProviders } from "./providers.js";
import type { GamingEnv } from "../src/config.js";
import { createInternalService } from "../src/internal-service.js";

// Linking, reading and unlinking a Chess.com account over RPC. gaming-ingest reads the numbers:
// apps/gaming-ingest/tests/chesscom.int.test.ts.

const { accountSync, chessProfile, chessRating, endedLink, platformAccount } = schema;
const app: GamingInternalProps = { caller: "core-app", environment: "test" };

let database: TestDatabase;
let providers: Awaited<ReturnType<typeof startProviders>>;
let env: GamingEnv;
let fakes: ReturnType<typeof fakeBindings>;
let service: ReturnType<typeof createInternalService>;
const logged: string[] = [];
/** Every code, as MyTuums sent it. */
const codes: string[] = [];

beforeAll(async () => {
  [database, providers] = await Promise.all([createTestDatabase(), startProviders()]);
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(JSON.stringify(line)));
  }
});
afterAll(async () => {
  await providers.close();
  await database.drop();
  // Of every test above: what identifies a player or a sign-in is in no line.
  const lines = logged.join("\n");
  for (const secret of ["Planted", "planted", "mock-", ...codes]) {
    expect(lines).not.toContain(secret);
  }
  expect(lines).toContain('"provider":"chesscom"');
});
beforeEach(async () => {
  fakes = fakeBindings();
  env = {
    ...fakes.bindings,
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    CHESSCOM_LINKING_STATUS: "live",
    CHESSCOM_CLIENT_ID: "mock-client",
    CHESSCOM_CLIENT_SECRET: "mock-client-secret",
    ...providers.env,
  };
  service = createInternalService(env, app);
  providers.requests.length = 0;
  await withDb(database.migratorUrl, async (db) => {
    for (const table of [platformAccount, endedLink]) await db.delete(table);
  });
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
const call = (): Call => ({
  requestId: crypto.randomUUID(),
  deadline: new Date(Date.now() + 10_000).toISOString(),
});
const code = (expected: string) => ({ ok: false, error: { code: expected } });

const codeVerifier = "v".repeat(43);
const begin = {
  provider: "chesscom" as const,
  state: "s".repeat(32),
  nonce: "n".repeat(32),
  codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
  returnTo: "https://mytuums.com/settings/gaming/callback/chesscom",
};
/** What MyTuums sends after a sign-in at Chess.com. */
async function linkInput({
  subject = "planted-subject",
  username = "Planted_One",
  existingUserLinkIds = [],
}: { subject?: string; username?: string; existingUserLinkIds?: string[] } = {}) {
  const begun = await service.beginLink(call(), begin);
  if (!begun.ok) throw new Error(begun.error.code);
  const { authorizeUrl } = begun.data;
  const callback = buildMockChesscomCallback({ authorizeUrl, subject, username });
  const proof = {
    kind: "chesscom_oauth" as const,
    code: callback.get("code") ?? "",
    codeVerifier,
    nonce: begin.nonce,
    redirectUri: begin.returnTo,
  };
  codes.push(proof.code);
  return { provider: "chesscom" as const, linkId: newId(), existingUserLinkIds, proof };
}
async function linked(change?: Parameters<typeof linkInput>[0]) {
  const input = await linkInput(change);
  const answer = await service.linkAccount(call(), input);
  if (!answer.ok) throw new Error(answer.error.code);
  const [account] = await inDb((db) =>
    db.select().from(platformAccount).where(eq(platformAccount.linkId, input.linkId)),
  );
  return { linkId: input.linkId, accountId: account?.id ?? "" };
}
/** What a sync of gaming-ingest leaves. */
const synced = (accountId: string) =>
  inDb(async (db) => {
    await db
      .update(accountSync)
      .set({
        sourceState: "visible",
        lastSuccessAt: new Date(),
        nextSyncAt: sql`now() + interval '1 day'`,
        priorityTier: 1,
        cursor: { player: "a", stats: "b" },
      })
      .where(eq(accountSync.platformAccountId, accountId));
    await db.insert(chessProfile).values({
      platformAccountId: accountId,
      playerId: "7",
      title: "GM",
      league: "Legend",
      puzzleHighest: 2450,
    });
    await db.insert(chessRating).values({
      platformAccountId: accountId,
      mode: "rapid",
      current: 1512,
      best: 1572,
      wins: 30,
      losses: 20,
      draws: 5,
    });
  });
const syncOf = async (accountId: string) =>
  (
    await inDb((db) =>
      db.select().from(accountSync).where(eq(accountSync.platformAccountId, accountId)),
    )
  )[0];
const count = (table: Parameters<Database["$count"]>[0]) => inDb((db) => db.$count(table));
/** Give it what the contract parsed, as MyTuums does. */
async function summaryOf(linkId: string) {
  const answer = gamingInternalContract.getUserGamingSummary.result.parse(
    await service.getUserGamingSummary(call(), { linkIds: [linkId] }),
  );
  if (!answer.ok) throw new Error(answer.error.code);
  return answer.data.accounts[0];
}

describe("linking a Chess.com account", () => {
  test("is closed unless it is opened, and then asks nobody and stores nothing", async () => {
    const input = await linkInput();
    const closed = createInternalService({ ...env, CHESSCOM_LINKING_STATUS: undefined }, app);
    expect(await closed.beginLink(call(), begin)).toMatchObject(code("PROVIDER_DISABLED"));
    expect(await closed.linkAccount(call(), input)).toMatchObject(code("PROOF_INVALID"));
    expect(providers.requests).toEqual([]);
    expect(await count(platformAccount)).toBe(0);
  });

  test("stores the account hidden, with its first sync due, and sends no message", async () => {
    const input = await linkInput();
    const created = { displayName: "Planted_One", created: true, reusedLinkId: null };
    expect(await service.linkAccount(call(), input)).toEqual({ ok: true, data: created });
    const [account] = await inDb((db) => db.select().from(platformAccount));
    expect(account).toMatchObject({
      provider: "chesscom",
      providerAccountId: "planted-subject",
      displayName: "Planted_One",
      publicProfile: false,
    });
    expect(await syncOf(account?.id ?? "")).toMatchObject({ scope: "chess", priorityTier: 0 });
    // The queues have parallel consumers, which Chess.com does not allow.
    expect(fakes.sent).toEqual([]);
    expect(await summaryOf(input.linkId)).toMatchObject({
      provider: "chesscom",
      steam: null,
      topRanks: [],
      chess: null,
      sync: { status: "queued" },
    });

    // A retry whose first answer was lost: Chess.com takes a code once, so it must not be asked.
    providers.requests.length = 0;
    expect(await service.linkAccount(call(), input)).toEqual({
      ok: true,
      data: { ...created, created: false },
    });
    expect(providers.requests).toEqual([]);
  });

  test("a code that is used, or belongs to another sign-in, is refused", async () => {
    const used = await linkInput();
    await service.linkAccount(call(), used);
    const refused = [{ ...used, linkId: newId() }];
    for (const change of [{ codeVerifier: "w".repeat(43) }, { nonce: "m".repeat(32) }]) {
      const input = await linkInput({ subject: "planted-other" });
      refused.push({ ...input, proof: { ...input.proof, ...change } });
    }
    for (const input of refused) {
      expect(await service.linkAccount(call(), input)).toMatchObject(code("PROOF_INVALID"));
    }
    const input = await linkInput({ subject: "planted-other" });
    const proof = { ...input.proof, code: MOCK_CHESS_CODES.serverError };
    expect(await service.linkAccount(call(), { ...input, proof })).toMatchObject(
      code("PROVIDER_UNAVAILABLE"),
    );
    expect(await count(platformAccount)).toBe(1);
  });

  test("an account that somebody else holds stays theirs", async () => {
    const { linkId } = await linked();
    expect(
      await service.linkAccount(call(), await linkInput({ username: "Planted_Two" })),
    ).toMatchObject(code("ALREADY_LINKED"));
    expect(await summaryOf(linkId)).toMatchObject({ displayName: "Planted_One" });
  });

  test("signing in again follows a new name and syncs at once, unless it is paused", async () => {
    const { linkId, accountId } = await linked();
    await synced(accountId);
    // A sync that runs now keeps its lease, or a second one could ask Chess.com next to it.
    const lease = { leaseId: "running", leaseUntil: new Date(Date.now() + 60_000) };
    await inDb((db) => db.update(accountSync).set(lease));
    const again = (username: string) => linkInput({ username, existingUserLinkIds: [linkId] });
    expect(await service.linkAccount(call(), await again("Planted_Two"))).toMatchObject({
      data: { displayName: "Planted_Two", created: false, reusedLinkId: linkId },
    });
    expect(await summaryOf(linkId)).toMatchObject({ displayName: "Planted_Two" });
    const due = await syncOf(accountId);
    expect(due).toMatchObject({ cursor: {}, priorityTier: 0, ...lease });
    expect(due?.nextSyncAt?.getTime()).toBeLessThanOrEqual(Date.now() + 1000);

    const paused = { syncLibrary: true, publicProfile: false, paused: true };
    await service.updateLinkPreferences(call(), { linkId, linkRevision: 1, ...paused });
    await service.linkAccount(call(), await again("Planted_Three"));
    expect(await syncOf(accountId)).toMatchObject({ nextSyncAt: null });
  });
});

test("signing in again to an account whose name was not found starts it afresh", async () => {
  const { linkId, accountId } = await linked();
  await synced(accountId);
  // What a sync leaves once somebody else has the name.
  const gone = { sourceState: "not_found", failures: 2, lastErrorCode: "TIMEOUT" } as const;
  await inDb((db) => db.update(accountSync).set(gone));
  await service.linkAccount(call(), await linkInput({ existingUserLinkIds: [linkId] }));
  // With the old number still pinned, every later sync would say "not found" again.
  expect(await count(chessProfile)).toBe(0);
  expect(await syncOf(accountId)).toMatchObject({
    sourceState: "unknown",
    lastSuccessAt: null,
    failures: 0,
    lastErrorCode: null,
    cursor: {},
  });
  expect(await summaryOf(linkId)).toMatchObject({ chess: null, sync: { status: "queued" } });
});

describe("a linked Chess.com account", () => {
  test("shows its numbers, and a refresh makes it due without a message", async () => {
    const { linkId, accountId } = await linked();
    await synced(accountId);
    expect(await summaryOf(linkId)).toMatchObject({
      steam: null,
      sync: { status: "ok" },
      chess: {
        title: "GM",
        league: "Legend",
        rapid: { current: 1512, best: 1572, wins: 30, losses: 20, draws: 5 },
        blitz: null,
        bullet: null,
        daily: null,
        puzzleHighest: 2450,
        puzzleRushBest: null,
      },
    });
    expect(await service.requestRefresh(call(), { linkId })).toMatchObject({ ok: true });
    expect(await summaryOf(linkId)).toMatchObject({ sync: { status: "queued" } });
    expect(fakes.sent).toEqual([]);
  });

  test("has no numbers once Chess.com no longer finds the player", async () => {
    const { linkId, accountId } = await linked();
    await synced(accountId);
    await inDb((db) => db.update(accountSync).set({ sourceState: "not_found" }));
    expect(await summaryOf(linkId)).toMatchObject({ chess: null });
  });

  test("has no public page, whatever its owner asks for", async () => {
    const { linkId, accountId } = await linked();
    await synced(accountId);
    const wished = { syncLibrary: true, publicProfile: true, paused: false };
    expect(
      await service.updateLinkPreferences(call(), { linkId, linkRevision: 1, ...wished }),
    ).toEqual({ ok: true, data: { appliedRevision: 1 } });
    expect(await summaryOf(linkId)).toMatchObject({ publicPath: null, chess: { title: "GM" } });
  });

  test("leaves nothing behind when it is unlinked", async () => {
    const { linkId, accountId } = await linked();
    await synced(accountId);
    expect(await service.unlinkAccount(call(), { linkId })).toEqual({
      ok: true,
      data: { removed: true },
    });
    for (const table of [platformAccount, accountSync, chessProfile, chessRating]) {
      expect(await count(table)).toBe(0);
    }
  });
});
