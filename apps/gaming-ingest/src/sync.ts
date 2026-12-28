import { newId, riotSearchKey, schema, type Database, type Transaction } from "@mytuums-gaming/db";
import { emitStructuredEvent, safeErrorDetails } from "@mytuums-gaming/observability";
import { ProviderError, RIOT_PLATFORMS, type RiotAccount } from "@mytuums-gaming/providers";
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import * as z from "zod";
import { isRiotPlatform, listNewMatches, readMatches, type GameTarget } from "./matches.js";
import { QUEUED_LEASE, type RiotSyncMessage } from "./messages.js";
import { askRiot, inDb, reportFailure, RiotLimited, type Run } from "./run.js";
import { isIngestible, storeRanks, type Game } from "./store.js";

const { accountSync, platformAccount, RIOT_SYNC_SCOPES } = schema;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Twice a day, so that no day of the rank chart is missed when a sync comes a little late. */
const GAME_SYNC_MS = DAY_MS / 2;
/** A due row waits this long in a queue before the Cron sends it again. */
const QUEUED_FOR = sql`interval '15 minutes'`;
/** Longer than a run can take, so nobody else begins while it lasts. */
const LEASE_END = sql`now() + interval '10 minutes'`;
/** What one `sendBatch` takes. */
const CLAIMS_PER_RUN = 100;
/** Matches that a sync reads itself. More are left to a backfill. */
const MATCHES_PER_SYNC = 20;
/**
 * Any account host knows every account.
 * shortcut: one host counts all these calls; ask the nearest of `RIOT_PLATFORMS` when it gets full.
 */
const ACCOUNT_HOST = "europe";
/** A message whose database failed comes back after this. */
const RETRY_SECONDS = 60;
/** `createBatch` answers it for an ID that is taken. */
const ALREADY_EXISTS = 10405;

type SyncUpdate = PgUpdateSetSource<typeof accountSync>;

/** What one sync of a game leaves for the next. Anything else counts as nothing. */
const cursorSchema = z.object({ readUntil: z.coerce.date() }).partial().catch({});
export const readUntilOf = (cursor: (typeof accountSync.$inferSelect)["cursor"]) =>
  cursorSchema.parse(cursor).readUntil ?? null;

/** Up to a tenth later, so accounts linked together drift apart. */
const inAbout = (delayMs: number) => new Date(Date.now() + delayMs * (1 + Math.random() / 10));

/** Nobody is reading the row, or it only waits in a queue. */
const isFree = or(isNull(accountSync.leaseUntil), lt(accountSync.leaseUntil, sql`now()`));

/**
 * The most urgent due rows of Riot. It names Riot's scopes although the provider says the same:
 * `account_sync_riot_due_idx` serves only that, and Steam's queue stays out of it.
 */
export function findDueSyncs(db: Pick<Database, "select">) {
  return db
    .select({ platformAccountId: accountSync.platformAccountId, scope: accountSync.scope })
    .from(accountSync)
    .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
    .where(
      and(
        lte(accountSync.nextSyncAt, sql`now()`),
        isFree,
        inArray(accountSync.scope, RIOT_SYNC_SCOPES),
        isIngestible,
      ),
    )
    .orderBy(asc(accountSync.priorityTier), asc(accountSync.nextSyncAt))
    .limit(CLAIMS_PER_RUN)
    .for("update", { of: accountSync, skipLocked: true });
}

/** Marks the due rows as queued, so that the next minute does not send them again. */
export function claimDueSyncs(db: Database): Promise<RiotSyncMessage[]> {
  return db.transaction(async (tx) => {
    const due = await findDueSyncs(tx);
    const messages: RiotSyncMessage[] = [];
    for (const scope of RIOT_SYNC_SCOPES) {
      const accountIds = due.filter((row) => row.scope === scope).map((it) => it.platformAccountId);
      if (accountIds.length === 0) continue;
      await tx
        .update(accountSync)
        .set({ leaseId: QUEUED_LEASE, leaseUntil: sql`now() + ${QUEUED_FOR}` })
        .where(
          and(eq(accountSync.scope, scope), inArray(accountSync.platformAccountId, accountIds)),
        );
      for (const platformAccountId of accountIds) {
        messages.push({ kind: "sync", platformAccountId, scope });
      }
    }
    return messages;
  });
}

