import type { RiotGame, SyncDto } from "@mytuums-gaming/contract";
import { schema, type Database, type Transaction } from "@mytuums-gaming/db";
import { QUEUED_LEASE, type RiotSyncMessage } from "@mytuums-gaming/gaming-ingest/messages";
import { reportBackendFailure } from "@mytuums-gaming/observability";
import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { RpcContext } from "./rpc.js";

// What `account_sync` says of an account, and asking for a sync sooner. The internal and the public
// service share it.

const { accountSync, platformAccount, DOTA2_SCOPE, FACEIT_SCOPE, RIOT_SYNC_SCOPES } = schema;

const REFRESH_COOLDOWN_MS = 15 * 60_000;

/** What a person who refreshes an account waits for. */
const REFRESHED = {
  steam: ["library", DOTA2_SCOPE],
  riot: RIOT_SYNC_SCOPES,
  faceit: [FACEIT_SCOPE],
} as const;

export const syncFields = {
  sourceState: accountSync.sourceState,
  nextSyncAt: accountSync.nextSyncAt,
  leaseId: accountSync.leaseId,
  leaseUntil: accountSync.leaseUntil,
  lastSuccessAt: accountSync.lastSuccessAt,
  lastManualRefreshAt: accountSync.lastManualRefreshAt,
  failures: accountSync.failures,
};
type Row = typeof accountSync.$inferSelect;
/** Every field is null when the account has no such row. */
export type SyncRow = { [Field in keyof typeof syncFields]: Row[Field] | null };
/** The columns of `platform_account` that keep every row of the account out of the queue. */
interface AccountState {
  paused: boolean;
  syncLibrary: boolean;
}

/** The state of a Riot row that a message is about to be sent for. */
export const QUEUED_NOW = {
  priorityTier: 0,
  nextSyncAt: sql`now()`,
  // As long as gaming-ingest gives a queued row. Then its Cron sends the message again.
  leaseId: QUEUED_LEASE,
  leaseUntil: sql`now() + interval '15 minutes'`,
};

const cooldownEnd = (lastManualRefreshAt: Date | null) =>
  new Date((lastManualRefreshAt?.getTime() ?? 0) + REFRESH_COOLDOWN_MS);

/** A row that only waits in Riot's queue has a lease too. */
const isRunning = ({ leaseId, leaseUntil }: SyncRow, now: Date) =>
  leaseId !== QUEUED_LEASE && leaseUntil !== null && leaseUntil > now;

function syncStatus(row: SyncRow, { paused, syncLibrary }: AccountState, now: Date) {
  if (row.sourceState === "private") return "provider_private";
  if (isRunning(row, now)) return "running";
  const isDue = row.nextSyncAt !== null && row.nextSyncAt <= now;
  if (isDue && syncLibrary && !paused) return "queued";
  if (row.failures) return "failed";
  return row.lastSuccessAt ? "ok" : "never";
}

/** The cooldown is one for the whole account, whichever of its rows a refresh has marked. */
const lastRefresh = (rows: SyncRow[]) =>
  rows.reduce<Date | null>(
    (latest, { lastManualRefreshAt: at }) => (at && (!latest || at > latest) ? at : latest),
    null,
  );

/** `rows` are all those of the account that a refresh can mark. */
export function toSyncDto(
  row: SyncRow,
  account: AccountState,
  now: Date,
  rows: SyncRow[] = [row],
): SyncDto {
  const nextRefreshAt = cooldownEnd(lastRefresh(rows));
  return {
    status: syncStatus(row, account, now),
    lastSyncedAt: row.lastSuccessAt?.toISOString() ?? null,
    nextRefreshAt: nextRefreshAt > now ? nextRefreshAt.toISOString() : null,
  };
}

