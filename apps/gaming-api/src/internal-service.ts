import {
  gamingInternalContract as contract,
  opaqueIdSchema,
  type Call,
  type GamingInternalProps,
  type GamingInternalService,
  type SyncDto,
} from "@mytuums-gaming/contract";
import { lockLink, schema, stripNul, type Database } from "@mytuums-gaming/db";
import { emitStructuredEvent } from "@mytuums-gaming/observability";
import {
  buildSteamAuthorizeUrl,
  createSteamWebApiClient,
  ProviderError,
  verifySteamOpenId,
} from "@mytuums-gaming/providers";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import type { GamingConfig, GamingEnv } from "./config.js";
import { decodeLibraryCursor, encodeLibraryCursor } from "./cursor.js";
import { withGamingDb } from "./db-guard.js";
import { failure, runRpc, success, type RpcContext } from "./rpc.js";

const { accountSync, endedLink, gameExternalId, gameOwnership, gameTitle, openidNonce } = schema;
const { platformAccount } = schema;

const REFRESH_COOLDOWN_MS = 15 * 60_000;
const NONCE_LIFETIME_MS = 24 * 60 * 60_000;
/** The name is cosmetic and the Cron corrects it, so it must not use up the caller's deadline. */
const NAME_TIMEOUT_MS = 3_000;
const UNKNOWN_NAME = "Steam Player";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

class DeadlinePassed extends Error {}

/**
 * One transaction that commits only before the caller's deadline: past it, the
 * caller has given up and may already have told the user that nothing happened.
 */
async function commitInTime<Result>(
  { config, call }: RpcContext,
  work: (tx: Transaction) => Promise<Result>,
) {
  try {
    return await withGamingDb(config, (db) =>
      db.transaction(async (tx) => {
        const result = await work(tx);
        // Last, so that time spent waiting for a lock counts.
        const { rows } = await tx.execute<{ in_time: boolean }>(
          sql`select clock_timestamp() < ${call.deadline}::timestamptz as in_time`,
        );
        if (!rows[0]?.in_time) throw new DeadlinePassed();
        return result;
      }),
    );
  } catch (error) {
    if (error instanceof DeadlinePassed) return failure("UNAVAILABLE");
    throw error;
  }
}

/** The answer when `linkId` was already decided, by a first try whose reply was lost or by an unlink. */
async function findDecided(db: Pick<Database, "select">, linkId: string) {
  const [account] = await db
    .select({ displayName: platformAccount.displayName })
    .from(platformAccount)
    .where(eq(platformAccount.linkId, linkId));
  if (account) {
    return success({ displayName: account.displayName, created: false, reusedLinkId: null });
  }
  const [ended] = await db
    .select({ linkId: endedLink.linkId })
    .from(endedLink)
    .where(eq(endedLink.linkId, linkId));
  return ended ? failure("LINK_ENDED") : null;
}

/** Steam accepts a proof once, so a failure here must not cost the user the whole sign-in. */
async function readDisplayName(config: GamingConfig, call: Call, steamId64: string) {
  const steam = createSteamWebApiClient({
    apiKey: config.STEAM_WEB_API_KEY,
    baseUrl: config.STEAM_API_BASE_URL,
    fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(NAME_TIMEOUT_MS) }),
  });
  try {
    const summaries = await steam.getPlayerSummaries([steamId64]);
    return summaries.get(steamId64)?.personaName || UNKNOWN_NAME;
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    emitStructuredEvent({
      event: "provider_call_failed",
      level: "warn",
      service: "gaming-api",
      provider: "steam",
      operation: error.operation,
      outcome: error.code,
      status: error.status,
      requestId: call.requestId,
    });
    return UNKNOWN_NAME;
  }
}