/** Null when there is nothing to do: not due, being read, paused, or unlinked. */
function claimSync(db: Database, { platformAccountId, scope }: RiotSyncMessage) {
  const row = and(
    eq(accountSync.platformAccountId, platformAccountId),
    eq(accountSync.scope, scope),
  );
  const leaseId = newId();
  return db.transaction(async (tx) => {
    const [due] = await tx
      .select({
        accountId: platformAccount.id,
        idNamespace: platformAccount.idNamespace,
        puuid: platformAccount.providerAccountId,
        platform: accountSync.platformRouting,
        cursor: accountSync.cursor,
        failures: accountSync.failures,
      })
      .from(accountSync)
      .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
      .where(
        and(
          row,
          lte(accountSync.nextSyncAt, sql`now()`),
          or(isFree, eq(accountSync.leaseId, QUEUED_LEASE)),
          isIngestible,
        ),
      )
      .for("update", { of: accountSync, skipLocked: true });
    if (!due) return null;
    await tx.update(accountSync).set({ leaseId, leaseUntil: LEASE_END }).where(row);
    return { ...due, scope, leaseId };
  });
}
type Claim = NonNullable<Awaited<ReturnType<typeof claimSync>>>;

/**
 * Ends the lease with what `work` returns. Does nothing when the account was unlinked, or its lease
 * taken over, while Riot was asked; drops the answer when it was paused, or moved to another region.
 */
function finish(
  db: Database,
  claim: Claim,
  work: (tx: Transaction) => Promise<SyncUpdate> | SyncUpdate,
): Promise<void> {
  const row = and(
    eq(accountSync.platformAccountId, claim.accountId),
    eq(accountSync.scope, claim.scope),
    eq(accountSync.leaseId, claim.leaseId),
  );
  return db.transaction(async (tx) => {
    // The account before its sync row: the order in which an unlink locks them.
    const [account] = await tx
      .select({ paused: platformAccount.paused, syncLibrary: platformAccount.syncLibrary })
      .from(platformAccount)
      .where(eq(platformAccount.id, claim.accountId))
      .for("no key update");
    const [leased] = await tx
      .select({ platform: accountSync.platformRouting })
      .from(accountSync)
      .where(row);
    if (!account || !leased) return;
    // The account moved while this read the old region: the row stays due for the new one.
    const hasMoved = leased.platform !== claim.platform;
    const update = account.paused || !account.syncLibrary || hasMoved ? {} : await work(tx);
    await tx
      .update(accountSync)
      .set({ leaseId: null, leaseUntil: null, ...update })
      .where(row);
  });
}

const succeeded = (nextInMs: number, update: SyncUpdate): SyncUpdate => ({
  priorityTier: 1,
  nextSyncAt: inAbout(nextInMs),
  failures: 0,
  lastErrorCode: null,
  ...update,
});

/** `rev` is part of the key of every cached page, so what a sync changed shows at once. */
export const raiseRev = (tx: Transaction, accountId: string) =>
  tx
    .update(platformAccount)
    .set({ rev: sql`${platformAccount.rev} + 1` })
    .where(eq(platformAccount.id, accountId));

interface ActiveGame {
  scope: Game;
  region: string;
  platformRouting: string;
}

/** Stores the name and where each game is played. Returns the games that were not known. */
async function storeAccount(
  tx: Transaction,
  { accountId }: Claim,
  account: RiotAccount,
  games: ActiveGame[],
): Promise<Game[]> {
  const { gameName, tagLine } = account;
  const name = { displayName: gameName, tagLine, searchKey: riotSearchKey(gameName, tagLine) };
  // Riot can leave a name out, and then the stored one stays.
  const renamed =
    gameName === "" || tagLine === ""
      ? []
      : await tx
          .update(platformAccount)
          .set(name)
          .where(
            and(
              eq(platformAccount.id, accountId),
              sql`(${platformAccount.displayName}, ${platformAccount.tagLine}, ${platformAccount.searchKey})
                is distinct from (${name.displayName}, ${name.tagLine}, ${name.searchKey})`,
            ),
          )
          .returning({ id: platformAccount.id });

  // `finish` holds the account's lock, so no other run adds a row in between.
  const rows = await tx
    .select({ scope: accountSync.scope, platformRouting: accountSync.platformRouting })
    .from(accountSync)
    .where(eq(accountSync.platformAccountId, accountId));
  const platforms = new Map(rows.map((row) => [row.scope, row.platformRouting]));
  const changed = games.filter((it) => platforms.get(it.scope) !== it.platformRouting);
  for (const { scope, region, platformRouting } of changed) {
    const due = { priorityTier: 0, nextSyncAt: sql`now()` };
    await tx
      .insert(accountSync)
      .values({ platformAccountId: accountId, scope, region, platformRouting, ...due })
      .onConflictDoUpdate({
        target: [accountSync.platformAccountId, accountSync.scope],
        set: { region, platformRouting, ...due },
      });
  }
  if (renamed.length > 0 || changed.length > 0) await raiseRev(tx, accountId);
  return changed.map(({ scope }) => scope);
}