/** The rows of these Riot accounts: the account's own first, then its games in the contract's order. */
export function findRiotSyncs(db: Pick<Database, "select">, accountIds: string[]) {
  return db
    .select({
      accountId: accountSync.platformAccountId,
      scope: accountSync.scope,
      region: accountSync.region,
      ...syncFields,
    })
    .from(accountSync)
    .where(
      and(
        inArray(accountSync.platformAccountId, accountIds),
        inArray(accountSync.scope, RIOT_SYNC_SCOPES),
      ),
    )
    .orderBy(sql`array_position(array['riot_account', 'lol', 'tft'], ${accountSync.scope})`);
}
type RiotSyncRow = Awaited<ReturnType<typeof findRiotSyncs>>[number];
export type GameSyncRow = RiotSyncRow & { scope: RiotGame };
export const isGameSync = (row: RiotSyncRow): row is GameSyncRow =>
  row.scope === "lol" || row.scope === "tft";

type Refresh =
  | { status: "not_found" }
  | { status: "cooldown"; until: Date }
  | { status: "running"; until: Date }
  | { status: "queued"; until: Date; messages: RiotSyncMessage[] };

/**
 * Makes an account due now. The caller has locked it, so a pause at the same moment cannot be
 * missed, and sends the messages after the commit.
 */
export async function refreshAccount(
  tx: Transaction,
  { id, provider }: Pick<typeof platformAccount.$inferSelect, "id" | "provider">,
): Promise<Refresh> {
  const rows = await tx
    .select({ scope: accountSync.scope, ...syncFields })
    .from(accountSync)
    .where(
      and(
        eq(accountSync.platformAccountId, id),
        inArray(accountSync.scope, [...REFRESHED[provider]]),
        // A paused account, and Dota 2 once it is off: a refresh must not turn it on.
        or(ne(accountSync.scope, DOTA2_SCOPE), isNotNull(accountSync.nextSyncAt)),
      ),
    );
  if (rows.length === 0) return { status: "not_found" };
  const now = new Date();
  const until = cooldownEnd(lastRefresh(rows));
  if (until > now) return { status: "cooldown", until };

  // The answer of a sync that runs now is dropped when its lease changes, so leave that row alone.
  const scopes = rows.filter((row) => !isRunning(row, now)).map(({ scope }) => scope);
  if (scopes.length === 0) {
    const ends = rows.map(({ leaseUntil }) => leaseUntil?.getTime() ?? 0);
    return { status: "running", until: new Date(Math.max(...ends)) };
  }
  await tx
    .update(accountSync)
    .set({
      ...(provider === "riot" ? QUEUED_NOW : { priorityTier: 0, nextSyncAt: sql`now()` }),
      lastManualRefreshAt: now,
      // Earlier failures stop counting, or one more would put the next try off by up to a day.
      failures: 0,
    })
    .where(and(eq(accountSync.platformAccountId, id), inArray(accountSync.scope, scopes)));
  const messages: RiotSyncMessage[] = [];
  if (provider !== "steam") {
    // `rev` is in the key of every cached page, which would otherwise still offer the refresh.
    await tx
      .update(platformAccount)
      .set({ rev: sql`${platformAccount.rev} + 1` })
      .where(eq(platformAccount.id, id));
    // None of FACEIT's rows has such a scope: its Cron finds them.
    for (const scope of RIOT_SYNC_SCOPES) {
      if (scopes.includes(scope)) messages.push({ kind: "sync", platformAccountId: id, scope });
    }
  }
  return { status: "queued", until: cooldownEnd(now), messages };
}

/**
 * Tells gaming-ingest what has just become due. Only after the commit. The rows say the same, so a
 * failure here is logged and not returned: gaming-ingest's Cron finds them 15 minutes later.
 */
export async function sendSyncs(
  { bindings, call }: RpcContext,
  method: string,
  messages: RiotSyncMessage[],
): Promise<void> {
  if (messages.length === 0) return;
  try {
    await bindings.INTERACTIVE_QUEUE.sendBatch(messages.map((body) => ({ body })));
  } catch (error) {
    const { requestId } = call;
    const operation = "send_syncs";
    reportBackendFailure(
      { event: "rpc_failed", service: "gaming-api", method, operation, requestId },
      error,
    );
  }
}
