import { newId, schema, type Database, type Transaction } from "@mytuums-gaming/db";
import { emitStructuredEvent, safeErrorDetails } from "@mytuums-gaming/observability";
import {
  createFaceitApiClient,
  ProviderError,
  type FaceitApiClient,
  type FaceitLifetime,
  type FaceitMatch,
  type FaceitPlayer,
} from "@mytuums-gaming/providers";
import { and, asc, eq, gt, inArray, isNull, lt, lte, max, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { readConfig, type IngestVariables } from "./config.js";
import { QUEUED_LEASE } from "./messages.js";
import { inDb, isStopped, reportFailure, type Run } from "./run.js";

// One run of the Cron at a time reads FACEIT, one request after the other. That stays far below its
// 20 requests a second without counting them, so nothing here needs a queue or a limiter.
// shortcut: one lane reads about 40 accounts a minute; move to the two queues when the oldest due
// row is often more than an hour late.

const { accountSync, cs2EloSnapshot, cs2Match, cs2Profile, platformAccount, FACEIT_SCOPE } = schema;

const CLAIMS_PER_RUN = 40;
/** No account is begun later than this, and the last one then still ends within its lease. */
const BUDGET_MS = 40_000;
/** Longer than the budget and the five requests of 8 seconds that an account can take. */
const LEASE_END = sql`now() + interval '3 minutes'`;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** When FACEIT does not say how long to wait, and whenever it refuses our key. */
const PAUSE_SECONDS = 5 * 60;
const MAX_PAUSE_SECONDS = 60 * 60;
/** 300 maps, which is as far back as FACEIT goes. */
const OFFSETS = [0, 100, 200];

type FaceitRun = Pick<Run, "config" | "requestId">;
type SyncUpdate = PgUpdateSetSource<typeof accountSync>;
/** Up to a tenth later, so accounts linked together drift apart. */
const inAbout = (delayMs: number) => new Date(Date.now() + delayMs * (1 + Math.random() / 10));
const isFaceit = eq(accountSync.scope, FACEIT_SCOPE);

/** Nothing while any row has a live lease: another run still reads, or FACEIT asked us to wait. */
export function claimFaceit(db: Database) {
  const leaseId = newId();
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ is_mine: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended('faceit-lane', 0)) as is_mine`,
    );
    if (!rows[0]?.is_mine) return [];
    const reading = await tx.$count(
      accountSync,
      and(isFaceit, gt(accountSync.leaseUntil, sql`now()`)),
    );
    if (reading > 0) return [];
    const due = await tx
      .select({
        accountId: platformAccount.id,
        playerId: platformAccount.providerAccountId,
        rev: platformAccount.rev,
        failures: accountSync.failures,
        sourceState: accountSync.sourceState,
        priorityTier: accountSync.priorityTier,
      })
      .from(accountSync)
      .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
      .where(
        and(
          isFaceit,
          lte(accountSync.nextSyncAt, sql`now()`),
          or(isNull(accountSync.leaseUntil), lt(accountSync.leaseUntil, sql`now()`)),
          eq(platformAccount.paused, false),
          eq(platformAccount.syncLibrary, true),
        ),
      )
      .orderBy(asc(accountSync.priorityTier), asc(accountSync.nextSyncAt))
      .limit(CLAIMS_PER_RUN)
      .for("update", { of: accountSync, skipLocked: true });
    if (due.length === 0) return [];
    const accountIds = due.map(({ accountId }) => accountId);
    await tx
      .update(accountSync)
      .set({ leaseId, leaseUntil: LEASE_END })
      .where(and(isFaceit, inArray(accountSync.platformAccountId, accountIds)));
    const lastMaps = await tx
      .select({ accountId: cs2Match.platformAccountId, finishedAt: max(cs2Match.finishedAt) })
      .from(cs2Match)
      .where(inArray(cs2Match.platformAccountId, accountIds))
      .groupBy(cs2Match.platformAccountId);
    const lastMapOf = new Map(lastMaps.map((it) => [it.accountId, it.finishedAt]));
    return due.map((row) => ({ ...row, leaseId, lastMap: lastMapOf.get(row.accountId) ?? null }));
  });
}
type Claim = Awaited<ReturnType<typeof claimFaceit>>[number];

/**
 * Ends the lease with what `work` returns. Does nothing when the account was unlinked, or its lease
 * taken over, while FACEIT was asked; drops the answer when it was paused or linked again.
 */
async function finish(
  tx: Transaction,
  claim: Claim,
  work: () => Promise<SyncUpdate> | SyncUpdate,
): Promise<void> {
  const row = and(
    isFaceit,
    eq(accountSync.platformAccountId, claim.accountId),
    eq(accountSync.leaseId, claim.leaseId),
  );
  // The account before its sync row: the order in which an unlink locks them.
  const [account] = await tx
    .select({
      paused: platformAccount.paused,
      syncLibrary: platformAccount.syncLibrary,
      rev: platformAccount.rev,
    })
    .from(platformAccount)
    .where(eq(platformAccount.id, claim.accountId))
    .for("no key update");
  if (!account || (await tx.$count(accountSync, row)) === 0) return;
  const isCurrent = !account.paused && account.syncLibrary && account.rev === claim.rev;
  const update = isCurrent ? await work() : {};
  await tx
    .update(accountSync)
    .set({ leaseId: null, leaseUntil: null, ...update })
    .where(row);
}

interface Reading {
  player: FaceitPlayer;
  lifetime: FaceitLifetime | null;
  matches: FaceitMatch[];
}

async function store(
  tx: Transaction,
  accountId: string,
  { player, lifetime, matches }: Reading,
): Promise<void> {
  const { nickname, level, elo, region } = player;
  // In its exact case, as FACEIT's own addresses have it.
  await tx
    .update(platformAccount)
    .set({ displayName: nickname, searchKey: nickname })
    .where(eq(platformAccount.id, accountId));
  // Without lifetime numbers in the answer, those that are stored stay.
  const profile = { level, elo, region, ...lifetime };
  await tx
    .insert(cs2Profile)
    .values({ platformAccountId: accountId, ...profile })
    .onConflictDoUpdate({ target: cs2Profile.platformAccountId, set: profile });
  if (elo !== null && level !== null) {
    await tx
      .insert(cs2EloSnapshot)
      .values({
        platformAccountId: accountId,
        capturedOn: sql`(now() at time zone 'utc')::date`,
        elo,
        level,
      })
      .onConflictDoUpdate({
        target: [cs2EloSnapshot.platformAccountId, cs2EloSnapshot.capturedOn],
        set: { elo, level },
      });
  }
  if (matches.length === 0) return;
  await tx
    .insert(cs2Match)
    .values(matches.map((match) => ({ platformAccountId: accountId, ...match })))
    .onConflictDoNothing();
}

/** Since the last map we hold, with a day more for one that FACEIT counted late, or 13 months. */
function readFrom({ lastMap }: Claim): Date {
  const oldest = new Date();
  oldest.setUTCMonth(oldest.getUTCMonth() - 13);
  return new Date(Math.max(oldest.getTime(), (lastMap?.getTime() ?? 0) - DAY_MS));
}

async function askFaceit(faceit: FaceitApiClient, claim: Claim): Promise<Reading | null> {
  const { playerId } = claim;
  const player = await faceit.getPlayer(playerId);
  if (!player) return null;
  const lifetime = await faceit.getLifetime(playerId);
  const matches: FaceitMatch[] = [];
  const from = readFrom(claim);
  for (const offset of OFFSETS) {
    const page = await faceit.getMatches(playerId, { from, offset });
    matches.push(...page.matches);
    if (page.isLast) break;
  }
  return { player, lifetime, matches };
}

function storeReading(db: Database, claim: Claim, reading: Reading | null): Promise<void> {
  const { accountId, sourceState, priorityTier } = claim;
  // FACEIT can say so by mistake, so only the second time in a row counts. A refresh does not: it can
  // come minutes after the first time.
  const isClosed = !reading && sourceState === "not_found" && priorityTier > 0;
  return db.transaction((tx) =>
    finish(tx, claim, async () => {
      if (reading) await store(tx, accountId, reading);
      else if (isClosed) {
        // The link stays, for its owner to end.
        for (const table of [cs2Profile, cs2EloSnapshot, cs2Match]) {
          await tx.delete(table).where(eq(table.platformAccountId, accountId));
        }
      }
      // `rev` is part of the key of every cached page.
      await tx
        .update(platformAccount)
        .set({ rev: sql`${platformAccount.rev} + 1` })
        .where(eq(platformAccount.id, accountId));
      return {
        sourceState: reading ? "visible" : "not_found",
        ...(reading && { lastSuccessAt: new Date() }),
        priorityTier: 1,
        nextSyncAt: inAbout(DAY_MS),
        failures: 0,
        lastErrorCode: null,
      };
    }),
  );
}

/** How long nobody may ask FACEIT anything, or 0 when an answer was only about one account. */
export function pauseSecondsOf(error: Pick<ProviderError, "status" | "retryAfterSeconds">): number {
  const { status, retryAfterSeconds } = error;
  if (status === 401 || status === 403) return PAUSE_SECONDS;
  if (status !== 429 && status !== 503) return 0;
  return Math.min(retryAfterSeconds || PAUSE_SECONDS, MAX_PAUSE_SECONDS);
}

/**
 * Keeps every run away with a lease, which any row can hold: this account may be gone by now.
 * shortcut: unlinking the account that holds it ends the pause; keep it in a row of its own if FACEIT
 * ever minds the one request that then comes too early.
 */
async function pauseLane(tx: Transaction, accountId: string, seconds: number): Promise<void> {
  const holder = tx
    .select({ id: accountSync.platformAccountId })
    .from(accountSync)
    .where(isFaceit)
    .orderBy(sql`${accountSync.platformAccountId} = ${accountId} desc`)
    .limit(1);
  await tx
    .update(accountSync)
    // Shown as waiting, not as being read.
    .set({ leaseId: QUEUED_LEASE, leaseUntil: sql`now() + make_interval(secs => ${seconds}::int)` })
    .where(and(isFaceit, eq(accountSync.platformAccountId, holder)));
}

function storeFailure(
  db: Database,
  claim: Claim,
  code: string,
  pauseSeconds: number,
): Promise<void> {
  const failures = claim.failures + 1;
  const backoffMs = Math.min(5 * MINUTE_MS * 2 ** Math.min(failures - 1, 10), DAY_MS);
  const nextSyncAt = inAbout(Math.max(backoffMs, pauseSeconds * 1000));
  return db.transaction(async (tx) => {
    await finish(tx, claim, () => ({ failures, lastErrorCode: code, nextSyncAt }));
    if (pauseSeconds > 0) await pauseLane(tx, claim.accountId, pauseSeconds);
  });
}

/** What was wrong with one answer, and says nothing of the next account. */
const ABOUT_ONE_ACCOUNT: ReadonlySet<string> = new Set(["BAD_RESPONSE", "TOO_LARGE"]);

/** One minute's share of FACEIT. An outage or a refusal ends it, and the rest stays due. */
export async function syncFaceit(run: FaceitRun, faceit: FaceitApiClient): Promise<void> {
  const { requestId } = run;
  const started = Date.now();
  const claims = await inDb(run, claimFaceit);
  const [first] = claims;
  if (!first) return;
  let count = 0;
  let failures = 0;
  try {
    for (const claim of claims) {
      if (Date.now() - started > BUDGET_MS) break;
      try {
        const reading = await askFaceit(faceit, claim);
        await inDb(run, (db) => storeReading(db, claim, reading));
        count += 1;
      } catch (error) {
        failures += 1;
        reportFailure(error, {
          event: "faceit_sync_failed",
          requestId,
          scope: FACEIT_SCOPE,
          operation: "syncFaceit",
        });
        const isTheirs = error instanceof ProviderError;
        const code = isTheirs ? error.code : (safeErrorDetails(error).dbCode ?? "INTERNAL");
        const pauseSeconds = isTheirs ? pauseSecondsOf(error) : 0;
        await inDb(run, (db) => storeFailure(db, claim, code, pauseSeconds));
        if (isTheirs && !ABOUT_ONE_ACCOUNT.has(code)) break;
      }
    }
  } finally {
    // Those that were not begun.
    await inDb(run, (db) =>
      db
        .update(accountSync)
        .set({ leaseId: null, leaseUntil: null })
        .where(and(isFaceit, eq(accountSync.leaseId, first.leaseId))),
    );
  }
  emitStructuredEvent({
    event: "faceit_sync_completed",
    level: "info",
    service: "gaming-ingest",
    provider: "faceit",
    scope: FACEIT_SCOPE,
    count,
    failures,
    requestId,
    durationMs: Date.now() - started,
  });
}

/** Never throws. A closed FACEIT also stops the accounts that are linked already. */
export async function runFaceitCron(env: IngestVariables): Promise<void> {
  const requestId = crypto.randomUUID();
  try {
    const config = readConfig(env);
    const { FACEIT_API_KEY: apiKey, FACEIT_API_BASE_URL: baseUrl } = config;
    if (config.FACEIT_LINKING_STATUS !== "live" || !apiKey || isStopped(config)) return;
    await syncFaceit({ config, requestId }, createFaceitApiClient({ apiKey, baseUrl }));
  } catch (error) {
    reportFailure(error, { event: "faceit_sync_failed", requestId, operation: "runFaceitCron" });
  }
}
