import type { Cs2ProfilePageDto, Locale } from "@mytuums-gaming/contract";
import { html } from "hono/html";
import { describe, expect, it } from "vitest";
import { EloChart } from "../src/components/elo-chart.js";
import { formatMap } from "../src/format.js";
import { Cs2MatchPage, Cs2ProfilePage } from "../src/pages/cs2.js";
import { OptOutConfirmPage, OptOutResultPage } from "../src/pages/opt-out-callback.js";
import { OptOutPage } from "../src/pages/opt-out.js";
import type { PageContext } from "../src/site.js";
import { cs2Match, cs2MatchPage, cs2Profile, eloHistory, NICKNAME } from "./cs2-fixtures.js";
import { NOW } from "./riot-fixtures.js";
import { filledButtons, joinedWords, PRODUCTION } from "./support.js";

const LOCALES = ["en", "fr"] as const;
const context = (locale: Locale) =>
  ({
    locale,
    origin: PRODUCTION.STATS_ORIGIN,
    environment: "production",
    isSteamLive: true,
    isRiotLive: false,
    isFaceitLive: true,
  }) as const;
const draw = async (page: Parameters<typeof html>[1]) =>
  (await html`${page}`).toString().replaceAll("&#39;", "'").replaceAll("&quot;", '"');
const profile = (data: Cs2ProfilePageDto, locale: Locale = "en", cursor?: string) =>
  draw(Cs2ProfilePage({ ...context(locale), profile: data, cursor, now: NOW }));
const match = (data = cs2Match(), locale: Locale = "en") =>
  draw(Cs2MatchPage({ ...context(locale), page: cs2MatchPage(data) }));
/** What the page says, without its header and footer, and with one space between two elements. */
const said = (page: string) =>
  (/<main.*<\/main>/s.exec(page)?.[0] ?? "").replaceAll(/<[^>]+>/g, " ").replaceAll(/[ \n]+/g, " ");