async function linkSteamAccount(
  context: RpcContext,
  input: z.infer<typeof contract.linkAccount.input>,
): Promise<z.infer<typeof contract.linkAccount.result>> {
  const { config, call } = context;
  const { linkId, existingUserLinkIds, proof } = input;
  // Before Steam: it accepts a proof once, so a retry would fail there.
  const decided = await withGamingDb(config, (db) => findDecided(db, linkId));
  if (decided) return decided;
  // Phase 1A cannot verify a Riot proof.
  if (proof.kind !== "steam_openid") return failure("PROOF_INVALID");

  const verdict = await verifySteamOpenId({
    // MyTuums passes on every parameter of the return page, its own `state` included.
    params: Object.fromEntries(
      Object.entries(proof.params).filter(([name]) => name.startsWith("openid.")),
    ),
    expectedReturnTo: proof.expectedReturnTo,
    opEndpointOverride: config.STEAM_OPENID_ENDPOINT,
  });
  if (!verdict.ok) {
    if (verdict.reason === "provider_unavailable") return failure("PROVIDER_UNAVAILABLE");
    // The first try may have used the proof and committed since the check above.
    return (
      (await withGamingDb(config, (db) => findDecided(db, linkId))) ?? failure("PROOF_INVALID")
    );
  }
  const { steamId64, nonceHash } = verdict;
  const displayName = await readDisplayName(config, call, steamId64);

  return commitInTime(context, async (tx) => {
    await lockLink(tx, linkId);
    const decidedSince = await findDecided(tx, linkId);
    if (decidedSince) return decidedSince;

    const now = Date.now();
    const nonces = await tx
      .insert(openidNonce)
      .values({ nonceHash, expiresAt: new Date(now + NONCE_LIFETIME_MS) })
      .onConflictDoNothing()
      .returning({ nonceHash: openidNonce.nonceHash });
    if (nonces.length === 0) return failure("PROOF_INVALID");

    // The no-op update makes Postgres return the row that holds the account, even one
    // that another request is inserting right now.
    const [account] = await tx
      .insert(platformAccount)
      .values({
        provider: "steam",
        providerAccountId: steamId64,
        displayName,
        linkId,
        linkedAt: new Date(now),
      })
      .onConflictDoUpdate({
        target: [
          platformAccount.provider,
          platformAccount.idNamespace,
          platformAccount.providerAccountId,
        ],
        set: { provider: "steam" },
      })
      .returning({
        id: platformAccount.id,
        linkId: platformAccount.linkId,
        displayName: platformAccount.displayName,
      });
    if (!account) throw new Error("The upsert returned no account.");
    if (account.linkId !== linkId) {
      // Never transferred, whatever the proof says.
      if (!existingUserLinkIds.includes(account.linkId)) return failure("ALREADY_LINKED");
      const { displayName: currentName, linkId: reusedLinkId } = account;
      return success({ displayName: currentName, created: false, reusedLinkId });
    }
    await tx.insert(accountSync).values(
      ["profile", "library"].map((scope) => ({
        platformAccountId: account.id,
        scope,
        priorityTier: 0,
        nextSyncAt: sql`now()`,
      })),
    );
    return success({ displayName, created: true, reusedLinkId: null });
  });
}

const librarySync = and(
  eq(accountSync.platformAccountId, platformAccount.id),
  eq(accountSync.scope, "library"),
);
const syncFields = {
  paused: platformAccount.paused,
  syncLibrary: platformAccount.syncLibrary,
  sourceState: accountSync.sourceState,
  nextSyncAt: accountSync.nextSyncAt,
  leaseUntil: accountSync.leaseUntil,
  lastSuccessAt: accountSync.lastSuccessAt,
  lastManualRefreshAt: accountSync.lastManualRefreshAt,
  failures: accountSync.failures,
};
interface SyncRow {
  paused: boolean;
  syncLibrary: boolean;
  /** Null, like every field below, when the account has no library to sync. */
  sourceState: (typeof accountSync.$inferSelect)["sourceState"] | null;
  nextSyncAt: Date | null;
  leaseUntil: Date | null;
  lastSuccessAt: Date | null;
  lastManualRefreshAt: Date | null;
  failures: number | null;
}

const cooldownEnd = (lastManualRefreshAt: Date | null) =>
  new Date((lastManualRefreshAt?.getTime() ?? 0) + REFRESH_COOLDOWN_MS);

const refresh = (status: "queued" | "running", nextRefreshAt: Date) =>
  success({ status, nextRefreshAt: nextRefreshAt.toISOString() });

function syncStatus(row: SyncRow, now: Date): SyncDto["status"] {
  if (row.sourceState === "private") return "provider_private";
  if (row.leaseUntil && row.leaseUntil > now) return "running";
  const isDue = row.nextSyncAt !== null && row.nextSyncAt <= now;
  if (isDue && row.syncLibrary && !row.paused) return "queued";
  if (row.failures) return "failed";
  return row.lastSuccessAt ? "ok" : "never";
}