/**
 * The name of an account and where it plays, once a day. Each game has its own key, and one that is
 * refused or at its limit must not stop what the other one brings. So everything that was found is
 * stored first, and only then does the failure leave, for `handleSync` to try the account again.
 */
async function syncRiotAccount(run: Run, claim: Claim): Promise<number> {
  const { puuid } = claim;
  const failures = new Map<Game, ProviderError | RiotLimited>();
  /** Undefined when the key of `game` got no answer. */
  async function attempt<T>(game: Game, asked: Promise<T>): Promise<T | undefined> {
    try {
      return await asked;
    } catch (error) {
      if (!(error instanceof ProviderError || error instanceof RiotLimited)) throw error;
      failures.set(game, error);
    }
  }

  const askAccount = (game: Game) =>
    attempt(
      game,
      askRiot(run, game, ACCOUNT_HOST, "account", (riot) =>
        riot.getAccountByPuuid(ACCOUNT_HOST, puuid),
      ),
    );
  let account = await askAccount("lol");
  // Any key can ask this, but the same one would only fail again.
  const hasTwoKeys = run.riot.lol.keySlot !== run.riot.tft.keySlot;
  if (account === undefined && hasTwoKeys) account = await askAccount("tft");

  const games: ActiveGame[] = [];
  for (const scope of account ? (["lol", "tft"] as const) : []) {
    if (failures.has(scope)) continue;
    const active = await attempt(
      scope,
      askRiot(run, scope, ACCOUNT_HOST, "active_region", (riot) =>
        riot.getActiveRegion(ACCOUNT_HOST, scope, puuid),
      ),
    );
    // A game that is not played gets no row, so nothing ever reads it.
    if (active) games.push({ scope, region: active.region, platformRouting: active.platform });
  }

  const [failure, other] = failures.values();
  // `handleSync` logs the first one.
  if (other instanceof ProviderError) {
    const { requestId, priority } = run;
    reportFailure(other, { requestId, scope: claim.scope, operation: priority });
  }
  // One key that knows nobody proves nothing while the other has not answered.
  if (!account && failure) throw failure;
  let added: Game[] = [];
  await inDb(run, (db) =>
    finish(db, claim, async (tx) => {
      if (!account) return succeeded(DAY_MS, { sourceState: "not_found" });
      added = await storeAccount(tx, claim, account, games);
      // Keeps the lease, which `handleSync` ends when it writes down the failure.
      if (failure) return { sourceState: "visible", leaseId: claim.leaseId, leaseUntil: LEASE_END };
      return succeeded(DAY_MS, { sourceState: "visible", lastSuccessAt: new Date() });
    }),
  );
  if (added.length > 0) {
    // Whoever waits for the account waits for its games too. If this fails, the Cron sends them.
    await run.bindings.queues[run.priority].sendBatch(
      added.map((scope) => ({
        body: { kind: "sync", platformAccountId: claim.accountId, scope },
      })),
    );
  }
  if (failure) throw failure;
  return 1;
}

/** Reads what is left in steps of its own. One at a time: the ID of a day exists once. */
async function startBackfill(run: Run, { accountId, game }: GameTarget): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  // The game first, because an account's ID can begin with "-", which an instance's may not.
  const id = `${game}-${accountId}-${day}`;
  const { errors } = await run.bindings.backfills.createBatch({
    instances: [{ id, params: { platformAccountId: accountId, game } }],
  });
  if (errors.some(({ code }) => code !== ALREADY_EXISTS)) {
    throw new Error("The backfill did not start.");
  }
}

