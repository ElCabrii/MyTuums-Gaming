import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { localizePath, parseRiotIdSlug } from "@mytuums-gaming/contract";
import { html } from "hono/html";
import { describe, expect, it, vi } from "vitest";
import { createHandler } from "../src/handler.js";
import { RankChart } from "../src/components/rank-chart.js";
import { SAMPLES } from "../src/sample-data.js";
import { PATHS, RIOT_DISCLAIMER, SITE_NAME } from "../src/site.js";
import { filledButtons, joinedWords, PRODUCTION } from "./support.js";

const ORIGIN = PRODUCTION.STATS_ORIGIN;
const handle = createHandler(PRODUCTION);
const get = (path: string, init?: RequestInit) => handle(new Request(`${ORIGIN}${path}`, init));
const SAMPLE_PATHS: string[] = [PATHS.sampleLol, PATHS.sampleTft];
const pages = Object.values(PATHS).flatMap((path) =>
  (["en", "fr"] as const).map((locale) => ({ path, locale, url: localizePath(path, locale) })),
);
/** JSX escapes the apostrophes of Riot's notice. */
const readable = async (response: Response) =>
  (await response.text()).replaceAll("&#39;", "'").replaceAll("&quot;", '"');
const structuredData = (page: string) =>
  /<script type="application\/ld\+json">(.*?)<\/script>/.exec(page)?.[1];
/** The language links of a page's <head>, or of one sitemap entry. */
const alternates = (markup: string) =>
  [...markup.matchAll(/hreflang="([^"]+)" href="([^"]+)"/g)].map(([, lang, href]) => [lang, href]);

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
        /(?:\ssrc|<link rel="(?:icon|preload|stylesheet|apple-touch-icon)"[^>]*? href)="([^"]+)"/g,
      ),
    ];
    expect(loaded.length).toBeGreaterThan(4);
    for (const [, target] of loaded) expect(target).toMatch(/^\/[^/]/);
  });

  it("is indexed unless it is a sample", async () => {
    const response = await get(url);
    const isSample = SAMPLE_PATHS.includes(path);
    expect(response.headers.get("x-robots-tag")).toBe(isSample ? "noindex, nofollow" : null);
    expect(await response.text()).toContain(
      `<meta name="robots" content="${isSample ? "noindex, nofollow" : "index, follow"}"/>`,
    );
  });
});

// messages.test.ts reads the messages; this reads what the code puts around them.
it.each(pages.filter(({ locale }) => locale === "fr"))(
  "$url has no English colon in its French",
  async ({ url }) => {
    expect(await (await get(url)).text()).not.toMatch(/[\p{L}\d]: | [:;?!]/u);
  },
);

it("keeps languages apart when both are rendered at once", async () => {
  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, index) => get(index % 2 ? "/fr" : "/")),
  );
  const rendered = await Promise.all(responses.map((response) => response.text()));
  rendered.forEach((page, index) => {
    expect(page.includes("Vos comptes de jeu")).toBe(index % 2 === 1);
    expect(page.includes("Your gaming accounts")).toBe(index % 2 === 0);
  });
});