function toSyncDto(row: SyncRow, now: Date): SyncDto {
  const nextRefreshAt = cooldownEnd(row.lastManualRefreshAt);
  return {
    status: syncStatus(row, now),
    lastSyncedAt: row.lastSuccessAt?.toISOString() ?? null,
    nextRefreshAt: nextRefreshAt > now ? nextRefreshAt.toISOString() : null,
  };
}

function readSummaries(config: GamingConfig, linkIds: string[]) {
  return withGamingDb(config, async (db) => {
    const totals = db
      .select({
        gameCount: sql<number>`count(*)::int`.as("game_count"),
        // float8, because pg returns a bigint as text.
        totalPlaytimeMinutes:
          sql<number>`coalesce(sum(${gameOwnership.playtimeMinutes}), 0)::float8`.as(
            "total_playtime",
          ),
      })
      .from(gameOwnership)
      .where(
        and(
          eq(gameOwnership.platformAccountId, platformAccount.id),
          isNull(gameOwnership.removedAt),
        ),
      )
      .as("totals");
    return db
      .select({
        linkId: platformAccount.linkId,
        provider: platformAccount.provider,
        displayName: platformAccount.displayName,
        gameCount: totals.gameCount,
        totalPlaytimeMinutes: totals.totalPlaytimeMinutes,
        ...syncFields,
      })
      .from(platformAccount)
      .leftJoin(accountSync, librarySync)
      .crossJoinLateral(totals)
      .where(inArray(platformAccount.linkId, linkIds));
  });
}

const gameName = sql<string>`coalesce(${gameExternalId.providerName}, ${gameTitle.name}, 'Steam app ' || ${gameOwnership.externalId})`;
/** `cast` is the type of `key`, for the value that comes back in a cursor. */
const librarySorts = {
  playtime: {
    key: sql<number | string>`${gameOwnership.playtimeMinutes}`,
    cast: sql`int`,
    descending: true,
  },
  // Seconds, with 0 for a game never played, so those come last and compare.
  recent: {
    key: sql<
      number | string
    >`coalesce(extract(epoch from ${gameOwnership.lastPlayedAt}), 0)::float8`,
    cast: sql`float8`,
    descending: true,
  },
  // 40 characters, so that a cursor always fits the contract's 512.
  name: {
    key: sql<number | string>`left(lower(${gameName}), 40)`,
    cast: sql`text`,
    descending: false,
  },
};

async function readLibrary(
  config: GamingConfig,
  query: z.infer<typeof contract.getSteamLibrary.input>,
) {
  const { linkId, sort, matchedOnly, minPlaytimeMinutes, limit } = query;
  const after = query.cursor === undefined ? null : decodeLibraryCursor(query, query.cursor);
  if (query.cursor !== undefined && !after) return failure("BAD_CURSOR");
  // Postgres refuses a NUL, and this one comes from a person.
  const q = stripNul(query.q ?? "");

  return withGamingDb(config, async (db) => {
    const [account] = await db
      .select({ id: platformAccount.id, ...syncFields })
      .from(platformAccount)
      .innerJoin(accountSync, librarySync)
      .where(and(eq(platformAccount.linkId, linkId), eq(platformAccount.provider, "steam")));
    if (!account) return failure("NOT_FOUND");
    const sync = toSyncDto(account, new Date());
    if (account.sourceState === "private") return success({ items: [], nextCursor: null, sync });

    const { key, cast, descending } = librarySorts[sort];
    const direction = descending ? desc : asc;
    const comparison = descending ? sql`<` : sql`>`;
    const rows = await db
      .select({
        key,
        externalId: gameOwnership.externalId,
        name: gameName,
        igdbId: gameTitle.igdbId,
        playtimeMinutes: gameOwnership.playtimeMinutes,
        playtime2wMinutes: gameOwnership.playtime2wMinutes,
        lastPlayedAt: gameOwnership.lastPlayedAt,
      })
      .from(gameOwnership)
      .innerJoin(
        gameExternalId,
        and(
          eq(gameExternalId.provider, gameOwnership.provider),
          eq(gameExternalId.externalId, gameOwnership.externalId),
        ),
      )
      .leftJoin(gameTitle, eq(gameTitle.id, gameExternalId.gameTitleId))
      .where(
        and(
          eq(gameOwnership.platformAccountId, account.id),
          eq(gameOwnership.provider, "steam"),
          isNull(gameOwnership.removedAt),
          minPlaytimeMinutes === undefined
            ? undefined
            : gte(gameOwnership.playtimeMinutes, sql`${minPlaytimeMinutes}::bigint`),
          matchedOnly ? isNotNull(gameTitle.igdbId) : undefined,
          q === "" ? undefined : sql`strpos(lower(${gameName}), lower(${q})) > 0`,
          after
            ? sql`(${key}, ${gameOwnership.externalId}) ${comparison} (${after.key}::${cast}, ${after.externalId})`
            : undefined,
        ),
      )
      .orderBy(direction(key), direction(gameOwnership.externalId))
      .limit(limit + 1);

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return success({
      items: page.map((row) => ({
        appId: Number(row.externalId),
        name: row.name,
        igdbId: row.igdbId,
        playtimeMinutes: row.playtimeMinutes,
        playtime2wMinutes: row.playtime2wMinutes,
        lastPlayedAt: row.lastPlayedAt?.toISOString() ?? null,
      })),
      nextCursor: last && rows.length > limit ? encodeLibraryCursor(query, last) : null,
      sync,
    });
  });
}

