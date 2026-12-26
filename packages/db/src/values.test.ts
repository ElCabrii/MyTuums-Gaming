import { expect, test } from "vitest";
import { newId, riotSearchKey } from "./values.js";

test("an ID is 16 base64url characters that use all 96 bits", () => {
  const ids = Array.from({ length: 2_000 }, newId);
  for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/);
  expect(new Set(ids).size).toBe(ids.length);
  // Every position takes every character, so no bit is fixed.
  for (let position = 0; position < 16; position += 1) {
    expect(new Set(ids.map((id) => id[position])).size).toBe(64);
  }
});

test("a Riot ID is found whatever its case and however its accents are written", () => {
  const key = riotSearchKey("Éclair İpek", "EUW");
  expect(riotSearchKey("E\u0301CLAIR I\u0307PEK ", "euw")).toBe(key);
  expect(riotSearchKey(key.slice(0, key.indexOf("#")), "euw")).toBe(key);
  expect(riotSearchKey("Eclair Ipek", "EUW")).not.toBe(key);
});
