import { EnvironmentMismatchError, newId, schema, type Database } from "@mytuums-gaming/db";
import {
  emitStructuredEvent,
  reportBackendFailure,
  safeErrorDetails,
} from "@mytuums-gaming/observability";
import {
  createIgdbExternalClient,
  createSteamWebApiClient,
  detectHiddenPlaytime,
  ProviderError,
  type SteamGame,
  type SteamPlayerSummary,
  type SteamWebApiClient,
} from "@mytuums-gaming/providers";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { readConfig, type GamingConfig, type GamingEnv } from "./config.js";
import { withGamingDb } from "./db-guard.js";
import { reportMismatch } from "./rpc.js";

const { accountSync, endedLink, gameExternalId, gameOwnership, gameTitle, openidNonce } = schema;
const { platformAccount } = schema;

/** At one run a minute this stays well below Steam's 100,000 calls a day. */
const CLAIMS_PER_RUN = 40;
/** A Worker opens at most six connections at once. */
const PARALLEL_CALLS = 5;
const IGDB_APPS_PER_RUN = 500;
/** Rows in one statement: a large library would exceed Postgres's 65,535 parameters. */
const ROWS_PER_WRITE = 1000;

const MINUTE_MS = 60_000;
/** How soon a library that suddenly reads as empty is read again. */
const CONFIRM_EMPTY_MS = 15 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_MS = 7 * DAY_MS;

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type SyncUpdate = PgUpdateSetSource<typeof accountSync>;

/** Up to a tenth later, so accounts linked together drift apart. */
const inAbout = (delayMs: number) => new Date(Date.now() + delayMs * (1 + Math.random() / 10));

/**
 * The one order in which every writer takes `game_external_id` rows, so two of them
 * cannot deadlock on the games they share.
 */
const byText = (a: string, b: string) => (a < b ? -1 : Number(a > b));

function chunks<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
}

/** Leases the most urgent due rows, so an overlapping run cannot take them too. */
function claimDueSyncs(db: Database) {
  const leaseId = newId();
  return db.transaction(async (tx) => {
    const due = await tx
      .select({
        accountId: platformAccount.id,
        steamId64: platformAccount.providerAccountId,
        scope: accountSync.scope,
        priorityTier: accountSync.priorityTier,
        sourceState: accountSync.sourceState,
        cursor: accountSync.cursor,
        failures: accountSync.failures,
      })
      .from(accountSync)
      .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
      .where(
        and(
          lte(accountSync.nextSyncAt, sql`now()`),
          or(isNull(accountSync.leaseUntil), lt(accountSync.leaseUntil, sql`now()`)),
          eq(platformAccount.provider, "steam"),
          eq(platformAccount.paused, false),
          eq(platformAccount.syncLibrary, true),
        ),
      )
      .orderBy(asc(accountSync.priorityTier), asc(accountSync.nextSyncAt))
      .limit(CLAIMS_PER_RUN)
      .for("update", { of: accountSync, skipLocked: true });
    for (const scope of ["profile", "library"]) {
      const accountIds = due.filter((row) => row.scope === scope).map((row) => row.accountId);
      if (accountIds.length === 0) continue;
      await tx
        .update(accountSync)
        .set({ leaseId, leaseUntil: sql`now() + interval '5 minutes'` })
        .where(
          and(eq(accountSync.scope, scope), inArray(accountSync.platformAccountId, accountIds)),
        );
    }
    return due.map((row) => ({ ...row, leaseId }));
  });
}
type Claim = Awaited<ReturnType<typeof claimDueSyncs>>[number];

