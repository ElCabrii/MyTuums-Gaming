import {
  canonicalStatsPath,
  faceitOptOutPath,
  optOutPath,
  statsPublicPhase1bContract as contract,
  type RiotGame,
  type StatsPublicProps,
  type StatsPublicService,
} from "@mytuums-gaming/contract";
import {
  DatabaseError,
  riotSearchKey,
  schema,
  withGamingDb,
  type Database,
} from "@mytuums-gaming/db";
import { emitStructuredEvent, reportBackendFailure } from "@mytuums-gaming/observability";
import {
  buildFaceitAuthorizeUrl,
  buildRiotAuthorizeUrl,
  exchangeFaceitCode,
  exchangeRiotCode,
  stripNul,
} from "@mytuums-gaming/providers";
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import * as z from "zod";
import { faceitSignInOf, riotSignInOf, type GamingEnv } from "./config.js";
import {
  loadCs2MatchPage,
  loadCs2ProfilePage,
  requestCs2Refresh,
  resolveCs2Profile,
} from "./cs2-public.js";
import { decodeMatchCursor } from "./cursor.js";
import { findMatchCard, listMatches } from "./matches.js";
import {
  createOptOutState,
  optOut,
  optOutSecrets,
  readOptOutState,
  type OptOutProvider,
} from "./opt-out.js";
import { publicProfileOf, readRanks } from "./riot-profile.js";
import {
  commitInTime,
  failure,
  reportProviderFailure,
  runRpc,
  success,
  type RpcContext,
} from "./rpc.js";
import { findRiotSyncs, refreshAccount, sendSyncs, toSyncDto } from "./sync-state.js";

const { accountSync, currentRank, platformAccount, privacyEpoch, rankSnapshot } = schema;

const MATCHES_PER_PAGE = 20;

type Contract = typeof contract;
type Input<Name extends keyof Contract> = z.infer<Contract[Name]["input"]>;
type Result<Name extends keyof Contract> = Promise<z.infer<Contract[Name]["result"]>>;

/** Never says why, which would tell that somebody opted out. */
const HIDDEN = { status: "not_found" } as const;

/**
 * The gate of every method here: the accounts that `where` selects and that have a public page of
 * this game now. More than one only while two accounts have the same name.
 */
async function findPublicAccounts(
  { config }: RpcContext,
  db: Pick<Database, "select">,
  game: RiotGame,
  where: SQL | undefined,
) {
  const accounts = await db
    .select({
      id: platformAccount.id,
      displayName: platformAccount.displayName,
      tagLine: platformAccount.tagLine,
      publicProfile: platformAccount.publicProfile,
      paused: platformAccount.paused,
      syncLibrary: platformAccount.syncLibrary,
      region: accountSync.region,
      rev: platformAccount.rev,
      privacyEpoch: privacyEpoch.epoch,
    })
    .from(platformAccount)
    .innerJoin(
      accountSync,
      and(eq(accountSync.platformAccountId, platformAccount.id), eq(accountSync.scope, game)),
    )
    .crossJoin(privacyEpoch)
    .where(and(eq(platformAccount.provider, "riot"), where))
    // Riot takes a name from one player and gives it to another. Whoever was seen with it last
    // has it now: at a link, or at the last sync of the account itself.
    .orderBy(
      desc(sql`greatest(${platformAccount.linkedAt}, (
        select named.last_success_at from ${accountSync} named
        where named.platform_account_id = ${platformAccount.id} and named.scope = 'riot_account'))`),
      asc(platformAccount.id),
    );
  return accounts.flatMap((account) => {
    const profile = publicProfileOf(account, { game, region: account.region }, config.ENVIRONMENT);
    const { rev, privacyEpoch: epoch } = account;
    return profile ? [{ ...account, profile, version: { rev, privacyEpoch: epoch } }] : [];
  });
}

const findPublicAccount = async (
  context: RpcContext,
  db: Pick<Database, "select">,
  { accountId, game }: { accountId: string; game: RiotGame },
) => (await findPublicAccounts(context, db, game, eq(platformAccount.id, accountId)))[0];