it.each(LOCALES)("keeps the rules of every page of the site, in %s", async (locale) => {
  const syncing = { status: "queued", lastSyncedAt: null, nextRefreshAt: null } as const;
  const faceit = { ...context(locale), provider: "faceit" } as const;
  for (const page of [
    await profile(cs2Profile(), locale),
    await profile(cs2Profile({ sync: syncing, account: null }), locale),
    await match(cs2Match(), locale),
    await draw(OptOutPage(context(locale))),
    await draw(OptOutConfirmPage({ ...faceit, code: "synthetic", state: "s".repeat(40) })),
    await draw(OptOutResultPage({ ...faceit, status: "done" })),
    await draw(OptOutResultPage({ ...faceit, status: "unavailable" })),
  ]) {
    expect(page).toContain(`<html lang="${locale}">`);
    expect(page).toContain("ESL FACEIT Group Limited");
    expect(joinedWords(page)).toEqual([]);
    expect(filledButtons(page)).toBeLessThanOrEqual(1);
    expect(page).not.toMatch(/\sstyle=|<style|\son[a-z]+="|<script>/i);
    // No logo and no level icon of FACEIT: its brand rules were not read.
    expect(page.match(/<img [^>]*>/g)).toEqual([expect.stringContaining('src="/icon.svg"')]);
    if (locale === "fr") expect(said(page)).not.toMatch(/[\p{L}\d]: | [:;?!]/u);
  }
});

describe("a CS2 profile", () => {
  it("shows the level, the Elo and the numbers of FACEIT, each language in its own way", async () => {
    const english = await profile(cs2Profile());
    expect(said(english)).toContain("Level 8 1688 Elo");
    expect(said(english)).toContain("Matches 394 Win rate 52% K/D ratio 1.34 Headshots 47%");
    expect(said(english)).toContain("Loss Dust II 5–7 21 / 15 / 4 24 Dec 2026");
    const french = said(await profile(cs2Profile(), "fr"));
    expect(french).toContain("Niveau 8 1688 Elo");
    expect(french).toContain("Ratio K/D 1,34");
  });

  it.each([
    ["en", "/cs2/", "Data from FACEIT."],
    ["fr", "/fr/cs2/", "Données provenant de FACEIT."],
  ] as const)("links each map, and names FACEIT with a link, in %s", async (locale, path, from) => {
    const page = await profile(cs2Profile(), locale);
    const rows = [...page.matchAll(/<li><a href="([^"]+)"/g)].map(([, href]) => href);
    const ids = ["1-synthetic-room", "1-synthetic-room.2", "1-another-room"];
    expect(rows).toEqual(ids.map((id) => `${path}${NICKNAME}/match/${id}`));
    const link = (to: string) =>
      `${from} <a href="https://www.faceit.com/${locale}/${to}" rel="noopener noreferrer nofollow"`;
    expect(page).toContain(link(`players/${NICKNAME}`));
    // The later maps of a series are on the page of its room.
    const later = await match(cs2Match({ matchId: "1-synthetic-room.2" }), locale);
    expect(later).toContain(link("cs2/room/1-synthetic-room"));
  });

  it("claims nothing before the first update, nor for a player without a level", async () => {
    const sync = { status: "queued", lastSyncedAt: null, nextRefreshAt: null } as const;
    const first = said(await profile(cs2Profile({ sync, account: null, recentMatches: [] })));
    expect(first).toContain("will appear here after the first update");
    expect(first).not.toMatch(/No recent matches|No level/);
    const account = { level: null, elo: null, region: null, lifetime: null };
    const none = { account, eloHistory: [], recentMatches: [], nextCursor: null };
    const unplayed = await profile(cs2Profile(none));
    expect(said(unplayed)).toMatch(/No level yet .*No recent matches/);
    expect(unplayed).not.toContain("<figure");
    // FACEIT has closed the account.
    expect(said(await profile(cs2Profile({ ...none, account: null })))).not.toContain("level");
  });

  it("walks through the older matches by address, without the chart", async () => {
    const change = { eloHistory: undefined, nextCursor: null };
    const page = await profile(cs2Profile(change), "fr", "b2xkZXI");
    expect(page).not.toContain("<figure");
    expect(page).toContain("Dernières parties");
    expect(page).not.toContain("Parties plus anciennes");
    expect(page).toContain(`href="/cs2/${NICKNAME}?cursor=b2xkZXI"`);
  });
});

it("shows one map from the player's own side, with the ADR only when there is one", async () => {
  const page = await match();
  expect(said(page)).toContain("Mirage Counter-Strike 2 Finished on 24 Dec 2026, 20:15 UTC");
  expect(said(page)).toContain("Result Win Score 13–7 Kills, deaths, assists 21 / 15 / 4");
  expect(said(page)).toContain("Headshots 48% MVPs 3 Average damage per round 88.4");
  expect(page).toContain(`href="/cs2/${NICKNAME}"`);
  const french = said(await match(cs2Match({ adr: null, result: "draw" }), "fr"));
  expect(french).toContain("Égalité");
  expect(french).not.toContain("Dégâts");
});

it("names a map from the ID that FACEIT gives", () => {
  const ids = ["de_mirage", "de_dust2", "cs_office", "workshop/1/de_new_map", "de_", "Anubis"];
  expect(ids.map(formatMap)).toEqual(["Mirage", "Dust II", "Office", "New map", "de_", "Anubis"]);
});

describe("the chart of the Elo", () => {
  const chart = (history: ReturnType<typeof eloHistory>, locale: Locale = "en") =>
    draw(EloChart({ history, locale }));

  it("says in words what it draws, inside its plot", async () => {
    const history = [1500, 1712, 1688].map((elo, index) => ({
      elo,
      level: 8,
      capturedAt: `2026-12-0${index + 1}T00:00:00.000Z`,
    }));
    const drawn = await chart(history);
    expect(drawn).toContain(
      'aria-label="Elo by day, from 1500 on 1 Dec 2026 to 1688 on 3 Dec 2026, between 1500 and 1712"',
    );
    expect(await chart(history, "fr")).toContain("Elo par jour, de 1500 le 1 déc. 2026 à 1688");
    expect(drawn.match(/width="8"/g)).toHaveLength(3);
    const points = /points="([^"]+)"/
      .exec(drawn)?.[1]
      ?.split(" ")
      .map((point) => point.split(","));
    expect(points?.map(([x]) => x)).toEqual(["3.00", "50.00", "97.00"]);
    for (const [, y] of points ?? []) {
      expect(Number(y)).toBeGreaterThanOrEqual(0);
      expect(Number(y)).toBeLessThanOrEqual(200);
    }
  });

  it("shows a single day as a mark, and marks only the last of a long history", async () => {
    const single = await chart(eloHistory(1));
    expect(single.match(/width="8"/g)).toHaveLength(1);
    expect(single).not.toContain("NaN");
    expect((await chart(eloHistory(395))).match(/width="8"/g)).toHaveLength(1);
    expect(single).toContain('aria-label="Elo of 1688 on 26 Dec 2026"');
    // In the middle, and not on an edge of the plot.
    expect(single).toContain('points="3.00,100"');
    // Zero, no change, the smallest change, a jump, and a value that FACEIT garbled.
    for (const elos of [[0], [1700, 1700], [1688, 1689], [100, 4900], [1500, 2_000_000]]) {
      const drawn = await chart(
        elos.map((elo, index) => ({
          elo,
          level: 1,
          capturedAt: `2026-12-0${index + 1}T00:00:00Z`,
        })),
      );
      expect(drawn).not.toMatch(/NaN|Infinity/);
      expect(drawn.match(/<text/g)?.length).toBeLessThanOrEqual(6);
      expect(drawn.match(/<line/g)?.length).toBeLessThanOrEqual(6);
    }
  });
});

it.each([
  ["en", "/opt-out/faceit/start"],
  ["fr", "/fr/opt-out/faceit/start"],
] as const)(
  "offers in %s the opt-out of each open provider, before writing to us",
  async (locale, start) => {
    const page = async (change: Partial<PageContext>) =>
      draw(OptOutPage({ ...context(locale), ...change }));
    const faceit = await page({});
    expect(faceit).toContain(`<a href="${start}" rel="nofollow"`);
    expect(faceit.indexOf(start)).toBeLessThan(faceit.indexOf("mailto:"));
    // Riot reviews this page before it opens: it says what will be there.
    expect(said(faceit)).toMatch(/Riot accounts cannot be linked yet|comptes Riot ne peuvent pas/);
    expect(faceit).not.toContain(start.replace("/faceit", ""));
    const both = await page({ isRiotLive: true });
    expect(both).toContain(start);
    expect(both).toContain(start.replace("/faceit", ""));
    // Unlinking and writing to us are always there.
    const closed = await page({ isFaceitLive: false });
    expect(said(closed)).not.toContain("FACEIT");
    expect(closed).toContain("https://mytuums.com/settings/account");
    expect(closed).toContain("mailto:contact@mytuums.com");
  },
);

it("says before an opt-out that posted cards can take a day", async () => {
  const confirm = (locale: Locale, provider: "riot" | "faceit") =>
    draw(OptOutConfirmPage({ ...context(locale), provider, code: "x", state: "s".repeat(40) }));
  for (const provider of ["riot", "faceit"] as const) {
    expect(said(await confirm("en", provider))).toContain(
      "Within a day, it also removes the match cards",
    );
    expect(said(await confirm("fr", provider))).toContain(
      "Sous un jour, cela retire aussi les cartes",
    );
  }
});
