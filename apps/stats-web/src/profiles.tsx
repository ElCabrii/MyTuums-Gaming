import {
  canonicalCs2MatchPath,
  canonicalCs2Path,
  canonicalMatchPath,
  canonicalStatsPath,
  cs2MatchIdSchema,
  cursorSchema,
  faceitNicknameSchema,
  localizePath,
  matchIdSchema,
  parseRiotIdSlug,
  regionSchema,
  statsPublicPhase1bContract as contract,
  type ProfilePageDto,
  type PublicProfileScope,
  type RiotGame,
} from "@mytuums-gaming/contract";
import { emitStructuredEvent } from "@mytuums-gaming/observability";
import type { Hono } from "hono";
import { clientRateLimitBucket } from "./client-ip.js";
import type { StatsEnv } from "./env.js";
import { ask } from "./gaming.js";
import { Cs2MatchPage, Cs2ProfilePage } from "./pages/cs2.js";
import { MatchPage } from "./pages/match.js";
import { ProfilePage } from "./pages/profile.js";
import {
  sameOrigin,
  unlisted,
  type AppContext,
  type AppEnv,
  type LiveSite,
  type Page,
} from "./routes.js";

const TIMEOUT_MS = 5000;
/** A sync that fails, or starts by itself, does not raise `rev`: this is how long it goes unseen. */
const KEPT_SECONDS = 300;
const KEPT_SECONDS_WHILE_UPDATING = 30;

type Version = { rev: number; privacyEpoch: number };
/** A profile that the gate has just let through. `scope` is only for the log. */
type Gate = Version & { accountId: string; scope: RiotGame | "faceit" };
type Loaded = { page: Page; version: Version; keptSeconds: number };

/** The refresh button is drawn closed until `nextRefreshAt`, so the page may not outlive that. */
function keptSeconds({ status, nextRefreshAt }: ProfilePageDto["sync"], now: Date): number {
  const isUpdating = status === "queued" || status === "running";
  const most = isUpdating ? KEPT_SECONDS_WHILE_UPDATING : KEPT_SECONDS;
  if (nextRefreshAt === null) return most;
  const left = Math.floor((Date.parse(nextRefreshAt) - now.getTime()) / 1000);
  // Once it has passed, the button is open and stays so.
  return left < 0 ? most : Math.min(most, left);
}

