import {
  canonicalCs2Path,
  canonicalStatsPath,
  gamingInternalContract,
  gamingInternalPhase1bContract,
  opaqueIdSchema,
  regionSchema,
  type AccountGameDataDto,
  type GamingAccountDto,
  type GamingInternalProps,
  type GamingInternalService,
  type RiotGame,
} from "@mytuums-gaming/contract";
import {
  detachMatches,
  lockLink,
  riotSearchKey,
  schema,
  withGamingDb,
  type Database,
  type Transaction,
} from "@mytuums-gaming/db";
import { emitStructuredEvent } from "@mytuums-gaming/observability";
import {
  buildFaceitAuthorizeUrl,
  buildRiotAuthorizeUrl,
  buildSteamAuthorizeUrl,
  createSteamWebApiClient,
  exchangeFaceitCode,
  exchangeRiotCode,
  ProviderError,
  stripNul,
  verifySteamOpenId,
} from "@mytuums-gaming/providers";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  sql,
  type AnyColumn,
} from "drizzle-orm";
import { alias, type PgInsertValue } from "drizzle-orm/pg-core";
import type * as z from "zod";
import { chooseScope } from "./consents.js";
import { faceitSignInOf, riotSignInOf, type GamingEnv } from "./config.js";
import {
  decodeCs2Cursor,
  findCs2Card,
  hasCs2Page,
  isFaceitLive,
  isFaceitReadable,
  listCs2Matches,
  listSharedCs2Matches,
  readFaceit,
} from "./cs2.js";
import {
  decodeDota2Cursor,
  findDota2Card,
  isDota2Live,
  listDota2Matches,
  listSharedDota2Matches,
  readDota2,
  type Dota2State,
} from "./dota2.js";
import {
  decodeLibraryCursor,
  decodeMatchCursor,
  encodeLibraryCursor,
  type LibraryPosition,
} from "./cursor.js";
import { findMatchCard, isReadable, listMatches, listSharedMatches } from "./matches.js";
import { clearSuppression } from "./opt-out.js";
import { accountLabel, publicProfileOf, readRanks } from "./riot-profile.js";
import {
  commitInTime,
  failure,
  reportProviderFailure,
  runRpc,
  success,
  type RpcContext,
} from "./rpc.js";
import {
  findRiotSyncs,
  isGameSync,
  QUEUED_NOW,
  refreshAccount,
  sendSyncs,
  syncFields,
  toSyncDto,
} from "./sync-state.js";

const { accountSync, endedLink, gameExternalId, gameOwnership, gameTitle, openidNonce } = schema;
const { platformAccount, ACHIEVEMENTS_SCOPE, DOTA2_SCOPE, FACEIT_SCOPE } = schema;

const NONCE_LIFETIME_MS = 24 * 60 * 60_000;
/** The name is cosmetic and the Cron corrects it, so it must not use up the caller's deadline. */
const NAME_TIMEOUT_MS = 3_000;
const UNKNOWN_NAME = "Steam Player";
/** Riot leaves out a name that an account does not have. The first sync that has one stores it. */
const UNKNOWN_RIOT_NAME = "Riot Player";
/** For a nickname that FACEIT left out, or that no address can hold. The first sync corrects it. */
const UNKNOWN_FACEIT_NAME = "FACEIT Player";

const contract = { ...gamingInternalContract, ...gamingInternalPhase1bContract };
type Contract = typeof contract;
type Input<Name extends keyof Contract> = z.infer<Contract[Name]["input"]>;
type Result<Name extends keyof Contract> = z.infer<Contract[Name]["result"]>;

function beginLink({ config }: RpcContext, input: Input<"beginLink">) {
  const { provider, returnTo, state, nonce, codeChallenge } = input;
  if (provider === "riot") {
    const signIn = riotSignInOf(config);
    if (!signIn) return Promise.resolve(failure("PROVIDER_DISABLED"));
    const authorizeUrl = buildRiotAuthorizeUrl({
      clientId: signIn.clientId,
      redirectUri: returnTo,
      state,
      nonce,
      codeChallenge,
      authorizeUrlOverride: config.RIOT_AUTHORIZE_URL,
    });
    return Promise.resolve(success({ authorizeUrl }));
  }
  if (provider === "faceit") {
    const signIn = faceitSignInOf(config, "link");
    if (!signIn) return Promise.resolve(failure("PROVIDER_DISABLED"));
    const authorizeUrl = buildFaceitAuthorizeUrl({
      clientId: signIn.clientId,
      redirectUri: returnTo,
      state,
      nonce,
      codeChallenge,
      authorizeUrlOverride: config.FACEIT_AUTHORIZE_URL,
    });
    return Promise.resolve(success({ authorizeUrl }));
  }
  // The contract can know a provider before its sign-in exists, and Steam's is what follows here.
  if (provider !== "steam") return Promise.resolve(failure("PROVIDER_DISABLED"));
  const authorizeUrl = buildSteamAuthorizeUrl({
    returnTo,
    realm: new URL(returnTo).origin,
    opEndpointOverride: config.STEAM_OPENID_ENDPOINT,
  });
  return Promise.resolve(success({ authorizeUrl }));
}

/** The answer when `linkId` was already decided, by a first try whose reply was lost or by an unlink. */
async function findDecided(
  db: Pick<Database, "select">,
  { linkId, provider }: Pick<Input<"linkAccount">, "linkId" | "provider">,
) {
  const [account] = await db
    .select({
      provider: platformAccount.provider,
      displayName: platformAccount.displayName,
      tagLine: platformAccount.tagLine,
    })
    .from(platformAccount)
    .where(eq(platformAccount.linkId, linkId));
  if (account) {
    // No retry of ours: MyTuums makes a link ID for one provider.
    if (account.provider !== provider) return failure("PROOF_INVALID");
    return success({ displayName: accountLabel(account), created: false, reusedLinkId: null });
  }
  const [ended] = await db
    .select({ linkId: endedLink.linkId })
    .from(endedLink)
    .where(eq(endedLink.linkId, linkId));
  return ended ? failure("LINK_ENDED") : null;
}

