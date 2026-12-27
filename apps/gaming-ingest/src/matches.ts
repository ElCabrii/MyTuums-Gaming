import {
  ProviderError,
  RIOT_PLATFORMS,
  type RiotMatchResult,
  type RiotPlatform,
} from "@mytuums-gaming/providers";
import { askRiot, inDb, reportFailure, type Run } from "./run.js";
import { findNewMatchIds, storeMatch, type Game, type Target } from "./store.js";

const DAY_MS = 24 * 60 * 60_000;
/** Just under the 13 months after which a match is deleted. */
const HISTORY_MS = 390 * DAY_MS;
/** Riot's maximum for one request, and the most that a backfill reads. */
export const MATCHES_LISTED = 100;
/** A Worker opens at most six connections at once. */
const PARALLEL_CALLS = 5;

const RIOT_CALLS = {
  lol: { ids: "getLolMatchIds", match: "getLolMatch" },
  tft: { ids: "getTftMatchIds", match: "getTftMatch" },
} as const;

export interface GameTarget extends Target {
  game: Game;
  platform: RiotPlatform;
  /** Every match before this moment was read already. Null at first. */
  readUntil: Date | null;
}

export const isRiotPlatform = (name: string | null): name is RiotPlatform =>
  name !== null && Object.hasOwn(RIOT_PLATFORMS, name);

/** The matches that this account does not have yet, newest first. */
export async function listNewMatches(run: Run, target: GameTarget): Promise<string[]> {
  const { game, platform, puuid, readUntil } = target;
  const { matchRouting } = RIOT_PLATFORMS[platform];
  // A day more than needed, because a match appears only once it has ended.
  const since = new Date(readUntil ? readUntil.getTime() - DAY_MS : Date.now() - HISTORY_MS);
  const query = { startTime: since, count: MATCHES_LISTED };
  const listed = await askRiot(run, game, matchRouting, `${game}_match_ids`, (riot) =>
    riot[RIOT_CALLS[game].ids](matchRouting, puuid, query),
  );
  if (listed.length === 0) return [];
  return inDb(run, (db) => findNewMatchIds(db, target, listed, since));
}

/** An answer that is broken stays broken, so one such match must not stop all the others. */
const isUnreadable = (cause: unknown) =>
  cause instanceof ProviderError && (cause.code === "BAD_RESPONSE" || cause.code === "TOO_LARGE");

/**
 * Reads and stores these matches, a few at a time, so that a run cut short keeps what it had.
 * Returns how many it stored, or null as soon as the account may no longer be written.
 */
export async function readMatches(
  run: Run,
  target: GameTarget,
  matchIds: string[],
): Promise<number | null> {
  const { game } = target;
  const { matchRouting } = RIOT_PLATFORMS[target.platform];
  let stored = 0;
  for (let next = 0; next < matchIds.length; next += PARALLEL_CALLS) {
    const answers = await Promise.allSettled(
      matchIds
        .slice(next, next + PARALLEL_CALLS)
        .map((id) =>
          askRiot(run, game, matchRouting, `${game}_match`, (riot) =>
            riot[RIOT_CALLS[game].match](matchRouting, id),
          ),
        ),
    );
    const found = answers.flatMap((answer) =>
      answer.status === "fulfilled" && answer.value.status === "found" ? [answer.value] : [],
    );
    if (!(await storeMatches(run, target, found))) return null;
    stored += found.length;
    // Only now, so that what the others brought is kept.
    for (const answer of answers) {
      if (answer.status === "fulfilled") continue;
      const error: unknown = answer.reason;
      if (!isUnreadable(error)) throw error;
      reportFailure(error, { requestId: run.requestId, scope: game, operation: `${game}_match` });
    }
  }
  return stored;
}

type Found = Extract<RiotMatchResult, { status: "found" }>;
async function storeMatches(run: Run, target: Target, found: Found[]): Promise<boolean> {
  if (found.length === 0) return true;
  return inDb(run, async (db) => {
    for (const it of found) if (!(await storeMatch(db, target, it))) return false;
    return true;
  });
}
