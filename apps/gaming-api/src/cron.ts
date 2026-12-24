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
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_MS = 7 * DAY_MS;

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type SyncUpdate = PgUpdateSetSource<typeof accountSync>;

/** Up to a tenth later, so accounts linked together drift apart. */
const inAbout = (delayMs: number) => new Date(Date.now() + delayMs * (1 + Math.random() / 10));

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

/** Stores one answer. A write that fails is recorded too, or it would be retried every 5 minutes. */
async function settle<T>(
  run: Run,
  db: Database,
  claim: Claim,
  answer: { value: T } | { error: ProviderError },
  store: (value: T) => Promise<number>,
): Promise<void> {
  const scope = claim.scope === "library" ? "library" : "profile";
  const event = { service: "gaming-api", provider: "steam", scope } as const;
  const { requestId } = run;
  run.handled += 1;
  if ("error" in answer) {
    const { code, status, operation, retryAfterSeconds } = answer.error;
    run.failures += 1;
    emitStructuredEvent({
      ...event,
      event: "steam_sync_failed",
      level: "warn",
      requestId,
      operation,
      outcome: code,
      status,
    });
    await recordFailure(db, claim, code, retryAfterSeconds);
    return;
  }
  try {
    const count = await store(answer.value);
    emitStructuredEvent({
      ...event,
      event: "steam_sync_completed",
      level: "info",
      requestId,
      outcome: "ok",
      count,
    });
  } catch (error) {
    run.failures += 1;
    reportBackendFailure({ ...event, event: "steam_sync_failed", requestId }, error);
    await recordFailure(db, claim, safeErrorDetails(error).dbCode ?? "INTERNAL");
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
 * Lists every game once a week, the first time, on a manual refresh, and when the
 * library was not visible before. In between, the last two weeks are enough.
 */
function needsFullSync({ priorityTier, sourceState, cursor }: Claim): boolean {
  const lastFullSync = Date.parse(String(cursor.lastFullSyncAt));
  return priorityTier === 0 || sourceState !== "visible" || !(Date.now() - lastFullSync < WEEK_MS);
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
  await finish(db, claim, async (tx) => {
    await tx.delete(gameOwnership).where(
      and(
        eq(gameOwnership.platformAccountId, claim.accountId),
        sql`exists (
          select from ${accountSync}
          where ${accountSync.platformAccountId} = ${claim.accountId}
            and ${accountSync.scope} = 'library'
            and ${accountSync.privateSince} < now() - interval '7 days'
        )`,
      ),
    );
    return succeeded({
      sourceState: "private",
      privateSince: sql`coalesce(${accountSync.privateSince}, now())`,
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
  // One order for everyone, so two accounts cannot deadlock on the games they share.
  const games = [...new Map(library.games.map((game) => [game.appId, game])).values()].sort(
    (a, b) => a.appId - b.appId,
  );
  await storeGames(db, games);

  await finish(db, claim, async (tx) => {
    const syncedAt = new Date();
    const ofAccount = eq(gameOwnership.platformAccountId, claim.accountId);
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
    const answer = await ask(() =>
      steam.getPlayerSummaries(profiles.map((claim) => claim.steamId64)),
    );
    await withGamingDb(config, async (db) => {
      for (const claim of profiles) {
        await settle(run, db, claim, answer, (summaries) =>
          storeProfile(db, claim, summaries.get(claim.steamId64)),
        );
      }
    });
  }

  // Stored a few at a time: a run cut short keeps what it had, and memory stays low.
  for (const group of chunks(
    claims.filter((claim) => claim.scope === "library"),
    PARALLEL_CALLS,
  )) {
    const answers = await Promise.all(
      group.map(async (claim) => ({
        claim,
        answer: await ask(() => readLibrary(steam, claim)),
      })),
    );
    await withGamingDb(config, async (db) => {
      for (const { claim, answer } of answers) {
        await settle(run, db, claim, answer, (library) => storeLibrary(db, claim, library));
      }
    });
  }
}

/**
 * Takes games that wait for their IGDB match. While a game is pending,
 * `igdb_checked_at` is when it was last taken, so a failed lookup waits 5 minutes.
 */
function claimPendingGames(db: Database): Promise<string[]> {
  return db.transaction(async (tx) => {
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
    const appIds = pending.map((row) => row.externalId);
    if (appIds.length > 0) {
      await tx
        .update(gameExternalId)
        .set({ igdbCheckedAt: sql`now()` })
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
    const titles = [...matches].flatMap(([appId, match]) =>
      match.status === "matched"
        ? {
            id: `igdb-${match.igdbId}`,
            igdbId: match.igdbId,
            name: names.get(appId) ?? `Steam app ${appId}`,
          }
        : [],
    );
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
        [...matches].map(([externalId, match]) => ({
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
  });
}

/** One minute's work. Each step runs even when the one before it failed. */
export async function runCron(env: GamingEnv): Promise<void> {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const event = { service: "gaming-api", requestId } as const;
  try {
    const config = readConfig(env);
    if (config.INGEST_MODE === "paused" || config.MAINTENANCE_MODE === "writes-blocked") return;
    const steam = createSteamWebApiClient({
      apiKey: config.STEAM_WEB_API_KEY,
      baseUrl: config.STEAM_API_BASE_URL,
    });
    const run: Run = { config, steam, requestId, handled: 0, failures: 0 };
    for (const step of [syncSteam, matchGames, deleteExpired]) {
      try {
        await step(run);
      } catch (error) {
        if (error instanceof EnvironmentMismatchError) throw error;
        run.failures += 1;
        if (error instanceof ProviderError) {
          const { provider, operation, code, status } = error;
          emitStructuredEvent({
            ...event,
            event: "provider_call_failed",
            level: "warn",
            provider,
            operation,
            outcome: code,
            status,
          });
        } else {
          reportBackendFailure(
            { ...event, event: "steam_sync_failed", operation: step.name },
            error,
          );
        }
      }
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
