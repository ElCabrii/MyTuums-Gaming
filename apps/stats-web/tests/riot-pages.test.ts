import type { Locale, ProfilePageDto, RankPointDto } from "@mytuums-gaming/contract";
import { html } from "hono/html";
import { describe, expect, it } from "vitest";
import { RankChart, weeklyHistory } from "../src/components/rank-chart.js";
import { mergeNames } from "../scripts/sync-ddragon.ts";
import { formatName, formatQueue, formatTier } from "../src/format.js";
import { MatchPage } from "../src/pages/match.js";
import { OptOutConfirmPage, OptOutResultPage } from "../src/pages/opt-out-callback.js";
import { OptOutPage } from "../src/pages/opt-out.js";
import { ProfilePage } from "../src/pages/profile.js";
import { RIOT_DISCLAIMER } from "../src/site.js";
import {
  lolMatch,
  lolProfile,
  matchPage,
  NOW,
  PLAYER,
  rank,
  tftMatch,
  tftProfile,
} from "./riot-fixtures.js";
import { filledButtons, joinedWords, PRODUCTION } from "./support.js";

const LOCALES = ["en", "fr"] as const;
const context = (locale: Locale, isRiotLive = true) =>
  ({
    locale,
    origin: PRODUCTION.STATS_ORIGIN,
    environment: "production",
    isSteamLive: true,
    isRiotLive,
  }) as const;
const draw = async (page: Parameters<typeof html>[1]) =>
  (await html`${page}`).toString().replaceAll("&#39;", "'").replaceAll("&quot;", '"');

const profile = (data: ProfilePageDto, locale: Locale = "en", cursor?: string) =>
  draw(ProfilePage({ ...context(locale), profile: data, cursor, now: NOW }));
const match = (data: Parameters<typeof matchPage>[0], locale: Locale = "en") =>
  draw(MatchPage({ ...context(locale), page: matchPage(data) }));
const confirmation = (locale: Locale) =>
  draw(OptOutConfirmPage({ ...context(locale), code: 'c"><b>', state: "s".repeat(32) }));
const result = (status: Parameters<typeof OptOutResultPage>[0]["status"], locale: Locale = "en") =>
  draw(OptOutResultPage({ ...context(locale), status }));
/** Without the header and the footer. */
const body = (page: string) => /<main.*<\/main>/s.exec(page)?.[0] ?? "";
/** What it says, with one space between two elements. */
const said = (page: string) =>
  body(page)
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/[ \n]+/g, " ");
const SLUG = encodeURIComponent(`${PLAYER.gameName}-${PLAYER.tagLine}`);

