import {
  deleteExpiredHistory,
  EnvironmentMismatchError,
  eraseAchievements,
  newId,
  schema,
  UNCOUNTED,
  withGamingDb,
  type Database,
  type Transaction,
} from "@mytuums-gaming/db";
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
  type AchievementCount,
  type IgdbExternalClient,
  type IgdbSteamMatch,
  type ProviderErrorCode,
  type SteamGame,
  type SteamPlayerSummary,
  type SteamWebApiClient,
} from "@mytuums-gaming/providers";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import * as z from "zod";
import {
  findDueAchievements,
  findUncountedGames,
  queueAchievements,
  storeCounts,
  type UncountedGame,
} from "./achievements.js";
import { readConfig, type IngestConfig, type IngestVariables } from "./config.js";
import { reportFailure } from "./run.js";

const { accountSync, endedLink, gameExternalId, gameOwnership, gameTitle, openidNonce } = schema;
const { platformAccount, STEAM_SYNC_SCOPES, ACHIEVEMENTS_SCOPE } = schema;

/** At one run a minute this stays well below Steam's 100,000 calls a day. */
const CLAIMS_PER_RUN = 40;
/** A Worker opens at most six connections at once. */
const PARALLEL_CALLS = 5;
const IGDB_APPS_PER_RUN = 500;
/** How many games one question about achievements holds. */
const GAMES_PER_COUNT = 100;
/** Rows in one statement: a large library would exceed Postgres's 65,535 parameters. */
const ROWS_PER_WRITE = 1000;

const MINUTE_MS = 60_000;
/** How soon a library that suddenly reads as empty or private is read again. */
const CONFIRM_MS = 15 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_MS = 7 * DAY_MS;

const LEASE = sql`now() + interval '5 minutes'`;

type SyncUpdate = PgUpdateSetSource<typeof accountSync>;

/** What one library reading leaves for the next. Anything else counts as nothing. */
const syncCursorSchema = z
  .object({
    lastFullSyncAt: z.iso.datetime(),
    emptyFullReadings: z.int().nonnegative(),
    privateReadings: z.int().nonnegative(),
  })
  .partial()
  .catch({});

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

const steamApps = (appIds: string[]) =>
  and(eq(gameExternalId.provider, "steam"), inArray(gameExternalId.externalId, appIds));

/**
 * The most urgent due rows of Steam. It names Steam's scopes although the provider says the same:
 * `account_sync_steam_due_idx` serves only that, and without it Riot's queue is read as well.
 */
export function findDueSyncs(db: Pick<Database, "select">) {
  return db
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
        inArray(accountSync.scope, STEAM_SYNC_SCOPES),
        eq(platformAccount.provider, "steam"),
        eq(platformAccount.paused, false),
        eq(platformAccount.syncLibrary, true),
      ),
    )
    .orderBy(asc(accountSync.priorityTier), asc(accountSync.nextSyncAt))
    .limit(CLAIMS_PER_RUN)
    .for("update", { of: accountSync, skipLocked: true });
}

/** Leases the rows, so an overlapping run cannot take them too. */
function claimDueSyncs(db: Database) {
  const leaseId = newId();
  return db.transaction(async (tx) => {
    const due = await findDueSyncs(tx);
    for (const scope of STEAM_SYNC_SCOPES) {
      const accountIds = due.filter((row) => row.scope === scope).map((row) => row.accountId);
      if (accountIds.length === 0) continue;
      await tx
        .update(accountSync)
        .set({ leaseId, leaseUntil: LEASE })
        .where(
          and(eq(accountSync.scope, scope), inArray(accountSync.platformAccountId, accountIds)),
        );
    }
    return due.map((row) => ({ ...row, cursor: syncCursorSchema.parse(row.cursor), leaseId }));
  });
}
type Claim = Awaited<ReturnType<typeof claimDueSyncs>>[number] & {
  /** The only game that Steam is asked about, once halving has come down to one. */
  loneGame?: UncountedGame;
};