/** Steam accepts a proof once, so a failure here must not cost the user the whole sign-in. */
async function readDisplayName({ config, call }: RpcContext, steamId64: string) {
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
    reportProviderFailure(error, call.requestId);
    return UNKNOWN_NAME;
  }
}

type LinkInput<Provider> = Extract<Input<"linkAccount">, { provider: Provider }>;
type NewAccount = Omit<typeof platformAccount.$inferInsert, "linkId" | "linkedAt">;
/** `createdId` is the new account, when there is one. */
interface Linked {
  answer: Result<"linkAccount">;
  createdId?: string;
}

/** Stores an account whose owner has just proved that it is theirs. */
function storeLink(
  context: RpcContext,
  { linkId, provider, existingUserLinkIds }: Input<"linkAccount">,
  {
    account: proven,
    syncs,
    useProof,
    refreshHeld,
  }: {
    account: NewAccount;
    syncs: Omit<PgInsertValue<typeof accountSync>, "platformAccountId">[];
    /** What the proof itself changes. False when it was used before. */
    useProof: (tx: Transaction) => Promise<boolean>;
    /** What a new sign-in changes on an account that this user already holds. Returns its new name. */
    refreshHeld?: (tx: Transaction, accountId: string) => Promise<string | null>;
  },
): Promise<Linked> {
  return commitInTime(context, async (tx) => {
    await lockLink(tx, linkId);
    const decidedSince = await findDecided(tx, { linkId, provider });
    if (decidedSince) return { answer: decidedSince };
    if (!(await useProof(tx))) return { answer: failure("PROOF_INVALID") };

    // The no-op update makes Postgres return the row that holds the account, even one
    // that another request is inserting right now.
    const [account] = await tx
      .insert(platformAccount)
      .values({ ...proven, linkId, linkedAt: new Date() })
      .onConflictDoUpdate({
        target: [
          platformAccount.provider,
          platformAccount.idNamespace,
          platformAccount.providerAccountId,
        ],
        set: { provider: proven.provider },
      })
      .returning({
        id: platformAccount.id,
        linkId: platformAccount.linkId,
        displayName: platformAccount.displayName,
        tagLine: platformAccount.tagLine,
      });
    if (!account) throw new Error("The upsert returned no account.");
    const { id, linkId: heldLinkId } = account;
    const displayName = accountLabel(account);
    if (heldLinkId !== linkId) {
      // Never transferred, whatever the proof says.
      if (!existingUserLinkIds.includes(heldLinkId)) return { answer: failure("ALREADY_LINKED") };
      const newName = (await refreshHeld?.(tx, id)) ?? displayName;
      return {
        answer: success({ displayName: newName, created: false, reusedLinkId: heldLinkId }),
      };
    }
    await tx.insert(accountSync).values(syncs.map((sync) => ({ ...sync, platformAccountId: id })));
    return { answer: success({ displayName, created: true, reusedLinkId: null }), createdId: id };
  });
}

/** The first try may have used the proof and committed since its retry looked. */
const refusedProof = async (context: RpcContext, link: Input<"linkAccount">) =>
  (await withGamingDb(context, (db) => findDecided(db, link))) ?? failure("PROOF_INVALID");

async function linkSteamAccount(
  context: RpcContext,
  link: LinkInput<"steam">,
): Promise<Result<"linkAccount">> {
  const { proof } = link;
  const verdict = await verifySteamOpenId({
    // MyTuums passes on every parameter of the return page, its own `state` included.
    params: Object.fromEntries(
      Object.entries(proof.params).filter(([name]) => name.startsWith("openid.")),
    ),
    expectedReturnTo: proof.expectedReturnTo,
    opEndpointOverride: context.config.STEAM_OPENID_ENDPOINT,
  });
  if (!verdict.ok) {
    if (verdict.reason !== "provider_unavailable") return refusedProof(context, link);
    reportProviderFailure(verdict.error, context.call.requestId);
    return failure("PROVIDER_UNAVAILABLE");
  }
  const { steamId64, nonceHash } = verdict;
  const displayName = await readDisplayName(context, steamId64);
  const { answer } = await storeLink(context, link, {
    account: { provider: "steam", providerAccountId: steamId64, displayName },
    syncs: schema.STEAM_SYNC_SCOPES.map((scope) => ({
      scope,
      priorityTier: 0,
      nextSyncAt: sql`now()`,
    })),
    async useProof(tx) {
      const nonces = await tx
        .insert(openidNonce)
        .values({ nonceHash, expiresAt: new Date(Date.now() + NONCE_LIFETIME_MS) })
        .onConflictDoNothing()
        .returning({ nonceHash: openidNonce.nonceHash });
      return nonces.length > 0;
    },
  });
  return answer;
}

async function linkRiotAccount(
  context: RpcContext,
  link: LinkInput<"riot">,
): Promise<Result<"linkAccount">> {
  const { config, call } = context;
  const { proof } = link;
  const signIn = riotSignInOf(config);
  // Nobody could begin one, so this is not a proof of ours.
  if (!signIn) return failure("PROOF_INVALID");
  const owner = await exchangeRiotCode({
    clientId: signIn.clientId,
    privateKeyPemOrJwk: signIn.privateKey,
    code: proof.code,
    redirectUri: proof.redirectUri,
    codeVerifier: proof.codeVerifier,
    expectedNonce: proof.nonce,
    tokenUrlOverride: config.RIOT_TOKEN_URL,
    accountOriginOverride: config.RIOT_ACCOUNT_BASE_URL,
  });
  if (!owner.ok) {
    if (owner.reason !== "provider_unavailable") return refusedProof(context, link);
    reportProviderFailure(owner.error, call.requestId);
    return failure("PROVIDER_UNAVAILABLE");
  }
  const { puuid, gameName, tagLine } = owner;
  const isNamed = gameName !== "" && tagLine !== "";
  const { answer, createdId } = await storeLink(context, link, {
    account: {
      provider: "riot",
      providerAccountId: puuid,
      displayName: isNamed ? gameName : UNKNOWN_RIOT_NAME,
      tagLine: isNamed ? tagLine : null,
      searchKey: isNamed ? riotSearchKey(gameName, tagLine) : null,
    },
    // It finds the games, whose rows gaming-ingest then adds.
    syncs: [{ scope: "riot_account", ...QUEUED_NOW }],
    async useProof(tx) {
      // Riot takes a code once, so there is nothing to remember. MyTuums calls this only after
      // a fresh consent, so together they end an earlier opt-out.
      await clearSuppression(tx, signIn.privacyKey, "riot", puuid);
      return true;
    },
  });
  if (createdId) {
    await sendSyncs(context, "linkAccount", [
      { kind: "sync", platformAccountId: createdId, scope: "riot_account" },
    ]);
  }
  return answer;
}

