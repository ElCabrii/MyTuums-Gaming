import { schema, type Database, type Transaction } from "@mytuums-gaming/db";
import { emitStructuredEvent, safeErrorDetails } from "@mytuums-gaming/observability";
import {
  createDota2ApiClient,
  DOTA2_RANKED_LOBBY,
  ProviderError,
  type Dota2HistoryEntry,
  type Dota2Match,
  type Dota2ApiClient,
} from "@mytuums-gaming/providers";
import { eq } from "drizzle-orm";
import * as z from "zod";
import { readConfig, type IngestVariables } from "./config.js";
import {
  createLane,
  DAY_MS,
  inAbout,
  pauseSecondsOf,
  type Claim,
  type SyncUpdate,
} from "./lane.js";
import { inDb, isStopped, reportFailure, type Run } from "./run.js";

// Dota 2 of the Steam accounts whose owners asked for it. Steam counts these calls with those for the
// libraries, 100,000 a day, so a run makes at most 30 of them, one a second: 43,200 a day.
// shortcut: nothing counts the two together; lower CALLS_PER_RUN once the libraries pass 55,000 a day.

const { dota2Match, platformAccount, DOTA2_SCOPE } = schema;

const CALLS_PER_RUN = 30;
const CALL_EVERY_MS = 1000;
const BUDGET_MS = 40_000;
/** What one account may take of a run, so that a first sync does not keep the others waiting. */
const MATCHES_PER_TURN = 20;
const MATCHES_AT_FIRST = 50;
/** How long after its start a match that Valve lists and does not give is asked for again. */
const MISSING_FOR_MS = 60 * 60_000;
/** Valve goes back 500 matches, and most of them can be events. */
const PAGES = 5;
/** Unranked, turbo included, and ranked. Not events, bots, practice or the lobby of new players. */
const LOBBIES: ReadonlySet<number> = new Set([0, DOTA2_RANKED_LOBBY]);

const lane = createLane(DOTA2_SCOPE, CALLS_PER_RUN, eq(platformAccount.syncDota2, true));
type Dota2Run = Pick<Run, "config" | "requestId"> & { pauseMs?: number };

class Spent extends Error {}

/** Counts the calls of a run and keeps them a second apart. */
function createPace(pauseMs: number) {
  const endsAt = Date.now() + BUDGET_MS;
  let left = CALLS_PER_RUN;
  let nextAt = 0;
  return async function ask<T>(call: () => Promise<T>): Promise<T> {
    const wait = Math.max(nextAt - Date.now(), 0);
    if (left === 0 || Date.now() + wait > endsAt) throw new Spent();
    left -= 1;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    nextAt = Date.now() + pauseMs;
    return call();
  };
}
type Ask = ReturnType<typeof createPace>;

function oldestKept(): Date {
  const oldest = new Date();
  oldest.setUTCMonth(oldest.getUTCMonth() - 13);
  return oldest;
}

const cursorSchema = z.object({ lastMatchId: z.int().positive() });
/** 0 before the first match, and for a cursor that is not ours. */
const markOf = ({ cursor }: Pick<Claim, "cursor">) =>
  cursorSchema.safeParse(cursor).data?.lastMatchId ?? 0;

/**
 * The matches still to read, oldest first. Null when the player shares none.
 * shortcut: a match has its number from its start, so one that its player abandoned, and that ends after
 * their next one was read, is never read; look a few hours back from the mark once somebody misses one.
 */
async function findNew(
  ask: Ask,
  steam: Dota2ApiClient,
  { playerId, cursor }: Claim,
): Promise<Dota2HistoryEntry[] | null> {
  const mark = markOf({ cursor });
  const from = oldestKept();
  const found: Dota2HistoryEntry[] = [];
  let startAt: number | undefined;
  for (let page = 0; page < PAGES && found.length < MATCHES_AT_FIRST; page += 1) {
    const history = await ask(() => steam.getDota2History(playerId, startAt));
    if (!history) return null;
    const { matches, isLast } = history;
    const fresh = matches.filter((it) => it.matchId > mark && it.startedAt > from);
    found.push(...fresh.filter((it) => LOBBIES.has(it.lobbyType)));
    const last = matches.at(-1);
    if (isLast || !last || fresh.length < matches.length) break;
    startAt = last.matchId - 1;
  }
  return found.slice(0, MATCHES_AT_FIRST).reverse();
}

type Row = Dota2Match & { heroName: string };
interface Reading {
  isPrivate: boolean;
  rows: Row[];
  /** The newest match that is done with, whether or not it could be read. */
  mark: number;
  hasMore: boolean;
}

/** Fills `reading` as it goes, so that a failure loses nothing that was read before it. */
async function read(
  ask: Ask,
  steam: Dota2ApiClient,
  claim: Claim,
  reading: Reading,
  heroes: Heroes,
) {
  const entries = await findNew(ask, steam, claim);
  reading.isPrivate = entries === null;
  if (!entries?.length) return;
  reading.hasMore = true;
  const names = await heroes(ask);
  for (const entry of entries.slice(0, MATCHES_PER_TURN)) {
    const match = await ask(() => steam.getDota2Match(claim.playerId, entry));
    if (match === "missing") {
      // `hasMore` stays, so the next run asks again.
      if (Date.now() - entry.startedAt.getTime() < MISSING_FOR_MS) return;
      reading.mark = entry.matchId;
      continue;
    }
    reading.mark = entry.matchId;
    // A hero of 0 is someone who never picked one.
    if (match && match.heroId > 0) {
      reading.rows.push({ ...match, heroName: names.get(match.heroId) ?? `Hero ${match.heroId}` });
    }
  }
  reading.hasMore = entries.length > MATCHES_PER_TURN;
}