/**
 * Ends the lease with what `work` returns. Does nothing when the account was
 * unlinked, or its lease taken over, during the provider call; drops the answer
 * when it was paused.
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
    const leased = await tx.select({ scope: accountSync.scope }).from(accountSync).where(row);
    if (!account || leased.length === 0) return;
    const update = account.paused || !account.syncLibrary ? {} : await work(tx);
    await tx
      .update(accountSync)
      .set({ ...update, leaseId: null, leaseUntil: null })
      .where(row);
  });
}

const succeeded = (update: SyncUpdate): SyncUpdate => ({
  priorityTier: 1,
  nextSyncAt: inAbout(DAY_MS),
  failures: 0,
  lastErrorCode: null,
  ...update,
});

function recordFailure(db: Database, claim: Claim, code: string, retryAfterSeconds = 0) {
  const failures = claim.failures + 1;
  const backoffMs = Math.min(5 * MINUTE_MS * 2 ** Math.min(failures - 1, 10), DAY_MS);
  return finish(db, claim, () => ({
    failures,
    lastErrorCode: code,
    nextSyncAt: inAbout(Math.max(backoffMs, retryAfterSeconds * 1000)),
  }));
}

/** One run of the Cron: its configuration, its Steam client and its totals. */
interface Run {
  config: GamingConfig;
  steam: SteamWebApiClient;
  requestId: string;
  handled: number;
  failures: number;
}

/** Reports a failure of `work` and carries on. Only the wrong database stops the whole run. */
async function isolate(run: Run, operation: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (error instanceof EnvironmentMismatchError) throw error;
    run.failures += 1;
    const event = { service: "gaming-api", requestId: run.requestId } as const;
    if (error instanceof ProviderError) {
      emitStructuredEvent({
        ...event,
        event: "provider_call_failed",
        level: "warn",
        provider: error.provider,
        operation: error.operation,
        outcome: error.code,
        status: error.status,
      });
    } else {
      reportBackendFailure({ ...event, event: "steam_sync_failed", operation }, error);
    }
  }
}

interface Answered<T> {
  claim: Claim;
  answer: { value: T } | { error: ProviderError };
}
type Store<T> = (db: Database, claim: Claim, value: T) => Promise<number>;

const eventOf = (run: Run, { scope }: Claim) =>
  ({
    service: "gaming-api",
    provider: "steam",
    scope: scope === "library" ? "library" : "profile",
    requestId: run.requestId,
  }) as const;

async function settle<T>(
  run: Run,
  db: Database,
  { claim, answer }: Answered<T>,
  store: Store<T>,
): Promise<void> {
  const event = eventOf(run, claim);
  if ("error" in answer) {
    const { code, status, operation, retryAfterSeconds } = answer.error;
    run.failures += 1;
    emitStructuredEvent({
      ...event,
      event: "steam_sync_failed",
      level: "warn",
      operation,
      outcome: code,
      status,
    });
    await recordFailure(db, claim, code, retryAfterSeconds);
    return;
  }
  const count = await store(db, claim, answer.value);
  emitStructuredEvent({
    ...event,
    event: "steam_sync_completed",
    level: "info",
    outcome: "ok",
    count,
  });
}

/**
 * Stores a group's answers over one connection. A write that fails is recorded, or
 * it would be retried every 5 minutes, and the rest go on: both over a new
 * connection, because a timeout closes the old one.
 */
async function settleAll<T>(run: Run, answers: Answered<T>[], store: Store<T>): Promise<void> {
  run.handled += answers.length;
  const left = [...answers];
  while (left.length > 0) {
    try {
      await withGamingDb(run.config, async (db) => {
        for (let next = left[0]; next; next = left[0]) {
          await settle(run, db, next, store);
          left.shift();
        }
      });
    } catch (error) {
      const failed = left.shift();
      if (!failed || error instanceof EnvironmentMismatchError) throw error;
      const { claim } = failed;
      run.failures += 1;
      reportBackendFailure({ ...eventOf(run, claim), event: "steam_sync_failed" }, error);
      const code = safeErrorDetails(error).dbCode ?? "INTERNAL";
      // When this fails too the database is down: give up the group, whose leases expire.
      await withGamingDb(run.config, (db) => recordFailure(db, claim, code));
    }
  }
}

async function ask<T>(call: () => Promise<T>): Promise<{ value: T } | { error: ProviderError }> {
  try {
    return { value: await call() };
  } catch (error) {
    if (error instanceof ProviderError) return { error };
    throw error;
  }
}