async function linkFaceitAccount(
  context: RpcContext,
  link: LinkInput<"faceit">,
): Promise<Result<"linkAccount">> {
  const { config, call } = context;
  const { proof } = link;
  const signIn = faceitSignInOf(config, "link");
  // Nobody could begin one, so this is not a proof of ours.
  if (!signIn) return failure("PROOF_INVALID");
  const owner = await exchangeFaceitCode({
    clientId: signIn.clientId,
    clientSecret: signIn.clientSecret,
    code: proof.code,
    issuer: proof.issuer,
    redirectUri: proof.redirectUri,
    codeVerifier: proof.codeVerifier,
    expectedNonce: proof.nonce,
    tokenUrlOverride: config.FACEIT_TOKEN_URL,
    userinfoUrlOverride: config.FACEIT_USERINFO_URL,
  });
  if (!owner.ok) {
    if (owner.reason !== "provider_unavailable") return refusedProof(context, link);
    reportProviderFailure(owner.error, call.requestId);
    return failure("PROVIDER_UNAVAILABLE");
  }
  const { playerId, nickname } = owner;
  const dueNow = { priorityTier: 0, nextSyncAt: sql`now()` };
  const { answer } = await storeLink(context, link, {
    account: {
      provider: "faceit",
      providerAccountId: playerId,
      displayName: nickname ?? UNKNOWN_FACEIT_NAME,
      // In its exact case, as FACEIT's own addresses have it.
      searchKey: nickname,
    },
    // Its Cron finds the row within a minute.
    syncs: [{ scope: FACEIT_SCOPE, ...dueNow }],
    async useProof(tx) {
      // As for Riot: FACEIT takes a code once, and consent and proof end an earlier opt-out.
      await clearSuppression(tx, signIn.privacyKey, "faceit", playerId);
      return true;
    },
    async refreshHeld(tx, accountId) {
      // The nickname may have changed since. `rev` also makes a sync that runs now drop its answer.
      await tx
        .update(platformAccount)
        .set({
          ...(nickname !== null && { displayName: nickname, searchKey: nickname }),
          rev: sql`${platformAccount.rev} + 1`,
        })
        .where(eq(platformAccount.id, accountId));
      // Not the lease, which can be FACEIT's pause, and not an account that its owner has paused.
      await tx
        .update(accountSync)
        .set({ ...dueNow, failures: 0 })
        .where(
          and(eq(accountSync.platformAccountId, accountId), isNotNull(accountSync.nextSyncAt)),
        );
      return nickname;
    },
  });
  return answer;
}

async function linkAccount(context: RpcContext, link: Input<"linkAccount">) {
  // Before the provider: it accepts a proof once, so a retry would fail there.
  const decided = await withGamingDb(context, (db) => findDecided(db, link));
  const result =
    decided ??
    (link.provider === "steam"
      ? await linkSteamAccount(context, link)
      : link.provider === "riot"
        ? await linkRiotAccount(context, link)
        : link.provider === "faceit"
          ? await linkFaceitAccount(context, link)
          : // Nobody could begin a Chess.com link, so this is not a proof of ours.
            failure("PROOF_INVALID"));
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
}

function unlinkAccount(context: RpcContext, { linkId }: Input<"unlinkAccount">) {
  return commitInTime(context, async (tx) => {
    await lockLink(tx, linkId);
    await tx.insert(endedLink).values({ linkId }).onConflictDoNothing();
    // Locked first, so that no sync adds a match once they are detached.
    const [account] = await tx
      .select({ id: platformAccount.id })
      .from(platformAccount)
      .where(eq(platformAccount.linkId, linkId))
      .for("update");
    if (!account) return success({ removed: false });
    await detachMatches(tx, account.id);
    await tx.delete(platformAccount).where(eq(platformAccount.id, account.id));
    return success({ removed: true });
  });
}

function updateLinkPreferences(context: RpcContext, input: Input<"updateLinkPreferences">) {
  const { linkId, linkRevision, publicProfile, syncLibrary, syncAchievements, syncDota2, paused } =
    input;
  return commitInTime(context, async (tx) => {
    const [account] = await tx
      .select({
        id: platformAccount.id,
        provider: platformAccount.provider,
        appliedRevision: platformAccount.linkRevision,
        hadDota2: platformAccount.syncDota2,
      })
      .from(platformAccount)
      .where(eq(platformAccount.linkId, linkId))
      .for("no key update");
    if (!account) return failure("NOT_FOUND");
    const { id, provider, appliedRevision, hadDota2 } = account;
    if (appliedRevision >= linkRevision) return success({ appliedRevision });
    await tx
      .update(platformAccount)
      .set({
        linkRevision,
        publicProfile,
        syncLibrary,
        // Riot has none. Drizzle leaves out what is undefined.
        syncAchievements: provider === "steam" ? syncAchievements : undefined,
        syncDota2: provider === "steam" ? syncDota2 : undefined,
        paused,
        rev: sql`${platformAccount.rev} + ((${platformAccount.publicProfile}, ${platformAccount.syncLibrary}, ${platformAccount.paused}) is distinct from (${publicProfile}::boolean, ${syncLibrary}::boolean, ${paused}::boolean))::int`,
      })
      .where(eq(platformAccount.id, id));

    const { nextSyncAt, lastSuccessAt, failures, sourceState, platformAccountId } = accountSync;
    const isSynced = syncLibrary && !paused;
    // Out of the Cron's queue, or back in it a day after the last success and not at once,
    // so nobody skips the wait by pausing and resuming. After a reading that failed, was
    // private or found nobody, that success is old or missing, so the day starts now.
    // `private_since` stays as it is: neither may extend the seven days.
    await tx
      .update(accountSync)
      .set({
        nextSyncAt: isSynced
          ? sql`case when ${failures} > 0 or ${sourceState} in ('private', 'not_found')
              then now() + interval '1 day'
              else coalesce(${lastSuccessAt} + interval '1 day', now()) end`
          : null,
      })
      .where(
        and(
          eq(platformAccountId, id),
          // Achievements and Dota 2 can be off. Those that are on come back below.
          isSynced
            ? and(
                isNull(nextSyncAt),
                notInArray(accountSync.scope, [ACHIEVEMENTS_SCOPE, DOTA2_SCOPE]),
              )
            : isNotNull(nextSyncAt),
        ),
      );
    if (provider === "steam" && syncAchievements !== undefined) {
      await chooseScope(tx, id, ACHIEVEMENTS_SCOPE, { isOn: syncAchievements, isSynced });
    }
    // Also when nothing is said of it: no other sync puts back what a pause took out.
    if (provider === "steam" && (syncDota2 !== undefined || hadDota2)) {
      await chooseScope(tx, id, DOTA2_SCOPE, { isOn: syncDota2 ?? true, isSynced });
    }
    return success({ appliedRevision: linkRevision });
  });
}

