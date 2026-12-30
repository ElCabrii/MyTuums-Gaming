import { detachMatches, newId, schema, withDb, type Database } from "@mytuums-gaming/db";
import { asAdmin, createTestDatabase, type TestDatabase } from "@mytuums-gaming/db/testing";
import { createRiotApiClient } from "@mytuums-gaming/providers";
import {
  MOCK_RIOT_ACCOUNTS as PUUIDS,
  MOCK_RIOT_MATCHES as MATCHES,
  startMockProviderServer,
  type MockProviderServer,
} from "@mytuums-gaming/providers/mock-server";
import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { runBackfill, type BackfillStep } from "../src/backfill.js";
import { readConfig, type IngestVariables } from "../src/config.js";
import { runCron, runQueue } from "../src/ingest.js";
import { RateLimiter, type Lease, type Priority } from "../src/limiter.js";
import { QUEUED_LEASE, type RiotSyncMessage } from "../src/messages.js";
import { startRun, type IngestBindings } from "../src/run.js";
import { storeMatch } from "../src/store.js";
import { findDueSyncs } from "../src/sync.js";

// The sync itself, in Node: real Postgres and PgBouncer, the loopback mock, and stand-ins for the
// bindings of Cloudflare. The built Worker is tested in worker.int.test.ts.

const { accountSync, currentRank, match, matchParticipant, platformAccount, rankSnapshot } = schema;
type AccountName = keyof typeof PUUIDS;

let database: TestDatabase;
let riot: MockProviderServer;
let env: IngestVariables;
const logged: string[] = [];

/** What was asked of Riot, as "<key slot>:<host> <method>". */
const asked: string[] = [];
/** Runs once Riot has answered this method, and before anything of the answer is stored. */
const afterAnswer = new Map<string, () => Promise<void> | void>();
type Limiter = Pick<RateLimiter, "acquire" | "report">;
let limiter: Limiter;
let sent: { priority: Priority; body: RiotSyncMessage }[] = [];
let backfills: Parameters<IngestBindings["backfills"]["createBatch"]>[0]["instances"] = [];

const queueOf = (priority: Priority) => ({
  sendBatch(messages: { body: RiotSyncMessage }[]) {
    sent.push(...messages.map(({ body }) => ({ priority, body })));
    return Promise.resolve();
  },
});
const bindings: IngestBindings = {
  limiterOf: (name) => ({
    acquire(request) {
      const lease = limiter.acquire(request, Date.now());
      if (lease.granted) asked.push(`${name} ${request.method}`);
      return lease;
    },
    async report(report) {
      limiter.report(report, Date.now());
      await afterAnswer.get(report.method)?.();
    },
  }),
  queues: { interactive: queueOf("interactive"), background: queueOf("background") },
  backfills: {
    createBatch({ instances }) {
      const isTaken = instances.some(({ id }) => backfills.some((it) => it.id === id));
      if (!isTaken) backfills.push(...instances);
      return Promise.resolve({ errors: isTaken ? [{ code: 10405 }] : [] });
    },
  },
};
/** For the tests with more matches than the mock's limits let through in a moment. */
const noLimits = () => {
  limiter = { acquire: () => ({ granted: true }), report() {} };
};

beforeAll(async () => {
  [database, riot] = await Promise.all([
    createTestDatabase(),
    startMockProviderServer({ port: 0 }),
  ]);
  env = {
    ENVIRONMENT: "test",
    MAINTENANCE_MODE: "off",
    INGEST_MODE: "on",
    DATABASE_URL: database.pooledUrl,
    STEAM_WEB_API_KEY: "mock-key",
    RIOT_API_KEY: "mock-key",
    RIOT_API_BASE_URL: riot.origin,
  };
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(JSON.stringify(line)));
  }
});
afterAll(async () => {
  await riot.close();
  await database.drop();
});
beforeEach(async () => {
  limiter = new RateLimiter(() => {}, undefined, Date.now());
  for (const list of [asked, logged]) list.length = 0;
  afterAnswer.clear();
  sent = [];
  backfills = [];
  await withDb(database.migratorUrl, async (db) => {
    await db.execute(sql`delete from match`);
    await db.execute(sql`delete from platform_account`);
  });
});

const inDb = <T>(work: (db: Database) => Promise<T>) => withDb(database.appUrl, work);

