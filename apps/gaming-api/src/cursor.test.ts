import { cursorSchema } from "@mytuums-gaming/contract";
import { expect, test } from "vitest";
import { decodeLibraryCursor, encodeLibraryCursor, type LibraryQuery } from "./cursor.js";

const query: LibraryQuery = { linkId: "a".repeat(16), sort: "playtime" };
const position = { key: 1200, externalId: "570" };
const cursor = encodeLibraryCursor(query, position);

test("a cursor returns its position, also when absent filters are spelled out", () => {
  expect(decodeLibraryCursor(query, cursor)).toEqual(position);
  expect(
    decodeLibraryCursor({ ...query, q: "", matchedOnly: false, minPlaytimeMinutes: 0 }, cursor),
  ).toEqual(position);
});

test.each<[string, Partial<LibraryQuery>]>([
  ["sort", { sort: "recent" }],
  ["search", { q: "dota" }],
  ["filter", { matchedOnly: true }],
  ["game", { appId: 570 }],
  ["account", { linkId: "b".repeat(16) }],
])("a cursor is refused under another %s", (_name, change) => {
  expect(decodeLibraryCursor({ ...query, ...change }, cursor)).toBeNull();
});

test("an altered or invented cursor is refused", () => {
  const encode = (text: string) => btoa(text).replaceAll("=", "");
  const altered = encode(
    atob(cursor.replaceAll("-", "+").replaceAll("_", "/")).replace("1200", "1300"),
  );
  const cursors = [altered, cursor.slice(0, -4), "A", "bnVsbA"];
  for (const bad of cursors) expect(decodeLibraryCursor(query, bad)).toBeNull();
});

test("a value that Postgres could not cast is refused, even with a valid checksum", () => {
  const byName: LibraryQuery = { ...query, sort: "name" };
  const forged = [
    [query, { key: 1.5, externalId: "1" }],
    [query, { key: 2 ** 31, externalId: "1" }],
    [byName, { key: "a\0", externalId: "1" }],
    [
      { ...query, sort: "recent" },
      { key: 1e13, externalId: "1" },
    ],
    [query, { key: 1, externalId: "1; drop" }],
    [
      { ...query, sort: "achievements" },
      { key: -2, externalId: "1" },
    ],
  ] as const;
  for (const [of, bad] of forged) {
    expect(decodeLibraryCursor(of, encodeLibraryCursor(of, bad))).toBeNull();
  }
});

test("the longest name still fits the contract", () => {
  for (const character of ["🎮", "\u0001", '"']) {
    const longest = { key: character.repeat(40), externalId: "4294967295" };
    const encoded = encodeLibraryCursor({ ...query, sort: "name" }, longest);
    expect(cursorSchema.safeParse(encoded).success).toBe(true);
  }
});
