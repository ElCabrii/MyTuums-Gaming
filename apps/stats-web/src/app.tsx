import {
  healthResultSchema,
  localizePath,
  publicationDecision,
  type Environment,
  type Locale,
  type PublicProfileScope,
} from "@mytuums-gaming/contract";
import { Hono } from "hono";
import { html } from "hono/html";
import type { StatsEnv } from "./env.js";
import { ask } from "./gaming.js";
import { addOptOut } from "./opt-out.js";
import { HomePage } from "./pages/home.js";
import { NotFoundPage, UnavailablePage } from "./pages/not-found.js";
import { OptOutPage } from "./pages/opt-out.js";
import { PrivacyPage } from "./pages/privacy.js";
import { ALL_MATCHES, SamplePage } from "./pages/sample.js";
import { TermsPage } from "./pages/terms.js";
import { addProfiles } from "./profiles.js";
import type { AppContext, AppEnv, LiveSite, Page } from "./routes.js";
import { sitemap } from "./search.js";
import { CONTACT_EMAIL, PATHS } from "./site.js";

const HEALTH_TIMEOUT_MS = 2000;
const HEALTH_CACHE_MS = 5000;
/** RFC 9116 wants less than a year. */
const SECURITY_CONTACT_MS = 360 * 86_400_000;

type Site = {
  environment: Environment;
  scope: PublicProfileScope;
  origin: string;
  isSteamLive: boolean;
  isRiotLive: boolean;
  isFaceitLive: boolean;
  assets: StatsEnv["ASSETS"];
  gaming: StatsEnv["GAMING_PUBLIC"];
  refreshLimit: StatsEnv["REFRESH_LIMIT"];
  pageLimit: StatsEnv["PAGE_LIMIT"];
  riotToken: StatsEnv["RIOT_VERIFY_TOKEN"];
  version: StatsEnv["CF_VERSION_METADATA"];
};