async function resolveProfile(
  context: RpcContext,
  { game, region, name, tag }: Input<"resolveProfile">,
): Result<"resolveProfile"> {
  // Postgres refuses a NUL, and this name comes from an address bar.
  const searchKey = riotSearchKey(stripNul(name), stripNul(tag));
  const [account] = await withGamingDb(context, (db) =>
    findPublicAccounts(
      context,
      db,
      game,
      and(eq(platformAccount.searchKey, searchKey), eq(accountSync.region, region)),
    ),
  );
  if (!account) return success({ decision: "not_found" as const });
  const { id: accountId, profile, version } = account;
  const canonicalSlug = `${profile.gameName}-${profile.tagLine}`;
  if (`${name}-${tag}`.normalize("NFC") !== canonicalSlug) {
    const canonicalPath = canonicalStatsPath(profile);
    return success({ decision: "redirect_case" as const, canonicalPath });
  }
  return success({ decision: "ok" as const, accountId, canonicalSlug, ...version });
}

/** Oldest first, and only what the 13 months still allow. */
async function readRankHistory(db: Pick<Database, "select">, accountId: string, game: RiotGame) {
  const points = await db
    .select({
      queue: rankSnapshot.queue,
      tier: rankSnapshot.tier,
      division: rankSnapshot.division,
      leaguePoints: rankSnapshot.leaguePoints,
      capturedOn: rankSnapshot.capturedOn,
    })
    .from(rankSnapshot)
    .where(
      and(
        eq(rankSnapshot.platformAccountId, accountId),
        eq(rankSnapshot.game, game),
        sql`${rankSnapshot.capturedOn} >= (now() at time zone 'utc' - interval '13 months')::date`,
      ),
    )
    .orderBy(asc(rankSnapshot.capturedOn), asc(rankSnapshot.queue));
  return points.map(({ capturedOn, ...point }) => ({
    ...point,
    capturedAt: `${capturedOn}T00:00:00.000Z`,
  }));
}

async function loadProfilePage(
  context: RpcContext,
  input: Input<"loadProfilePage">,
): Result<"loadProfilePage"> {
  const { game, cursor } = input;
  const after = decodeMatchCursor(cursor);
  if (after === null) return failure("BAD_CURSOR");
  return withGamingDb(context, async (db) => {
    // First, with `rev`: what a sync writes after it only makes the page newer than its key.
    const account = await findPublicAccount(context, db, input);
    if (!account) return success(HIDDEN);
    const { id, profile, version } = account;
    const syncs = await findRiotSyncs(db, [id]);
    const sync = syncs.find(({ scope }) => scope === game);
    if (!sync) return success(HIDDEN);
    const ranks = await readRanks(db, [id], eq(currentRank.game, game));
    const page = await listMatches(db, eq(platformAccount.id, id), {
      game,
      after,
      limit: MATCHES_PER_PAGE,
    });
    return success({
      status: "ok" as const,
      ...version,
      data: {
        ...profile,
        ranks: ranks.get(id) ?? [],
        rankHistory: after ? undefined : await readRankHistory(db, id, game),
        // stats-web never hears of a link.
        recentMatches: page.items.map(({ card }) => card),
        nextCursor: page.nextCursor,
        sync: toSyncDto(sync, account, new Date(), syncs),
      },
    });
  });
}

function loadMatchPage(
  context: RpcContext,
  input: Input<"loadMatchPage">,
): Result<"loadMatchPage"> {
  return withGamingDb(context, async (db) => {
    const account = await findPublicAccount(context, db, input);
    const card =
      account && (await findMatchCard(db, eq(platformAccount.id, account.id), input.matchId));
    if (!card || card.game !== input.game) return success(HIDDEN);
    const { profile, version } = account;
    return success({ status: "ok" as const, ...version, data: { ...profile, match: card } });
  });
}