const librarySync = and(
  eq(accountSync.platformAccountId, platformAccount.id),
  eq(accountSync.scope, "library"),
);

const dota2Sync = alias(accountSync, "dota2_sync");

/** The one row that says how a Steam or a FACEIT account is doing. A Riot account has several. */
const mainSync = and(
  eq(accountSync.platformAccountId, platformAccount.id),
  inArray(accountSync.scope, ["library", FACEIT_SCOPE]),
);

const accountState = {
  paused: platformAccount.paused,
  syncLibrary: platformAccount.syncLibrary,
};

function readSummaries(context: RpcContext, linkIds: string[]) {
  return withGamingDb(context, async (db) => {
    const totals = db
      .select({
        gameCount: sql<number>`count(*)::int`.as("game_count"),
        // float8, because pg returns a bigint as text.
        totalPlaytimeMinutes:
          sql<number>`coalesce(sum(${gameOwnership.playtimeMinutes}), 0)::float8`.as(
            "total_playtime",
          ),
        achievementsUnlocked: sql<
          number | null
        >`sum(${gameOwnership.achievementsUnlocked})::float8`.as("achievements_unlocked"),
      })
      .from(gameOwnership)
      .where(
        and(
          eq(gameOwnership.platformAccountId, platformAccount.id),
          isNull(gameOwnership.removedAt),
        ),
      )
      .as("totals");
    const rows = await db
      .select({
        linkId: platformAccount.linkId,
        id: platformAccount.id,
        provider: platformAccount.provider,
        displayName: platformAccount.displayName,
        tagLine: platformAccount.tagLine,
        publicProfile: platformAccount.publicProfile,
        ...accountState,
        gameCount: totals.gameCount,
        totalPlaytimeMinutes: totals.totalPlaytimeMinutes,
        achievementsUnlocked: sql<
          number | null
        >`case when ${platformAccount.syncAchievements} then ${totals.achievementsUnlocked} end`,
        ...syncFields,
      })
      .from(platformAccount)
      .leftJoin(accountSync, mainSync)
      .crossJoinLateral(totals)
      .where(inArray(platformAccount.linkId, linkIds));
    const idsOf = (wanted: "riot" | "faceit" | "steam") =>
      rows.filter(({ provider }) => provider === wanted).map(({ id }) => id);
    const riotIds = idsOf("riot");
    const dota2 = await readDota2(db, isDota2Live(context.config) ? idsOf("steam") : []);
    const faceit = await readFaceit(db, isFaceitLive(context.config) ? idsOf("faceit") : []);
    if (riotIds.length === 0) return { rows, faceit, dota2, riotSyncs: [], ranks: null };
    return {
      rows,
      faceit,
      dota2,
      riotSyncs: await findRiotSyncs(db, riotIds),
      ranks: await readRanks(db, riotIds),
    };
  });
}
type Summaries = Awaited<ReturnType<typeof readSummaries>>;

/** What only Riot accounts have. The first game also fills the fields that older callers read. */
function describeRiotAccount(
  { config }: RpcContext,
  account: Summaries["rows"][number],
  { riotSyncs, ranks }: Summaries,
  now: Date,
) {
  const syncs = riotSyncs.filter(({ accountId }) => accountId === account.id);
  const games = syncs.filter(isGameSync).map((row) => {
    const { scope: game, region } = row;
    const profile = publicProfileOf(account, { game, region }, config.ENVIRONMENT);
    return {
      game,
      region: regionSchema.safeParse(region).data ?? null,
      publicPath: profile && canonicalStatsPath(profile),
      sync: toSyncDto(row, account, now, syncs),
    };
  });
  const [first] = games;
  // Until the first sync has found the games, the one of the account itself is what runs.
  const own = syncs.find(({ scope }) => scope === "riot_account") ?? account;
  return {
    publicPath: first?.publicPath ?? null,
    topRanks: account.paused ? [] : (ranks?.get(account.id) ?? []).slice(0, 3),
    sync: first?.sync ?? toSyncDto(own, account, now, syncs),
    games,
  };
}

/** What a Steam account also has while Dota 2 is open. */
function describeSteamAccount(
  account: Summaries["rows"][number],
  state: Dota2State | undefined,
  now: Date,
) {
  if (!state) return { dota2: null };
  const { sync, recent } = state;
  // A refresh marks both, so each knows when the next one is possible.
  const syncs = [account, sync];
  return {
    sync: toSyncDto(account, account, now, syncs),
    dota2: { sync: toSyncDto(sync, account, now, syncs), recent },
  };
}

/** What only FACEIT accounts have. */
function describeFaceitAccount(
  { config }: RpcContext,
  account: Summaries["rows"][number],
  { faceit }: Summaries,
) {
  // Before the first sync the page would be empty.
  const hasPage = account.lastSuccessAt !== null && hasCs2Page(account, config);
  return {
    publicPath: hasPage ? canonicalCs2Path(account.displayName) : null,
    faceit: account.paused ? null : (faceit.get(account.id) ?? null),
  };
}