/** Once for a run, and only when there is a match to name. */
type Heroes = (ask: Ask) => Promise<Map<number, string>>;
function createHeroes(steam: Dota2ApiClient): Heroes {
  let names: Map<number, string> | undefined;
  return async (ask) => (names ??= await ask(() => steam.getDota2Heroes()));
}

async function storeMatches(
  tx: Transaction,
  { accountId }: Claim,
  { rows, mark }: Reading,
): Promise<SyncUpdate> {
  if (rows.length > 0) {
    await tx
      .insert(dota2Match)
      .values(rows.map((row) => ({ platformAccountId: accountId, ...row })))
      .onConflictDoNothing();
  }
  return mark > 0 ? { cursor: { lastMatchId: mark } } : {};
}

function storeReading(db: Database, claim: Claim, reading: Reading): Promise<void> {
  const { accountId } = claim;
  return db.transaction((tx) =>
    lane.finish(tx, claim, async () => {
      if (reading.isPrivate) {
        // As for achievements: what its owner hides at Steam is not kept here.
        await tx.delete(dota2Match).where(eq(dota2Match.platformAccountId, accountId));
      }
      return {
        ...(reading.isPrivate ? { cursor: {} } : await storeMatches(tx, claim, reading)),
        sourceState: reading.isPrivate ? "private" : "visible",
        ...(!reading.isPrivate && { lastSuccessAt: new Date() }),
        priorityTier: 1,
        // The rest of a first sync comes with the next run, behind those that wait already.
        nextSyncAt: reading.hasMore ? new Date() : inAbout(DAY_MS),
        failures: 0,
        lastErrorCode: null,
      };
    }),
  );
}

/** What was wrong with one answer, and says nothing of the next account. */
const ABOUT_ONE_ACCOUNT: ReadonlySet<string> = new Set(["BAD_RESPONSE", "TOO_LARGE"]);

/** One minute's share of Dota 2. An outage or a refusal ends it, and the rest stays due. */
export async function syncDota2(run: Dota2Run, steam: Dota2ApiClient): Promise<void> {
  const { requestId, pauseMs = CALL_EVERY_MS } = run;
  const started = Date.now();
  const claims = await inDb(run, (db) => db.transaction(lane.claim));
  const [first] = claims;
  if (!first) return;
  const ask = createPace(pauseMs);
  const heroes = createHeroes(steam);
  let count = 0;
  let failures = 0;
  try {
    for (const claim of claims) {
      const reading: Reading = { isPrivate: false, rows: [], mark: markOf(claim), hasMore: false };
      try {
        await read(ask, steam, claim, reading, heroes);
        await inDb(run, (db) => storeReading(db, claim, reading));
        count += 1;
      } catch (error) {
        if (error instanceof Spent) {
          if (reading.hasMore) await inDb(run, (db) => storeReading(db, claim, reading));
          break;
        }
        failures += 1;
        reportFailure(error, {
          event: "dota2_sync_failed",
          requestId,
          scope: DOTA2_SCOPE,
          operation: "syncDota2",
        });
        const isTheirs = error instanceof ProviderError;
        const code = isTheirs ? error.code : (safeErrorDetails(error).dbCode ?? "INTERNAL");
        const pauseSeconds = isTheirs ? pauseSecondsOf(error) : 0;
        if (isTheirs && error.operation === "GetHeroes") {
          // The fault of no account, and a match without the name of its hero would stay so for good.
          if (pauseSeconds > 0) {
            await inDb(run, (db) => lane.pause(db, claim.accountId, pauseSeconds));
          }
          break;
        }
        await inDb(run, (db) =>
          lane.storeFailure(db, claim, code, pauseSeconds, (tx) =>
            isTheirs ? storeMatches(tx, claim, reading) : {},
          ),
        );
        if (isTheirs && !ABOUT_ONE_ACCOUNT.has(code)) break;
      }
    }
  } finally {
    await inDb(run, (db) => lane.release(db, first.leaseId));
  }
  emitStructuredEvent({
    event: "dota2_sync_completed",
    level: "info",
    service: "gaming-ingest",
    provider: "steam",
    scope: DOTA2_SCOPE,
    count,
    failures,
    requestId,
    durationMs: Date.now() - started,
  });
}

/** Never throws. While Dota 2 is closed nothing asks Valve for a match. */
export async function runDota2Cron(env: IngestVariables): Promise<void> {
  const requestId = crypto.randomUUID();
  try {
    const config = readConfig(env);
    if (config.DOTA2_STATUS !== "live" || isStopped(config)) return;
    const { STEAM_WEB_API_KEY: apiKey, STEAM_API_BASE_URL: baseUrl } = config;
    await syncDota2({ config, requestId }, createDota2ApiClient({ apiKey, baseUrl }));
  } catch (error) {
    reportFailure(error, { event: "dota2_sync_failed", requestId, operation: "runDota2Cron" });
  }
}
