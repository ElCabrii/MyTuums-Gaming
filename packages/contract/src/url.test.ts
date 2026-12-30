import { describe, expect, it } from "vitest";
import {
  canonicalCs2MatchPath,
  canonicalCs2Path,
  canonicalMatchPath,
  canonicalStatsPath,
  faceitOptOutPath,
  localizePath,
  optOutPath,
  parseRiotIdSlug,
  stripLocale,
} from "./url.js";

describe("parseRiotIdSlug", () => {
  it.each([
    ["Player-EUW", "Player", "EUW"],
    ["Mid-or-Feed-1234", "Mid-or-Feed", "1234"],
    ["-dash--NA1", "-dash-", "NA1"],
    [" Two Words -EUW ", "Two Words", "EUW"],
    ["Cafe\u0301-FR1", "Caf\u00e9", "FR1"],
    ["페이커-KR1", "페이커", "KR1"],
    ["a".repeat(16) + "-ABCDE", "a".repeat(16), "ABCDE"],
  ])("reads %s", (slug, gameName, tagLine) => {
    expect(parseRiotIdSlug(slug)).toEqual({ gameName, tagLine });
  });

  it.each([
    "",
    "Player",
    "-EUW",
    "Player-",
    "   -EUW",
    "Player-TOOLONG",
    "Player-E W",
    "a".repeat(17) + "-EUW",
    "Play#er-EUW",
    "../x-EUW",
    "Play\u202eer-EUW",
    "Play\u0000er-EUW",
    "Play\ud800er-EUW",
  ])("refuses %j", (slug) => {
    expect(parseRiotIdSlug(slug)).toBeNull();
  });
});

it("builds one canonical path that parses back to the same Riot ID", () => {
  const riotId = { gameName: "Mid or-Fée?", tagLine: "EUW" };
  const path = canonicalStatsPath({ game: "lol", region: "euw", ...riotId }, "fr");
  expect(path).toBe("/fr/lol/euw/Mid%20or-F%C3%A9e%3F-EUW");
  expect(parseRiotIdSlug(decodeURIComponent(path.split("/").at(-1) ?? ""))).toEqual(riotId);
  const decomposed = { ...riotId, gameName: riotId.gameName.normalize("NFD") };
  expect(canonicalStatsPath({ game: "lol", region: "euw", ...decomposed }, "fr")).toBe(path);
});

it("puts a match under the profile it is seen from, and lets no ID add a path", () => {
  const profile = { game: "tft", region: "na", gameName: "Two Words", tagLine: "NA1" } as const;
  expect(canonicalMatchPath(profile, "NA1_5012345678")).toBe(
    "/tft/na/Two%20Words-NA1/match/NA1_5012345678",
  );
  expect(canonicalMatchPath(profile, "../x?y#z", "fr")).toBe(
    "/fr/tft/na/Two%20Words-NA1/match/..%2Fx%3Fy%23z",
  );
});

it("gives each step of an opt-out one address per language", () => {
  const paths = (["info", "start", "callback"] as const).flatMap((step) => [
    optOutPath(step),
    optOutPath(step, "fr"),
  ]);
  expect(paths).toEqual([
    "/opt-out",
    "/fr/opt-out",
    "/opt-out/start",
    "/fr/opt-out/start",
    "/opt-out/callback",
    "/fr/opt-out/callback",
  ]);
});

it("puts CS2 under the nickname, in the case FACEIT gives it", () => {
  expect(canonicalCs2Path("Player_1-x")).toBe("/cs2/Player_1-x");
  expect(canonicalCs2MatchPath("Player_1-x", "1-ab.2", "fr")).toBe(
    "/fr/cs2/Player_1-x/match/1-ab.2",
  );
  expect(canonicalCs2MatchPath("../x", "../y?z")).toBe("/cs2/..%2Fx/match/..%2Fy%3Fz");
});

it("returns from FACEIT's opt-out to one address, whatever the language", () => {
  expect([faceitOptOutPath("start"), faceitOptOutPath("start", "fr")]).toEqual([
    "/opt-out/faceit/start",
    "/fr/opt-out/faceit/start",
  ]);
  expect(faceitOptOutPath("callback", "fr")).toBe("/opt-out/faceit/callback");
});

describe("locale prefix", () => {
  it.each([
    ["/", "en", "/"],
    ["/legal/privacy", "en", "/legal/privacy"],
    ["/france", "en", "/france"],
    ["/fr", "fr", "/"],
    ["/fr/lol/euw/Player-EUW", "fr", "/lol/euw/Player-EUW"],
  ] as const)("round-trips %s", (pathname, locale, path) => {
    expect(stripLocale(pathname)).toEqual({ locale, path });
    expect(localizePath(path, locale)).toBe(pathname);
  });

  it("never returns a protocol-relative path", () => {
    expect(stripLocale("/fr//evil.example").path).toBe("/evil.example");
    expect(stripLocale("//evil.example").path).toBe("/evil.example");
  });
});