async function getUserGamingSummary(
  context: RpcContext,
  { linkIds }: Input<"getUserGamingSummary">,
) {
  const summaries = await readSummaries(context, linkIds);
  const now = new Date();
  const accounts = new Map(
    summaries.rows.map((row) => {
      const { linkId, provider, gameCount, totalPlaytimeMinutes, achievementsUnlocked } = row;
      const hasTotals =
        provider === "steam" && row.lastSuccessAt !== null && row.sourceState !== "private";
      const account: GamingAccountDto = {
        linkId,
        provider,
        displayName: accountLabel(row),
        // Steam accounts have no public page.
        publicPath: null,
        steam: hasTotals ? { gameCount, totalPlaytimeMinutes, achievementsUnlocked } : null,
        topRanks: [],
        sync: toSyncDto(row, row, now),
        ...(provider === "steam" && isDota2Live(context.config)
          ? describeSteamAccount(row, summaries.dota2.get(row.id), now)
          : null),
        ...(provider === "riot" ? describeRiotAccount(context, row, summaries, now) : null),
        ...(provider === "faceit" ? describeFaceitAccount(context, row, summaries) : null),
      };
      return [linkId, account] as const;
    }),
  );
  return success({
    accounts: [...new Set(linkIds)].flatMap((linkId) => accounts.get(linkId) ?? []),
  });
}

const appName = sql`'Steam app ' || ${gameOwnership.externalId}`;
/** What a library is searched and sorted on. */
const gameName = sql`coalesce(${gameExternalId.providerName}, ${appName})`;
/** Read for the rows of the page alone. A join would read a title for every game searched. */
const ofTitle = (column: AnyColumn) =>
  sql`(select ${column} from ${gameTitle} where ${gameTitle.id} = ${gameExternalId.gameTitleId})`;
const lastPlayed = schema.lastPlayedOrNever(gameOwnership.lastPlayedAt);
/** Hundredths of a percent, and -1 for a game that shows no achievements, as in `achievementsOf`. */
const completion = sql`case
  when ${gameOwnership.achievementsTotal} > 0
    and (${gameOwnership.achievementsUnlocked} > 0 or ${gameOwnership.playtimeMinutes} > 0)
  then ${gameOwnership.achievementsUnlocked} * 10000 / ${gameOwnership.achievementsTotal}
  else -1 end`;
const nameKey = sql`left(lower(${gameName}), 40)`;
/**
 * `by` is what a page is sorted on, `key` its value in a cursor, and `from` turns that
 * value back into `by`. An index serves a sort only when it holds exactly `by`.
 */
const librarySorts = {
  playtime: {
    by: gameOwnership.playtimeMinutes,
    key: sql<number | string>`${gameOwnership.playtimeMinutes}`,
    from: (key: LibraryPosition["key"]) => sql`${key}::int`,
    descending: true,
  },
  recent: {
    by: lastPlayed,
    key: sql<number | string>`extract(epoch from ${lastPlayed})::float8`,
    from: (key: LibraryPosition["key"]) => sql`to_timestamp(${key}::float8)`,
    descending: true,
  },
  // 40 characters, so that a cursor always fits the contract's 512.
  name: {
    by: nameKey,
    key: sql<number | string>`${nameKey}`,
    from: (key: LibraryPosition["key"]) => sql`${key}::text`,
    descending: false,
  },
  achievements: {
    by: completion,
    key: sql<number | string>`${completion}`,
    from: (key: LibraryPosition["key"]) => sql`${key}::int`,
    descending: true,
  },
};

/** One page of an account's library, and the row after it when there is one. */
export function findLibraryPage(
  db: Pick<Database, "select">,
  accountId: string,
  query: Input<"getSteamLibrary">,
  after: LibraryPosition | null,
) {
  const { sort, matchedOnly, minPlaytimeMinutes, appId, limit } = query;
  // Postgres refuses a NUL, and this one comes from a person.
  const q = stripNul(query.q ?? "");
  const { by, key, from, descending } = librarySorts[sort];
  const direction = descending ? desc : asc;
  const comparison = descending ? sql`<` : sql`>`;
  return db
    .select({
      key,
      externalId: gameOwnership.externalId,
      name: sql<string>`coalesce(${gameExternalId.providerName}, ${ofTitle(gameTitle.name)}, ${appName})`,
      igdbId: sql<number | null>`${ofTitle(gameTitle.igdbId)}`,
      playtimeMinutes: gameOwnership.playtimeMinutes,
      playtime2wMinutes: gameOwnership.playtime2wMinutes,
      lastPlayedAt: gameOwnership.lastPlayedAt,
      unlocked: gameOwnership.achievementsUnlocked,
      total: gameOwnership.achievementsTotal,
    })
    .from(gameOwnership)
    .innerJoin(
      gameExternalId,
      and(
        eq(gameExternalId.provider, gameOwnership.provider),
        eq(gameExternalId.externalId, gameOwnership.externalId),
      ),
    )
    .where(
      and(
        eq(gameOwnership.platformAccountId, accountId),
        eq(gameOwnership.provider, "steam"),
        isNull(gameOwnership.removedAt),
        minPlaytimeMinutes === undefined
          ? undefined
          : gte(gameOwnership.playtimeMinutes, sql`${minPlaytimeMinutes}::bigint`),
        matchedOnly ? isNotNull(gameExternalId.gameTitleId) : undefined,
        // As a subquery: from the ID of a popular game, Postgres expects many rows instead of one,
        // and walks the whole library in the order of the page.
        appId === undefined
          ? undefined
          : eq(gameOwnership.externalId, sql`(select ${String(appId)}::text)`),
        q === "" ? undefined : sql`strpos(lower(${gameName}), lower(${q})) > 0`,
        after
          ? sql`(${by}, ${gameOwnership.externalId}) ${comparison} (${from(after.key)}, ${after.externalId})`
          : undefined,
      ),
    )
    .orderBy(direction(by), direction(gameOwnership.externalId))
    .limit(limit + 1);
}