it.each(LOCALES)("keeps the rules of every page of the site, in %s", async (locale) => {
  const syncing = { status: "running", lastSyncedAt: null, nextRefreshAt: null } as const;
  const pages = await Promise.all([
    profile(lolProfile(), locale),
    profile(tftProfile({ ranks: [], recentMatches: [] }), locale),
    profile(lolProfile({ sync: syncing }), locale),
    match(lolMatch({ result: "remake" }), locale),
    match(tftMatch(), locale),
    confirmation(locale),
    result("done", locale),
    result("expired", locale),
    result("invalid", locale),
    result("unavailable", locale),
    draw(OptOutPage(context(locale))),
  ]);
  for (const page of pages) {
    expect(page).toContain(`<html lang="${locale}">`);
    expect(page).toContain(RIOT_DISCLAIMER);
    expect(joinedWords(page)).toEqual([]);
    expect(filledButtons(page)).toBeLessThanOrEqual(1);
    // The CSP refuses what is inline, and `form-action 'self'` a form to another site.
    expect(page).not.toMatch(/\sstyle=|<style|\son[a-z]+="|<script>/i);
    for (const [, action] of page.matchAll(/<form[^>]*action="([^"]*)"/g))
      expect(action).toMatch(/^\/[^/]/);
    if (locale === "fr") expect(said(page)).not.toMatch(/[\p{L}\d]: | [:;?!]/u);
  }
});

describe("a profile", () => {
  it("shows the ranks as Riot does, and the main queue first", async () => {
    const lol = said(await profile(lolProfile()));
    expect(lol).toMatch(/Ranked Solo\/Duo 54% win rate Grandmaster 642 LP/);
    expect(lol).toContain("Ranked Flex Gold II 45 LP");
    expect(said(await profile(tftProfile(), "fr"))).toMatch(
      /Classée 1 première place Challenger 1243 LP/,
    );
  });

  it("says Unranked only once an update has found no rank", async () => {
    const none = { ranks: [], rankHistory: [], recentMatches: [] };
    const unranked = await profile(lolProfile(none));
    expect(said(unranked)).toContain("Ranked Solo/Duo Unranked");
    expect(unranked).toContain("No recent matches.");
    expect(unranked).not.toContain("<figure");
    const sync = { status: "queued", lastSyncedAt: null, nextRefreshAt: null } as const;
    const first = said(await profile(lolProfile({ ...none, sync })));
    expect(first).toContain("will appear here after the first update");
    expect(first).not.toMatch(/Unranked|No recent matches/);
  });

  it("isolates the Riot ID, and escapes it", async () => {
    const page = await profile(lolProfile({ gameName: "<b>x</b>" }));
    expect(page).toContain("<bdi>&lt;b&gt;x&lt;/b&gt;</bdi>");
    expect(page).toContain(`#<bdi>${PLAYER.tagLine}</bdi>`);
    expect(page).not.toContain("<b>");
  });

  it.each([
    ["en", "/lol/euw/", "24 Dec 2026", "27 Dec 2025"],
    ["fr", "/fr/lol/euw/", "24 déc. 2026", "27 déc. 2025"],
  ] as const)(
    "links each match in %s, with a date that stays true",
    async (locale, ...expected) => {
      const [path, recent, old] = expected;
      const page = await profile(lolProfile(), locale);
      const rows = [...body(page).matchAll(/<li><a href="([^"]+)"/g)].map(([, href]) => href);
      expect(rows).toEqual([1, 2, 3, 4, 5].map((n) => `${path}${SLUG}/match/EUW1_100000000${n}`));
      expect(page).toContain(`>${recent}</time>`);
      expect(page).toContain(`>${old}</time>`);
      // Those words belong to the samples.
      expect(page).not.toMatch(/Sample|exemple/);
    },
  );

  // It said "1 deaths".
  it.each([
    ["en", [0, 1, 2], "0 kills, 1 death, 2 assists"],
    ["en", [1, 2, 0], "1 kill, 2 deaths, 0 assists"],
    ["en", [2, 0, 1], "2 kills, 0 deaths, 1 assist"],
    ["fr", [0, 1, 2], "0 élimination, 1 mort, 2 assistances"],
    ["fr", [1, 2, 0], "1 élimination, 2 morts, 0 assistance"],
    ["fr", [2, 0, 1], "2 éliminations, 0 mort, 1 assistance"],
  ] as const)("reads a score out in %s, %j as words", async (locale, score, label) => {
    const [kills, deaths, assists] = score;
    const recentMatches = [lolMatch({ stats: { kills, deaths, assists, cs: 0 } })];
    const page = await profile(lolProfile({ recentMatches }), locale);
    expect(page).toContain(`aria-label="${label}"`);
  });

  it("walks through the older matches by address", async () => {
    const first = await profile(lolProfile());
    expect(first).toContain('href="?cursor=b2xkZXI"');
    expect(first).not.toContain("Latest matches");
    const last = await profile(lolProfile({ nextCursor: null }), "fr", "b2xkZXI");
    expect(last).not.toContain("Parties plus anciennes");
    expect(last).toContain("Dernières parties");
    // The other language opens the same matches.
    expect(last).toContain(`href="/lol/euw/${SLUG}?cursor=b2xkZXI"`);
  });

  it("can be refreshed with a form, unless an update runs or the last one is too recent", async () => {
    const refresh = async (sync: Partial<ProfilePageDto["sync"]>) => {
      const page = await profile(lolProfile({ sync: { ...lolProfile().sync, ...sync } }));
      return {
        page,
        form: /<form method="post" action="\/lol\/euw\/.*?<\/form>/.exec(page)?.[0] ?? "",
      };
    };
    const open = await refresh({ nextRefreshAt: "2026-12-26T14:29:00.000Z" });
    expect(open.form).toContain('type="submit"');
    expect(open.form).toContain("Updated on 26 Dec 2026, 12:00 UTC.");
    expect(open.page).not.toContain('id="tip-sync"');
    const waiting = await refresh({ nextRefreshAt: "2026-12-26T14:35:00.000Z" });
    expect(waiting.form).toContain('type="button" aria-disabled="true"');
    expect(waiting.form).toContain("You can refresh again from 26 Dec 2026, 14:35 UTC.");
    const running = await refresh({ status: "running" });
    expect(running.form).toContain('type="button" aria-disabled="true"');
    expect(running.form).toContain("Updating");
    const failed = await refresh({ status: "failed" });
    expect(failed.form).toContain('type="submit"');
    expect(said(failed.page)).toContain("Update failed");
  });
});

describe("a match", () => {
  it("shows the player's own side of a League match", async () => {
    const page = await match(lolMatch());
    expect(said(page)).toContain("24 Dec 2026, 20:15 UTC 30 mins Patch 26.24");
    expect(said(page)).toContain("Result Win Champion Aurelion Sol");
    expect(said(page)).toContain("11 / 4 / 18");
    expect(page).toContain(`href="/lol/euw/${SLUG}"`);
    expect(page).not.toContain("Remake");
  });

  it("says a remake is one, and neither a win nor a loss", async () => {
    const page = said(await match(lolMatch({ result: "remake" })));
    expect(page).toContain("Remake");
    expect(page).not.toMatch(/\b(Win|Loss)\b/);
  });

  it("shows a TFT placement and the active traits alone, highest first", async () => {
    const page = said(await match(tftMatch({ queue: "1160" }), "fr"));
    expect(page).toContain("Double Up");
    expect(page).toContain("Place #1");
    expect(page).toContain("Heavy Hitter Palier 3 Sorcerer Palier 2 Bruiser Palier 1");
    // A trait of tier 0 was on the board without taking effect.
    expect(page).not.toMatch(/Sniper|Palier 0/);
    expect(said(await profile(tftProfile()))).not.toContain("Sniper");
  });

  // Nobody else agreed to be shown. The contract carries no other player; the page adds none back.
  it("never shows another player, whatever the answer holds", async () => {
    const other = {
      gameName: "Stranger",
      tagLine: "OTHER",
      puuid: "synthetic-puuid",
      unitId: "Zed",
    };
    const card = { ...lolMatch(), participants: [other] };
    const unparsed = { ...PLAYER, game: "lol", match: card, participants: [other] } as const;
    for (const page of [
      await match(card),
      await draw(MatchPage({ ...context("en"), page: unparsed })),
      await profile(lolProfile({ recentMatches: [card] })),
    ])
      expect(page).not.toMatch(/Stranger|OTHER|synthetic-puuid|Zed/);
  });
});

describe("an opt-out", () => {
  it.each([
    ["en", "/opt-out/start", "Riot accounts cannot be linked yet"],
    ["fr", "/fr/opt-out/start", "Les comptes Riot ne peuvent pas encore"],
  ] as const)("offers Riot's sign-in in %s only once it works", async (locale, start, notYet) => {
    const closed = await draw(OptOutPage(context(locale, false)));
    expect(closed).toContain(notYet);
    expect(closed).not.toContain(start);
    const open = await draw(OptOutPage(context(locale)));
    expect(open).not.toContain(notYet);
    // A link: the CSP stops a form that is redirected to Riot.
    expect(open).toContain(`<a href="${start}"`);
    expect(open).not.toContain("<form");
  });

  it.each([
    ["en", "/opt-out/callback"],
    ["fr", "/fr/opt-out/callback"],
  ] as const)("asks before it removes anything, in %s", async (locale, action) => {
    const page = await confirmation(locale);
    expect(page.match(/<form/g)).toHaveLength(1);
    expect(page).toContain(`<form method="post" action="${action}"`);
    expect(page).toContain(`<input type="hidden" name="state" value="${"s".repeat(32)}"/>`);
    // Escaped, and in the form alone: no link of the page repeats Riot's code.
    expect(page.match(/c"&gt;&lt;b&gt;/g)).toHaveLength(1);
    expect(page).not.toContain('rel="canonical"');
    expect(page).toContain('content="noindex, nofollow"');
  });

  it("answers a failure with a way to try again, and the end with none", async () => {
    for (const status of ["expired", "invalid", "unavailable"] as const)
      expect(body(await result(status, "fr"))).toContain('href="/fr/opt-out"');
    const done = body(await result("done"));
    expect(done).not.toMatch(/<a |<form/);
    // The same for an account that was never here: it may claim no removal.
    expect(said(done)).not.toMatch(/removed|deleted|unlinked/i);
  });
});

describe("Riot's own words", () => {
  it("names every tier, and no division from Master up", () => {
    expect(formatTier("DIAMOND", "I", "fr")).toBe("Diamant I");
    expect(formatTier("IRON", "IV", "fr")).toBe("Fer IV");
    for (const [tier, name] of [
      ["MASTER", "Maître"],
      ["GRANDMASTER", "Grand maître"],
      ["CHALLENGER", "Challenger"],
      ["UNRANKED", "Non classé"],
    ] as const)
      expect(formatTier(tier, "I", "fr")).toBe(name);
  });

  it("names a queue by its word or its number, and an unknown one too", () => {
    for (const queue of ["RANKED_FLEX_SR", "440"])
      expect(formatQueue(queue, "en")).toBe("Ranked Flex");
    for (const queue of ["1700", "1710", "1750"])
      for (const locale of LOCALES) expect(formatQueue(queue, locale)).toBe("Arena");
    expect(formatQueue("3140", "fr")).toBe("Autre mode");
  });

  it("names champions and traits as the game does, in both languages", () => {
    for (const [id, en, fr] of [
      // match-v5 writes it so, and Data Dragon does not.
      ["FiddleSticks", "Fiddlesticks", "Fiddlesticks"],
      ["MonkeyKing", "Wukong", "Wukong"],
      ["KSante", "K'Sante", "K'Santé"],
      ["MasterYi", "Master Yi", "Maître Yi"],
      ["DA_Mosher19", "Slayer", "Bourreau"],
      ["DA_Sona19_UniqueTrait", "Producer", "Productrice"],
      // Data Dragon has dropped these sets. Matches of them are kept for 13 months.
      ["DA_18_Brawler", "Brawler", "Bagarreur"],
      ["TFT17_DRX", "N.O.V.A.", "N.O.V.A."],
      ["TFT16_Explorer", "Ixtal", "Ixtal"],
    ] as const) {
      expect(formatName({ id, name: id }, "en")).toBe(en);
      expect(formatName({ id, name: id }, "fr")).toBe(fr);
    }
    expect(formatName({ id: "MonkeyKing", name: "孙悟空" }, "fr")).toBe("孙悟空");
  });

  it("makes a name from an ID that it does not know", () => {
    for (const [id, name] of [
      ["JarvanIV", "Jarvan IV"],
      ["Ahri", "Ahri"],
      ["TFT99_DragonGuard", "Dragon Guard"],
      ["DA_HeavyHitter99", "Heavy Hitter"],
      ["constructor", "constructor"],
    ] as const) {
      expect(formatName({ id, name: id }, "en")).toBe(name);
      expect(formatName({ id, name: id }, "fr")).toBe(name);
    }
  });

  it("keeps the names of a set that Data Dragon has dropped", () => {
    const known = { TFT16_Explorer: ["Ixtal"], DA_Mosher19: ["Old", "Vieux"], Zoe: ["Zoe", "Zoé"] };
    const en = new Map([
      ["DA_Mosher19", "Slayer"],
      ["Zoe", "Zoe"],
      ["Ahri", "Ahri"],
    ]);
    const fr = new Map([["DA_Mosher19", "Bourreau"]]);
    expect(mergeNames(known, en, fr)).toEqual({
      TFT16_Explorer: ["Ixtal"],
      DA_Mosher19: ["Slayer", "Bourreau"],
    });
  });
});

describe("the chart of a real history", () => {
  const DAY = Date.UTC(2026, 11, 26, 12);
  const point = (daysAgo: number, change: Partial<RankPointDto> = {}): RankPointDto => ({
    ...rank(),
    capturedAt: new Date(DAY - daysAgo * 86_400_000).toISOString(),
    ...change,
  });
  const chart = (history: Parameters<typeof RankChart>[0]["history"]) =>
    draw(RankChart({ history, locale: "en" }));

  it("keeps the last rank of each of the last twelve weeks, in one queue", () => {
    const daily = Array.from({ length: 400 }, (_, index) => point(399 - index));
    const weeks = weeklyHistory([point(0, { queue: "RANKED_FLEX_SR" }), ...daily], rank().queue);
    expect(weeks).toHaveLength(12);
    // 26 December is a Saturday, and a week ends on Sunday.
    expect(weeks.slice(-2)).toEqual([daily.at(-7), daily.at(-1)]);
    expect(weeklyHistory([], rank().queue)).toEqual([]);
  });

  it("draws Master and above on one ladder of points, inside the plot", async () => {
    const drawn = await chart([
      point(14, { tier: "DIAMOND", division: "I", leaguePoints: 80 }),
      point(7, { tier: "MASTER", leaguePoints: 50 }),
      point(0, { tier: "CHALLENGER", leaguePoints: 1243 }),
    ]);
    const heights = [...drawn.matchAll(/<rect x="[\d.]+%" y="([-\d.]+)" width="8"/g)].map(
      ([, y]) => Number(y) + 4,
    );
    expect(heights).toHaveLength(3);
    expect(heights).toEqual([...heights].sort((a, b) => b - a));
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...heights)).toBeLessThanOrEqual(200);
    expect(drawn).toContain("Challenger, 1243 LP");
    expect(drawn).toContain(">1200 LP</text>");
    // Fourteen rungs do not fit fourteen names.
    expect(drawn.match(/<text x="0"/g)).toHaveLength(7);
  });

  it("leaves a week without a rank empty, and a rank it does not know out", async () => {
    const drawn = await chart([point(21), point(7), point(0), point(0, { tier: "NEW" })]);
    const marks = [...drawn.matchAll(/<rect x="([\d.]+)%" y="[-\d.]+" width="8"/g)].map(([, x]) =>
      Math.round(Number(x)),
    );
    expect(marks).toEqual([3, 66, 97]);
  });
});