async function storeProfile(
  db: Database,
  claim: Claim,
  summary: SteamPlayerSummary | undefined,
): Promise<number> {
  await finish(db, claim, async (tx) => {
    if (!summary) return succeeded({ sourceState: "not_found" });
    if (summary.personaName !== "") {
      await tx
        .update(platformAccount)
        .set({ displayName: summary.personaName, rev: sql`${platformAccount.rev} + 1` })
        .where(
          and(
            eq(platformAccount.id, claim.accountId),
            sql`${platformAccount.displayName} <> ${summary.personaName}`,
          ),
        );
    }
    return succeeded({
      sourceState: summary.communityVisibilityState === 3 ? "visible" : "private",
      lastSuccessAt: new Date(),
    });
  });
  return 1;
}

/**
 * Lists every game once a week, the first time, on a manual refresh, when the
 * library was not visible before, and to confirm that it is empty. In between, the
 * last two weeks are enough.
 */
function needsFullSync({ priorityTier, sourceState, cursor }: Claim): boolean {
  const lastFullSync = Date.parse(String(cursor.lastFullSyncAt));
  return (
    priorityTier === 0 ||
    sourceState !== "visible" ||
    Boolean(cursor.emptyFullReadings) ||
    !(Date.now() - lastFullSync < WEEK_MS)
  );
}

async function readLibrary(steam: SteamWebApiClient, claim: Claim) {
  const isFull = needsFullSync(claim);
  const library = isFull
    ? await steam.getOwnedGames(claim.steamId64)
    : await steam.getRecentlyPlayedGames(claim.steamId64);
  return library.status === "found" ? { isFull, games: library.value.games } : null;
}
type Library = Awaited<ReturnType<typeof readLibrary>>;

/** Hidden at once by its state, and deleted after seven days without interruption. */
async function storePrivateLibrary(db: Database, claim: Claim): Promise<number> {
  const isExpired = sql`${accountSync.privateSince} <= now() - interval '7 days'`;
  await finish(db, claim, async (tx) => {
    await tx.delete(gameOwnership).where(
      and(
        eq(gameOwnership.platformAccountId, claim.accountId),
        sql`exists (
          select from ${accountSync}
          where ${accountSync.platformAccountId} = ${claim.accountId}
            and ${accountSync.scope} = 'library'
            and ${isExpired}
        )`,
      ),
    );
    return succeeded({
      sourceState: "private",
      // Cleared with the deletion above, like in `deleteUnreadPrivateLibraries`.
      privateSince: sql`case when ${isExpired} then null else coalesce(${accountSync.privateSince}, now()) end`,
      // The next visible reading is a full one, and empty readings must follow each other.
      cursor: {},
    });
  });
  return 0;
}

const excluded = (column: { name: string }) => sql`excluded.${sql.identifier(column.name)}`;

/** Outside the account's transaction: every account shares these rows. */
async function storeGames(db: Database, games: SteamGame[]): Promise<void> {
  const name = sql`coalesce(${excluded(gameExternalId.providerName)}, ${gameExternalId.providerName})`;
  const icon = sql`coalesce(${excluded(gameExternalId.iconHash)}, ${gameExternalId.iconHash})`;
  for (const chunk of chunks(games, ROWS_PER_WRITE)) {
    await db
      .insert(gameExternalId)
      .values(
        chunk.map((game) => ({
          provider: "steam" as const,
          externalId: String(game.appId),
          providerName: game.name,
          iconHash: game.iconHash,
        })),
      )
      .onConflictDoUpdate({
        target: [gameExternalId.provider, gameExternalId.externalId],
        set: { providerName: name, iconHash: icon },
        setWhere: sql`(${gameExternalId.providerName}, ${gameExternalId.iconHash}) is distinct from (${name}, ${icon})`,
      });
  }
}