/** Null too for a game never played with none unlocked: nobody needs to read "0 of 50" there. */
function achievementsOf({
  unlocked,
  total,
  playtimeMinutes,
}: Pick<
  Awaited<ReturnType<typeof findLibraryPage>>[number],
  "unlocked" | "total" | "playtimeMinutes"
>) {
  if (!total || unlocked === null || (unlocked === 0 && playtimeMinutes === 0)) return null;
  return { unlocked, total };
}

async function getSteamLibrary(context: RpcContext, query: Input<"getSteamLibrary">) {
  const after = query.cursor === undefined ? null : decodeLibraryCursor(query, query.cursor);
  if (query.cursor !== undefined && !after) return failure("BAD_CURSOR");

  return withGamingDb(context, async (db) => {
    const [account] = await db
      .select({
        id: platformAccount.id,
        ...accountState,
        ...syncFields,
        dota2RefreshAt: dota2Sync.lastManualRefreshAt,
      })
      .from(platformAccount)
      .innerJoin(accountSync, librarySync)
      .leftJoin(
        dota2Sync,
        and(
          eq(dota2Sync.platformAccountId, platformAccount.id),
          eq(dota2Sync.scope, DOTA2_SCOPE),
          isNotNull(dota2Sync.nextSyncAt),
        ),
      )
      .where(and(eq(platformAccount.linkId, query.linkId), eq(platformAccount.provider, "steam")));
    if (!account) return failure("NOT_FOUND");
    // A refresh can have marked Dota 2 alone, and the account has one wait.
    const dota2 = { ...account, lastManualRefreshAt: account.dota2RefreshAt };
    const sync = toSyncDto(account, account, new Date(), [account, dota2]);
    if (account.sourceState === "private") return success({ items: [], nextCursor: null, sync });

    const rows = await findLibraryPage(db, account.id, query, after);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return success({
      items: page.map((row) => ({
        appId: Number(row.externalId),
        name: row.name,
        igdbId: row.igdbId,
        playtimeMinutes: row.playtimeMinutes,
        playtime2wMinutes: row.playtime2wMinutes,
        lastPlayedAt: row.lastPlayedAt?.toISOString() ?? null,
        achievements: achievementsOf(row),
      })),
      nextCursor: last && rows.length > query.limit ? encodeLibraryCursor(query, last) : null,
      sync,
    });
  });
}

/** The games that Riot reports by name, by their IGDB ID. */
const RIOT_GAMES = new Map<number, RiotGame>([
  [115, "lol"],
  [120176, "tft"],
]);

/**
 * What each account has of one Steam game. IGDB can tie several apps to it: the most played counts.
 * The apps come first, as an array, and then each account by its primary key. As plain joins, Postgres
 * reads everyone who owns a popular game. With `removed_at is null` in the lookup it can use the
 * partial indexes, and walks the whole library: so removed games come last there, and are dropped after.
 */
export function findSteamGame(
  db: Pick<Database, "select">,
  { linkIds, igdbId }: Input<"getGameData">,
) {
  const apps = db
    .select({ externalId: gameExternalId.externalId })
    .from(gameTitle)
    .innerJoin(gameExternalId, eq(gameExternalId.gameTitleId, gameTitle.id))
    .where(
      and(
        eq(gameTitle.igdbId, igdbId),
        eq(gameExternalId.provider, "steam"),
        eq(gameExternalId.igdbStatus, "matched"),
      ),
    );
  const mostPlayed = db
    .select({
      playtimeMinutes: gameOwnership.playtimeMinutes,
      unlocked: gameOwnership.achievementsUnlocked,
      total: gameOwnership.achievementsTotal,
      removedAt: gameOwnership.removedAt,
    })
    .from(gameOwnership)
    .where(
      and(
        eq(gameOwnership.provider, "steam"),
        sql`${gameOwnership.externalId} = any(array${apps})`,
        eq(gameOwnership.platformAccountId, platformAccount.id),
      ),
    )
    .orderBy(
      sql`${gameOwnership.removedAt} is not null`,
      desc(gameOwnership.playtimeMinutes),
      asc(gameOwnership.externalId),
    )
    .limit(1)
    .as("most_played");
  return db
    .select({
      linkId: platformAccount.linkId,
      syncAchievements: platformAccount.syncAchievements,
      playtimeMinutes: mostPlayed.playtimeMinutes,
      unlocked: mostPlayed.unlocked,
      total: mostPlayed.total,
    })
    .from(platformAccount)
    .innerJoin(accountSync, librarySync)
    .crossJoinLateral(mostPlayed)
    .where(
      and(
        inArray(platformAccount.linkId, linkIds),
        eq(platformAccount.paused, false),
        ne(accountSync.sourceState, "private"),
        isNull(mostPlayed.removedAt),
      ),
    );
}

async function readRiotGame(
  db: Database,
  linkIds: string[],
  game: RiotGame,
): Promise<AccountGameDataDto[]> {
  const accounts = await db
    .select({ id: platformAccount.id, linkId: platformAccount.linkId })
    .from(platformAccount)
    .innerJoin(accountSync, eq(accountSync.platformAccountId, platformAccount.id))
    .where(
      and(
        inArray(platformAccount.linkId, linkIds),
        isReadable,
        eq(accountSync.scope, game),
        // Before its first complete reading, no rank does not mean unranked. gaming-ingest stores the
        // ranks before it reads matches, so if those fail, known ranks wait too: that is the safe side.
        isNotNull(accountSync.lastSuccessAt),
      ),
    );
  if (accounts.length === 0) return [];
  const accountIds = accounts.map(({ id }) => id);
  const ranks = await readRanks(db, accountIds, eq(schema.currentRank.game, game));
  return accounts.map(({ id, linkId }) => ({
    linkId,
    playtimeMinutes: null,
    achievements: null,
    ranks: ranks.get(id) ?? [],
  }));
}

/** Counter-Strike 2 at IGDB. Steam counts its hours, and FACEIT gives a level. */
const CS2_IGDB_ID = 242_408;