async function requestPublicRefresh(
  context: RpcContext,
  input: Input<"requestPublicRefresh">,
): Result<"requestPublicRefresh"> {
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
    const account = await findPublicAccount(context, tx, input);
    if (!account) return HIDDEN;
    const syncs = await findRiotSyncs(tx, [account.id]);
    const sync = syncs.find(({ scope }) => scope === input.game);
    const status = sync && toSyncDto(sync, account, new Date()).status;
    if (status === "queued" || status === "running") return { ...queued, messages: [] };
    return refreshAccount(tx, { id: account.id, provider: "riot" });
  });
  switch (refresh.status) {
    case "not_found":
      return success(HIDDEN);
    case "cooldown":
      return success({ status: "cooldown" as const, retryAt: refresh.until.toISOString() });
    case "running":
      return success(queued);
    case "queued":
      await sendSyncs(context, "requestPublicRefresh", refresh.messages);
      return success(queued);
  }
}

type OptOutLocale = Input<"beginOptOut">["locale"];
type OptOutSecrets = ReturnType<typeof optOutSecrets>;

/** The sign-in that proves an account of this provider, or null while it is closed. */
function optOutSignInOf({ config }: RpcContext, provider: OptOutProvider) {
  if (provider === "faceit") {
    const signIn = faceitSignInOf(config, "opt-out");
    if (!signIn) return null;
    const { clientId, clientSecret, privacyKey, statsOrigin } = signIn;
    const redirectUri = statsOrigin + faceitOptOutPath("callback");
    return {
      privacyKey,
      authorizeUrl: (
        _locale: OptOutLocale,
        state: string,
        { codeChallenge, nonce }: OptOutSecrets,
      ) =>
        buildFaceitAuthorizeUrl({
          clientId,
          redirectUri,
          state,
          codeChallenge,
          nonce,
          authorizeUrlOverride: config.FACEIT_AUTHORIZE_URL,
        }),
      async findOwner(
        _locale: OptOutLocale,
        { code, issuer }: Input<"completeOptOut">,
        { codeVerifier, nonce }: OptOutSecrets,
      ) {
        const owner = await exchangeFaceitCode({
          clientId,
          clientSecret,
          code,
          issuer,
          redirectUri,
          codeVerifier,
          expectedNonce: nonce,
          tokenUrlOverride: config.FACEIT_TOKEN_URL,
          userinfoUrlOverride: config.FACEIT_USERINFO_URL,
        });
        return owner.ok ? { ok: true as const, accountId: owner.playerId } : owner;
      },
    };
  }
  const signIn = riotSignInOf(config);
  if (!signIn) return null;
  const { clientId, privateKey, privacyKey, statsOrigin } = signIn;
  /** Letter for letter the same when the sign-in starts and when its code is redeemed. */
  const redirectUriOf = (locale: OptOutLocale) => statsOrigin + optOutPath("callback", locale);
  return {
    privacyKey,
    authorizeUrl: (locale: OptOutLocale, state: string, { codeChallenge, nonce }: OptOutSecrets) =>
      buildRiotAuthorizeUrl({
        clientId,
        redirectUri: redirectUriOf(locale),
        state,
        codeChallenge,
        nonce,
        locale,
        authorizeUrlOverride: config.RIOT_AUTHORIZE_URL,
      }),
    async findOwner(
      locale: OptOutLocale,
      { code }: Input<"completeOptOut">,
      { codeVerifier, nonce }: OptOutSecrets,
    ) {
      const owner = await exchangeRiotCode({
        clientId,
        privateKeyPemOrJwk: privateKey,
        code,
        redirectUri: redirectUriOf(locale),
        codeVerifier,
        expectedNonce: nonce,
        tokenUrlOverride: config.RIOT_TOKEN_URL,
        accountOriginOverride: config.RIOT_ACCOUNT_BASE_URL,
      });
      return owner.ok ? { ok: true as const, accountId: owner.puuid } : owner;
    },
  };
}

function beginOptOut(context: RpcContext, { locale, provider = "riot" }: Input<"beginOptOut">) {
  const signIn = optOutSignInOf(context, provider);
  if (!signIn) return Promise.resolve(failure("PROVIDER_DISABLED"));
  const state = createOptOutState(signIn.privacyKey, provider, locale);
  const secrets = optOutSecrets(signIn.privacyKey, state);
  return Promise.resolve(
    success({ authorizeUrl: signIn.authorizeUrl(locale, state, secrets), state }),
  );
}