const CORE = ["core-app", "core-jobs"] as const;

/** What `GamingInternalService` answers. Only MyTuums binds it. */
export function createInternalService(
  env: GamingEnv,
  props: GamingInternalProps,
): GamingInternalService {
  const rpc = { env, props, callers: CORE };
  return {
    beginLink: (call, input) =>
      runRpc(
        { ...rpc, method: "beginLink", input: contract.beginLink.input },
        call,
        input,
        ({ config }, { provider, returnTo }) => {
          if (provider === "riot") return Promise.resolve(failure("PROVIDER_DISABLED"));
          const authorizeUrl = buildSteamAuthorizeUrl({
            returnTo,
            realm: new URL(returnTo).origin,
            opEndpointOverride: config.STEAM_OPENID_ENDPOINT,
          });
          return Promise.resolve(success({ authorizeUrl }));
        },
      ),

    linkAccount: (call, input) =>
      runRpc(
        { ...rpc, method: "linkAccount", input: contract.linkAccount.input, writes: true },
        call,
        input,
        async (context, link) => {
          const result = await linkSteamAccount(context, link);
          if (result.ok) {
            emitStructuredEvent({
              event: "link_completed",
              level: "info",
              service: "gaming-api",
              provider: link.provider,
              created: result.data.created,
              requestId: context.call.requestId,
            });
          }
          return result;
        },
      ),

    unlinkAccount: (call, input) =>
      runRpc(
        { ...rpc, method: "unlinkAccount", input: contract.unlinkAccount.input, writes: true },
        call,
        input,
        (context, { linkId }) =>
          commitInTime(context, async (tx) => {
            await lockLink(tx, linkId);
            await tx.insert(endedLink).values({ linkId }).onConflictDoNothing();
            const removed = await tx
              .delete(platformAccount)
              .where(eq(platformAccount.linkId, linkId))
              .returning({ id: platformAccount.id });
            return success({ removed: removed.length > 0 });
          }),
      ),

    updateLinkPreferences: (call, input) =>
      runRpc(
        {
          ...rpc,
          method: "updateLinkPreferences",
          input: contract.updateLinkPreferences.input,
          writes: true,
        },
        call,
        input,
        (context, { linkId, linkRevision, publicProfile, syncLibrary, paused }) =>
          commitInTime(context, async (tx) => {
            const [account] = await tx
              .select({
                id: platformAccount.id,
                appliedRevision: platformAccount.linkRevision,
                wasRead: sql<boolean>`${platformAccount.syncLibrary} and not ${platformAccount.paused}`,
              })
              .from(platformAccount)
              .where(eq(platformAccount.linkId, linkId))
              .for("no key update");
            if (!account) return failure("NOT_FOUND");
            const { id, appliedRevision, wasRead } = account;
            if (appliedRevision >= linkRevision) return success({ appliedRevision });
            await tx
              .update(platformAccount)
              .set({
                linkRevision,
                publicProfile,
                syncLibrary,
                paused,
                rev: sql`${platformAccount.rev} + ((${platformAccount.publicProfile}, ${platformAccount.syncLibrary}, ${platformAccount.paused}) is distinct from (${publicProfile}::boolean, ${syncLibrary}::boolean, ${paused}::boolean))::int`,
              })
              .where(eq(platformAccount.id, id));
            // Nobody read the library meanwhile, so the seven private days start again. They
            // start now, or an account turned off before its next sync would keep it for good.
            if (!wasRead && syncLibrary && !paused) {
              await tx
                .update(accountSync)
                .set({
                  privateSince: sql`case when ${accountSync.sourceState} = 'private' then now() end`,
                })
                .where(
                  and(eq(accountSync.platformAccountId, id), eq(accountSync.scope, "library")),
                );
            }
            return success({ appliedRevision: linkRevision });
          }),
      ),

    getUserGamingSummary: (call, input) =>
      runRpc(
        { ...rpc, method: "getUserGamingSummary", input: contract.getUserGamingSummary.input },
        call,
        input,
        async ({ config }, { linkIds }) => {
          const rows = await readSummaries(config, linkIds);
          const now = new Date();
          const accounts = new Map(
            rows.map((row) => {
              const { linkId, provider, displayName, gameCount, totalPlaytimeMinutes } = row;
              const hasTotals = row.lastSuccessAt !== null && row.sourceState !== "private";
              const account = {
                linkId,
                provider,
                displayName,
                // Only Riot profiles get a public page.
                publicPath: null,
                steam: hasTotals ? { gameCount, totalPlaytimeMinutes } : null,
                topRanks: [],
                sync: toSyncDto(row, now),
              };
              return [linkId, account] as const;
            }),
          );
          return success({
            accounts: [...new Set(linkIds)].flatMap((linkId) => accounts.get(linkId) ?? []),
          });
        },
      ),

    getSteamLibrary: (call, input) =>
      runRpc(
        { ...rpc, method: "getSteamLibrary", input: contract.getSteamLibrary.input },
        call,
        input,
        ({ config }, query) => readLibrary(config, query),
      ),

    requestRefresh: (call, input) =>
      runRpc(
        { ...rpc, method: "requestRefresh", input: contract.requestRefresh.input, writes: true },
        call,
        input,
        async (context, { linkId }) => {
          // Nothing would come of it, and the user would lose the refresh for 15 minutes.
          if (context.config.INGEST_MODE === "paused") return failure("UNAVAILABLE");
          return commitInTime(context, async (tx) => {
            const [account] = await tx
              .select({ id: platformAccount.id, ...syncFields })
              .from(platformAccount)
              .innerJoin(accountSync, librarySync)
              .where(eq(platformAccount.linkId, linkId))
              .for("update", { of: accountSync });
            // The Cron skips a paused account, so "queued" would never come true.
            if (!account || account.paused || !account.syncLibrary) return failure("NOT_FOUND");

            const now = new Date();
            const cooldownMs = cooldownEnd(account.lastManualRefreshAt).getTime() - now.getTime();
            if (cooldownMs > 0) return failure("COOLDOWN", Math.ceil(cooldownMs / 1000));
            if (account.leaseUntil && account.leaseUntil > now) {
              return refresh("running", account.leaseUntil);
            }
            await tx
              .update(accountSync)
              .set({ lastManualRefreshAt: now, priorityTier: 0, nextSyncAt: now })
              .where(
                and(
                  eq(accountSync.platformAccountId, account.id),
                  eq(accountSync.scope, "library"),
                ),
              );
            return refresh("queued", cooldownEnd(now));
          });
        },
      ),

    reconcileLinks: (call, input) =>
      runRpc(
        {
          ...rpc,
          method: "reconcileLinks",
          callers: ["core-jobs"],
          input: contract.reconcileLinks.input,
        },
        call,
        input,
        async ({ config }, { cursor, limit }) => {
          // The cursor is the last link ID itself.
          if (cursor !== undefined && !opaqueIdSchema.safeParse(cursor).success) {
            return failure("INVALID_ARGUMENT");
          }
          const rows = await withGamingDb(config, (db) =>
            db
              .select({ linkId: platformAccount.linkId })
              .from(platformAccount)
              .where(cursor === undefined ? undefined : gt(platformAccount.linkId, cursor))
              .orderBy(asc(platformAccount.linkId))
              .limit(limit + 1),
          );
          const linkIds = rows.slice(0, limit).map((row) => row.linkId);
          const nextCursor = rows.length > limit ? (linkIds.at(-1) ?? null) : null;
          return success({ linkIds, nextCursor });
        },
      ),
  };
}
