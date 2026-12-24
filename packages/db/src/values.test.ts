import { expect, test } from "vitest";
import { newId, stripNul } from "./values.js";

test("an ID is 16 base64url characters that use all 96 bits", () => {
  const ids = Array.from({ length: 2_000 }, newId);
  for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/);
  expect(new Set(ids).size).toBe(ids.length);
  // Every position takes every character, so no bit is fixed.
  for (let position = 0; position < 16; position += 1) {
    expect(new Set(ids.map((id) => id[position])).size).toBe(64);
  }
});

test("NUL is removed and nothing else changes", () => {
  expect(stripNul("\0Half\0-Life 2\0\0")).toBe("Half-Life 2");
  expect(stripNul("é 日本 \n\t 🎮")).toBe("é 日本 \n\t 🎮");
});