export function createApp(site: Site) {
  const {
    environment,
    scope,
    origin,
    assets,
    gaming,
    refreshLimit,
    pageLimit,
    riotToken,
    version,
  } = site;
  const { isSteamLive, isRiotLive, isFaceitLive } = site;
  const app = new Hono<AppEnv>();
  const isProduction = environment === "production";

  const send = (c: AppContext, page: Page, status: 200 | 404 | 429 | 503 = 200) => {
    c.header("cache-control", "private, no-cache");
    return c.html(html`<!doctype html>${page}`, status);
  };
  const contextOf = (locale: Locale) => ({
    locale,
    origin,
    environment,
    isSteamLive,
    isRiotLive,
    isFaceitLive,
  });
  /** The one 404. It never says why, and never echoes the address. */
  const notFound = (c: AppContext, locale: Locale) =>
    send(c, <NotFoundPage {...contextOf(locale)} />, 404);

  // The path alone picks the locale: no cookie and no Accept-Language is ever read.
  for (const locale of ["en", "fr"] as const) {
    const context = contextOf(locale);
    const pages = new Hono<AppEnv>();

    // Known pages only: on a profile address a redirect would differ from the one 404.
    for (const path of Object.values(PATHS)) {
      const page = localizePath(path, locale);
      if (page === "/") continue;
      app.get(`${page}/`, (c) => c.redirect(`${page}${new URL(c.req.url).search}`, 301));
    }

    pages.get(PATHS.home, (c) => send(c, <HomePage {...context} />));
    pages.get(PATHS.privacy, (c) => send(c, <PrivacyPage {...context} />));
    pages.get(PATHS.terms, (c) => send(c, <TermsPage {...context} />));
    pages.get(PATHS.optOut, (c) => send(c, <OptOutPage {...context} />));

    const sample = publicationDecision({ environment, scope, page: { kind: "sample" } });
    for (const [path, game] of [
      [PATHS.sampleLol, "lol"],
      [PATHS.sampleTft, "tft"],
    ] as const)
      pages.get(path, (c) => {
        c.header("x-robots-tag", sample.robots);
        const showsAll = c.req.query(ALL_MATCHES.name) === ALL_MATCHES.value;
        return send(c, <SamplePage {...context} game={game} showsAll={showsAll} />);
      });

    const live: LiveSite = {
      context,
      gaming,
      send,
      notFound: (c) => notFound(c, locale),
      unavailable: (c, status = 503) => {
        c.header("retry-after", "60");
        return send(c, <UnavailablePage {...context} />, status);
      },
    };
    const release = version?.id ?? "local";
    addProfiles(pages, { ...live, scope, release, refreshLimit, pageLimit });
    addOptOut(pages, { ...live, provider: "riot", refreshLimit });
    addOptOut(pages, { ...live, provider: "faceit", refreshLimit });

    if (locale === "fr") pages.get("*", (c) => notFound(c, locale));
    app.route(locale === "en" ? "/" : "/fr", pages);
  }

  const asset = (cacheControl: string) => async (c: AppContext) => {
    const response = await assets.fetch(c.req.raw);
    if (response.status === 404) return notFound(c, "en");
    const headers = new Headers(response.headers);
    headers.set("cache-control", cacheControl);
    return new Response(response.body, { status: response.status, headers });
  };
  app.get("/assets/*", asset("public, max-age=31536000, immutable"));
  for (const file of [
    "/favicon.ico",
    "/icon.svg",
    "/apple-touch-icon.png",
    "/og.svg",
    "/og.png",
    "/mytuums-60.png",
  ])
    app.get(file, asset("public, max-age=86400"));

  // Crawlers must be able to open a "noindex" page to obey it, so production blocks nothing.
  app.get("/robots.txt", (c) =>
    c.text(
      isProduction
        ? `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`
        : "User-agent: *\nDisallow: /\n",
    ),
  );
  app.get("/sitemap.xml", (c) =>
    isProduction
      ? c.body(sitemap(origin), 200, { "content-type": "application/xml; charset=utf-8" })
      : notFound(c, "en"),
  );
  app.get("/riot.txt", (c) =>
    riotToken
      ? c.text(riotToken, 200, { "cache-control": "public, max-age=300" })
      : notFound(c, "en"),
  );
  app.get("/.well-known/security.txt", (c) => {
    // Counted from the deploy, so it expires only once nobody maintains the site any more.
    const deployedAt = Date.parse(version?.timestamp ?? "") || Date.now();
    return c.text(`Contact: mailto:${CONTACT_EMAIL}
Expires: ${new Date(deployedAt + SECURITY_CONTACT_MS).toISOString()}
Preferred-Languages: en, fr
Canonical: ${origin}/.well-known/security.txt
`);
  });
  // The deploy waits here for the version it has just uploaded.
  app.get("/live", (c) =>
    c.json({ status: "ok", version: version?.tag || version?.id || "local" }, 200, {
      "cache-control": "private, no-store",
    }),
  );
  // Each check opens a database connection, and anyone can ask. A failure is never remembered.
  let healthyUntil = 0;
  app.get("/health", async (c) => {
    let isHealthy = Date.now() < healthyUntil;
    if (!isHealthy) {
      isHealthy = gaming
        ? (
            await ask(
              { method: "health", requestId: c.env.requestId, timeoutMs: HEALTH_TIMEOUT_MS },
              healthResultSchema,
              (call) => gaming.health(call),
            )
          ).ok
        : environment === "development" || environment === "test";
      if (isHealthy) healthyUntil = Date.now() + HEALTH_CACHE_MS;
    }
    return c.json({ status: isHealthy ? "ok" : "unavailable" }, isHealthy ? 200 : 503, {
      "cache-control": "private, no-store",
    });
  });

  app.notFound((c) =>
    c.req.method === "POST"
      ? c.text("Method not allowed", 405, { allow: "GET, HEAD" })
      : notFound(c, "en"),
  );
  // Hono would print the whole error; the handler logs its safe details instead.
  app.onError((error) => {
    throw error;
  });
  return app;
}
