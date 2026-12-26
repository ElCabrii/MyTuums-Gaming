import {
  healthResultSchema,
  localizePath,
  publicationDecision,
  type Environment,
  type Locale,
  type PublicProfileScope,
  type StatsPublicService,
} from "@mytuums-gaming/contract";
import { Hono, type Context } from "hono";
import { html } from "hono/html";
import type { StatsEnv } from "./env.js";
import { HomePage } from "./pages/home.js";
import { NotFoundPage } from "./pages/not-found.js";
import { OptOutPage } from "./pages/opt-out.js";
import { PrivacyPage } from "./pages/privacy.js";
import { ALL_MATCHES, SamplePage } from "./pages/sample.js";
import { TermsPage } from "./pages/terms.js";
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
  assets: StatsEnv["ASSETS"];
  gaming: StatsEnv["GAMING_PUBLIC"];
  riotToken: StatsEnv["RIOT_VERIFY_TOKEN"];
  version: StatsEnv["CF_VERSION_METADATA"];
};
type AppEnv = { Bindings: { requestId: string } };

type Page = Parameters<Context["html"]>[0];

async function isGamingHealthy(
  gaming: Pick<StatsPublicService, "health">,
  requestId: string,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), HEALTH_TIMEOUT_MS);
  });
  try {
    const deadline = new Date(Date.now() + HEALTH_TIMEOUT_MS).toISOString();
    const result = await Promise.race([gaming.health({ requestId, deadline }), timeout]);
    return healthResultSchema.safeParse(result).data?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createApp(site: Site) {
  const { environment, scope, origin, isSteamLive, assets, gaming, riotToken, version } = site;
  const app = new Hono<AppEnv>();
  const isProduction = environment === "production";

  const send = (c: Context<AppEnv>, page: Page, status: 200 | 404 = 200) => {
    c.header("cache-control", "private, no-cache");
    return c.html(html`<!doctype html>${page}`, status);
  };
  /** The one 404. It never says why, and never echoes the address. */
  const notFound = (c: Context<AppEnv>, locale: Locale) =>
    send(c, <NotFoundPage {...{ locale, origin, environment, isSteamLive }} />, 404);

  // The path alone picks the locale: no cookie and no Accept-Language is ever read.
  for (const locale of ["en", "fr"] as const) {
    const context = { locale, origin, environment, isSteamLive };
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

    const profile = (c: Context<AppEnv>) => {
      // No profile can be looked up before Phase 1B, so the gate always sees an unknown one.
      const { status } = publicationDecision({
        environment,
        scope,
        page: { kind: "profile", profile: null },
      });
      if (status !== 404) throw new Error("Profile pages are not served yet.");
      return notFound(c, locale);
    };
    pages.get("/lol/*", profile);
    pages.get("/tft/*", profile);
    pages.get("/p/*", profile);

    if (locale === "fr") pages.get("*", (c) => notFound(c, locale));
    app.route(locale === "en" ? "/" : "/fr", pages);
  }

  const asset = (cacheControl: string) => async (c: Context<AppEnv>) => {
    const response = await assets.fetch(c.req.raw);
    if (response.status === 404) return notFound(c, "en");
    const headers = new Headers(response.headers);
    headers.set("cache-control", cacheControl);
    return new Response(response.body, { status: response.status, headers });
  };
  app.get("/assets/*", asset("public, max-age=31536000, immutable"));
  for (const file of ["/favicon.ico", "/icon.svg", "/apple-touch-icon.png", "/og.svg", "/og.png"])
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
        ? await isGamingHealthy(gaming, c.env.requestId)
        : environment === "development" || environment === "test";
      if (isHealthy) healthyUntil = Date.now() + HEALTH_CACHE_MS;
    }
    return c.json({ status: isHealthy ? "ok" : "unavailable" }, isHealthy ? 200 : 503, {
      "cache-control": "private, no-store",
    });
  });

  app.notFound((c) => notFound(c, "en"));
  // Hono would print the whole error; the handler logs its safe details instead.
  app.onError((error) => {
    throw error;
  });
  return app;
}