async function storeLibrary(db: Database, claim: Claim, library: Library): Promise<number> {
  if (library === null) return storePrivateLibrary(db, claim);
  const games = [...new Map(library.games.map((game) => [game.appId, game])).values()].sort(
    (a, b) => byText(String(a.appId), String(b.appId)),
  );
  await storeGames(db, games);

  await finish(db, claim, async (tx) => {
    const syncedAt = new Date();
    const ofAccount = eq(gameOwnership.platformAccountId, claim.accountId);
    // Steam can answer "no games" by mistake, so a second reading must agree.
    if (library.isFull && games.length === 0 && !claim.cursor.emptyFullReadings) {
      const live = await tx
        .select({ externalId: gameOwnership.externalId })
        .from(gameOwnership)
        .where(and(ofAccount, isNull(gameOwnership.removedAt)))
        .limit(1);
      if (live.length > 0) {
        return succeeded({
          nextSyncAt: inAbout(CONFIRM_EMPTY_MS),
          cursor: { ...claim.cursor, emptyFullReadings: 1 },
        });
      }
    }
    const played = await tx
      .select({ externalId: gameOwnership.externalId })
      .from(gameOwnership)
      .where(and(ofAccount, gt(gameOwnership.playtimeMinutes, 0)))
      .limit(1);
    const listed = { syncedAt, removedAt: null };
    const isHidden = detectHiddenPlaytime(games, played.length > 0);
    for (const chunk of chunks(games, ROWS_PER_WRITE)) {
      await tx
        .insert(gameOwnership)
        .values(
          chunk.map((game) => ({
            platformAccountId: claim.accountId,
            provider: "steam" as const,
            externalId: String(game.appId),
            playtimeMinutes: game.playtimeMinutes,
            playtime2wMinutes: game.playtime2wMinutes,
            lastPlayedAt: game.lastPlayedAt,
            syncedAt,
          })),
        )
        .onConflictDoUpdate({
          target: [
            gameOwnership.platformAccountId,
            gameOwnership.provider,
            gameOwnership.externalId,
          ],
          set: isHidden ? listed : { ...listed, ...playtimeFromSteam },
        });
    }
    // shortcut: a light sync leaves the two-week playtime of a game no longer listed
    // until the weekly full one; clear it here if that figure must be exact.
    if (!library.isFull) {
      return succeeded({ sourceState: "visible", privateSince: null, lastSuccessAt: syncedAt });
    }
    // Only a complete list proves that a game is gone.
    await tx
      .update(gameOwnership)
      .set({ removedAt: syncedAt })
      .where(and(ofAccount, isNull(gameOwnership.removedAt), lt(gameOwnership.syncedAt, syncedAt)));
    return succeeded({
      sourceState: "visible",
      privateSince: null,
      lastSuccessAt: syncedAt,
      cursor: { lastFullSyncAt: syncedAt.toISOString() },
    });
  });
  return games.length;
}
const playtimeFromSteam = {
  playtimeMinutes: excluded(gameOwnership.playtimeMinutes),
  playtime2wMinutes: excluded(gameOwnership.playtime2wMinutes),
  // Steam leaves the date out when it does not know it.
  lastPlayedAt: sql`coalesce(${excluded(gameOwnership.lastPlayedAt)}, ${gameOwnership.lastPlayedAt})`,
};

async function syncSteam(run: Run): Promise<void> {
  const { config, steam } = run;
  const claims = await withGamingDb(config, claimDueSyncs);

  const profiles = claims.filter((claim) => claim.scope === "profile");
  if (profiles.length > 0) {
    await isolate(run, "syncSteam", async () => {
      const answer = await ask(() =>
        steam.getPlayerSummaries(profiles.map((claim) => claim.steamId64)),
      );
      await settleAll(
        run,
        profiles.map((claim) => ({ claim, answer })),
        (db, claim, summaries) => storeProfile(db, claim, summaries.get(claim.steamId64)),
      );
    });
  }

  // Stored a few at a time: a run cut short keeps what it had, and memory stays low.
  for (const group of chunks(
    claims.filter((claim) => claim.scope === "library"),
    PARALLEL_CALLS,
  )) {
    await isolate(run, "syncSteam", async () => {
      const answers = await Promise.all(
        group.map(async (claim) => ({
          claim,
          answer: await ask(() => readLibrary(steam, claim)),
        })),
      );
      await settleAll(run, answers, storeLibrary);
    });
  }
}