/** What linkAccount will do: the account, and its first sync due now. */
async function link(name: AccountName): Promise<string> {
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
/** What unlinkAccount will do. */
const unlink = (id: string) =>
  inDb((db) =>
    db.transaction(async (tx) => {
      const account = eq(platformAccount.id, id);
      await tx.select().from(platformAccount).where(account).for("update");
      await detachMatches(tx, id);
      await tx.delete(platformAccount).where(account);
    }),
  );
/** What updateLinkPreferences does. */
const pause = (id: string) =>
  inDb((db) =>
    db.transaction(async (tx) => {
      await tx.update(platformAccount).set({ paused: true }).where(eq(platformAccount.id, id));
      await tx
        .update(accountSync)
        .set({ nextSyncAt: null })
        .where(eq(accountSync.platformAccountId, id));
    }),
  );

const syncOf = (platformAccountId: string, scope: RiotSyncMessage["scope"]): RiotSyncMessage => ({
  kind: "sync",
  platformAccountId,
  scope,
});
/** Delivers one message, and says what became of it: "acked", or the seconds until its return. */
async function deliver(
  body: RiotSyncMessage,
  priority: Priority = "interactive",
  change: Partial<IngestVariables> = {},
) {
  let outcome: "acked" | number | null = null;
  const message = {
    body,
    ack: () => void (outcome = "acked"),
    retry: ({ delaySeconds }: { delaySeconds: number }) => void (outcome = delaySeconds),
  };
  await runQueue({ ...env, ...change }, bindings, {
    queue: `mytuums-gaming-test-${priority}`,
    messages: [message],
  });
  return outcome;
}
/** Links an account and delivers its first message and all that follow from it. */
async function linkAndSync(name: AccountName): Promise<string> {
  const id = await link(name);
  expect(await deliver(syncOf(id, "riot_account"))).toBe("acked");
  await deliverAll();
  return id;
}
async function deliverAll() {
  for (let next = sent.shift(); next; next = sent.shift()) {
    expect(await deliver(next.body, next.priority)).toBe("acked");
  }
}
const makeDue = (id: string) =>
  inDb((db) =>
    db
      .update(accountSync)
      .set({ nextSyncAt: sql`now()` })
      .where(eq(accountSync.platformAccountId, id)),
  );

const syncRows = (id: string) =>
  inDb((db) =>
    db
      .select()
      .from(accountSync)
      .where(eq(accountSync.platformAccountId, id))
      .orderBy(accountSync.scope),
  );
const syncRow = async (id: string, scope: RiotSyncMessage["scope"]) =>
  (await syncRows(id)).find((row) => row.scope === scope);
const accountRow = async (id: string) =>
  (await inDb((db) => db.select().from(platformAccount).where(eq(platformAccount.id, id))))[0];
const matchesOf = async (id: string) =>
  (
    await inDb((db) =>
      db
        .select({ id: match.providerMatchId })
        .from(match)
        .innerJoin(matchParticipant, eq(matchParticipant.matchId, match.id))
        .where(eq(matchParticipant.platformAccountId, id))
        .orderBy(match.providerMatchId),
    )
  ).map((row) => row.id);

/** Everything in a table that a sync writes, as text. */
const dump = (tables: string[]) =>
  inDb(async (db) => {
    let text = "";
    for (const table of tables) {
      const { rows } = await db.execute<{ all: string | null }>(
        sql`select json_agg(it)::text as "all" from ${sql.identifier(table)} it`,
      );
      text += rows[0]?.all ?? "";
    }
    return text;
  });
const WRITTEN = ["match", "match_participant", "current_rank", "rank_snapshot", "account_sync"];
/** Every PUUID of the mock begins with "mock-", and every name with "Mock ". */
const PERSONAL = /mock-|Mock /;

describe("a first sync", () => {
  test("finds the name, where each game is played, the ranks and the matches", async () => {
    const id = await link("both");
    expect(await deliver(syncOf(id, "riot_account"))).toBe("acked");
    expect(asked).toEqual([
      "shared:europe account",
      "shared:europe active_region",
      "shared:europe active_region",
    ]);
    expect(await accountRow(id)).toMatchObject({
      displayName: "Mock both",
      tagLine: "MOCK",
      searchKey: "mock both#mock",
      rev: 2,
    });
    const place = { region: "euw", platformRouting: "euw1", priorityTier: 0 };
    expect(await syncRows(id)).toMatchObject([
      { scope: "lol", ...place },
      { scope: "riot_account", sourceState: "visible", priorityTier: 1, leaseId: null },
      { scope: "tft", ...place },
    ]);
    // As urgent as the message that led to them.
    expect(sent).toEqual([
      { priority: "interactive", body: syncOf(id, "lol") },
      { priority: "interactive", body: syncOf(id, "tft") },
    ]);

    await deliverAll();
    const { lolShared, lolRemake, tftShared } = MATCHES;
    // Neither the custom game, nor the one of a tournament.
    expect(await matchesOf(id)).toEqual([lolShared, lolRemake, tftShared]);
    expect(backfills).toEqual([]);
    const today = new Date().toISOString().slice(0, 10);
    const lol = { game: "lol", queue: "RANKED_SOLO_5x5", region: "euw", tier: "GOLD" };
    const tft = { game: "tft", queue: "RANKED_TFT", tier: "PLATINUM", division: "III" };
    const ranks = [
      { ...lol, division: "II", leaguePoints: 0, wins: 51, losses: 47 },
      { ...tft, leaguePoints: 41 },
    ];
    await inDb(async (db) => {
      expect(await db.select().from(currentRank).orderBy(currentRank.game)).toMatchObject(ranks);
      expect(await db.select().from(rankSnapshot).orderBy(rankSnapshot.game)).toMatchObject(
        ranks.map((rank) => ({ ...rank, capturedOn: today })),
      );
      const [played] = await db.select().from(match).where(eq(match.providerMatchId, tftShared));
      expect(played).toMatchObject({ game: "tft", platform: "euw1", queueId: 1160, setNumber: 19 });
      const sides = await db
        .select()
        .from(matchParticipant)
        .where(eq(matchParticipant.matchId, played?.id ?? ""));
      // Eight played it, and seven of them are not linked.
      expect(sides).toMatchObject([
        { platformAccountId: id, participantNo: 0, placement: 1, teamNo: 1 },
      ]);
    });
    const synced = await syncRow(id, "lol");
    expect(synced).toMatchObject({ sourceState: "visible", failures: 0, leaseId: null });
    expect(synced?.lastSuccessAt).not.toBeNull();
    // What the site shows has changed, and the key of its cached pages with it.
    expect((await accountRow(id))?.rev).toBe(4);
  });

  test("leaves no PUUID and no name of anyone in a row, a message or a log line", async () => {
    await linkAndSync("both");
    await makeDue((await linkAndSync("friend")) ?? "");
    await runCron(env, bindings);
    expect(sent).toHaveLength(3);
    expect(await dump(WRITTEN)).toContain(MATCHES.lolShared);
    expect(await dump(WRITTEN)).not.toMatch(PERSONAL);
    expect(JSON.stringify(sent)).not.toMatch(PERSONAL);
    expect(logged.length).toBeGreaterThan(6);
    expect(logged.join("\n")).not.toMatch(PERSONAL);
  });

  test("asks the host of the region where a game is played, and skips one that is not", async () => {
    const id = await linkAndSync("tftOnly");
    expect((await syncRows(id)).map((row) => row.scope)).toEqual(["riot_account", "tft"]);
    expect(await syncRow(id, "tft")).toMatchObject({ region: "oce", platformRouting: "oc1" });
    expect(asked.slice(3)).toEqual([
      "shared:oc1 tft_league",
      "shared:sea tft_match_ids",
      "shared:sea tft_match",
    ]);
    expect(await matchesOf(id)).toEqual([MATCHES.tftOceania]);
  });
});

test("with a key for each game, no call of one is sent or counted with the key of the other", async () => {
  env = { ...env, RIOT_LOL_API_KEY: "lol-key", RIOT_TFT_API_KEY: "tft-key" };
  const fetched = vi.spyOn(globalThis, "fetch");
  try {
    await linkAndSync("both");
    const calls = fetched.mock.calls.map(([url, init]) => {
      const path = new URL(url instanceof Request ? url.url : url).pathname;
      return `${new Headers(init?.headers).get("x-riot-token")} ${path.replace(/\/[^/]*$/, "")}`;
    });
    const ofGame = (game: string) => new RegExp(`^${game}-key /(${game}/|riot/account/)`);
    expect(calls).toHaveLength(asked.length);
    expect(calls.filter((it) => !ofGame("lol").test(it) && !ofGame("tft").test(it))).toEqual([]);
    // The account itself is asked for once, with the key of League of Legends.
    expect(calls.filter((it) => it.includes("/riot/account/"))).toEqual([
      "lol-key /riot/account/v1/accounts/by-puuid",
      "lol-key /riot/account/v1/region/by-game/lol/by-puuid",
      "tft-key /riot/account/v1/region/by-game/tft/by-puuid",
    ]);
    expect(asked.filter((it) => !/^(lol|tft):\w+ (\1_|account|active_region)/.test(it))).toEqual(
      [],
    );
  } finally {
    fetched.mockRestore();
    env = { ...env, RIOT_LOL_API_KEY: undefined, RIOT_TFT_API_KEY: undefined };
  }
});

describe("with a key for each game, when that of one fails", () => {
  const TWO_KEYS = { RIOT_LOL_API_KEY: "lol-key", RIOT_TFT_API_KEY: "tft-key" };
  /** Riot answers `key` with this from now on, and any other key as always. Returns how to end it. */
  function refuse(key: string, answer: () => Response) {
    const mock = globalThis.fetch;
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((url, init) =>
        new Headers(init?.headers).get("x-riot-token") === key
          ? Promise.resolve(answer())
          : mock(url, init),
      );
    return () => fetched.mockRestore();
  }

  test.each([
    { broken: "tft", healthy: "lol" },
    { broken: "lol", healthy: "tft" },
  ] as const)(
    "a refused $broken key stops neither the Riot ID nor $healthy, and is tried again",
    async ({ broken, healthy }) => {
      const id = await link("both");
      const restore = refuse(`${broken}-key`, () => new Response("{}", { status: 403 }));
      try {
        expect(await deliver(syncOf(id, "riot_account"), "interactive", TWO_KEYS)).toBe("acked");
      } finally {
        restore();
      }
      expect(await accountRow(id)).toMatchObject({ displayName: "Mock both", tagLine: "MOCK" });
      expect(await syncRows(id)).toHaveLength(2);
      expect(await syncRow(id, healthy)).toMatchObject({ region: "euw", platformRouting: "euw1" });
      expect(sent).toEqual([{ priority: "interactive", body: syncOf(id, healthy) }]);
      const row = await syncRow(id, "riot_account");
      expect(row).toMatchObject({ failures: 1, lastErrorCode: "UNAUTHORIZED", leaseId: null });
      const waitMs = (row?.nextSyncAt?.getTime() ?? 0) - Date.now();
      expect(waitMs).toBeGreaterThan(4 * 60_000);
      expect(waitMs).toBeLessThan(6 * 60_000);

      // The key works again. The other game is known by now, so it gets no second message.
      sent = [];
      await makeDue(id);
      expect(await deliver(syncOf(id, "riot_account"), "interactive", TWO_KEYS)).toBe("acked");
      expect(sent).toEqual([{ priority: "interactive", body: syncOf(id, broken) }]);
      expect(await syncRow(id, "riot_account")).toMatchObject({ failures: 0, lastErrorCode: null });
    },
  );

  test("a TFT key at its limit only sends the message back, once the rest is stored", async () => {
    const id = await link("both");
    const headers = { "X-Rate-Limit-Type": "application", "Retry-After": "97" };
    const restore = refuse("tft-key", () => new Response("{}", { status: 429, headers }));
    try {
      expect(await deliver(syncOf(id, "riot_account"), "interactive", TWO_KEYS)).toBe(97);
    } finally {
      restore();
    }
    expect(await accountRow(id)).toMatchObject({ displayName: "Mock both" });
    expect(await syncRow(id, "lol")).toMatchObject({ platformRouting: "euw1" });
    expect(sent).toEqual([{ priority: "interactive", body: syncOf(id, "lol") }]);
    expect(await syncRow(id, "riot_account")).toMatchObject({ failures: 0, leaseId: QUEUED_LEASE });
  });

  test("an account that is paused in the meantime gets nothing, and no failure either", async () => {
    const id = await link("both");
    afterAnswer.set("account", () => pause(id));
    const restore = refuse("tft-key", () => new Response("{}", { status: 403 }));
    try {
      expect(await deliver(syncOf(id, "riot_account"), "interactive", TWO_KEYS)).toBe("acked");
    } finally {
      restore();
    }
    expect(await accountRow(id)).toMatchObject({ displayName: "" });
    expect(await syncRows(id)).toMatchObject([
      { scope: "riot_account", failures: 0, leaseId: null, nextSyncAt: null },
    ]);
  });
});

describe("a later sync", () => {
  test("reads no match twice, and drops a rank that Riot no longer lists", async () => {
    const id = await linkAndSync("both");
    asked.length = 0;
    await makeDue(id);
    expect(await deliver(syncOf(id, "tft"))).toBe("acked");
    // The custom game of last week is before the last reading too.
    expect(asked).toEqual(["shared:euw1 tft_league", "shared:europe tft_match_ids"]);

    await inDb((db) => db.update(platformAccount).set({ providerAccountId: PUUIDS.unranked }));
    await makeDue(id);
    expect(await deliver(syncOf(id, "tft"))).toBe("acked");
    await inDb(async (db) => {
      expect(await db.select().from(currentRank)).toMatchObject([{ game: "lol" }]);
      expect(await db.$count(rankSnapshot)).toBe(2);
    });
  });

  test("follows a new Riot ID", async () => {
    const id = await linkAndSync("renamed");
    await inDb((db) =>
      db.update(platformAccount).set({ displayName: "Old", searchKey: "old#mock" }),
    );
    await makeDue(id);
    await deliver(syncOf(id, "riot_account"));
    expect(await accountRow(id)).toMatchObject({
      displayName: "Mock new name",
      searchKey: "mock new name#mock",
    });
    // Its games were known, so nothing else is asked for.
    expect(sent).toEqual([]);
  });

  test("a region that changes while the old one is read stays due", async () => {
    const id = await linkAndSync("lolOnly");
    await makeDue(id);
    // What the account's own sync does when Riot names another region.
    afterAnswer.set("lol_league", async () => {
      await inDb((db) =>
        db
          .update(accountSync)
          .set({ region: "na", platformRouting: "na1", priorityTier: 0, nextSyncAt: sql`now()` })
          .where(and(eq(accountSync.platformAccountId, id), eq(accountSync.scope, "lol"))),
      );
    });
    expect(await deliver(syncOf(id, "lol"))).toBe("acked");
    afterAnswer.clear();
    const row = await syncRow(id, "lol");
    expect(row).toMatchObject({ platformRouting: "na1", priorityTier: 0, leaseId: null });
    expect(row?.nextSyncAt?.getTime()).toBeLessThanOrEqual(Date.now());

    asked.length = 0;
    expect(await deliver(syncOf(id, "lol"))).toBe("acked");
    expect(asked[0]).toBe("shared:na1 lol_league");
    expect((await syncRow(id, "lol"))?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now());
  });

  test("a message for a row that is not due, or that is being read, does nothing", async () => {
    const id = await linkAndSync("lolOnly");
    asked.length = 0;
    expect(await deliver(syncOf(id, "lol"))).toBe("acked");
    await makeDue(id);
    const [first, second] = await Promise.all([
      deliver(syncOf(id, "lol")),
      deliver(syncOf(id, "lol")),
    ]);
    expect([first, second]).toEqual(["acked", "acked"]);
    expect(asked).toEqual(["shared:euw1 lol_league", "shared:europe lol_match_ids"]);
  });
});

describe("two linked players of one match", () => {
  test("whoever links later adds their own side to the same match, and takes it away again", async () => {
    const both = (await linkAndSync("both")) ?? "";
    const before = await dump(["match"]);
    expect(await inDb((db) => db.$count(matchParticipant))).toBe(3);
    const friend = await linkAndSync("friend");
    expect(await dump(["match"])).toBe(before);
    expect(await matchesOf(friend)).toEqual([MATCHES.lolShared, MATCHES.tftShared]);
    expect(await matchesOf(both)).toHaveLength(3);
    const sides = () =>
      inDb((db) =>
        db
          .select({
            id: matchParticipant.platformAccountId,
            no: matchParticipant.participantNo,
            kills: matchParticipant.kills,
          })
          .from(matchParticipant)
          .innerJoin(match, eq(match.id, matchParticipant.matchId))
          .where(eq(match.providerMatchId, MATCHES.lolShared))
          .orderBy(matchParticipant.participantNo),
      );
    // The mock gives the first player, `both`, all the kills. The other eight have no row.
    const friendSide = { id: friend, no: 1, kills: 0 };
    expect(await sides()).toEqual([{ id: both, no: 0, kills: 7 }, friendSide]);

    await unlink(both);
    expect(await sides()).toEqual([friendSide]);
    const again = await linkAndSync("both");
    expect(await sides()).toEqual([{ id: again, no: 0, kills: 7 }, friendSide]);
    expect(await matchesOf(again ?? "")).toHaveLength(3);
  });

  test("a player who is paused is not added by the other's sync", async () => {
    const friend = await link("friend");
    await pause(friend);
    await linkAndSync("both");
    expect(await matchesOf(friend)).toEqual([]);
  });

  const waitingForLocks = () =>
    asAdmin(async (client) => {
      const { rows } = await client.query<{ waiting: number }>(
        `select count(*)::int as waiting from pg_stat_activity
         where usename = $1 and wait_event_type = 'Lock'`,
        [database.appRole],
      );
      return rows[0]?.waiting;
    });

  test.each(["before", "after"])(
    "the last player of a stored match unlinks just %s another takes its rows",
    async (moment) => {
      const client = createRiotApiClient({ apiKey: "mock-key", baseUrl: riot.origin });
      const { data: found } = await client.getLolMatch("europe", MATCHES.lolShared);
      if (found.status !== "found") throw new Error("The mock has no such match.");
      const ids = { both: await link("both"), friend: await link("friend") };
      const targetOf = (name: "both" | "friend") => ({
        accountId: ids[name],
        idNamespace: "global",
        puuid: PUUIDS[name],
      });
      // Paused, so that the other's sync neither adds nor locks this account.
      await inDb((db) =>
        db.update(platformAccount).set({ paused: true }).where(eq(platformAccount.id, ids.both)),
      );
      expect(await inDb((db) => storeMatch(db, targetOf("friend"), found))).toBe(true);
      await inDb(async (db) => {
        await db.update(platformAccount).set({ paused: sql`not ${platformAccount.paused}` });
      });

      let stored: Promise<boolean> | undefined;
      const store = async () => {
        stored = inDb((db) => storeMatch(db, targetOf("both"), found));
        await expect.poll(waitingForLocks).toBe(1);
      };
      await inDb((db) =>
        db.transaction(async (tx) => {
          const account = eq(platformAccount.id, ids.friend);
          await tx.select().from(platformAccount).where(account).for("update");
          // The first statement of `detachMatches`: the match is still there, and its rows locked.
          await tx.select().from(matchParticipant).for("update");
          if (moment === "before") await store();
          await detachMatches(tx, ids.friend);
          if (moment === "after") await store();
          await tx.delete(platformAccount).where(account);
        }),
      );
      expect(await stored).toBe(true);
      expect(await matchesOf(ids.both)).toEqual([MATCHES.lolShared]);
      expect(await inDb((db) => db.$count(match))).toBe(1);
      expect(await inDb((db) => db.$count(matchParticipant))).toBe(1);
    },
  );
});

describe("an account that goes while Riot is asked", () => {
  test.each(["account", "lol_league", "lol_match_ids", "lol_match"])(
    "leaves nothing behind when it is unlinked during %s",
    async (method) => {
      const id = await link("both");
      afterAnswer.set(method, async () => {
        afterAnswer.clear();
        await unlink(id);
      });
      expect(await deliver(syncOf(id, "riot_account"))).toBe("acked");
      await deliverAll();
      expect(await dump(WRITTEN)).toBe("");
      expect(logged.join("\n")).not.toContain("riot_ingest_failed");
    },
  );

  test("gets nothing written once it is paused", async () => {
    const id = await link("both");
    afterAnswer.set("lol_match", () => pause(id));
    await deliver(syncOf(id, "riot_account"));
    await deliverAll();
    expect(await matchesOf(id)).toEqual([]);
    expect(await inDb((db) => db.$count(match))).toBe(0);
    expect(await syncRow(id, "lol")).toMatchObject({
      nextSyncAt: null,
      leaseId: null,
      lastSuccessAt: null,
    });
  });
});

describe("when Riot does not answer", () => {
  test("a limit sends the message back for as long as Riot asks, and is no failure", async () => {
    const id = await link("rateLimitedApplication");
    expect(await deliver(syncOf(id, "riot_account"))).toBe(97);
    expect(await syncRow(id, "riot_account")).toMatchObject({
      leaseId: QUEUED_LEASE,
      failures: 0,
    });
    // The next message does not even ask.
    asked.length = 0;
    expect(await deliver(syncOf(id, "riot_account"))).toBeGreaterThan(90);
    expect(asked).toEqual([]);
    expect(logged.join("\n")).toContain('"outcome":"application"');
  });

  test("an error is written down, and the row is tried again later", async () => {
    const id = await link("serverError");
    expect(await deliver(syncOf(id, "riot_account"))).toBe("acked");
    const row = await syncRow(id, "riot_account");
    expect(row).toMatchObject({ failures: 1, lastErrorCode: "SERVER_ERROR", leaseId: null });
    expect(row?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(logged.join("\n")).toContain('"operation":"account","outcome":"SERVER_ERROR"');
  });

  test("a database that fails sends the message back", async () => {
    const id = await link("both");
    const DATABASE_URL = "postgres://nobody:nothing@127.0.0.1:1/missing_test";
    expect(await deliver(syncOf(id, "riot_account"), "background", { DATABASE_URL })).toBe(60);
    expect(asked).toEqual([]);
  });
});

test("a message of another shape is dropped, and says so", async () => {
  const wrong = { ...syncOf(newId(), "lol"), puuid: PUUIDS.both };
  expect(await deliver(wrong)).toBe("acked");
  expect(logged.join("\n")).toContain('"outcome":"BAD_MESSAGE"');
  expect(logged.join("\n")).not.toMatch(PERSONAL);
});

describe("the Cron", () => {
  const steamAccount = async () => {
    const id = newId();
    await inDb(async (db) => {
      await db.insert(platformAccount).values({
        id,
        provider: "steam",
        providerAccountId: "76561190000000001",
        displayName: "Steam",
        linkId: newId(),
        linkedAt: new Date(),
      });
      await db.insert(accountSync).values(
        (["library", "profile"] as const).map((scope) => ({
          platformAccountId: id,
          scope,
          priorityTier: 0,
          nextSyncAt: sql`now() - interval '1 day'`,
        })),
      );
    });
    return id;
  };

  test("queues what is due of Riot once, and leaves Steam's rows as they are", async () => {
    const steam = await steamAccount();
    const steamRows = await syncRows(steam);
    const [due, paused] = [await link("both"), await link("friend")];
    await inDb((db) =>
      db.update(platformAccount).set({ paused: true }).where(eq(platformAccount.id, paused)),
    );
    await runCron(env, bindings);
    await runCron(env, bindings);
    expect(sent).toEqual([{ priority: "background", body: syncOf(due, "riot_account") }]);
    expect(await syncRows(steam)).toEqual(steamRows);
    expect(await syncRow(due, "riot_account")).toMatchObject({ leaseId: QUEUED_LEASE });
    expect(logged.at(-1)).toContain('"operation":"schedule","outcome":"ok","count":0');

    // Someone who waits does not wait for the background queue.
    expect(await deliver(syncOf(due, "riot_account"), "interactive")).toBe("acked");
    expect(asked).toHaveLength(3);
  });

  test("a message that was lost is sent again", async () => {
    const id = await link("both");
    await runCron(env, bindings);
    await inDb((db) =>
      db.update(accountSync).set({ leaseUntil: sql`now() - interval '1 second'` }),
    );
    await runCron(env, bindings);
    expect(sent.map(({ body }) => body.platformAccountId)).toEqual([id, id]);
  });

  test("a queue that is down is reported and not thrown, because Steam's run comes after it", async () => {
    await link("both");
    const sendBatch = () => Promise.reject(new Error("The queue is down."));
    const queues = { ...bindings.queues, background: { sendBatch } };
    await runCron(env, { ...bindings, queues });
    expect(logged.at(-1)).toContain('"event":"riot_ingest_failed"');
  });

  test.each<Partial<IngestVariables>>([
    { INGEST_MODE: "paused" },
    { MAINTENANCE_MODE: "writes-blocked" },
  ])("%o stops the Cron and the queues, and the row stays due", async (change) => {
    const id = await link("both");
    const before = await syncRows(id);
    await runCron({ ...env, ...change }, bindings);
    expect(await deliver(syncOf(id, "riot_account"), "interactive", change)).toBe("acked");
    expect([sent, asked]).toEqual([[], []]);
    expect(await syncRows(id)).toEqual(before);
  });

  test("20,000 due Steam rows cost Riot's queue nothing", async () => {
    await withDb(database.migratorUrl, async (db) => {
      await db.execute(sql`
        insert into platform_account
          (id, link_id, provider_account_id, provider, display_name, linked_at)
        select id, id, id, case when n <= 5000 then 'riot' else 'steam' end, '', now()
        from generate_series(1, 15000) as n, lpad(n::text, 16, '0') as id`);
      await db.execute(sql`
        insert into account_sync (platform_account_id, scope, priority_tier, next_sync_at)
        select id, scope, case provider when 'riot' then 1 else 0 end,
          case when provider = 'steam' then now() - interval '1 day'
            when id <= lpad('3', 16, '0') then now() - interval '1 minute'
            else now() + interval '1 hour' end
        from platform_account
        join (values ('steam', 'profile'), ('steam', 'library'), ('riot', 'lol'), ('riot', 'tft'))
          as part (provider, scope) using (provider)`);
      await db.execute(sql`analyze platform_account, account_sync`);
    });
    const explain = (query: SQLWrapper) => sql`explain analyze ${query.getSQL()}`;
    const { rows } = await inDb((db) =>
      db.execute<{ "QUERY PLAN": string }>(explain(findDueSyncs(db))),
    );
    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("using account_sync_riot_due_idx");
    expect(plan).not.toMatch(/Seq Scan on (account_sync|platform_account)/);
    expect(plan).not.toContain("Rows Removed by Filter");
    expect(await inDb(findDueSyncs)).toHaveLength(6);
  });
});

describe("a backfill", () => {
  /** The Workflow engine, as far as it matters here. Keeps all that the real one would store. */
  function setUpSteps(before: (name: string) => Promise<void> | void = () => {}) {
    const state: string[] = [];
    const sleeps: number[] = [];
    const step: BackfillStep = {
      async do(name, _config, work) {
        await before(name);
        const result = await work();
        state.push(JSON.stringify([name, result]));
        return result;
      },
      sleep(_name, durationMs) {
        sleeps.push(durationMs);
        return Promise.resolve();
      },
    };
    return { step, state, sleeps };
  }
  const run = (
    id: string,
    step: BackfillStep,
    change: () => Partial<IngestVariables> = () => ({}),
  ) =>
    runBackfill(
      () => startRun(readConfig({ ...env, ...change() }), bindings, "background"),
      { platformAccountId: id, game: "lol" },
      step,
    );
  const stored = (id: string) => matchesOf(id).then((ids) => ids.length);

  test("reads what a first sync left, up to 100 matches in all", async () => {
    noLimits();
    const id = await linkAndSync("veteran");
    expect(await stored(id)).toBe(20);
    const day = new Date().toISOString().slice(0, 10);
    expect(backfills).toEqual([
      { id: `lol-${id}-${day}`, params: { platformAccountId: id, game: "lol" } },
    ]);
    // Until the backfill is done, a sync does not take the rest for read.
    expect((await syncRow(id, "lol"))?.cursor).toEqual({});
    await makeDue(id);
    asked.length = 0;

    const { step, state } = setUpSteps();
    expect(await run(id, step)).toEqual({ status: "done" });
    expect(await stored(id)).toBe(100);
    expect(asked.filter((it) => it.endsWith("lol_match"))).toHaveLength(80);
    expect(state).toHaveLength(10);
    expect(state.join("\n")).not.toMatch(PERSONAL);
    expect(await dump(WRITTEN)).not.toMatch(PERSONAL);

    asked.length = 0;
    expect(await deliver(syncOf(id, "lol"))).toBe("acked");
    expect(asked).toEqual(["shared:euw1 lol_league", "shared:europe lol_match_ids"]);
  }, 30_000);

  test("ends when the account is unlinked, and leaves nothing", async () => {
    noLimits();
    const id = await linkAndSync("veteran");
    let requests = 0;
    afterAnswer.set("lol_match", async () => {
      requests += 1;
      if (requests === 23) await unlink(id);
    });
    const { step, state } = setUpSteps();
    expect(await run(id, step)).toEqual({ status: "stopped" });
    expect(await dump(WRITTEN)).toBe("");
    expect(state.at(-1)).toBe('["matches from 20, try 1",{"status":"stopped"}]');
  }, 30_000);

  test.each<[string, (id: string) => Promise<Partial<IngestVariables>>]>([
    ["the account is paused", (id) => pause(id).then(() => ({}))],
    ["the providers are paused", () => Promise.resolve({ INGEST_MODE: "paused" })],
    ["writes are frozen", () => Promise.resolve({ MAINTENANCE_MODE: "writes-blocked" })],
  ])(
    "ends at its next step once %s, and keeps what it has",
    async (_reason, stop) => {
      noLimits();
      const id = await linkAndSync("veteran");
      let change: Partial<IngestVariables> = {};
      const { step } = setUpSteps(async (name) => {
        if (name.startsWith("matches from 10")) change = await stop(id);
      });
      expect(await run(id, step, () => change)).toEqual({ status: "stopped" });
      expect(await stored(id)).toBe(30);
      expect((await syncRow(id, "lol"))?.cursor).toEqual({});
    },
    30_000,
  );

  test("sleeps while Riot's limits leave no room, and then goes on", async () => {
    noLimits();
    const id = await linkAndSync("lolOnly");
    await inDb((db) => db.delete(match));
    await inDb((db) =>
      db
        .update(accountSync)
        .set({ cursor: {} })
        .where(and(eq(accountSync.platformAccountId, id), eq(accountSync.scope, "lol"))),
    );
    const answers: Lease[] = [{ granted: false, retryAfterMs: 90_500 }];
    limiter = { acquire: () => answers.shift() ?? { granted: true }, report() {} };
    const { step, sleeps } = setUpSteps();
    expect(await run(id, step)).toEqual({ status: "done" });
    expect(sleeps).toEqual([91_000]);
    expect(await stored(id)).toBe(1);
  });
});