// Riot reviews this site, so it may not say Steam linking is open before it is.
describe.each([
  {
    status: "coming-soon",
    says: {
      en: [
        "Steam accounts cannot be linked yet",
        "nothing to unlink today",
        "No gaming account can be linked yet",
        "None can be linked yet",
      ],
      fr: [
        "Les comptes Steam ne peuvent pas encore être liés",
        "rien à délier aujourd’hui",
        "Aucun compte de jeu ne peut encore",
        "Aucun ne peut encore l’être",
      ],
    },
  },
  {
    status: "live",
    says: {
      en: [
        "Show your Steam library",
        "choose Unlink",
        "Steam is the only source in use",
        "Today that is Steam only",
      ],
      fr: [
        "Afficher votre bibliothèque Steam",
        "choisissez Délier",
        "Steam est la seule source en service",
        "il s’agit uniquement de Steam",
      ],
    },
  },
])("while Steam linking is $status", ({ status, says }) => {
  const site = createHandler({ ...PRODUCTION, STEAM_LINKING_STATUS: status });
  const isLive = status === "live";

  it.each(["en", "fr"] as const)("the %s pages say so, and never the opposite", async (locale) => {
    const texts = await Promise.all(
      [PATHS.home, PATHS.optOut, PATHS.privacy, PATHS.terms].map(async (path) =>
        (await site(new Request(`${ORIGIN}${localizePath(path, locale)}`))).text(),
      ),
    );
    texts.forEach((text, index) => expect(text).toContain(says[locale][index]));
    expect(/Show your Steam library|Afficher votre bibliothèque Steam/.test(texts.join())).toBe(
      isLive,
    );
    // Nor does a page send anyone to settings that do not exist yet.
    expect(texts.join().includes("/settings/account")).toBe(isLive);
    expect(/only source in use|seule source en service/.test(texts.join())).toBe(isLive);
    expect(/nothing to unlink today|rien à délier/.test(texts.join())).toBe(!isLive);
    expect(/How to unlink|Comment délier/.test(texts.join())).toBe(isLive);
  });
});

it.each([
  { STEAM_LINKING_STATUS: "" },
  { RIOT_LINKING_STATUS: "" },
  { FACEIT_LINKING_STATUS: "" },
  // No text of the site says this.
  { STEAM_LINKING_STATUS: "coming-soon", RIOT_LINKING_STATUS: "live" },
  { STEAM_LINKING_STATUS: "coming-soon", FACEIT_LINKING_STATUS: "live" },
])("serves nothing when it cannot say what is live: %o", async (change) => {
  const unsure = createHandler({ ...PRODUCTION, ...change });
  expect((await unsure(new Request(`${ORIGIN}/`))).status).toBe(500);
});

it.each([
  {
    locale: "en",
    waits: /if Riot Games approves|not approved|cannot be linked yet|Steam only|only source/,
  },
  { locale: "fr", waits: /si Riot Games donne|pas encore|uniquement de Steam|seule source/ },
] as const)("once Riot linking is live, no page in $locale says that it waits", async (run) => {
  const texts = async (RIOT_LINKING_STATUS: string) => {
    const change = { STEAM_LINKING_STATUS: "live", RIOT_LINKING_STATUS };
    const site = createHandler({ ...PRODUCTION, ...change });
    const answers = pages
      .filter(({ locale }) => locale === run.locale)
      .map(async ({ url }) => (await site(new Request(`${ORIGIN}${url}`))).text());
    return Promise.all(answers);
  };
  for (const text of await texts("coming-soon")) expect(text).toMatch(run.waits);
  for (const text of await texts("live")) expect(text).not.toMatch(run.waits);
});

// Closing FACEIT keeps what is stored, so the Article 14 notice describes it whatever its flag.
it.each([
  { riot: "coming-soon", faceit: "coming-soon" },
  { riot: "coming-soon", faceit: "live" },
  { riot: "live", faceit: "coming-soon" },
  { riot: "live", faceit: "live" },
])("says who is open while Riot is $riot and FACEIT is $faceit", async ({ riot, faceit }) => {
  const open = createHandler({
    ...PRODUCTION,
    STEAM_LINKING_STATUS: "live",
    RIOT_LINKING_STATUS: riot,
    FACEIT_LINKING_STATUS: faceit,
  });
  const read = async (path: string) => readable(await open(new Request(`${ORIGIN}${path}`)));
  const isFaceit = faceit === "live";
  for (const { url, path } of pages)
    expect((await read(url)).includes("FACEIT"), url).toBe(isFaceit || path === PATHS.privacy);
  for (const path of [PATHS.home, PATHS.privacy, PATHS.terms]) {
    const waits = /if Riot Games approves|until Riot approves/.test(await read(path));
    expect(waits, path).toBe(riot !== "live");
    const attend = /si Riot Games donne|tant que Riot n’a pas/.test(
      await read(localizePath(path, "fr")),
    );
    expect(attend, path).toBe(riot !== "live");
  }
  for (const [url, said] of [
    [
      PATHS.privacy,
      ["London, United Kingdom", "adequately", "13 months of matches", "do not ask FACEIT"],
    ],
    [
      "/fr/legal/privacy",
      ["Londres, Royaume-Uni", "adéquat", "13 mois de parties", "ne demandons à FACEIT"],
    ],
  ] as const) {
    const notice = await read(url);
    expect(notice).toContain("https://www.faceit.com/en/privacy");
    for (const words of said) expect(notice).toContain(words);
    expect(/FACEIT linking is closed|comptes FACEIT est fermée/.test(notice)).toBe(!isFaceit);
  }
  if (isFaceit) expect(await read(PATHS.home)).toContain("Show your FACEIT level and matches");
});