async function readFaceitGame(db: Database, linkIds: string[]): Promise<AccountGameDataDto[]> {
  const accounts = await db
    .select({ id: platformAccount.id, linkId: platformAccount.linkId })
    .from(platformAccount)
    .where(and(inArray(platformAccount.linkId, linkIds), isFaceitReadable));
  const known = await readFaceit(
    db,
    accounts.map(({ id }) => id),
  );
  return accounts.flatMap(({ id, linkId }) => {
    const faceit = known.get(id);
    // Somebody who has never played CS2 there has nothing to show.
    if (!faceit || (faceit.level === null && faceit.lifetime === null)) return [];
    return [{ linkId, playtimeMinutes: null, achievements: null, ranks: [], faceit }];
  });
}

async function getGameData(context: RpcContext, input: Input<"getGameData">) {
  const riotGame = RIOT_GAMES.get(input.igdbId);
  const items = await withGamingDb(context, async (db): Promise<AccountGameDataDto[]> => {
    if (riotGame) return readRiotGame(db, input.linkIds, riotGame);
    const hasFaceit = input.igdbId === CS2_IGDB_ID && isFaceitLive(context.config);
    const faceit = hasFaceit ? await readFaceitGame(db, input.linkIds) : [];
    const games = await findSteamGame(db, input);
    const steam = games.map((game) => ({
      linkId: game.linkId,
      playtimeMinutes: game.playtimeMinutes,
      achievements: game.syncAchievements ? achievementsOf(game) : null,
      ranks: [],
    }));
    return [...steam, ...faceit];
  });
  return success({ items });
}

async function requestRefresh(context: RpcContext, { linkId }: Input<"requestRefresh">) {
  // Nothing would come of it, and the user would lose the refresh for 15 minutes.
  if (context.config.INGEST_MODE === "paused") return failure("UNAVAILABLE");
  const refresh = await commitInTime(context, async (tx) => {
    // The account is locked too, so a pause at the same moment cannot be missed.
    const [account] = await tx
      .select({ id: platformAccount.id, provider: platformAccount.provider, ...accountState })
      .from(platformAccount)
      .where(eq(platformAccount.linkId, linkId))
      .for("no key update");
    // Nobody reads a paused account, or one of a closed provider, so "queued" would never come true.
    const isRead =
      account &&
      !account.paused &&
      account.syncLibrary &&
      (account.provider !== "faceit" || isFaceitLive(context.config));
    if (!isRead) return { status: "not_found" as const };
    return refreshAccount(tx, account);
  });
  if (refresh.status === "not_found") return failure("NOT_FOUND");
  const { status, until } = refresh;
  if (status === "cooldown") {
    return failure("COOLDOWN", Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)));
  }
  if (status === "queued") await sendSyncs(context, "requestRefresh", refresh.messages);
  return success({ status, nextRefreshAt: until.toISOString() });
}

async function listRecentMatches(
  context: RpcContext,
  { linkIds, game, cursor, limit }: Input<"listRecentMatches">,
) {
  const after = decodeMatchCursor(cursor);
  if (after === null) return failure("BAD_CURSOR");
  const accounts = and(inArray(platformAccount.linkId, linkIds), isReadable);
  const { items, nextCursor } = await withGamingDb(context, (db) =>
    listMatches(db, accounts, { game, after, limit }),
  );
  return success({ items: items.map(({ linkId, card }) => ({ ...card, linkId })), nextCursor });
}

async function getMatchCard(context: RpcContext, { linkId, matchId }: Input<"getMatchCard">) {
  const account = and(eq(platformAccount.linkId, linkId), isReadable);
  const card = await withGamingDb(context, (db) => findMatchCard(db, account, matchId));
  return card ? success({ ...card, matchStartedAt: card.startedAt }) : failure("NOT_FOUND");
}

async function getSharedMatches(context: RpcContext, input: Input<"getSharedMatches">) {
  const { game, cursor, limit } = input;
  const after = decodeMatchCursor(cursor);
  if (after === null) return failure("BAD_CURSOR");
  return success(
    await withGamingDb(context, (db) => listSharedMatches(db, input, { game, after, limit })),
  );
}

async function getCs2Matches(
  context: RpcContext,
  { linkIds, cursor, limit }: Input<"listCs2Matches">,
) {
  const after = decodeCs2Cursor(cursor);
  if (after === null) return failure("BAD_CURSOR");
  if (!isFaceitLive(context.config)) return success({ items: [], nextCursor: null });
  const accounts = and(inArray(platformAccount.linkId, linkIds), isFaceitReadable);
  const { items, nextCursor } = await withGamingDb(context, (db) =>
    listCs2Matches(db, accounts, { after, limit }),
  );
  return success({ items: items.map(({ linkId, card }) => ({ ...card, linkId })), nextCursor });
}

async function getCs2MatchCard(context: RpcContext, input: Input<"getCs2MatchCard">) {
  if (!isFaceitLive(context.config)) return failure("NOT_FOUND");
  const account = and(eq(platformAccount.linkId, input.linkId), isFaceitReadable);
  const card = await withGamingDb(context, (db) => findCs2Card(db, account, input.matchId));
  return card ? success(card) : failure("NOT_FOUND");
}

async function getSharedCs2Matches(context: RpcContext, input: Input<"getSharedCs2Matches">) {
  const { cursor, limit } = input;
  const after = decodeCs2Cursor(cursor);
  if (after === null) return failure("BAD_CURSOR");
  if (!isFaceitLive(context.config)) {
    return success({ items: [], nextCursor: null, total: 0, totalIsCapped: false });
  }
  return success(
    await withGamingDb(context, (db) => listSharedCs2Matches(db, input, { after, limit })),
  );
}

async function getDota2Matches(
  context: RpcContext,
  { linkIds, cursor, limit }: Input<"listDota2Matches">,
) {
  const after = decodeDota2Cursor(cursor);
  if (after === null) return failure("BAD_CURSOR");
  if (!isDota2Live(context.config)) return success({ items: [], nextCursor: null });
  return success(
    await withGamingDb(context, (db) => listDota2Matches(db, linkIds, { after, limit })),
  );
}