/**
 * Takes games that wait for their IGDB match, then those IGDB did not know a month
 * ago, which become pending again. While a game is pending, `igdb_checked_at` is
 * when it was last taken, so a failed lookup waits 5 minutes.
 */
function claimPendingGames(db: Database): Promise<string[]> {
  return db.transaction(async (tx) => {
    // Two queries, because each has its own partial index and an `or` would use neither.
    const pending = await tx
      .select({ externalId: gameExternalId.externalId })
      .from(gameExternalId)
      .where(
        and(
          eq(gameExternalId.provider, "steam"),
          eq(gameExternalId.igdbStatus, "pending"),
          or(
            isNull(gameExternalId.igdbCheckedAt),
            lt(gameExternalId.igdbCheckedAt, sql`now() - interval '5 minutes'`),
          ),
        ),
      )
      .orderBy(asc(gameExternalId.externalId))
      .limit(IGDB_APPS_PER_RUN)
      .for("update", { skipLocked: true });
    const slotsLeft = IGDB_APPS_PER_RUN - pending.length;
    const missed =
      slotsLeft === 0
        ? []
        : await tx
            .select({ externalId: gameExternalId.externalId })
            .from(gameExternalId)
            .where(
              and(
                eq(gameExternalId.provider, "steam"),
                eq(gameExternalId.igdbStatus, "miss"),
                lt(gameExternalId.igdbCheckedAt, sql`now() - interval '30 days'`),
              ),
            )
            .orderBy(asc(gameExternalId.igdbCheckedAt), asc(gameExternalId.externalId))
            .limit(slotsLeft)
            .for("update", { skipLocked: true });
    const appIds = [...pending, ...missed].map((row) => row.externalId);
    if (appIds.length > 0) {
      await tx
        .update(gameExternalId)
        .set({ igdbStatus: "pending", igdbCheckedAt: sql`now()` })
        .where(
          and(eq(gameExternalId.provider, "steam"), inArray(gameExternalId.externalId, appIds)),
        );
    }
    return appIds;
  });
}

async function matchGames({ config }: Run): Promise<void> {
  const { IGDB_CLIENT_ID: clientId, IGDB_CLIENT_SECRET: clientSecret } = config;
  if (!clientId || !clientSecret) return;
  const appIds = await withGamingDb(config, claimPendingGames);
  if (appIds.length === 0) return;

  const igdb = createIgdbExternalClient({
    clientId,
    clientSecret,
    tokenUrl: config.IGDB_TOKEN_URL,
    apiBaseUrl: config.IGDB_API_BASE_URL,
  });
  const matches = await igdb.lookupSteamApps(appIds);

  await withGamingDb(config, async (db) => {
    const ofApps = and(
      eq(gameExternalId.provider, "steam"),
      inArray(gameExternalId.externalId, appIds),
    );
    const names = new Map(
      (
        await db
          .select({ externalId: gameExternalId.externalId, name: gameExternalId.providerName })
          .from(gameExternalId)
          .where(ofApps)
      ).map((row) => [row.externalId, row.name]),
    );
    // In one order, so two runs that insert the same titles cannot deadlock.
    const titles = [...matches]
      .flatMap(([appId, match]) =>
        match.status === "matched"
          ? {
              id: `igdb-${match.igdbId}`,
              igdbId: match.igdbId,
              name: names.get(appId) ?? `Steam app ${appId}`,
            }
          : [],
      )
      .sort((a, b) => a.igdbId - b.igdbId);
    const titleIds = new Map<number | null, string>();
    if (titles.length > 0) {
      await db.insert(gameTitle).values(titles).onConflictDoNothing();
      // Read back: another title may already hold this IGDB ID.
      const igdbIds = titles.map((title) => title.igdbId);
      const stored = await db
        .select({ id: gameTitle.id, igdbId: gameTitle.igdbId })
        .from(gameTitle)
        .where(and(isNotNull(gameTitle.igdbId), inArray(gameTitle.igdbId, igdbIds)));
      for (const title of stored) titleIds.set(title.igdbId, title.id);
    }
    await db
      .insert(gameExternalId)
      .values(
        [...matches]
          .sort(([a], [b]) => byText(a, b))
          .map(([externalId, match]) => ({
            provider: "steam" as const,
            externalId,
            igdbStatus: match.status,
            gameTitleId: match.status === "matched" ? titleIds.get(match.igdbId) : null,
            igdbCheckedAt: sql`now()`,
          })),
      )
      .onConflictDoUpdate({
        target: [gameExternalId.provider, gameExternalId.externalId],
        set: {
          igdbStatus: excluded(gameExternalId.igdbStatus),
          gameTitleId: excluded(gameExternalId.gameTitleId),
          igdbCheckedAt: excluded(gameExternalId.igdbCheckedAt),
        },
      });
  });
}