it.each(pages.filter(({ url }) => url !== "/"))(
  "$url/ moves to the address without the slash",
  async ({ url }) => {
    const response = await get(`${url}/?ref=x`);
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe(`${url}?ref=x`);
  },
);

it("says a sample is a sample, of a player who cannot exist", async () => {
  const english = await (await get(PATHS.sampleLol)).text();
  expect(english).toContain("It describes no real player");
  expect(await (await get(`/fr${PATHS.sampleTft}`)).text()).toContain(
    "ne décrit aucun vrai joueur",
  );
  for (const { gameName, tagLine } of Object.values(SAMPLES)) {
    expect(english).toContain(`${gameName} #${tagLine}`);
    const slug = `${gameName}-${tagLine}`;
    expect(parseRiotIdSlug(slug)).toBeNull();
    for (const path of SAMPLE_PATHS) expect(path.endsWith(`/${slug.toLowerCase()}`)).toBe(true);
  }
  // Structured data would tell search engines that this person exists.
  expect(structuredData(english)).toBeUndefined();
});

it("lists five matches, and all of them at the address that Show more leads to", async () => {
  for (const path of SAMPLE_PATHS) {
    const short = await (await get(path)).text();
    const link = /<a href="(\?[^"#]+)#more" data-show-more/.exec(short)?.[1];
    expect(short.match(/<li [^>]*data-more="" hidden=""/g)).toHaveLength(5);
    const long = await (await get(`${path}${link}`)).text();
    expect(long).toContain('id="more"');
    expect(long).toContain(`href="/fr${path}${link}"`);
    expect(long).not.toMatch(/hidden=""|data-show-more/);
  }
});

it("draws a rank chart with straight lines and square marks, even for a single week", async () => {
  const { history } = SAMPLES.lol;
  const draw = async (weeks: typeof history, isImage: boolean) =>
    (await html`${RankChart({ history: weeks, locale: "en", isImage })}`).toString();
  for (const weeks of [history, history.slice(-1)]) {
    const image = await draw(weeks, true);
    expect(image).not.toMatch(/<(path|polyline|circle|linearGradient)|tabindex/);
    expect(image.match(/<rect x="[\d.]+%"/g)).toHaveLength(weeks.length);
    expect(image.match(/stroke-width="2"/g) ?? []).toHaveLength(weeks.length - 1);
    expect(image).toContain("to Emerald II, 64 LP on 21 Dec 2026");
    const chart = await draw(weeks, false);
    expect(chart.match(/tabindex="0"/g)).toHaveLength(weeks.length);
    expect(chart).toContain('aria-label="21 Dec 2026: Emerald II, 64 LP"');
  }
});

it.each(pages)(
  "$url joins no words with a separator, and has one filled button at most",
  async ({ url }) => {
    const page = await (await get(url)).text();
    expect(joinedWords(page)).toEqual([]);
    expect(filledButtons(page)).toBeLessThanOrEqual(1);
  },
);