async function getDota2MatchCard(context: RpcContext, input: Input<"getDota2MatchCard">) {
  if (!isDota2Live(context.config)) return failure("NOT_FOUND");
  const card = await withGamingDb(context, (db) => findDota2Card(db, input));
  return card ? success(card) : failure("NOT_FOUND");
}

async function getSharedDota2Matches(
  context: RpcContext,
  { cursor, limit, ...links }: Input<"getSharedDota2Matches">,
) {
  const after = decodeDota2Cursor(cursor);
  if (after === null) return failure("BAD_CURSOR");
  if (!isDota2Live(context.config)) {
    return success({ items: [], nextCursor: null, total: 0, totalIsCapped: false });
  }
  return success(
    await withGamingDb(context, (db) => listSharedDota2Matches(db, links, { after, limit })),
  );
}

async function reconcileLinks(
  context: RpcContext,
  { cursor = "", limit }: Input<"reconcileLinks">,
) {
  // The cursor is the last link ID itself.
  if (cursor !== "" && !opaqueIdSchema.safeParse(cursor).success) {
    return failure("INVALID_ARGUMENT");
  }
  // One list, so that one cursor pages through both.
  const rows = await withGamingDb(context, (db) =>
    db
      .select({ linkId: platformAccount.linkId, hasEnded: sql<boolean>`false`.as("has_ended") })
      .from(platformAccount)
      .where(gt(platformAccount.linkId, cursor))
      .unionAll(
        db
          .select({ linkId: endedLink.linkId, hasEnded: sql<boolean>`true`.as("has_ended") })
          .from(endedLink)
          .where(
            and(
              gt(endedLink.linkId, cursor),
              gt(endedLink.endedAt, sql`now() - interval '90 days'`),
            ),
          ),
      )
      .orderBy(sql`link_id`)
      .limit(limit + 1),
  );
  const page = rows.slice(0, limit);
  const idsOf = (hasEnded: boolean) =>
    page.filter((row) => row.hasEnded === hasEnded).map(({ linkId }) => linkId);
  return success({
    linkIds: idsOf(false),
    endedLinkIds: idsOf(true),
    nextCursor: rows.length > limit ? (page.at(-1)?.linkId ?? null) : null,
  });
}

const CORE = ["core-app", "core-jobs"] as const;

/** What `GamingInternalService` answers. Only MyTuums binds it. */
export function createInternalService(
  env: GamingEnv,
  props: GamingInternalProps,
): Required<GamingInternalService> {
  const rpc = { env, props, callers: CORE };
  const write = { ...rpc, writes: true };
  return {
    beginLink: (call, input) =>
      runRpc(
        // It writes nothing, but the link would be refused after the whole sign-in at Steam.
        { ...write, method: "beginLink", input: contract.beginLink.input },
        call,
        input,
        beginLink,
      ),
    linkAccount: (call, input) =>
      runRpc(
        { ...write, method: "linkAccount", input: contract.linkAccount.input },
        call,
        input,
        linkAccount,
      ),
    unlinkAccount: (call, input) =>
      runRpc(
        { ...write, method: "unlinkAccount", input: contract.unlinkAccount.input },
        call,
        input,
        unlinkAccount,
      ),
    updateLinkPreferences: (call, input) =>
      runRpc(
        { ...write, method: "updateLinkPreferences", input: contract.updateLinkPreferences.input },
        call,
        input,
        updateLinkPreferences,
      ),
    getUserGamingSummary: (call, input) =>
      runRpc(
        { ...rpc, method: "getUserGamingSummary", input: contract.getUserGamingSummary.input },
        call,
        input,
        getUserGamingSummary,
      ),
    getSteamLibrary: (call, input) =>
      runRpc(
        { ...rpc, method: "getSteamLibrary", input: contract.getSteamLibrary.input },
        call,
        input,
        getSteamLibrary,
      ),
    requestRefresh: (call, input) =>
      runRpc(
        { ...write, method: "requestRefresh", input: contract.requestRefresh.input },
        call,
        input,
        requestRefresh,
      ),
    listRecentMatches: (call, input) =>
      runRpc(
        { ...rpc, method: "listRecentMatches", input: contract.listRecentMatches.input },
        call,
        input,
        listRecentMatches,
      ),
    getMatchCard: (call, input) =>
      runRpc(
        { ...rpc, method: "getMatchCard", input: contract.getMatchCard.input },
        call,
        input,
        getMatchCard,
      ),
    getSharedMatches: (call, input) =>
      runRpc(
        { ...rpc, method: "getSharedMatches", input: contract.getSharedMatches.input },
        call,
        input,
        getSharedMatches,
      ),
    getGameData: (call, input) =>
      runRpc(
        { ...rpc, method: "getGameData", input: contract.getGameData.input },
        call,
        input,
        getGameData,
      ),
    listCs2Matches: (call, input) =>
      runRpc(
        { ...rpc, method: "listCs2Matches", input: contract.listCs2Matches.input },
        call,
        input,
        getCs2Matches,
      ),
    getCs2MatchCard: (call, input) =>
      runRpc(
        { ...rpc, method: "getCs2MatchCard", input: contract.getCs2MatchCard.input },
        call,
        input,
        getCs2MatchCard,
      ),
    getSharedCs2Matches: (call, input) =>
      runRpc(
        { ...rpc, method: "getSharedCs2Matches", input: contract.getSharedCs2Matches.input },
        call,
        input,
        getSharedCs2Matches,
      ),
    listDota2Matches: (call, input) =>
      runRpc(
        { ...rpc, method: "listDota2Matches", input: contract.listDota2Matches.input },
        call,
        input,
        getDota2Matches,
      ),
    getDota2MatchCard: (call, input) =>
      runRpc(
        { ...rpc, method: "getDota2MatchCard", input: contract.getDota2MatchCard.input },
        call,
        input,
        getDota2MatchCard,
      ),
    getSharedDota2Matches: (call, input) =>
      runRpc(
        { ...rpc, method: "getSharedDota2Matches", input: contract.getSharedDota2Matches.input },
        call,
        input,
        getSharedDota2Matches,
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
        reconcileLinks,
      ),
  };
}
