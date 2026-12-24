import { describe, expect, it } from "vitest";
import { canonicalStatsPath, localizePath, parseRiotIdSlug, stripLocale } from "./url.js";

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
