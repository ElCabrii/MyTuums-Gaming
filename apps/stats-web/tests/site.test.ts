import { localizePath } from "@mytuums-gaming/contract";
import { describe, expect, it, vi } from "vitest";
import { createHandler } from "../src/handler.js";
import { PATHS, RIOT_DISCLAIMER } from "../src/site.js";
import { PRODUCTION } from "./support.js";

const ORIGIN = PRODUCTION.STATS_ORIGIN;
const handle = createHandler(PRODUCTION);
const get = (path: string, init?: RequestInit) => handle(new Request(`${ORIGIN}${path}`, init));
const SAMPLES: string[] = [PATHS.sampleLol, PATHS.sampleTft];
const pages = Object.values(PATHS).flatMap((path) =>
  (["en", "fr"] as const).map((locale) => ({ path, locale, url: localizePath(path, locale) })),
);
/** JSX escapes the apostrophes of Riot's notice. */
const readable = async (response: Response) =>
  (await response.text()).replaceAll("&#39;", "'").replaceAll("&quot;", '"');

describe.each(pages)("$url", ({ path, locale, url }) => {
  it("is served in its own language with reciprocal links", async () => {
    // The address decides, whatever the browser asks for.
    const response = await get(url, {
      headers: { "accept-language": locale === "en" ? "fr" : "en", cookie: "PARAGLIDE_LOCALE=fr" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    const page = await response.text();
    expect(page).toContain(`<html lang="${locale}">`);
    const english = new URL(path, ORIGIN).href;
    const french = new URL(localizePath(path, "fr"), ORIGIN).href;
    expect(page).toContain(`<link rel="canonical" href="${locale === "en" ? english : french}"/>`);
    expect(page).toContain(`hreflang="en" href="${english}"/>`);
    expect(page).toContain(`hreflang="fr" href="${french}"/>`);
    expect(page).toContain(`hreflang="x-default" href="${english}"/>`);
  });

  it("carries Riot's notice and loads nothing inline or from another site", async () => {
    const page = await readable(await get(url));
    expect(page).toContain(RIOT_DISCLAIMER);
    expect(page).not.toMatch(/\sstyle=|<style|\son[a-z]+="|javascript:/i);
    const scripts = page.match(/<script[^>]*>/g) ?? [];
    for (const tag of scripts)
      expect(tag).toMatch(/^<script (src="\/assets\/[^"]+"|type="application\/ld\+json")>$/);
    const loaded = [
      ...page.matchAll(
        /(?:\ssrc|<link rel="(?:icon|stylesheet|apple-touch-icon)"[^>]*? href)="([^"]+)"/g,
      ),
    ];
    expect(loaded.length).toBeGreaterThan(3);
    for (const [, target] of loaded) expect(target).toMatch(/^\/[^/]/);
  });

  it("is indexed unless it is a sample", async () => {
    const response = await get(url);
    const isSample = SAMPLES.includes(path);
    expect(response.headers.get("x-robots-tag")).toBe(isSample ? "noindex, nofollow" : null);
    expect(await response.text()).toContain(
      `<meta name="robots" content="${isSample ? "noindex, nofollow" : "index, follow"}"/>`,
    );
  });
});

it("keeps languages apart when both are rendered at once", async () => {
  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, index) => get(index % 2 ? "/fr" : "/")),
  );
  const rendered = await Promise.all(responses.map((response) => response.text()));
  rendered.forEach((page, index) => {
    expect(page.includes("Ce que vous pourrez lier")).toBe(index % 2 === 1);
    expect(page.includes("What you will be able to link")).toBe(index % 2 === 0);
  });
});

// Riot reviews this site, so it may not say Steam linking is open before it is.
describe.each([
  {
    status: "coming-soon",
    says: {
      en: [
        "Coming soon to MyTuums",
        "nothing to unlink today",
        "No gaming account can be linked yet",
      ],
      fr: [
        "Bientôt sur MyTuums",
        "rien à délier aujourd’hui",
        "Aucun compte de jeu ne peut encore",
      ],
    },
  },
  {
    status: "live",
    says: {
      en: ["Live on MyTuums", "Choose Unlink", "Steam is the only source in use"],
      fr: ["Disponible sur MyTuums", "Choisissez Délier", "Steam est la seule source en service"],
    },
  },
])("while Steam linking is $status", ({ status, says }) => {
  const site = createHandler({ ...PRODUCTION, STEAM_LINKING_STATUS: status });
  const isLive = status === "live";

  it.each(["en", "fr"] as const)("the %s pages say so, and never the opposite", async (locale) => {
    const texts = await Promise.all(
      [PATHS.home, PATHS.optOut, PATHS.privacy].map(async (path) =>
        (await site(new Request(`${ORIGIN}${localizePath(path, locale)}`))).text(),
      ),
    );
    texts.forEach((text, index) => expect(text).toContain(says[locale][index]));
    expect(/Live on MyTuums|Disponible sur MyTuums/.test(texts.join())).toBe(isLive);
    expect(/only source in use|seule source en service/.test(texts.join())).toBe(isLive);
    expect(/nothing to unlink today|rien à délier/.test(texts.join())).toBe(!isLive);
  });
});

it("serves nothing when it does not know whether Steam linking is live", async () => {
  const unsure = createHandler({ ...PRODUCTION, STEAM_LINKING_STATUS: "" });
  expect((await unsure(new Request(`${ORIGIN}/`))).status).toBe(500);
});

