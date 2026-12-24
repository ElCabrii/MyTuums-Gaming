import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { hashContract } from "../scripts/contract-hash.js";
import { CONTRACT_VERSION, callSchema, gamingInternalContract } from "./index.js";

const LINK_ID = "aB3-dE5fG7hI9jK_";
const { linkAccount, updateLinkPreferences, getSteamLibrary, getUserGamingSummary } =
  gamingInternalContract;

const steamProof = {
  kind: "steam_openid",
  params: { "openid.mode": "id_res" },
  expectedReturnTo: "https://mytuums.com/settings/gaming/callback/steam?state=x",
};
const steamLink = {
  linkId: LINK_ID,
  provider: "steam",
  existingUserLinkIds: [],
  proof: steamProof,
};

it("records the hash of the current sources; run `pnpm contract:hash` after a change", () => {
  const recorded = z
    .object({ version: z.string(), sha256: z.string() })
    .parse(
      JSON.parse(readFileSync(path.join(import.meta.dirname, "../contract-hash.json"), "utf8")),
    );
  expect(recorded).toEqual({
    version: CONTRACT_VERSION,
    sha256: hashContract(import.meta.dirname),
  });
});

it("requires a UUID and a UTC deadline on every call", () => {
  const call = {
    requestId: "5d0c2f7e-1b3a-4e6d-8c9f-2a4b6c8d0e1f",
    deadline: "2026-12-24T10:00:00.000Z",
  };
  expect(callSchema.parse(call)).toEqual(call);
  expect(callSchema.safeParse({ ...call, requestId: LINK_ID }).success).toBe(false);
  expect(callSchema.safeParse({ ...call, deadline: "2026-12-24T10:00:00" }).success).toBe(false);
});

describe("linkAccount", () => {
  it("accepts a Steam proof and refuses a proof from another provider", () => {
    expect(linkAccount.input.parse(steamLink)).toEqual(steamLink);
    expect(linkAccount.input.safeParse({ ...steamLink, provider: "riot" }).success).toBe(false);
  });

  it("bounds what a caller can send", () => {
    const params = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`openid.p${i}`, "x"]));
    for (const bad of [
      { linkId: "short" },
      { existingUserLinkIds: Array<string>(11).fill(LINK_ID) },
      { proof: { ...steamProof, params } },
      { proof: { ...steamProof, params: { "openid.sig": "x".repeat(2049) } } },
      { proof: { ...steamProof, expectedReturnTo: "javascript:alert(1)" } },
    ]) {
      expect(linkAccount.input.safeParse({ ...steamLink, ...bad }).success).toBe(false);
    }
  });

  it("returns ALREADY_LINKED as data and offers no transfer", () => {
    const refused = { ok: false, error: { code: "ALREADY_LINKED" } };
    expect(linkAccount.result.parse(refused)).toEqual(refused);
    const linked = { displayName: "Player", created: false, reusedLinkId: LINK_ID };
    expect(
      linkAccount.result.parse({ ok: true, data: { ...linked, supersededLinkId: LINK_ID } }),
    ).toEqual({ ok: true, data: linked });
  });
});

it("bounds a link revision to what the database can store", () => {
  const input = { linkId: LINK_ID, publicProfile: false, syncLibrary: true, paused: false };
  const accepts = (linkRevision: number) =>
    updateLinkPreferences.input.safeParse({ ...input, linkRevision }).success;
  expect([0, 1, 2 ** 31 - 1, 2 ** 31].map(accepts)).toEqual([false, true, true, false]);
});

it("accepts common errors everywhere and a method's own errors only there", () => {
  const failed = (code: string) => ({ ok: false, error: { code, retryAfterSeconds: 60 } });
  expect(getUserGamingSummary.result.safeParse(failed("MAINTENANCE")).success).toBe(true);
  expect(getUserGamingSummary.result.safeParse(failed("BAD_CURSOR")).success).toBe(false);
  expect(getSteamLibrary.result.safeParse(failed("BAD_CURSOR")).success).toBe(true);
});

it("strips a provider ID that Gaming adds to an account by mistake", () => {
  const account = {
    linkId: LINK_ID,
    provider: "steam",
    displayName: "Player",
    publicPath: null,
    steam: { gameCount: 0, totalPlaytimeMinutes: 0 },
    topRanks: [],
    sync: { status: "never", lastSyncedAt: null, nextRefreshAt: null },
  };
  const leaked = { ...account, steamId: "76561198012345678" };
  expect(getUserGamingSummary.result.parse({ ok: true, data: { accounts: [leaked] } })).toEqual({
    ok: true,
    data: { accounts: [account] },
  });
});

it("caps a library page at 100 games", () => {
  const input = { linkId: LINK_ID, sort: "playtime" };
  expect(getSteamLibrary.input.safeParse({ ...input, limit: 100 }).success).toBe(true);
  expect(getSteamLibrary.input.safeParse({ ...input, limit: 101 }).success).toBe(false);
  expect(getSteamLibrary.input.safeParse({ ...input, limit: 0 }).success).toBe(false);
});