it("gives search engines the name of the site, from the home page in either language", async () => {
  for (const url of ["/", "/fr"])
    expect(JSON.parse(structuredData(await (await get(url)).text()) ?? "")).toMatchObject({
      "@type": "WebSite",
      name: SITE_NAME,
      url: `${ORIGIN}/`,
      publisher: { "@type": "Organization", name: "MyTuums" },
    });
});

it("answers every profile address with one 404 that reveals nothing", async () => {
  for (const prefix of ["", "/fr"]) {
    const bodies = new Set<string>();
    for (const path of [
      "/lol/euw/example-euw",
      "/tft/kr/Example%20Player-KR1",
      "/lol/euw/%3Cscript%3E-x",
      "/cs2/mock_player",
      "/cs2/mock_player/match/1-room",
      "/p/abcdefghijklmnop",
      // A redirect here would tell these apart from the rest.
      "/lol/euw/example-euw/",
      "/tft/euw/example-euw/",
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
  expect(assets.map((path) => path.split(".").at(-1)).sort()).toEqual(["css", "js", "woff2"]);
  for (const path of assets) {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    // The script loads as a classic script; the font must not be inlined.
    if (!path.endsWith(".woff2"))
      expect(await response.text()).not.toMatch(/\bimport\b|\bexport\b|url\(["']?data:/);
  }
  expect((await get("/og.png")).status).toBe(200);
  expect((await get("/assets/missing.js")).status).toBe(404);
  expect((await get("/manifest.json")).status).toBe(404);
});

it("names Riot's games in text, because Riot does not allow its logos", async () => {
  for (const path of [PATHS.home, ...SAMPLE_PATHS]) {
    const page = await (await get(path)).text();
    for (const name of ["League of Legends", "Teamfight Tactics"])
      expect(page, path).toMatch(new RegExp(`<(span|a)[^>]*>${name}</`));
  }
});

it("hosts the logo for Riot's sign-in as a PNG of 60 by 60", async () => {
  // Cloudflare's asset binding names the type of a file; the one in support.ts does not.
  const ASSETS: typeof PRODUCTION.ASSETS = {
    async fetch(input) {
      const file = await PRODUCTION.ASSETS.fetch(input);
      return new Response(file.body, {
        status: file.status,
        headers: { "content-type": "image/png" },
      });
    },
  };
  const site = createHandler({ ...PRODUCTION, ASSETS });
  const response = await site(new Request(`${ORIGIN}/mytuums-60.png`));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("cache-control")).toBe("public, max-age=86400");
  expect(response.headers.get("set-cookie")).toBeNull();
  const png = new DataView(await response.arrayBuffer());
  // The eight bytes that open every PNG, then its width and height.
  expect([png.getUint32(0), png.getUint32(4)]).toEqual([0x89504e47, 0x0d0a1a0a]);
  expect([png.getUint32(16), png.getUint32(20)]).toEqual([60, 60]);
});

it("gives every file the same headers when Cloudflare serves it without the Worker", async () => {
  const dist = join(import.meta.dirname, "../dist");
  const read = async (name: string) =>
    (await readFile(join(dist, name), "utf8")).split("\n").filter((line) => !/^#|^$/.test(line));
  // As Cloudflare reads them: every rule that matches counts, and repeated values are joined.
  const rules: { pattern: string; headers: [string, string][] }[] = [];
  for (const line of await read("_headers")) {
    const [name = "", ...value] = line.trim().split(": ");
    if (line.startsWith(" ")) rules.at(-1)?.headers.push([name, value.join(": ")]);
    else rules.push({ pattern: line, headers: [] });
  }
  const hidden = [".assetsignore", "_headers", ...(await read(".assetsignore"))];
  // The names of folders come too, and have no extension.
  for (const file of (await readdir(dist, { recursive: true })).filter((it) => it.includes("."))) {
    const path = `/${file}`;
    const fromWorker = await get(path);
    if (hidden.includes(file)) {
      expect(fromWorker.status, path).toBe(404);
      continue;
    }
    expect(fromWorker.status, path).toBe(200);
    fromWorker.headers.delete("x-request-id");
    const fromRules = new Headers();
    for (const { pattern, headers } of rules)
      if (pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern)
        for (const [name, value] of headers) fromRules.append(name, value);
    expect(Object.fromEntries(fromRules), path).toEqual(Object.fromEntries(fromWorker.headers));
  }
});

it("lists in its sitemap every page to index, in both languages, and never a sample", async () => {
  // Nothing is blocked: a crawler must open a sample to read its "noindex".
  expect(await (await get("/robots.txt")).text()).toBe(
    `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`,
  );
  const response = await get("/sitemap.xml");
  expect(response.headers.get("content-type")).toBe("application/xml; charset=utf-8");
  const entries = [...(await response.text()).matchAll(/<url><loc>(.*?)<\/loc>(.*?)<\/url>/g)].map(
    ([, url = "", links = ""]) => ({ url, links }),
  );
  const indexed = pages.filter(({ path }) => !SAMPLE_PATHS.includes(path));
  expect(entries.map(({ url }) => url).sort()).toEqual(
    indexed.map(({ url }) => new URL(url, ORIGIN).href).sort(),
  );
  for (const { url, links } of entries) {
    const page = await (await handle(new Request(url))).text();
    expect(alternates(links)).toHaveLength(3);
    expect(alternates(links)).toEqual(alternates(page));
  }
});

it("answers /riot.txt with exactly the text Riot gave, and only while there is one", async () => {
  const ask = (RIOT_VERIFY_TOKEN?: string) =>
    createHandler({ ...PRODUCTION, RIOT_VERIFY_TOKEN })(new Request(`${ORIGIN}/riot.txt`));
  const proof = await ask("synthetic-riot-token");
  expect(proof.status).toBe(200);
  expect(await proof.text()).toBe("synthetic-riot-token");
  expect(proof.headers.get("content-type")).toMatch(/^text\/plain; charset=utf-8$/i);
  expect(proof.headers.get("cache-control")).toBe("public, max-age=300");
  for (const response of [await ask(""), await ask()]) {
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});

const DEPLOYED = { id: "synthetic-id", tag: "synthetic-tag", timestamp: "2026-12-24T00:00:00Z" };

it("says which version answers, by its tag, or by its id when it has none", async () => {
  const live = async (CF_VERSION_METADATA?: WorkerVersionMetadata) => {
    const site = createHandler({ ...PRODUCTION, CF_VERSION_METADATA });
    const response = await site(new Request(`${ORIGIN}/live`));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return response.json();
  };
  expect(await live(DEPLOYED)).toEqual({ status: "ok", version: "synthetic-tag" });
  expect(await live({ ...DEPLOYED, tag: "" })).toEqual({ status: "ok", version: "synthetic-id" });
  expect(await live()).toEqual({ status: "ok", version: "local" });
});

it("gives a security contact that expires within a year of the last deploy", async () => {
  const site = createHandler({ ...PRODUCTION, CF_VERSION_METADATA: DEPLOYED });
  const response = await site(new Request(`${ORIGIN}/.well-known/security.txt`));
  expect(response.headers.get("content-type")).toMatch(/^text\/plain; ?charset=utf-8$/i);
  const text = await response.text();
  expect(text).toMatch(/^Contact: mailto:\S+@mytuums\.com$/m);
  const expires = Date.parse(/^Expires: (.+)$/m.exec(text)?.[1] ?? "");
  const days = (expires - Date.parse(DEPLOYED.timestamp)) / 86_400_000;
  expect(days).toBeGreaterThan(300);
  expect(days).toBeLessThan(365);
});

it("reports the health of gaming-api", async () => {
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
