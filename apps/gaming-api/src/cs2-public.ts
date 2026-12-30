import type { statsPublicPhase1bContract } from "@mytuums-gaming/contract";
import { schema, withGamingDb, type Database } from "@mytuums-gaming/db";
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import type * as z from "zod";
import {
  decodeCs2Cursor,
  findCs2Card,
  hasCs2Page,
  listCs2Matches,
  readEloHistory,
  readFaceit,
} from "./cs2.js";
import { commitInTime, failure, success, type RpcContext } from "./rpc.js";
import { refreshAccount, syncFields, toSyncDto } from "./sync-state.js";

// The public pages of CS2 on FACEIT, for stats-web.

const { accountSync, platformAccount, privacyEpoch, FACEIT_SCOPE } = schema;

const MATCHES_PER_PAGE = 20;

type Contract = typeof statsPublicPhase1bContract;
type Input<Name extends keyof Contract> = z.infer<Contract[Name]["input"]>;
type Result<Name extends keyof Contract> = Promise<z.infer<Contract[Name]["result"]>>;

/** Never says why, which would tell that somebody opted out. */
const HIDDEN = { status: "not_found" } as const;

/**
 * The gate of every method here: the account that `where` selects, when it has a public page now.
 * A nickname that one player gives up can go to another. Whoever was seen with it last has it now,
 * and when that one is not public, nobody is: an older holder's page is no longer at this address.
 */
async function findPublicAccount(
  { config }: RpcContext,
  db: Pick<Database, "select">,
  where: SQL | undefined,
) {
  const [account] = await db
    .select({
      id: platformAccount.id,
      displayName: platformAccount.displayName,
      publicProfile: platformAccount.publicProfile,
      paused: platformAccount.paused,
      syncLibrary: platformAccount.syncLibrary,
      version: { rev: platformAccount.rev, privacyEpoch: privacyEpoch.epoch },
      sync: syncFields,
    })
    .from(platformAccount)
    .innerJoin(
      accountSync,
      and(
        eq(accountSync.platformAccountId, platformAccount.id),
        eq(accountSync.scope, FACEIT_SCOPE),
      ),
    )
    .crossJoin(privacyEpoch)
    .where(and(eq(platformAccount.provider, "faceit"), where))
    .orderBy(
      desc(sql`greatest(${platformAccount.linkedAt}, ${accountSync.lastSuccessAt})`),
      asc(platformAccount.id),
    )
    .limit(1);
  return account && hasCs2Page(account, config) ? account : null;
}

const findById = (
  context: RpcContext,
  db: Pick<Database, "select">,
  { accountId }: { accountId: string },
) => findPublicAccount(context, db, eq(platformAccount.id, accountId));

export async function resolveCs2Profile(
  context: RpcContext,
  { nickname }: Input<"resolveCs2Profile">,
): Result<"resolveCs2Profile"> {
  const account = await withGamingDb(context, (db) =>
    findPublicAccount(context, db, eq(platformAccount.searchKey, nickname)),
  );
  if (!account) return success({ decision: "not_found" as const });
  return success({ decision: "ok" as const, accountId: account.id, ...account.version });
}

export async function loadCs2ProfilePage(
  context: RpcContext,
  input: Input<"loadCs2ProfilePage">,
): Result<"loadCs2ProfilePage"> {
  const after = decodeCs2Cursor(input.cursor);
  if (after === null) return failure("BAD_CURSOR");
  return withGamingDb(context, async (db) => {
    // First, with `rev`: what a sync writes after it only makes the page newer than its key.
    const account = await findById(context, db, input);
    if (!account) return success(HIDDEN);
    const { id, displayName: nickname, version, sync } = account;
    const faceit = await readFaceit(db, [id]);
    const page = await listCs2Matches(db, eq(platformAccount.id, id), {
      after,
      limit: MATCHES_PER_PAGE,
    });
    return success({
      status: "ok" as const,
      ...version,
      data: {
        nickname,
        account: faceit.get(id) ?? null,
        eloHistory: after ? undefined : await readEloHistory(db, id),
        // stats-web never hears of a link.
        recentMatches: page.items.map(({ card }) => card),
        nextCursor: page.nextCursor,
        sync: toSyncDto(sync, account, new Date()),
      },
    });
  });
}

export function loadCs2MatchPage(
  context: RpcContext,
  input: Input<"loadCs2MatchPage">,
): Result<"loadCs2MatchPage"> {
  return withGamingDb(context, async (db) => {
    const account = await findById(context, db, input);
    const match =
      account && (await findCs2Card(db, eq(platformAccount.id, account.id), input.matchId));
    if (!match) return success(HIDDEN);
    const { displayName: nickname, version } = account;
    return success({ status: "ok" as const, ...version, data: { nickname, match } });
  });
}

export async function requestCs2Refresh(
  context: RpcContext,
  input: Input<"requestCs2Refresh">,
): Result<"requestCs2Refresh"> {
  // Nothing would come of it, and the owner would lose the refresh for 15 minutes.
  if (context.config.INGEST_MODE === "paused") return failure("UNAVAILABLE");
  const queued = { status: "queued" as const };
  const refresh = await commitInTime(context, async (tx) => {
    // Two visitors at once: the second waits here, and then sees the cooldown of the first.
    await tx
      .select({ id: platformAccount.id })
      .from(platformAccount)
      .where(eq(platformAccount.id, input.accountId))
      .for("no key update");
    const account = await findById(context, tx, input);
    if (!account) return HIDDEN;
    const { status } = toSyncDto(account.sync, account, new Date());
    if (status === "queued" || status === "running") return queued;
    // Its Cron finds the row, so there is no message to send.
    return refreshAccount(tx, { id: account.id, provider: "faceit" });
  });
  switch (refresh.status) {
    case "not_found":
      return success(HIDDEN);
    case "cooldown":
      return success({ status: "cooldown" as const, retryAt: refresh.until.toISOString() });
    case "running":
    case "queued":
      return success(queued);
  }
}