function deleteExpired({ config }: Run): Promise<void> {
  return withGamingDb(config, async (db) => {
    await db.delete(endedLink).where(lt(endedLink.endedAt, sql`now() - interval '7 days'`));
    await db.delete(openidNonce).where(lt(openidNonce.expiresAt, sql`now()`));
    await deleteUnreadPrivateLibraries(db, config.INGEST_MODE === "paused");
  });
}

/**
 * A private library is deleted when a reading confirms its seventh day, but a paused
 * or opted-out account is never read again, so the last reading decides. While
 * ingestion is paused that is every account. The others get one more day for that
 * reading, which comes daily; after it, Steam keeps failing and the last one decides too.
 */
function deleteUnreadPrivateLibraries(db: Database, isNobodyRead: boolean): Promise<void> {
  return db.transaction(async (tx) => {
    // Both rows are locked, so an account that resumes right now is left alone.
    const expired = await tx
      .select({ accountId: platformAccount.id })
      .from(platformAccount)
      .innerJoin(accountSync, eq(accountSync.platformAccountId, platformAccount.id))
      .where(
        and(
          isNobodyRead
            ? undefined
            : or(
                eq(platformAccount.paused, true),
                eq(platformAccount.syncLibrary, false),
                lte(accountSync.privateSince, sql`now() - interval '8 days'`),
              ),
          eq(accountSync.scope, "library"),
          eq(accountSync.sourceState, "private"),
          lte(accountSync.privateSince, sql`now() - interval '7 days'`),
        ),
      )
      .limit(CLAIMS_PER_RUN)
      .for("no key update", { skipLocked: true });
    const accountIds = expired.map((row) => row.accountId);
    if (accountIds.length === 0) return;
    await tx.delete(gameOwnership).where(inArray(gameOwnership.platformAccountId, accountIds));
    await tx
      .update(accountSync)
      .set({ privateSince: null })
      .where(
        and(eq(accountSync.scope, "library"), inArray(accountSync.platformAccountId, accountIds)),
      );
  });
}

/**
 * One minute's work. Each step runs even when the one before it failed. Paused
 * ingestion stops only the providers: what was promised to be deleted still is.
 */
export async function runCron(env: GamingEnv): Promise<void> {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const event = { service: "gaming-api", requestId } as const;
  try {
    const config = readConfig(env);
    if (config.MAINTENANCE_MODE === "writes-blocked") return;
    const steam = createSteamWebApiClient({
      apiKey: config.STEAM_WEB_API_KEY,
      baseUrl: config.STEAM_API_BASE_URL,
    });
    const run: Run = { config, steam, requestId, handled: 0, failures: 0 };
    const steps =
      config.INGEST_MODE === "paused" ? [deleteExpired] : [syncSteam, matchGames, deleteExpired];
    for (const step of steps) {
      await isolate(run, step.name, () => step(run));
    }
    emitStructuredEvent({
      ...event,
      event: "steam_cron_completed",
      level: "info",
      count: run.handled,
      failures: run.failures,
      durationMs: Date.now() - started,
    });
  } catch (error) {
    if (error instanceof EnvironmentMismatchError) reportMismatch(error.check, requestId);
    else reportBackendFailure({ ...event, event: "steam_sync_failed" }, error);
  }
}