/**
 * Ends the lease with what `work` returns. Does nothing when the account was
 * unlinked, or its lease taken over, during the provider call; drops the answer
 * when it was paused.
 */
function finish(
  db: Database,
  claim: Claim,
  work: (
    tx: Transaction,
    account: { syncAchievements: boolean },
  ) => Promise<SyncUpdate> | SyncUpdate,
): Promise<void> {
  const row = and(
    eq(accountSync.platformAccountId, claim.accountId),
    eq(accountSync.scope, claim.scope),
    eq(accountSync.leaseId, claim.leaseId),
  );
  return db.transaction(async (tx) => {
    // The account before its sync row: the order in which an unlink locks them.
    const [account] = await tx
      .select({
        paused: platformAccount.paused,
        syncLibrary: platformAccount.syncLibrary,
        syncAchievements: platformAccount.syncAchievements,
      })
      .from(platformAccount)
      .where(eq(platformAccount.id, claim.accountId))
      .for("no key update");
    const leased = await tx.select({ scope: accountSync.scope }).from(accountSync).where(row);
    if (!account || leased.length === 0) return;
    const update = account.paused || !account.syncLibrary ? {} : await work(tx, account);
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

/** What the game asked about can cause. A refused key, a rate limit or no network is never its fault. */
const GAME_FAULTS: ReadonlySet<string> = new Set<ProviderErrorCode>([
  "SERVER_ERROR",
  "TIMEOUT",
  "TOO_LARGE",
  "BAD_RESPONSE",
]);

/** What a Steam that is down, or that limits our key, answers whoever is asked about. */
const OUTAGES: ReadonlySet<string> = new Set<ProviderErrorCode>([
  "RATE_LIMITED",
  "SERVER_ERROR",
  "TIMEOUT",
  "NETWORK",
]);

function recordFailure(db: Database, claim: Claim, code: string, retryAfterSeconds = 0) {
  const failures = claim.failures + 1;
  const backoffMs = Math.min(5 * MINUTE_MS * 2 ** Math.min(failures - 1, 10), DAY_MS);
  return finish(db, claim, async (tx) => {
    // Without an answer it keeps its counts, but the next try goes on to the other games.
    // shortcut: when Steam is down for hours, this also passes over a good game at each try. It is
    // counted once it is played again, or after a month if it had counts.
    if (claim.loneGame && GAME_FAULTS.has(code)) {
      await storeCounts(tx, claim.accountId, [claim.loneGame], new Map());
    }
    return {
      failures,
      lastErrorCode: code,
      nextSyncAt: inAbout(Math.max(backoffMs, retryAfterSeconds * 1000)),
    };
  });
}

/** One run of the Cron: its configuration, its Steam client and its totals. */
interface Run {
  config: IngestConfig;
  /** What `withGamingDb` logs a failed or slow query under. */
  service: "gaming-ingest";
  steam: SteamWebApiClient;
  /** Set by `settle`. The run then asks Steam nothing more. */
  isSteamDown: boolean;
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
    const { requestId, service } = run;
    if (error instanceof ProviderError) {
      emitStructuredEvent({
        event: "provider_call_failed",
        level: "warn",
        service,
        provider: error.provider,
        operation: error.operation,
        outcome: error.code,
        status: error.status,
        requestId,
      });
      return;
    }
    reportBackendFailure({ event: "steam_sync_failed", service, operation, requestId }, error);
  }
}

interface Answered<T> {
  claim: Claim;
  answer: { value: T } | { error: ProviderError };
}
/** How many it handled, or that Steam keeps them private. */
type Store<T> = (db: Database, claim: Claim, value: T) => Promise<number | "private">;

const eventOf = (run: Run, { scope }: Claim) =>
  ({
    service: run.service,
    provider: "steam",
    scope,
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
    // Names come from another part of Steam, which can be down alone: then the first library finds out.
    run.isSteamDown ||= claim.scope === "profile" ? code === "RATE_LIMITED" : OUTAGES.has(code);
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
  const stored = await store(db, claim, answer.value);
  const isPrivate = stored === "private";
  emitStructuredEvent({
    ...event,
    event: "steam_sync_completed",
    level: "info",
    outcome: isPrivate ? "private" : "ok",
    count: isPrivate ? 0 : stored,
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
      await withGamingDb(run, async (db) => {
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
      await withGamingDb(run, (db) => recordFailure(db, claim, code));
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

/**
 * Asks Steam about a few accounts at a time, and stores a group before it asks about the next: a
 * run cut short keeps what it had, and memory stays low. The first goes alone, so that when Steam
 * is down only that account backs off. The ones not asked about stay due, as if never claimed.
 */
async function askInGroups<Due extends { claim: Claim }, T>(
  run: Run,
  operation: string,
  due: Due[],
  question: (one: Due) => Promise<T>,
  store: Store<T>,
): Promise<void> {
  let left = due;
  while (left.length > 0 && !run.isSteamDown) {
    const size = left === due ? 1 : PARALLEL_CALLS;
    const group = left.slice(0, size);
    left = left.slice(size);
    await isolate(run, operation, async () => {
      const answers = await Promise.all(
        group.map(async (one) => ({ claim: one.claim, answer: await ask(() => question(one)) })),
      );
      await settleAll(run, answers, store);
    });
  }
  const claim = left[0]?.claim;
  if (!claim) return;
  await withGamingDb(run, (db) =>
    db
      .update(accountSync)
      .set({ leaseId: null, leaseUntil: null })
      .where(
        and(
          eq(accountSync.scope, claim.scope),
          eq(accountSync.leaseId, claim.leaseId),
          inArray(
            accountSync.platformAccountId,
            left.map((one) => one.claim.accountId),
          ),
        ),
      ),
  );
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
  const { lastFullSyncAt, emptyFullReadings } = cursor;
  return (
    priorityTier === 0 ||
    sourceState !== "visible" ||
    Boolean(emptyFullReadings) ||
    lastFullSyncAt === undefined ||
    Date.now() - Date.parse(lastFullSyncAt) >= WEEK_MS
  );
}

/**
 * Live Steam answers `{"response":{}}` (`x-eresult: 15`) to `GetRecentlyPlayedGames` even
 * when Game Details are public if total playtime is hidden, so a private light reading is
 * always confirmed with `GetOwnedGames` before hiding the library.
 */
async function readLibrary(steam: SteamWebApiClient, claim: Claim) {
  if (!needsFullSync(claim)) {
    const recent = await steam.getRecentlyPlayedGames(claim.steamId64);
    if (recent.status === "found") return { isFull: false, games: recent.value.games };
  }
  const owned = await steam.getOwnedGames(claim.steamId64);
  return owned.status === "found" ? { isFull: true, games: owned.value.games } : null;
}
type Library = Awaited<ReturnType<typeof readLibrary>>;

/** Hidden at once by its state, and deleted after seven days without interruption. */
async function storePrivateLibrary(db: Database, claim: Claim): Promise<number> {
  const isExpired = sql`${accountSync.privateSince} <= now() - interval '7 days'`;
  const { privateReadings = 0 } = claim.cursor;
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
      // Steam in trouble can answer the same for a public library. So it is read again soon,
      // then after twice as long each time.
      nextSyncAt: inAbout(Math.min(CONFIRM_MS * 2 ** privateReadings, DAY_MS)),
      // Cleared with the deletion above, like in `deleteUnreadPrivateLibraries`.
      privateSince: sql`case when ${isExpired} then null else coalesce(${accountSync.privateSince}, now()) end`,
      // The next visible reading is a full one, and empty readings must follow each other.
      // A manual refresh does not count, or each one would double the wait for the next reading.
      cursor: { privateReadings: privateReadings + Number(claim.priorityTier > 0) },
    });
  });
  return 0;
}

const excluded = (column: { name: string }) => sql`excluded.${sql.identifier(column.name)}`;

/**
 * Writes the games nobody owned yet and the names and icons that changed. Outside the
 * account's transaction: every account shares these rows.
 */
async function storeGames(db: Database, games: SteamGame[]): Promise<void> {
  for (const chunk of chunks(games, ROWS_PER_WRITE)) {
    const stored = await db
      .select({
        externalId: gameExternalId.externalId,
        name: gameExternalId.providerName,
        iconHash: gameExternalId.iconHash,
      })
      .from(gameExternalId)
      .where(steamApps(chunk.map((game) => String(game.appId))));
    const known = new Map(stored.map((row) => [row.externalId, row]));
    const changed = chunk.filter((game) => {
      const row = known.get(String(game.appId));
      if (!row) return true;
      // Steam can leave either out, and then the stored one stays.
      return (
        (game.name ?? row.name) !== row.name || (game.iconHash ?? row.iconHash) !== row.iconHash
      );
    });
    if (changed.length === 0) continue;
    await db
      .insert(gameExternalId)
      .values(
        changed.map((game) => ({
          provider: "steam" as const,
          externalId: String(game.appId),
          providerName: game.name,
          iconHash: game.iconHash,
        })),
      )
      .onConflictDoUpdate({
        target: [gameExternalId.provider, gameExternalId.externalId],
        set: {
          providerName: sql`coalesce(${excluded(gameExternalId.providerName)}, ${gameExternalId.providerName})`,
          iconHash: sql`coalesce(${excluded(gameExternalId.iconHash)}, ${gameExternalId.iconHash})`,
        },
      });
  }
}

/** What a sync compares with Steam's answer. */
const ownedFields = {
  externalId: gameOwnership.externalId,
  playtimeMinutes: gameOwnership.playtimeMinutes,
  playtime2wMinutes: gameOwnership.playtime2wMinutes,
  lastPlayedAt: gameOwnership.lastPlayedAt,
  removedAt: gameOwnership.removedAt,
};
type OwnedGame = Pick<typeof gameOwnership.$inferSelect, keyof typeof ownedFields>;

/** Steam leaves the date out when it does not know it, and then the stored one stays. */
const playtimeChanged = (game: SteamGame, owned: OwnedGame) =>
  game.playtimeMinutes !== owned.playtimeMinutes ||
  game.playtime2wMinutes !== owned.playtime2wMinutes ||
  (game.lastPlayedAt !== null && game.lastPlayedAt.getTime() !== owned.lastPlayedAt?.getTime());
const playtimeFromSteam = {
  playtimeMinutes: excluded(gameOwnership.playtimeMinutes),
  playtime2wMinutes: excluded(gameOwnership.playtime2wMinutes),
  lastPlayedAt: sql`coalesce(${excluded(gameOwnership.lastPlayedAt)}, ${gameOwnership.lastPlayedAt})`,
  // Played since it was counted, so it is counted again. Until then the old numbers stay.
  achievementsCheckedAt: sql`case when ${excluded(gameOwnership.playtimeMinutes)} <= ${gameOwnership.playtimeMinutes} then ${gameOwnership.achievementsCheckedAt} end`,
};

/** Adds, restores or updates the games whose row differs from Steam's answer, and no others. */
async function storeChanges(
  tx: Transaction,
  accountId: string,
  games: SteamGame[],
  owned: OwnedGame[],
  syncedAt: Date,
): Promise<void> {
  const isHidden = detectHiddenPlaytime(
    games,
    owned.some((row) => row.playtimeMinutes > 0),
  );
  const ownedById = new Map(owned.map((row) => [row.externalId, row]));
  const changed = games.filter((game) => {
    const row = ownedById.get(String(game.appId));
    return !row || row.removedAt !== null || (!isHidden && playtimeChanged(game, row));
  });
  const listed = { syncedAt, removedAt: null };
  for (const chunk of chunks(changed, ROWS_PER_WRITE)) {
    await tx
      .insert(gameOwnership)
      .values(
        chunk.map((game) => ({
          platformAccountId: accountId,
          provider: "steam" as const,
          externalId: String(game.appId),
          playtimeMinutes: game.playtimeMinutes,
          playtime2wMinutes: game.playtime2wMinutes,
          lastPlayedAt: game.lastPlayedAt,
          syncedAt,
        })),
      )
      .onConflictDoUpdate({
        target: [gameOwnership.platformAccountId, gameOwnership.provider, gameOwnership.externalId],
        set: isHidden ? listed : { ...listed, ...playtimeFromSteam },
      });
  }
}

async function storeLibrary(db: Database, claim: Claim, library: Library): Promise<number> {
  if (library === null) return storePrivateLibrary(db, claim);
  const { accountId, cursor } = claim;
  const games = [...new Map(library.games.map((game) => [game.appId, game])).values()].sort(
    (a, b) => byText(String(a.appId), String(b.appId)),
  );
  const listedIds = games.map((game) => String(game.appId));
  await storeGames(db, games);

  await finish(db, claim, async (tx, account) => {
    const syncedAt = new Date();
    const ofAccount = eq(gameOwnership.platformAccountId, accountId);
    // `finish` has locked the account, so these rows stay as they are until the writes below.
    const owned = await tx
      .select(ownedFields)
      .from(gameOwnership)
      .where(
        and(ofAccount, library.isFull ? undefined : inArray(gameOwnership.externalId, listedIds)),
      );
    const liveIds = owned.filter((row) => row.removedAt === null).map((row) => row.externalId);
    // Steam can answer "no games" by mistake, so a second reading must agree.
    if (library.isFull && games.length === 0 && liveIds.length > 0 && !cursor.emptyFullReadings) {
      return succeeded({
        nextSyncAt: inAbout(CONFIRM_MS),
        cursor: { ...cursor, emptyFullReadings: 1 },
      });
    }
    await storeChanges(tx, accountId, games, owned, syncedAt);
    if (account.syncAchievements) await queueAchievements(tx, accountId);
    // shortcut: a light sync leaves the two-week playtime of a game no longer listed
    // until the weekly full one; clear it here if that figure must be exact.
    if (!library.isFull) {
      return succeeded({ sourceState: "visible", privateSince: null, lastSuccessAt: syncedAt });
    }
    // Only a complete list proves that a game is gone.
    const listed = new Set(listedIds);
    const goneIds = liveIds.filter((id) => !listed.has(id));
    for (const chunk of chunks(goneIds, ROWS_PER_WRITE)) {
      await tx
        .update(gameOwnership)
        .set({ syncedAt, removedAt: syncedAt, ...UNCOUNTED })
        .where(and(ofAccount, inArray(gameOwnership.externalId, chunk)));
    }
    return succeeded({
      sourceState: "visible",
      privateSince: null,
      lastSuccessAt: syncedAt,
      cursor: { lastFullSyncAt: syncedAt.toISOString() },
    });
  });
  return games.length;
}

async function syncSteam(run: Run): Promise<void> {
  const { steam } = run;
  const claims = await withGamingDb(run, claimDueSyncs);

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

  await askInGroups(
    run,
    "syncSteam",
    claims.filter((claim) => claim.scope === "library").map((claim) => ({ claim })),
    ({ claim }) => readLibrary(steam, claim),
    storeLibrary,
  );
}

/** Leases the accounts and reads which games each one is asked about. */
function claimAchievements(db: Database) {
  const leaseId = newId();
  return db.transaction(async (tx) => {
    const claims = [];
    for (const row of await findDueAchievements(tx)) {
      await tx
        .update(accountSync)
        .set({ leaseId, leaseUntil: LEASE })
        .where(
          and(
            eq(accountSync.platformAccountId, row.accountId),
            eq(accountSync.scope, ACHIEVEMENTS_SCOPE),
          ),
        );
      // Half as many after each failure, so an answer that is too large ends up fitting. Not `>>`,
      // which starts again at 100 after 32 failures.
      const limit = Math.max(1, Math.floor(GAMES_PER_COUNT / 2 ** row.failures));
      const games = await findUncountedGames(tx, row.accountId, limit);
      claims.push({
        claim: { ...row, cursor: {}, leaseId, loneGame: limit === 1 ? games[0] : undefined },
        games,
        hasMore: games.length === limit,
      });
    }
    return claims;
  });
}

interface Counted {
  games: UncountedGame[];
  hasMore: boolean;
  /** Null when they are private. */
  counts: ReadonlyMap<string, AchievementCount | null> | null;
}

async function storeAchievements(
  db: Database,
  claim: Claim,
  { games, hasMore, counts }: Counted,
): Promise<number | "private"> {
  await finish(db, claim, async (tx) => {
    if (counts) await storeCounts(tx, claim.accountId, games, counts);
    else await eraseAchievements(tx, claim.accountId);
    return succeeded({
      sourceState: counts ? "visible" : "private",
      lastSuccessAt: new Date(),
      // Out of the queue once every game is counted, until a library sync puts it back.
      nextSyncAt: counts && hasMore ? sql`now()` : null,
    });
  });
  return counts ? games.length : "private";
}

async function syncAchievements(run: Run): Promise<void> {
  if (run.isSteamDown) return;
  await askInGroups(
    run,
    "syncAchievements",
    await withGamingDb(run, claimAchievements),
    async ({ claim, games, hasMore }): Promise<Counted> => {
      if (games.length === 0) return { games, hasMore, counts: new Map() };
      const appIds = games.map((game) => game.externalId);
      const counted = await run.steam.getAchievementCounts(claim.steamId64, appIds);
      return { games, hasMore, counts: counted.status === "found" ? counted.value : null };
    },
    storeAchievements,
  );
}

/**
 * Takes games that wait for their IGDB match, then those IGDB did not know a month
 * ago, which become pending again. While a game is pending, `igdb_checked_at` is
 * when it was last taken, so a failed lookup waits 5 minutes.
 */
function claimPendingGames(db: Database): Promise<string[]> {
  return db.transaction(async (tx) => {
    // Two queries, because each has its own partial index and an `or` would use neither.
    // `no key`, because a plain `update` makes a sync that adds one of these games to a library
    // wait: its foreign key locks the row of the game.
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
      .for("no key update", { skipLocked: true });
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
            .for("no key update", { skipLocked: true });
    const appIds = [...pending, ...missed].map((row) => row.externalId);
    if (appIds.length > 0) {
      await tx
        .update(gameExternalId)
        .set({ igdbStatus: "pending", igdbCheckedAt: sql`now()` })
        .where(steamApps(appIds));
    }
    return appIds;
  });
}

/** Per isolate, so one Twitch token serves many runs. */
const igdbClients = new Map<string, IgdbExternalClient>();

/** Null without credentials: games then wait for their match. */
function igdbClientOf(config: IngestConfig): IgdbExternalClient | null {
  const { IGDB_CLIENT_ID: clientId, IGDB_CLIENT_SECRET: clientSecret } = config;
  if (!clientId || !clientSecret) return null;
  const settings = {
    clientId,
    clientSecret,
    tokenUrl: config.IGDB_TOKEN_URL,
    apiBaseUrl: config.IGDB_API_BASE_URL,
  };
  const key = JSON.stringify(settings);
  const client = igdbClients.get(key) ?? createIgdbExternalClient(settings);
  igdbClients.set(key, client);
  return client;
}

type Matches = ReadonlyMap<string, IgdbSteamMatch>;

/** Adds the titles that IGDB matched. Returns the ID of each one, by IGDB ID. */
async function storeTitles(db: Database, matches: Matches): Promise<Map<number | null, string>> {
  const matched = [...matches].flatMap(([appId, match]) =>
    match.status === "matched" ? { appId, igdbId: match.igdbId } : [],
  );
  if (matched.length === 0) return new Map();
  const games = await db
    .select({ externalId: gameExternalId.externalId, name: gameExternalId.providerName })
    .from(gameExternalId)
    .where(steamApps(matched.map(({ appId }) => appId)));
  const names = new Map(games.map((game) => [game.externalId, game.name]));
  // In one order, so two runs that insert the same titles cannot deadlock.
  const titles = matched
    .map(({ appId, igdbId }) => ({
      id: `igdb-${igdbId}`,
      igdbId,
      name: names.get(appId) ?? `Steam app ${appId}`,
    }))
    .sort((a, b) => a.igdbId - b.igdbId);
  await db.insert(gameTitle).values(titles).onConflictDoNothing();
  // Read back: another title may already hold this IGDB ID.
  const igdbIds = titles.map((title) => title.igdbId);
  const stored = await db
    .select({ id: gameTitle.id, igdbId: gameTitle.igdbId })
    .from(gameTitle)
    .where(and(isNotNull(gameTitle.igdbId), inArray(gameTitle.igdbId, igdbIds)));
  return new Map(stored.map((title) => [title.igdbId, title.id]));
}

async function storeMatches(db: Database, matches: Matches): Promise<void> {
  const titleIds = await storeTitles(db, matches);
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
}

async function matchGames(run: Run): Promise<void> {
  const igdb = igdbClientOf(run.config);
  if (!igdb) return;
  const appIds = await withGamingDb(run, claimPendingGames);
  if (appIds.length === 0) return;
  const matches = await igdb.lookupSteamApps(appIds);
  await withGamingDb(run, (db) => storeMatches(db, matches));
}

function deleteExpired(run: Run): Promise<void> {
  return withGamingDb(run, async (db) => {
    // As long as the journal of the opt-outs, so that MyTuums can miss its daily check for weeks.
    await db.delete(endedLink).where(lt(endedLink.endedAt, sql`now() - interval '90 days'`));
    await db.delete(openidNonce).where(lt(openidNonce.expiresAt, sql`now()`));
    await deleteUnreadPrivateLibraries(db, run.config.INGEST_MODE === "paused");
  });
}

/**
 * Matches, rank points and Elo points end after 13 months. One batch a minute is far more than a day
 * brings, so nothing has to run twice.
 */
async function deleteHistory(run: Run): Promise<void> {
  await withGamingDb(run, (db) => deleteExpiredHistory(db));
}

/**
 * A private library is deleted when a reading confirms its seventh day, but a paused
 * or opted-out account is never read again, so the last reading decides. While
 * ingestion is paused that is every account. The others get one more day for that
 * reading, which comes daily; after it, Steam keeps failing and the last one decides too.
 */
export function findUnreadPrivateLibraries(
  db: Pick<Database, "select">,
  { isNobodyRead }: { isNobodyRead: boolean },
) {
  return (
    db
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
      // Both rows are locked, so an account that resumes right now is left alone.
      .for("no key update", { skipLocked: true })
  );
}

function deleteUnreadPrivateLibraries(db: Database, isNobodyRead: boolean): Promise<void> {
  return db.transaction(async (tx) => {
    const expired = await findUnreadPrivateLibraries(tx, { isNobodyRead });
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
export async function runSteamCron(env: IngestVariables): Promise<void> {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const service = "gaming-ingest";
  try {
    const config = readConfig(env);
    if (config.MAINTENANCE_MODE === "writes-blocked") return;
    const steam = createSteamWebApiClient({
      apiKey: config.STEAM_WEB_API_KEY,
      baseUrl: config.STEAM_API_BASE_URL,
    });
    const run: Run = {
      config,
      service,
      steam,
      isSteamDown: false,
      requestId,
      handled: 0,
      failures: 0,
    };
    const promised = [deleteExpired, deleteHistory];
    const steps =
      config.INGEST_MODE === "paused"
        ? promised
        : [syncSteam, syncAchievements, matchGames, ...promised];
    for (const step of steps) {
      await isolate(run, step.name, () => step(run));
    }
    emitStructuredEvent({
      event: "steam_cron_completed",
      level: "info",
      service,
      requestId,
      count: run.handled,
      failures: run.failures,
      durationMs: Date.now() - started,
    });
  } catch (error) {
    if (error instanceof EnvironmentMismatchError) {
      reportFailure(error, { requestId, operation: "runSteamCron" });
    } else reportBackendFailure({ event: "steam_sync_failed", service, requestId }, error);
  }
}
