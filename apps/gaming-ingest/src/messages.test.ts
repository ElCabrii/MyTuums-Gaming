import { expect, test } from "vitest";
import { riotBackfillParamsSchema, riotSyncMessageSchema } from "./messages.js";

test("a message can hold no PUUID and no name", () => {
  const sync = { kind: "sync", platformAccountId: "abcdefgh-_345678", scope: "lol" };
  expect(riotSyncMessageSchema.parse(sync)).toEqual(sync);
  const { platformAccountId } = sync;
  expect(riotBackfillParamsSchema.parse({ platformAccountId, game: "tft" })).toBeTruthy();
  for (const wrong of [
    { ...sync, platformAccountId: "p".repeat(78) },
    { ...sync, puuid: "p".repeat(78) },
    { ...sync, gameName: "Player" },
    { ...sync, scope: "library" },
  ]) {
    expect(riotSyncMessageSchema.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
  }
});