it.each(pages.filter(({ url }) => url !== "/"))(
  "$url/ moves to the address without the slash",
  async ({ url }) => {
    const response = await get(`${url}/?ref=x`);
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe(`${url}?ref=x`);
  },
);

it("says a sample is a sample, with parseable structured data", async () => {
  const english = await (await get(PATHS.sampleLol)).text();
  expect(english).toContain("It describes no real player");
  expect(await (await get(`/fr${PATHS.sampleTft}`)).text()).toContain("Elle ne décrit aucun vrai");
  const [, json = ""] = /<script type="application\/ld\+json">(.*?)<\/script>/.exec(english) ?? [];
  expect(JSON.parse(json)).toMatchObject({ "@type": "ProfilePage" });
});

it("answers every profile address with one 404 that reveals nothing", async () => {
  for (const prefix of ["", "/fr"]) {
    const bodies = new Set<string>();
    for (const path of [
      "/lol/euw/elcabrii-euw",
      "/tft/kr/Hide%20on%20bush-KR1",
      "/lol/euw/%3Cscript%3E-x",
      "/p/abcdefghijklmnop",
      // A redirect here would tell these apart from the rest.
      "/lol/euw/elcabrii-euw/",
      "/tft/euw/elcabrii-euw/",
      "/p/abcdefghijklmnop/",
      "/no-such-page/",
      "/no-such-page",
    ]) {
      const response = await get(`${prefix}${path}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      bodies.add(await response.text());
    }
    expect(bodies.size).toBe(1);
  }
});

it("refuses any other host and any method that writes", async () => {
  for (const url of [
    "https://preview-stats.mytuums.com/",
    "https://mytuums-gaming-production-stats.workers.dev/",
    "http://stats.mytuums.com/",
  ])
    expect((await handle(new Request(url))).status).toBe(404);
  const post = await get("/", { method: "POST", body: "x" });
  expect(post.status).toBe(405);
  expect(post.headers.get("allow")).toBe("GET, HEAD");
});

it("puts the security headers on every kind of answer and never sets a cookie", async () => {
  const broken = createHandler({
    ...PRODUCTION,
    ASSETS: { fetch: () => Promise.reject(new Error("synthetic secret")) },
  });
  const failure = await broken(new Request(`${ORIGIN}/icon.svg`));
  expect(failure.status).toBe(500);
  expect(await failure.clone().text()).not.toContain("synthetic");
  const head = await get("/", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.clone().text()).toBe("");

  for (const response of [
    failure,
    head,
    await get("/"),
    await get("/lol/euw/a-b"),
    await get("/icon.svg"),
    await get("/live"),
    await get("/", { method: "DELETE" }),
    await handle(new Request("https://other.example/")),
  ]) {
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("strict-transport-security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; base-uri 'none'; object-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
    );
  }
});

it("caches hashed assets for good and serves the social image", async () => {
  const page = await (await get("/")).text();
  const assets = page.match(/\/assets\/[^"]+/g) ?? [];
  expect(assets).toHaveLength(2);
  for (const path of assets) {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    // The theme script loads as a classic script; the font must not be inlined.
    expect(await response.text()).not.toMatch(/\bimport\b|\bexport\b|url\(["']?data:/);
  }
  expect((await get("/og.png")).status).toBe(200);
  expect((await get("/assets/missing.js")).status).toBe(404);
  expect((await get("/manifest.json")).status).toBe(404);
});

it("lets crawlers reach the pages they must see as noindex", async () => {
  expect(await (await get("/robots.txt")).text()).toBe("User-agent: *\nAllow: /\n");
});

it("reports the health of gaming-api, and its own", async () => {
  const live = await get("/live");
  expect(live.headers.get("cache-control")).toBe("private, no-store");
  expect(await live.json()).toEqual({ status: "ok" });

  const health = async (change: Partial<typeof PRODUCTION>) =>
    (await createHandler({ ...PRODUCTION, ...change })(new Request(`${ORIGIN}/health`))).status;
  expect(
    await health({
      GAMING_PUBLIC: { health: () => Promise.resolve({ ok: true, data: { status: "ok" } }) },
    }),
  ).toBe(200);
  expect(
    await health({
      GAMING_PUBLIC: {
        health: () => Promise.resolve({ ok: false, error: { code: "UNAVAILABLE" } }),
      },
    }),
  ).toBe(503);
  expect(
    await health({ GAMING_PUBLIC: { health: () => Promise.reject(new Error("synthetic")) } }),
  ).toBe(503);
  // A hosted Worker without its binding is broken; one running alone is not.
  expect(await health({})).toBe(503);
  expect(await health({ ENVIRONMENT: "test" })).toBe(200);
});

it("asks gaming-api for its health once in five seconds, but always after a failure", async () => {
  let isUp = false;
  let calls = 0;
  const cached = createHandler({
    ...PRODUCTION,
    GAMING_PUBLIC: {
      health: () => {
        calls += 1;
        return Promise.resolve(
          isUp
            ? { ok: true, data: { status: "ok" } }
            : { ok: false, error: { code: "UNAVAILABLE" } },
        );
      },
    },
  });
  const health = async () => (await cached(new Request(`${ORIGIN}/health`))).status;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    expect([await health(), await health(), calls]).toEqual([503, 503, 2]);
    isUp = true;
    expect([await health(), await health(), calls]).toEqual([200, 200, 3]);
    isUp = false;
    vi.advanceTimersByTime(5000);
    expect([await health(), calls]).toEqual([503, 4]);
  } finally {
    vi.useRealTimers();
  }
});
