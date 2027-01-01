import { schema, type Database, type Transaction } from "@mytuums-gaming/db";
import { emitStructuredEvent, safeErrorDetails } from "@mytuums-gaming/observability";
import {
  createFaceitApiClient,
  ProviderError,
  type FaceitApiClient,
  type FaceitLifetime,
  type FaceitMatch,
  type FaceitPlayer,
} from "@mytuums-gaming/providers";
import { eq, inArray, max, sql } from "drizzle-orm";
import { readConfig, type IngestVariables } from "./config.js";
import { createLane, DAY_MS, inAbout, pauseSecondsOf } from "./lane.js";
import { inDb, isStopped, reportFailure, type Run } from "./run.js";

// One run of the Cron at a time reads FACEIT, one request after the other. That stays far below its
// 20 requests a second without counting them, so nothing here needs a queue or a limiter.
// shortcut: one lane reads about 40 accounts a minute; move to the two queues when the oldest due
// row is often more than an hour late.

const { cs2EloSnapshot, cs2Match, cs2Profile, platformAccount, FACEIT_SCOPE } = schema;

const CLAIMS_PER_RUN = 40;
/** No account is begun later than this, and the last one then still ends within its lease. */
const BUDGET_MS = 40_000;
/** 300 maps, which is as far back as FACEIT goes. */
const OFFSETS = [0, 100, 200];

type FaceitRun = Pick<Run, "config" | "requestId">;
const lane = createLane(FACEIT_SCOPE, CLAIMS_PER_RUN, eq(platformAccount.syncLibrary, true));

async function claimWithLastMaps(tx: Transaction) {
  const claims = await lane.claim(tx);
  if (claims.length === 0) return [];
  const lastMaps = await tx
    .select({ accountId: cs2Match.platformAccountId, finishedAt: max(cs2Match.finishedAt) })
    .from(cs2Match)
    .where(
      inArray(
        cs2Match.platformAccountId,
        claims.map(({ accountId }) => accountId),
      ),
    )
    .groupBy(cs2Match.platformAccountId);
  const lastMapOf = new Map(lastMaps.map((it) => [it.accountId, it.finishedAt]));
  return claims.map((row) => ({ ...row, lastMap: lastMapOf.get(row.accountId) ?? null }));
}
/** With the end of the last map we hold of each. When that cannot be read, nothing is claimed. */
export const claimFaceit = (db: Database) => db.transaction(claimWithLastMaps);
type Claim = Awaited<ReturnType<typeof claimFaceit>>[number];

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
    lane.finish(tx, claim, async () => {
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
        await inDb(run, (db) => lane.storeFailure(db, claim, code, pauseSeconds));
        if (isTheirs && !ABOUT_ONE_ACCOUNT.has(code)) break;
      }
    }
  } finally {
    await inDb(run, (db) => lane.release(db, first.leaseId));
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