/** The ranks and the newest matches of one game. */
async function syncGame(run: Run, claim: Claim, game: Game): Promise<number> {
  const { platform } = claim;
  const end = (update: SyncUpdate) =>
    inDb(run, (db) =>
      finish(db, claim, async (tx) => {
        await raiseRev(tx, claim.accountId);
        return succeeded(GAME_SYNC_MS, update);
      }),
    );
  /** Only ends the lease: after a pause and a resume, the next sync still looks for what is unread. */
  const release = () => inDb(run, (db) => finish(db, claim, () => ({})));
  // The account's own sync has not found this game, so there is no host to ask.
  if (!isRiotPlatform(platform)) {
    await end({ sourceState: "not_found" });
    return 0;
  }
  const target: GameTarget = { ...claim, game, platform, readUntil: readUntilOf(claim.cursor) };
  const readAt = new Date();

  const league = game === "lol" ? "getLolLeagueEntries" : "getTftLeagueEntries";
  const entries = await askRiot(run, game, platform, `${game}_league`, (riot) =>
    riot[league](platform, target.puuid),
  );
  const { region } = RIOT_PLATFORMS[platform];
  const isThere = await inDb(run, (db) => storeRanks(db, target, { game, region, entries }));
  // Unlinked or paused in the meantime: nothing more is asked about it.
  if (!isThere) {
    await release();
    return 0;
  }

  const matchIds = await listNewMatches(run, target);
  const count = await readMatches(run, target, matchIds.slice(0, MATCHES_PER_SYNC));
  if (count === null) {
    await release();
    return 0;
  }
  const isComplete = matchIds.length <= MATCHES_PER_SYNC;
  if (!isComplete) await startBackfill(run, target);
  await end({
    sourceState: "visible",
    lastSuccessAt: readAt,
    // Until a backfill has read the rest, the next sync looks for it again.
    cursor: isComplete ? { readUntil: readAt.toISOString() } : claim.cursor,
  });
  return count;
}

function recordFailure(db: Database, claim: Claim, code: string): Promise<void> {
  const failures = claim.failures + 1;
  const backoffMs = Math.min(5 * MINUTE_MS * 2 ** Math.min(failures - 1, 10), DAY_MS);
  return finish(db, claim, () => ({
    failures,
    lastErrorCode: code,
    nextSyncAt: inAbout(backoffMs),
  }));
}

/** Back to its queue without a failure: it was only not its turn. */
const postpone = (db: Database, claim: Claim, seconds: number) =>
  finish(db, claim, () => ({
    leaseId: QUEUED_LEASE,
    leaseUntil: sql`now() + make_interval(secs => ${seconds}) + ${QUEUED_FOR}`,
  }));

/**
 * What a message asks for. Returns null when the message is done with, whatever came of it, or how
 * many seconds later it should come again.
 */
export async function handleSync(run: Run, message: RiotSyncMessage): Promise<number | null> {
  const started = Date.now();
  const { scope } = message;
  const { requestId, priority } = run;
  const about = { requestId, scope, operation: priority };
  let claim: Claim | null = null;
  try {
    claim = await inDb(run, (db) => claimSync(db, message));
    if (!claim) return null;
    const count =
      scope === "riot_account"
        ? await syncRiotAccount(run, claim)
        : await syncGame(run, claim, scope);
    emitStructuredEvent({
      ...about,
      event: "riot_ingest_completed",
      level: "info",
      service: "gaming-ingest",
      outcome: "ok",
      count,
      durationMs: Date.now() - started,
    });
    return null;
  } catch (error) {
    const isLimited = error instanceof RiotLimited;
    if (!isLimited) reportFailure(error, about);
    // Without a claim the database is what failed, so there is nothing to write down.
    if (!claim) return RETRY_SECONDS;
    const mine = claim;
    try {
      if (isLimited) {
        await inDb(run, (db) => postpone(db, mine, error.retryAfterSeconds));
        return error.retryAfterSeconds;
      }
      const code =
        error instanceof ProviderError
          ? error.code
          : (safeErrorDetails(error).dbCode ?? "INTERNAL");
      await inDb(run, (db) => recordFailure(db, mine, code));
      return null;
    } catch (cause) {
      reportFailure(cause, about);
      return RETRY_SECONDS;
    }
  }
}