/** The pages of real players, in one language, and the public refresh. */
export function addProfiles(
  pages: Hono<AppEnv>,
  site: LiveSite & {
    scope: PublicProfileScope;
    /** A new version of the Worker draws every page again. */
    release: string;
    refreshLimit: StatsEnv["REFRESH_LIMIT"];
    pageLimit: StatsEnv["PAGE_LIMIT"];
  },
) {
  const { context, gaming, scope, release, refreshLimit, pageLimit, send, notFound, unavailable } =
    site;
  const { locale, origin, environment, isRiotLive, isFaceitLive } = context;

  const rpc = (c: AppContext, method: string) => ({
    method,
    requestId: c.env.requestId,
    timeoutMs: TIMEOUT_MS,
  });

  /**
   * A look-up opens a database connection, also for a player who does not exist. Counted before the
   * address is read, so that a scan of malformed ones is limited too.
   */
  async function mayLookUp(c: AppContext) {
    const key = `page:${clientRateLimitBucket(c.req.header("cf-connecting-ip"))}`;
    // A Worker without the binding refuses everyone.
    return (await pageLimit?.limit({ key }))?.success ?? false;
  }
  async function mayRefresh(c: AppContext) {
    // shortcut: one IPv6 user has many addresses; the cooldown of each account is the exact limit.
    const key = c.req.header("cf-connecting-ip") ?? "unknown";
    return (await refreshLimit?.limit({ key }))?.success ?? false;
  }

  /** The gate: asks gaming-api, before any cache, whose page this is. `below` follows its address. */
  async function resolve(c: AppContext, game: RiotGame, below = "") {
    if (!(await mayLookUp(c))) return unavailable(c, 429);
    const region = regionSchema.safeParse(c.req.param("region")).data;
    const riotId = parseRiotIdSlug(c.req.param("slug") ?? "");
    if (!region || !riotId) return notFound(c);
    const { gameName: name, tagLine: tag } = riotId;
    const answer = await ask(rpc(c, "resolveProfile"), contract.resolveProfile.result, (call) =>
      gaming?.resolveProfile?.(call, { game, region, name, tag }),
    );
    if (!answer.ok) return unavailable(c);
    const profile = answer.data;
    if (profile.decision === "not_found") return notFound(c);
    if (profile.decision === "redirect_case") {
      const path = localizePath(profile.canonicalPath, locale);
      // Not 301: a browser would keep it, and the next player may take this name.
      return c.redirect(`${path}${below}${new URL(c.req.url).search}`, 302);
    }
    return { ...profile, scope: game, player: { game, region, ...riotId } };
  }

  /** The same gate for CS2. A nickname in another case is a 404: a redirect would tell whose it is. */
  async function resolveCs2(c: AppContext) {
    if (!(await mayLookUp(c))) return unavailable(c, 429);
    const nickname = faceitNicknameSchema.safeParse(c.req.param("nickname")).data;
    if (!nickname) return notFound(c);
    const answer = await ask(
      rpc(c, "resolveCs2Profile"),
      contract.resolveCs2Profile.result,
      (call) => gaming?.resolveCs2Profile?.(call, { nickname }),
    );
    if (!answer.ok) return unavailable(c);
    if (answer.data.decision === "not_found") return notFound(c);
    return { ...answer.data, scope: "faceit" as const, nickname };
  }

  /** `path` names the game and the player, and the rest of the key what may be shown of them now. */
  async function show(
    c: AppContext,
    { accountId, rev, privacyEpoch, scope: loggedScope }: Gate,
    path: string,
    cursor: string,
    load: () => Promise<Loaded | Response>,
  ) {
    const key = new URL(path, origin);
    const parts = { release, accountId, rev: `${rev}`, privacyEpoch: `${privacyEpoch}`, cursor };
    key.search = new URLSearchParams(parts).toString();
    // Without the cache the page is only slower.
    const kept = await caches.default
      .match(key.href)
      .then((hit) => hit?.text())
      .catch(() => undefined);
    const served = (cacheHit: boolean) =>
      emitStructuredEvent({
        event: "public_profile_served",
        level: "info",
        service: "stats-web",
        requestId: c.env.requestId,
        scope: loggedScope,
        cacheHit,
      });
    if (kept !== undefined) {
      served(true);
      return c.html(kept);
    }

    const loaded = await load();
    if (loaded instanceof Response) return loaded;
    const response = await send(c, loaded.page);
    const { version, keptSeconds: seconds } = loaded;
    // What changed since the gate answered belongs under another key, which the next visit fills.
    const isSame = version.rev === rev && version.privacyEpoch === privacyEpoch;
    if (isSame && seconds > 0) {
      const copy = new Response(response.clone().body, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": `max-age=${seconds}`,
        },
      });
      c.env.waitUntil(caches.default.put(key.href, copy).catch(() => {}));
    }
    served(false);
    return response;
  }

  async function profilePage(c: AppContext, game: RiotGame) {
    const query = c.req.query("cursor");
    const cursor = cursorSchema.optional().safeParse(query);
    if (!cursor.success) return notFound(c);
    const profile = await resolve(c, game);
    if (profile instanceof Response) return profile;
    const { accountId, player } = profile;
    return show(c, profile, canonicalStatsPath(player, locale), query ?? "", async () => {
      const answer = await ask(rpc(c, "loadProfilePage"), contract.loadProfilePage.result, (call) =>
        gaming?.loadProfilePage?.(call, { accountId, game, cursor: cursor.data }),
      );
      if (!answer.ok) return answer.error.code === "BAD_CURSOR" ? notFound(c) : unavailable(c);
      if (answer.data.status === "not_found") return notFound(c);
      const { data, ...version } = answer.data;
      const now = new Date();
      return {
        page: <ProfilePage {...context} profile={data} cursor={cursor.data} now={now} />,
        version,
        keptSeconds: keptSeconds(data.sync, now),
      };
    });
  }

  async function matchPage(c: AppContext, game: RiotGame) {
    const matchId = matchIdSchema.safeParse(c.req.param("matchId")).data;
    if (!matchId) return notFound(c);
    const profile = await resolve(c, game, `/match/${encodeURIComponent(matchId)}`);
    if (profile instanceof Response) return profile;
    const { accountId, player } = profile;
    return show(c, profile, canonicalMatchPath(player, matchId, locale), "", async () => {
      const answer = await ask(rpc(c, "loadMatchPage"), contract.loadMatchPage.result, (call) =>
        gaming?.loadMatchPage?.(call, { accountId, game, matchId }),
      );
      if (!answer.ok) return unavailable(c);
      if (answer.data.status === "not_found") return notFound(c);
      const { data, ...version } = answer.data;
      return {
        page: <MatchPage {...context} page={data} />,
        version,
        keptSeconds: KEPT_SECONDS,
      };
    });
  }

  async function refresh(c: AppContext, game: RiotGame) {
    if (!(await mayRefresh(c))) return unavailable(c, 429);
    const profile = await resolve(c, game);
    if (profile instanceof Response) return profile;
    const { accountId, player } = profile;
    const answer = await ask(
      rpc(c, "requestPublicRefresh"),
      contract.requestPublicRefresh.result,
      (call) => gaming?.requestPublicRefresh?.(call, { accountId, game }),
    );
    if (!answer.ok) return unavailable(c);
    if (answer.data.status === "not_found") return notFound(c);
    // The page says the rest, "queued" and "cooldown" alike, and reloading it asks for nothing.
    return c.redirect(canonicalStatsPath(player, locale), 303);
  }

  async function cs2ProfilePage(c: AppContext) {
    const query = c.req.query("cursor");
    const cursor = cursorSchema.optional().safeParse(query);
    if (!cursor.success) return notFound(c);
    const profile = await resolveCs2(c);
    if (profile instanceof Response) return profile;
    const { accountId, nickname } = profile;
    return show(c, profile, canonicalCs2Path(nickname, locale), query ?? "", async () => {
      const answer = await ask(
        rpc(c, "loadCs2ProfilePage"),
        contract.loadCs2ProfilePage.result,
        (call) => gaming?.loadCs2ProfilePage?.(call, { accountId, cursor: cursor.data }),
      );
      if (!answer.ok) return answer.error.code === "BAD_CURSOR" ? notFound(c) : unavailable(c);
      if (answer.data.status === "not_found") return notFound(c);
      const { data, ...version } = answer.data;
      const now = new Date();
      return {
        page: <Cs2ProfilePage {...context} profile={data} cursor={cursor.data} now={now} />,
        version,
        keptSeconds: keptSeconds(data.sync, now),
      };
    });
  }

  async function cs2MatchPage(c: AppContext) {
    const matchId = cs2MatchIdSchema.safeParse(c.req.param("matchId")).data;
    if (!matchId) return notFound(c);
    const profile = await resolveCs2(c);
    if (profile instanceof Response) return profile;
    const { accountId, nickname } = profile;
    return show(c, profile, canonicalCs2MatchPath(nickname, matchId, locale), "", async () => {
      const answer = await ask(
        rpc(c, "loadCs2MatchPage"),
        contract.loadCs2MatchPage.result,
        (call) => gaming?.loadCs2MatchPage?.(call, { accountId, matchId }),
      );
      if (!answer.ok) return unavailable(c);
      if (answer.data.status === "not_found") return notFound(c);
      const { data, ...version } = answer.data;
      return {
        page: <Cs2MatchPage {...context} page={data} />,
        version,
        keptSeconds: KEPT_SECONDS,
      };
    });
  }

  async function refreshCs2(c: AppContext) {
    if (!(await mayRefresh(c))) return unavailable(c, 429);
    const profile = await resolveCs2(c);
    if (profile instanceof Response) return profile;
    const { accountId, nickname } = profile;
    const answer = await ask(
      rpc(c, "requestCs2Refresh"),
      contract.requestCs2Refresh.result,
      (call) => gaming?.requestCs2Refresh?.(call, { accountId }),
    );
    if (!answer.ok) return unavailable(c);
    if (answer.data.status === "not_found") return notFound(c);
    return c.redirect(canonicalCs2Path(nickname, locale), 303);
  }

  const isOpen = scope === "opted-in";
  // Preview shows the accounts of the seed script before Riot has approved its sign-in. Production
  // would open a database connection for each crawler, for players who cannot be there.
  const isRiotOpen = isOpen && (isRiotLive || environment !== "production");
  for (const game of ["lol", "tft"] as const) {
    const address = `/${game}/:region/:slug`;
    if (!isRiotOpen) {
      // gaming-api does not know the scope, so it must not even be asked.
      pages.post(address, (c) => notFound(c));
      continue;
    }
    pages.get(address, unlisted, (c) => profilePage(c, game));
    pages.get(`${address}/match/:matchId`, unlisted, (c) => matchPage(c, game));
    pages.post(address, unlisted, sameOrigin(origin), (c) => refresh(c, game));
  }

  const address = "/cs2/:nickname";
  if (!isOpen || !isFaceitLive) {
    pages.post(address, (c) => notFound(c));
    return;
  }
  pages.get(address, unlisted, cs2ProfilePage);
  pages.get(`${address}/match/:matchId`, unlisted, cs2MatchPage);
  pages.post(address, unlisted, sameOrigin(origin), refreshCs2);
}