async function redeemOptOut(
  context: RpcContext,
  input: Input<"completeOptOut">,
): Promise<"done" | "expired" | "unavailable"> {
  const { state, provider = "riot" } = input;
  const signIn = optOutSignInOf(context, provider);
  if (!signIn) return "unavailable";
  const locale = readOptOutState(signIn.privacyKey, provider, state);
  if (!locale) return "expired";
  const secrets = optOutSecrets(signIn.privacyKey, state);
  const owner = await signIn.findOwner(locale, input, secrets);
  if (!owner.ok) {
    if (owner.reason === "proof_invalid") return "expired";
    reportProviderFailure(owner.error, context.call.requestId);
    return "unavailable";
  }
  await optOut(context, signIn.privacyKey, provider, owner.accountId);
  return "done";
}

async function completeOptOut(
  context: RpcContext,
  input: Input<"completeOptOut">,
): Result<"completeOptOut"> {
  const status = await redeemOptOut(context, input);
  emitStructuredEvent({
    event: "opt_out_completed",
    level: "info",
    service: "gaming-api",
    provider: input.provider ?? "riot",
    // Not whether the account was known: that is what an opt-out must not tell.
    outcome: status,
    requestId: context.call.requestId,
  });
  return success({ status });
}

/** What `StatsPublicService` answers. Only stats-web binds it. */
export function createPublicService(
  env: GamingEnv,
  props: StatsPublicProps,
): Required<StatsPublicService> {
  const rpc = { env, props, callers: ["stats-web"] as const };
  const write = { ...rpc, writes: true };
  return {
    health: (call) =>
      runRpc(
        { ...rpc, method: "health", input: z.undefined() },
        call,
        undefined,
        async (context) => {
          try {
            await withGamingDb(context, (db) => db.execute(sql`select 1`));
            return success({ status: "ok" as const });
          } catch (error) {
            if (!(error instanceof DatabaseError)) throw error;
            const { requestId } = context.call;
            reportBackendFailure(
              { event: "rpc_failed", service: "gaming-api", method: "health", requestId },
              error,
            );
            return failure("UNAVAILABLE");
          }
        },
      ),
    resolveProfile: (call, input) =>
      runRpc(
        { ...rpc, method: "resolveProfile", input: contract.resolveProfile.input },
        call,
        input,
        resolveProfile,
      ),
    loadProfilePage: (call, input) =>
      runRpc(
        { ...rpc, method: "loadProfilePage", input: contract.loadProfilePage.input },
        call,
        input,
        loadProfilePage,
      ),
    loadMatchPage: (call, input) =>
      runRpc(
        { ...rpc, method: "loadMatchPage", input: contract.loadMatchPage.input },
        call,
        input,
        loadMatchPage,
      ),
    requestPublicRefresh: (call, input) =>
      runRpc(
        { ...write, method: "requestPublicRefresh", input: contract.requestPublicRefresh.input },
        call,
        input,
        requestPublicRefresh,
      ),
    beginOptOut: (call, input) =>
      runRpc(
        // It writes nothing, but the opt-out would be refused after the whole sign-in.
        { ...write, method: "beginOptOut", input: contract.beginOptOut.input },
        call,
        input,
        beginOptOut,
      ),
    completeOptOut: (call, input) =>
      runRpc(
        { ...write, method: "completeOptOut", input: contract.completeOptOut.input },
        call,
        input,
        completeOptOut,
      ),
    resolveCs2Profile: (call, input) =>
      runRpc(
        { ...rpc, method: "resolveCs2Profile", input: contract.resolveCs2Profile.input },
        call,
        input,
        resolveCs2Profile,
      ),
    loadCs2ProfilePage: (call, input) =>
      runRpc(
        { ...rpc, method: "loadCs2ProfilePage", input: contract.loadCs2ProfilePage.input },
        call,
        input,
        loadCs2ProfilePage,
      ),
    loadCs2MatchPage: (call, input) =>
      runRpc(
        { ...rpc, method: "loadCs2MatchPage", input: contract.loadCs2MatchPage.input },
        call,
        input,
        loadCs2MatchPage,
      ),
    requestCs2Refresh: (call, input) =>
      runRpc(
        { ...write, method: "requestCs2Refresh", input: contract.requestCs2Refresh.input },
        call,
        input,
        requestCs2Refresh,
      ),
  };
}
