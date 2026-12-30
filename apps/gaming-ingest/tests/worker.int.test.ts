import { fileURLToPath } from "node:url";
import { newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import {
  MOCK_RIOT_ACCOUNTS as PUUIDS,
  MOCK_RIOT_MATCHES as MATCHES,
  startMockProviderServer,
  type MockProviderServer,
} from "@mytuums-gaming/providers/mock-server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestHarness } from "wrangler";
import type { RiotBackfillParams, RiotSyncMessage } from "../src/messages.js";

// The built Worker in workerd, with its real queues, object and Workflow. What a sync stores is
// tested in ingest.int.test.ts: here only that the parts are wired together.

const { accountSync, match, matchParticipant, platformAccount } = schema;
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

interface Env {
  INTERACTIVE_QUEUE: { send(message: RiotSyncMessage): Promise<object> };
  RIOT_BACKFILL: { create(options: { id: string; params: RiotBackfillParams }): Promise<object> };
}

let database: TestDatabase;
let riot: MockProviderServer;
let harness: ReturnType<typeof createTestHarness>;
beforeAll(async () => {
  [database, riot] = await Promise.all([
    createTestDatabase(),
    startMockProviderServer({ port: 0 }),
  ]);
  harness = createTestHarness({
    workers: [
      {
        configPath: path("../wrangler.jsonc"),
        prebuiltWorkerDir: path("../.wrangler/dist"),
        vars: {
          ENVIRONMENT: "test",
          RIOT_API_BASE_URL: riot.origin,
          STEAM_API_BASE_URL: riot.origin,
          FACEIT_API_BASE_URL: riot.origin,
        },
        secrets: {
          DATABASE_URL: database.pooledUrl,
          STEAM_WEB_API_KEY: "mock-steam-key",
          RIOT_LOL_API_KEY: "mock-lol-key",
          RIOT_TFT_API_KEY: "mock-tft-key",
          FACEIT_API_KEY: "mock-faceit-key",
        },
      },
    ],
  });
  await harness.listen();
}, 60_000);
afterAll(async () => {
  await harness.close();
  await riot.close();
  await database.drop();
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);
async function link(name: keyof typeof PUUIDS): Promise<string> {
  const id = newId();
  await inDb(async (db) => {
    await db.insert(platformAccount).values({
      id,
      provider: "riot",
      providerAccountId: PUUIDS[name],
      displayName: "",
      linkId: newId(),
      linkedAt: new Date(),
    });
    await db
      .insert(accountSync)
      .values({ platformAccountId: id, scope: "riot_account", nextSyncAt: sql`now()` });
  });
  return id;
}
const matchesOf = (id: string) =>
  inDb(async (db) => {
    const rows = await db
      .select({ id: match.providerMatchId })
      .from(match)
      .innerJoin(matchParticipant, eq(matchParticipant.matchId, match.id))
      .where(eq(matchParticipant.platformAccountId, id))
      .orderBy(match.providerMatchId);
    return rows.map((row) => row.id);
  });

test("a message and the Cron each bring an account up to date, and a backfill runs to its end", async () => {
  const worker = harness.getWorker();
  const env = await harness.getWorker<Env>().getEnv();
  const slow = { timeout: 30_000, interval: 200 };

  const oceania = await link("tftOnly");
  await worker.scheduled({ cron: "* * * * *" });
  const both = await link("both");
  await env.INTERACTIVE_QUEUE.send({
    kind: "sync",
    platformAccountId: both,
    scope: "riot_account",
  });
  const { lolShared, lolRemake, tftShared, tftOceania } = MATCHES;
  await Promise.all([
    expect.poll(() => matchesOf(both), slow).toEqual([lolShared, lolRemake, tftShared]),
    expect.poll(() => matchesOf(oceania), slow).toEqual([tftOceania]),
  ]);

  // Each key has an object of its own on a host, which never hears of the other's calls.
  for (const [game, other] of [
    ["lol", "tft"],
    ["tft", "lol"],
  ]) {
    const name = `${game}:europe`;
    const object = await worker.getDurableObjectStorage("RATE_LIMITS", { name });
    const [saved] = await object.exec<{ state: string }>("select state from checkpoint");
    expect(saved?.state).toContain(`["${game}_match",`);
    expect(saved?.state).not.toContain(`["${other}_`);
  }

  // As if the sync had left them all to the backfill.
  await expect
    .poll(() => inDb((db) => db.$count(accountSync, sql`lease_id is not null`)), slow)
    .toBe(0);
  await inDb(async (db) => {
    await db.delete(match);
    await db.update(accountSync).set({ cursor: {} });
  });
  const id = `lol-${both}`;
  await using instance = await worker.introspectWorkflowInstance("RIOT_BACKFILL", id);
  await env.RIOT_BACKFILL.create({ id, params: { platformAccountId: both, game: "lol" } });
  await instance.waitForStatus("complete");
  expect(await instance.getOutput()).toEqual({ status: "done" });
  expect(await matchesOf(both)).toEqual([lolShared, lolRemake]);
  expect(await instance.waitForStepResult({ name: "list, try 1" })).toMatchObject({
    status: "done",
    count: 4,
  });

  const logs = harness.getLogs().map(({ message }) => message);
  // The same trigger runs both, one after the other.
  expect(logs.join("\n")).toContain("steam_cron_completed");
  expect(logs.join("\n")).toContain("riot_backfill_step");
  expect(logs.join("\n")).not.toMatch(/mock-|Mock |failed/);
}, 60_000);
